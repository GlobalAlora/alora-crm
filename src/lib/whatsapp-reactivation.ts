import Anthropic from '@anthropic-ai/sdk'
import { createAdminClient } from '@/lib/supabase/admin'
import { normalizePhone } from '@/lib/whatsapp'
import { isClientLead } from '@/lib/whatsapp-bot'
import { LEAD_AI_MODEL, loadLeadContext } from '@/lib/whatsapp-lead-reply'
import { outreachBlock } from '@/lib/outreach-guard'

type AdminClient = ReturnType<typeof createAdminClient>

/** Days to wait before the second (and last) reactivation message to a lead who stayed silent. */
export const REACTIVATION_NUDGE_DAYS = 4

const EXCLUDED_STAGES = new Set(['cliente_ganado', 'cliente_perdido', 'no_cualificado', 'consulta_cliente', 'testing'])

// Anything that reads like a commitment or a price — Lidia must never write these on her own.
const FORBIDDEN_RE = /(USD|ARS|U\$S|\$\s?\d|\d\s?%|descuento|promo|oferta|gratis|bonific|sin cargo)/i

/**
 * Why a lead must NOT receive a reactivation message right now, or null if it's fine.
 * Checked when enqueueing and again at send time (things change in 4 days).
 */
export async function reactivationSkipReason(admin: AdminClient, leadId: string): Promise<string | null> {
  const { data: lead } = await admin
    .from('leads').select('estado_pipeline, fecha_reunion, deleted_at').eq('id', leadId).maybeSingle()
  if (!lead || lead.deleted_at) return 'lead inexistente o eliminado'
  if (EXCLUDED_STAGES.has(lead.estado_pipeline ?? '')) return `etapa ${lead.estado_pipeline}`

  const todayAR = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10)
  if (lead.estado_pipeline === 'reunion_reservada' && lead.fecha_reunion && String(lead.fecha_reunion).slice(0, 10) >= todayAR) {
    return 'ya tiene una reunión agendada'
  }
  if (await isClientLead(admin, leadId)) return 'es cliente'
  const { count: optedOut } = await admin.from('whatsapp_conversations')
    .select('id', { count: 'exact', head: true }).eq('lead_id', leadId).not('opted_out_at', 'is', null)
  if (optedOut) return 'pidió que no le escriban más'
  return null
}

/**
 * Lidia writes the message that picks a cooled-down lead back up. Built from the lead's real
 * history; the system appends the calendar slots after it. Returns null if it can't produce a
 * safe message (the caller must then NOT send a generic one).
 */
/**
 * reactivation: lead que ya tuvo reunión y/o propuesta y se enfrió.
 * nurture: lead entrante que le escribió a Alora, charló con Lidia y dejó de contestar (nunca se reunió).
 */
export type OutreachMode = 'reactivation' | 'nurture' | 'proposal'

/** Returned by the nurture generator when the chat shows the person is not a real prospect. */
export const NOT_A_PROSPECT = 'NO_APLICA'

export async function generateReactivationMessage(
  admin: AdminClient,
  { leadId, touch, mode = 'reactivation' }: { leadId: string; touch: number; mode?: OutreachMode },
): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return null

  // Amounts are left out of the context on purpose: the opening message must not mention prices.
  const loaded = await loadLeadContext(admin, leadId, null, { includeMoney: false })
  if (!loaded) return null

  const system = mode === 'nurture' ? nurturePrompt(loaded.firstName, touch) :
    mode === 'proposal' ? proposalPrompt(loaded.firstName, touch) :
    'Sos Lidia, la asistente de WhatsApp de Alora (agencia de desarrollo digital). Escribís el mensaje con el que RETOMÁS el contacto con un lead que se enfrió ' +
    '(tuvo reunión y/o propuesta hace tiempo y dejó de responder). Objetivo único: que acepte una llamada de 30 minutos con Walo.\n\n' +
    'REGLAS:\n' +
    '- Español rioplatense (vos). Cálido, humano, nada de tono de campaña. Máximo 1 emoji.\n' +
    `- ${loaded.firstName ? `Empezá saludando a ${loaded.firstName} por su nombre` : 'Saludá sin inventar el nombre'} y presentate como Lidia de Alora solo si no hay mensajes tuyos previos en el chat.\n` +
    '- Mencioná algo CONCRETO de su caso, tomado del contexto (el proyecto, lo que pidió, lo último que hablaron). Si el contexto no da nada concreto, no inventes: hablá en general.\n' +
    '- Si la asistencia a la reunión figura "sin registrar", NO afirmes que charlaron: hablá de "la reunión que habíamos agendado". Si el chat muestra un problema que le impidió conectarse o una reprogramación pendiente, reconocelo con empatía y ofrecé reagendar.\n' +
    '- Si la reunión la canceló Alora por un problema nuestro (mirá el chat), pedí disculpas por eso y ofrecé reagendar. No te disculpes ni propongas lo contrario de lo que Alora ya le aconsejó en el chat. Si el lead NO se presentó, no se lo reproches: "no pudimos conectarnos".\n' +
    '- Reconocé el tiempo que pasó sin culpar ni presionar. Motivo honesto para escribir: cierre de año / planificar el próximo período. NO inventes novedades, promociones, descuentos, plazos ni urgencias.\n' +
    '- PROHIBIDO mencionar precios, montos, porcentajes o condiciones comerciales.\n' +
    '- No escribas horarios ni "respondé con un número": el sistema los agrega justo después de tu texto. Cerrá invitando a ver la propuesta/el proyecto en una llamada corta con Walo y avisando que le dejás algunos horarios abajo.\n' +
    (touch >= 2
      ? '- Este es el SEGUNDO intento: ya le escribiste hace unos días y no contestó. Sé más breve (1-2 oraciones) y cambiá el ángulo: ofrecé flexibilidad, que se puede empezar por una primera etapa más acotada o ajustar el alcance, y que eso lo ven juntos con Walo. No repitas el mensaje anterior ni digas "te escribo por última vez".\n'
      : '- Este es el PRIMER intento: 3 a 4 oraciones.\n') +
    '- Devolvé SOLO el texto del mensaje, sin comillas ni explicaciones.'

  try {
    const client = new Anthropic({ apiKey })
    const messages: Anthropic.MessageParam[] = [{
      role: 'user',
      content: `CONTEXTO DEL LEAD\n${loaded.context}\n\nCHAT RECIENTE\n${loaded.chat || '(sin mensajes)'}\n\nEscribí el mensaje para retomar el contacto (intento ${touch}).`,
    }]
    // One rewrite: a marketplace's "ofertas" or a long first draft shouldn't leave the lead without a message.
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await client.messages.create({ model: LEAD_AI_MODEL, max_tokens: 400, system, messages })
      const text = response.content.find(b => b.type === 'text')?.text?.trim().replace(/^["“]|["”]$/g, '').trim()
      if (mode === 'nurture' && text && text.toUpperCase().startsWith(NOT_A_PROSPECT)) return NOT_A_PROSPECT
      if (!text) return null
      if (text.length >= 40 && text.length <= 700 && !FORBIDDEN_RE.test(text)) return text
      console.warn('[Reactivation] generated message rejected:', text.length, text.slice(0, 160))
      messages.push(
        { role: 'assistant', content: text },
        { role: 'user', content: 'Reescribilo: menos de 500 caracteres y sin usar las palabras oferta, promo, gratis, descuento ni "sin cargo", sin montos ni porcentajes. Devolvé solo el mensaje.' },
      )
    }
    return null
  } catch (err) {
    console.error('[Reactivation] generation failed:', err)
    return null
  }
}

/** Follow-up of a proposal Alora already sent. */
function proposalPrompt(firstName: string | null, touch: number): string {
  return (
    'Sos Lidia, la asistente de WhatsApp de Alora (agencia de desarrollo digital). Escribís el SEGUIMIENTO de una propuesta que Alora ya le envió a este lead. ' +
    'Objetivo único: que acepte una llamada de 30 minutos con Walo para repasarla y resolver dudas.\n\n' +
    'REGLAS:\n' +
    '- Español rioplatense (vos). Cálido, humano, de persona a persona. Máximo 1 emoji.\n' +
    `- ${firstName ? `Empezá saludando a ${firstName} por su nombre` : 'Saludá sin inventar el nombre'}. Ya se conocen: presentate como Lidia de Alora en media línea, sin explicar quién es Alora.\n` +
    '- Mencioná algo CONCRETO de su proyecto y, si en el chat dijo algo sobre la propuesta o sus tiempos, retomalo. No afirmes que la leyó ni inventes lo que opinó.\n' +
    '- En el chat puede haber mensajes recientes nuestros sin respuesta: NO los repitas ni los menciones, entrá por otro lado y sin reproche.\n' +
    '- Ofrecé algo útil para destrabar la decisión: repasar dudas de alcance, plazos o por qué etapa empezar. Los ajustes los ve Walo en la llamada; no prometas ninguno.\n' +
    '- PROHIBIDO mencionar precios, montos, porcentajes, condiciones comerciales, descuentos o urgencias.\n' +
    '- No escribas horarios ni "respondé con un número": el sistema los agrega justo después. Cerrá avisando que le dejás algunos horarios abajo.\n' +
    (touch >= 2
      ? '- SEGUNDO y último intento: 1 o 2 oraciones. Si ahora no es el momento, invitalo a decirlo con confianza (sirve saberlo). No digas "te escribo por última vez".\n'
      : '- PRIMER intento: 2 a 3 oraciones.\n') +
    '- Devolvé SOLO el texto del mensaje, sin comillas ni explicaciones.'
  )
}

function nurturePrompt(firstName: string | null, touch: number): string {
  return (
    'Sos Lidia, la asistente de WhatsApp de Alora (agencia de desarrollo digital). Escribís el mensaje con el que RETOMÁS la conversación con una persona ' +
    'que le escribió a Alora consultando por un servicio, charló un poco con vos y dejó de contestar (todavía NO tuvo ninguna reunión con nosotros). ' +
    'Objetivo único: que acepte una llamada de 30 minutos, sin compromiso, con Walo.\n\n' +
    `PRIMERO decidí si vale la pena escribirle. Respondé EXACTAMENTE ${NOT_A_PROSPECT} (y nada más) si el chat muestra que NO es un cliente potencial: busca empleo o quiere mandar un CV, ` +
    'número equivocado, spam, otro bot o servicio de soporte, dijo que no le interesa ("no gracias", "no necesito"), o nunca dijo nada que se relacione con un proyecto digital. ' +
    'Ante la duda razonable de que sí es un prospecto, escribí el mensaje.\n\n' +
    'REGLAS DEL MENSAJE:\n' +
    '- Español rioplatense (vos). Cálido, humano, nada de tono de campaña. Máximo 1 emoji.\n' +
    `- ${firstName ? `Empezá saludando a ${firstName} por su nombre, salvo que parezca un alias o usuario (letras pegadas, números, símbolos): en ese caso saludá sin nombre` : 'Saludá sin inventar el nombre'}. Ya hablaron antes: no te presentes de nuevo ni digas "vi que quedamos en contacto".\n` +
    '- Mencioná algo CONCRETO de lo que pidió o contó (su negocio, el tipo de proyecto), tomado del contexto o del chat. Si no hay nada concreto, no inventes: hablá en general de su consulta.\n' +
    '- Motivo honesto para escribir: retomar lo que quedó pendiente de su consulta. NO inventes novedades, promociones, plazos ni urgencias, ni afirmes cosas que no estén en el contexto.\n' +
    '- Sin culpar ni presionar por el silencio. Dejá claro que es una charla corta, sin compromiso, para resolver sus dudas y ver si tiene sentido.\n' +
    '- PROHIBIDO mencionar precios, montos, porcentajes o condiciones comerciales.\n' +
    '- No escribas horarios ni "respondé con un número": el sistema los agrega justo después de tu texto. Cerrá avisando que le dejás algunos horarios abajo.\n' +
    (touch >= 2
      ? '- Este es el SEGUNDO intento: ya le escribiste hace unos días y no contestó. Sé más breve (1-2 oraciones), cambiá el ángulo (por ejemplo: aunque todavía no tenga todo definido, sirve para ordenar la idea) y no repitas el mensaje anterior ni digas "te escribo por última vez".\n'
      : '- Este es el PRIMER intento: 2 a 3 oraciones.\n') +
    '- Devolvé SOLO el texto del mensaje, sin comillas ni explicaciones.'
  )
}

export interface EnqueueResult {
  lead_id: string
  status: 'queued' | 'skipped'
  reason?: string
  nombre?: string
  phone?: string
  message?: string
}

/**
 * Generates touch-1 messages and puts them in the paced outreach queue. Nothing is sent here:
 * the proactive-queue cron sends them (a few per day) and the generated text stays visible
 * in wa_outreach_queue until then, so it can be reviewed or deleted first.
 */
export async function enqueueReactivation(
  admin: AdminClient, leadIds: string[], priority = 2, mode: OutreachMode = 'reactivation',
): Promise<EnqueueResult[]> {
  const results: EnqueueResult[] = []

  for (const leadId of leadIds) {
    const skip = await reactivationSkipReason(admin, leadId)
    if (skip) { results.push({ lead_id: leadId, status: 'skipped', reason: skip }); continue }

    // One outreach cycle per lead, whichever mode started it.
    const { data: already } = await admin
      .from('wa_outreach_queue').select('id').eq('lead_id', leadId).in('kind', ['reactivation', 'nurture', 'proposal']).limit(1).maybeSingle()
    if (already) { results.push({ lead_id: leadId, status: 'skipped', reason: 'ya está en la cola de reactivación' }); continue }

    const [{ data: lead }, { data: conv }] = await Promise.all([
      admin.from('leads').select('nombre, apellido, empresa, telefono').eq('id', leadId).maybeSingle(),
      admin.from('whatsapp_conversations').select('phone_number').eq('lead_id', leadId)
        .order('created_at', { ascending: false }).limit(1).maybeSingle(),
    ])
    const rawPhone = conv?.phone_number ?? lead?.telefono ?? null
    const phone = rawPhone ? normalizePhone(rawPhone) : null
    const nombre = [lead?.nombre, lead?.apellido].filter(Boolean).join(' ') + (lead?.empresa ? ` — ${lead.empresa}` : '')
    if (!phone) { results.push({ lead_id: leadId, status: 'skipped', reason: 'sin teléfono', nombre }); continue }

    const block = await outreachBlock(admin, leadId)
    if (block && 'retry' in block) { results.push({ lead_id: leadId, status: 'skipped', reason: block.retry, nombre, phone }); continue }
    if (block) {
      // Stored so the daily job doesn't re-evaluate (and re-pay for) the same chat.
      await admin.from('wa_outreach_queue').insert({
        lead_id: leadId, phone, nombre: nombre || null, message: null, priority, kind: mode, touch: 1,
        status: 'skipped', error_msg: block.reason,
      })
      results.push({ lead_id: leadId, status: 'skipped', reason: block.reason, nombre, phone })
      continue
    }

    const message = await generateReactivationMessage(admin, { leadId, touch: 1, mode })
    if (!message) { results.push({ lead_id: leadId, status: 'skipped', reason: 'no se pudo generar un mensaje seguro', nombre, phone }); continue }
    if (message === NOT_A_PROSPECT) {
      // Remember the verdict so the daily job doesn't re-evaluate (and re-pay for) the same chat.
      await admin.from('wa_outreach_queue').insert({
        lead_id: leadId, phone, nombre: nombre || null, message: null, priority, kind: mode, touch: 1,
        status: 'skipped', error_msg: 'según el chat no es un cliente potencial',
      })
      results.push({ lead_id: leadId, status: 'skipped', reason: 'según el chat no es un cliente potencial', nombre, phone })
      continue
    }

    const { error } = await admin.from('wa_outreach_queue').insert({
      lead_id: leadId, phone, nombre: nombre || null, message, priority, kind: mode, touch: 1,
    })
    if (error) { results.push({ lead_id: leadId, status: 'skipped', reason: error.message, nombre, phone }); continue }
    results.push({ lead_id: leadId, status: 'queued', nombre, phone, message })
  }

  return results
}
