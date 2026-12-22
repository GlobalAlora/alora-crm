import { createAdminClient } from '@/lib/supabase/admin'
import { normalizePhone } from '@/lib/whatsapp'
import { isHolidayAR } from '@/lib/holidays'
import { alertTeam } from '@/lib/team-alerts'
import { generateReactivationMessage, reactivationSkipReason } from '@/lib/whatsapp-reactivation'

type AdminClient = ReturnType<typeof createAdminClient>

/**
 * Follow-up of proposals that were sent and not answered. Lidia writes (through the paced outreach
 * queue, with calendar slots) at most twice; then the team decides. A person talking to the lead
 * always comes first: any recent contact postpones her.
 */
export const PROPOSAL_STAGES = ['propuesta_enviada', 'follow_up', 'reunion_realizada']
export const PROPOSAL_NUDGE_DAYS = 7
const QUIET_DAYS = 7          // no contact from anyone for this long before Lidia writes
const ALIVE_DAYS = 2          // conversation in progress: don't even draft yet
const MIN_PROPOSAL_AGE_DAYS = 4
const GIVE_UP_DAYS = 7
const MAX_ENQUEUE_PER_RUN = 5
const PRIORITY = 1
const DAY = 86_400_000
const HOLD_UNTIL = '2099-01-01T00:00:00Z' // waiting for the team's OK

const COURTESY_RE = /^(ok|okay|dale|gracia+s|muchas gracias|listo|perfecto|genial|buen[ií]simo|excelente|👍|🙏|😊)( (walo|lidia|bruno))?[\s.!¡😊👍🙏]*$/i

/** First business day at 10:00 ART from `from` onwards (the queue sends 10:30–13:30). */
export function nextSendDate(from: number): Date {
  let t = Date.parse(new Date(from - 3 * 3_600_000).toISOString().slice(0, 10) + 'T13:00:00Z')
  if (t < from) t += DAY
  for (;;) {
    const date = new Date(t)
    const dow = date.getUTCDay()
    if (dow !== 0 && dow !== 6 && !isHolidayAR(date)) return date
    t += DAY
  }
}

export interface ProposalChat {
  phone: string | null
  conversationId: string | null
  linked: boolean
  lastContact: number       // ms, 0 if none: WhatsApp of either side, or a call/meeting/email in the CRM
  waitingOnUs: boolean      // the lead wrote last and it was more than a "gracias"
}

/** Finds the lead's chat by link or by phone (many are not linked) and when we last were in touch. */
export async function proposalChat(admin: AdminClient, leadId: string): Promise<ProposalChat> {
  const { data: lead } = await admin.from('leads').select('telefono').eq('id', leadId).maybeSingle()
  const digits = normalizePhone(lead?.telefono ?? '')
  const filter = digits.length >= 8 ? `lead_id.eq.${leadId},phone_number.like.*${digits.slice(-8)}` : `lead_id.eq.${leadId}`
  const [{ data: convs }, { data: activity }] = await Promise.all([
    admin.from('whatsapp_conversations')
      .select('id, phone_number, lead_id, last_message_at, last_message_direction, last_message_text')
      .or(filter).order('last_message_at', { ascending: false }),
    admin.from('activities').select('created_at')
      .eq('lead_id', leadId).in('tipo', ['llamada', 'reunion', 'whatsapp', 'email'])
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ])

  const own = (convs ?? []).filter(c => !c.lead_id || c.lead_id === leadId)
  const chosen = own.find(c => c.lead_id === leadId) ?? own[0] ?? null
  const latest = own[0] ?? null
  const lastContact = Math.max(
    latest?.last_message_at ? Date.parse(latest.last_message_at) : 0,
    activity?.created_at ? Date.parse(activity.created_at) : 0,
  )
  return {
    phone: chosen?.phone_number ?? (digits.length >= 12 ? digits : null),
    conversationId: chosen?.id ?? null,
    linked: chosen?.lead_id === leadId,
    lastContact,
    waitingOnUs: latest?.last_message_direction === 'inbound' && !COURTESY_RE.test((latest.last_message_text ?? '').trim()),
  }
}

/** Why this lead's proposal must not be followed up, or null. Checked again at send time. */
export async function proposalSkipReason(admin: AdminClient, leadId: string): Promise<string | null> {
  const [{ data: lead }, { count: pending }] = await Promise.all([
    admin.from('leads').select('estado_pipeline, fecha_reunion').eq('id', leadId).maybeSingle(),
    admin.from('propuestas').select('id', { count: 'exact', head: true }).eq('lead_id', leadId).eq('estado', 'pendiente'),
  ])
  if (!lead || !PROPOSAL_STAGES.includes(lead.estado_pipeline ?? '')) return `la etapa ya no es de propuesta (${lead?.estado_pipeline ?? 'sin lead'})`
  if (!pending) return 'no tiene propuesta pendiente'
  const todayAR = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10)
  if (lead.fecha_reunion && String(lead.fecha_reunion).slice(0, 10) >= todayAR) return 'tiene una reunión próxima'
  return null
}

/** How long Lidia still has to wait if someone was in touch recently, or null if she can write now. */
export function postponeUntil(lastContact: number): Date | null {
  // Half a day of slack: the second message is scheduled exactly QUIET_DAYS after the first.
  if (!lastContact || Date.now() - lastContact >= (QUIET_DAYS - 0.5) * DAY) return null
  return nextSendDate(lastContact + QUIET_DAYS * DAY)
}

export interface ProposalFollowupResult {
  queued: { lead_id: string; nombre: string; phone: string; sendOn: string; message: string }[]
  skipped: { nombre: string; reason: string }[]
  gaveUp: string[]
}

/** Daily. Drafts the first message for unanswered proposals and reports the ones that stayed silent. */
export async function runProposalFollowups(admin: AdminClient, { hold = false }: { hold?: boolean } = {}): Promise<ProposalFollowupResult> {
  const result: ProposalFollowupResult = { queued: [], skipped: [], gaveUp: [] }
  await enqueue(admin, hold, result)
  await reportSilent(admin, result)

  if (!hold && result.queued.length) {
    await alertTeam(admin, {
      title: `📄 Lidia va a hacer seguimiento de ${result.queued.length} ${result.queued.length === 1 ? 'propuesta' : 'propuestas'}`,
      lines: [
        ...result.queued.map(q => `• ${q.nombre} — sale el ${q.sendOn}: «${q.message}»`),
        'Si alguno no corresponde (ya es cliente, lo estás hablando), cambiá la etapa o el estado de la propuesta en el CRM y no sale.',
      ],
      path: '/pipeline',
    })
  }
  return result
}

async function enqueue(admin: AdminClient, hold: boolean, result: ProposalFollowupResult) {
  const { data: rows, error } = await admin
    .from('propuestas').select('lead_id, fecha_envio, created_at').eq('estado', 'pendiente').order('created_at', { ascending: false })
  if (error) throw new Error(`No se pudieron leer las propuestas: ${error.message}`)

  const oldEnough = (rows ?? []).filter(p => p.lead_id && Date.now() - Date.parse(p.fecha_envio ?? p.created_at) >= MIN_PROPOSAL_AGE_DAYS * DAY)
  for (const leadId of [...new Set(oldEnough.map(p => p.lead_id as string))]) {
    if (result.queued.length >= MAX_ENQUEUE_PER_RUN) break

    const { data: lead } = await admin.from('leads')
      .select('nombre, apellido, empresa').eq('id', leadId).is('deleted_at', null).maybeSingle()
    if (!lead) continue
    const nombre = [lead.nombre, lead.apellido].filter(Boolean).join(' ') + (lead.empresa ? ` — ${lead.empresa}` : '')

    // One proposal cycle per lead, and never on top of another pending campaign.
    const { data: queued } = await admin.from('wa_outreach_queue').select('id')
      .eq('lead_id', leadId).or('kind.eq.proposal,status.eq.pending').limit(1).maybeSingle()
    if (queued) continue
    const reason = await reactivationSkipReason(admin, leadId) ?? await proposalSkipReason(admin, leadId)
    if (reason) continue

    const chat = await proposalChat(admin, leadId)
    if (!chat.phone) { result.skipped.push({ nombre, reason: 'sin WhatsApp válido' }); continue }
    if (chat.waitingOnUs) { result.skipped.push({ nombre, reason: 'escribió y está sin responder' }); continue }
    if (Date.now() - chat.lastContact < ALIVE_DAYS * DAY) continue

    // Without the link Lidia would write without having read the chat, and the reply would look unrelated.
    if (chat.conversationId && !chat.linked) {
      await admin.from('whatsapp_conversations').update({ lead_id: leadId }).eq('id', chat.conversationId)
      await admin.from('wa_messages').update({ lead_id: leadId }).eq('conversation_id', chat.conversationId).is('lead_id', null)
    }

    const message = await generateReactivationMessage(admin, { leadId, touch: 1, mode: 'proposal' })
    if (!message) {
      // Recorded and reported once, so this lead doesn't stay silently without a follow-up.
      await admin.from('wa_outreach_queue').insert({
        lead_id: leadId, phone: chat.phone, nombre, message: null, priority: PRIORITY, kind: 'proposal', touch: 1,
        status: 'failed', error_msg: 'no se pudo generar un mensaje seguro',
      })
      await alertTeam(admin, {
        title: `✍️ Escribile vos a ${nombre}`,
        lines: ['Tiene una propuesta sin respuesta y Lidia no pudo armar un mensaje seguro de seguimiento.'],
        path: `/leads/${leadId}`,
      })
      result.skipped.push({ nombre, reason: 'no se pudo generar un mensaje seguro' })
      continue
    }

    // At least a day of notice, so the team can stop it.
    const sendAt = nextSendDate(Math.max(Date.now() + DAY, chat.lastContact + QUIET_DAYS * DAY))
    const { error: insertError } = await admin.from('wa_outreach_queue').insert({
      lead_id: leadId, phone: chat.phone, nombre, message, priority: PRIORITY, kind: 'proposal', touch: 1,
      not_before: hold ? HOLD_UNTIL : sendAt.toISOString(),
    })
    if (insertError) { result.skipped.push({ nombre, reason: insertError.message }); continue }

    const sendOn = new Date(sendAt.getTime() - 3 * 3_600_000).toISOString().slice(5, 10).split('-').reverse().join('/')
    result.queued.push({ lead_id: leadId, nombre, phone: chat.phone, sendOn, message })
  }
}

/** Two messages and no answer: a person has to call or close it. */
async function reportSilent(admin: AdminClient, result: ProposalFollowupResult) {
  const { data: rows } = await admin.from('wa_outreach_queue')
    .select('id, lead_id, nombre, sent_at, phone')
    .eq('kind', 'proposal').eq('touch', 2).eq('status', 'sent').is('error_msg', null)
    .lte('sent_at', new Date(Date.now() - GIVE_UP_DAYS * DAY).toISOString())

  for (const row of rows ?? []) {
    if (!row.lead_id || await proposalSkipReason(admin, row.lead_id)) continue
    const chat = await proposalChat(admin, row.lead_id)
    const { count: replied } = chat.conversationId
      ? await admin.from('wa_messages').select('id', { count: 'exact', head: true })
          .eq('conversation_id', chat.conversationId).eq('direction', 'inbound').gt('created_at', row.sent_at as string)
      : { count: 0 }
    if (!replied) result.gaveUp.push(row.nombre ?? row.phone)
    await admin.from('wa_outreach_queue').update({ error_msg: replied ? 'respondió' : 'sin respuesta: avisado al equipo' }).eq('id', row.id)
  }

  if (result.gaveUp.length) {
    await alertTeam(admin, {
      title: '📞 Propuestas sin respuesta después de dos mensajes',
      lines: [...result.gaveUp.map(n => `• ${n}`), 'Lidia no escribe más: llamalos o marcá la propuesta como perdida.'],
      path: '/pipeline',
    })
  }
}
