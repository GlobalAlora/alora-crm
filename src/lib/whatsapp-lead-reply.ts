import Anthropic from '@anthropic-ai/sdk'
import { createAdminClient } from '@/lib/supabase/admin'
import { clip } from '@/lib/clip'

type AdminClient = ReturnType<typeof createAdminClient>

// Most critical business moment: a warm lead answering. Same model as the qualifying flow.
export const LEAD_AI_MODEL = process.env.ANTHROPIC_QUALIFYING_MODEL || 'claude-sonnet-5'

export type LeadReplyAction = 'reply_and_offer_slots' | 'reply_only' | 'escalate' | 'close'

export interface LeadReply {
  action: LeadReplyAction
  message: string
  summary: string
}

const ACTIONS: LeadReplyAction[] = ['reply_and_offer_slots', 'reply_only', 'escalate', 'close']

function plain(html: string, max: number): string {
  const text = html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
  return clip(text, max)
}

const ASISTENCIA_LABEL: Record<string, string> = {
  se_presento:     'se presentó',
  no_se_presento:  'NO se presentó a la reunión',
  cancelada_alora: 'la reunión la canceló Alora, no el lead (el motivo está en el chat)',
  cancelada_lead:  'el lead canceló la reunión',
  reagendo:        'el lead reagendó la reunión',
}

function money(p: { valor_usd: number | null; valor_ars: number | null; moneda: string | null }): string {
  if (p.valor_usd) return `USD ${p.valor_usd.toLocaleString('es-AR')}`
  if (p.valor_ars) return `ARS ${p.valor_ars.toLocaleString('es-AR')}`
  return 'sin monto'
}

/**
 * Everything Lidia knows about a lead, as plain text for a prompt: pipeline stage, what they
 * asked for, proposals, team notes and the recent WhatsApp chat. Shared by the reply and
 * reactivation generators. conversationId may be omitted — it is looked up by lead.
 */
export async function loadLeadContext(
  admin: AdminClient,
  leadId: string,
  conversationId?: string | null,
  { includeMoney = true }: { includeMoney?: boolean } = {},
): Promise<{ context: string; chat: string; firstName: string | null } | null> {
  let convId = conversationId ?? null
  if (!convId) {
    const { data: conv } = await admin
      .from('whatsapp_conversations').select('id').eq('lead_id', leadId)
      .order('created_at', { ascending: false }).limit(1).maybeSingle()
    convId = conv?.id ?? null
  }

  const [{ data: lead }, { data: propuestas }, { data: activities }, msgsRes] = await Promise.all([
    admin.from('leads')
      .select('nombre, apellido, empresa, estado_pipeline, servicios_interesados, consulta_detallada, fecha_reunion, reunion_hora, reunion_asistencia')
      .eq('id', leadId).maybeSingle(),
    admin.from('propuestas')
      .select('descripcion, valor_usd, valor_ars, moneda, tipo_pago, estado, fecha_envio')
      .eq('lead_id', leadId).order('created_at', { ascending: false }).limit(4),
    admin.from('activities')
      .select('tipo, descripcion, created_at')
      .eq('lead_id', leadId).in('tipo', ['nota', 'reunion']).order('created_at', { ascending: false }).limit(8),
    convId
      ? admin.from('wa_messages').select('direction, body, created_at')
          .eq('conversation_id', convId).order('created_at', { ascending: false }).limit(14)
      : Promise.resolve({ data: [] as { direction: string; body: string | null; created_at: string }[] }),
  ])

  if (!lead) return null

  const todayAR = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10)
  const context = [
    `Hoy: ${todayAR}`,
    `Lead: ${[lead.nombre, lead.apellido].filter(Boolean).join(' ') || 'sin nombre'}${lead.empresa ? ` — ${lead.empresa}` : ''}`,
    `Etapa del pipeline: ${lead.estado_pipeline}`,
    lead.servicios_interesados?.length ? `Servicios de interés: ${lead.servicios_interesados.join(', ')}` : null,
    lead.consulta_detallada ? `Qué busca: ${plain(lead.consulta_detallada, 500)}` : null,
    lead.fecha_reunion ? `Última/próxima reunión: ${String(lead.fecha_reunion).slice(0, 10)}${lead.reunion_hora ? ` ${lead.reunion_hora}` : ''} (asistencia: ${ASISTENCIA_LABEL[lead.reunion_asistencia ?? ''] ?? 'sin registrar — no se sabe si la reunión se hizo'})` : 'Reunión: ninguna registrada',
    propuestas?.length
      ? `Propuestas:\n${propuestas.map(p => `- ${plain(p.descripcion ?? 'Propuesta', 120)}${includeMoney ? ` · ${money(p)}${p.tipo_pago ? ` (${p.tipo_pago})` : ''}` : ''} · estado ${p.estado}${p.fecha_envio ? ` · enviada ${String(p.fecha_envio).slice(0, 10)}` : ''}`).join('\n')}`
      : 'Propuestas: ninguna',
    activities?.length
      ? `Notas del equipo (más reciente primero):\n${activities.map(a => `- [${String(a.created_at).slice(0, 10)}] ${plain(a.descripcion ?? '', 300)}`).join('\n')}`
      : null,
  ].filter(Boolean).join('\n')

  const chat = (msgsRes.data ?? []).slice().reverse()
    .filter(m => m.body)
    .map(m => `[${String(m.created_at).slice(0, 10)}] ${m.direction === 'inbound' ? 'Lead' : 'Alora'}: ${clip(m.body!, 500)}`)
    .join('\n')

  const firstName = lead.nombre && !lead.nombre.startsWith('+') ? lead.nombre.split(' ')[0] : null
  return { context, chat, firstName }
}

/**
 * For leads that already had a meeting and/or a proposal. Reads the lead's real
 * history (proposals, notes, chat) and decides how Lidia answers — instead of a
 * fixed FAQ list. Returns null when the AI is unavailable so the caller can fall back.
 */
export async function generateLeadContextReply(
  admin: AdminClient,
  { leadId, conversationId, lang }: { leadId: string; conversationId: string; lang: 'es' | 'en' },
): Promise<LeadReply | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return null

  const loaded = await loadLeadContext(admin, leadId, conversationId)
  if (!loaded) return null

  const system =
    'Sos Lidia, la asistente de WhatsApp de Alora (agencia de desarrollo digital). Hablás con un lead que YA tuvo contacto con el equipo ' +
    '(reunión y/o propuesta). Tu objetivo es llevarlo a una llamada de 30 minutos con Walo para avanzar. Respondé al ÚLTIMO mensaje del lead.\n\n' +
    'REGLAS:\n' +
    '- Español rioplatense (vos), cálido y natural, 1 a 4 oraciones, máximo 1 emoji. Respondé primero lo que el lead dijo, usando el contexto real; no repitas lo que Alora ya dijo en el chat.\n' +
    '- NUNCA inventes precios, descuentos, plazos, funcionalidades ni compromisos. Hablá de la propuesta solo con lo que figura en el contexto. Si pide cambiar alcance, precio o forma de pago: eso lo ve Walo con él/ella en la llamada.\n' +
    '- Pide avanzar, muestra interés, o posterga/objeta por presupuesto o tiempos → action "reply_and_offer_slots": tu mensaje reconoce lo que dijo y propone la llamada; el sistema agrega los horarios después de tu texto (no escribas horarios ni "elegí un número").\n' +
    '- Dice una fecha concreta para retomar (ej. "en marzo") o solo agradece/confirma algo → "reply_only": aceptalo con empatía y decí que queda anotado. No prometas escribir vos un día exacto.\n' +
    '- Está molesto, reclama, pregunta algo que no sabés con certeza (precio exacto, técnico, legal) o pide hablar con una persona → "escalate": mensaje breve y humano (sin excusas inventadas) diciendo que se lo pasás a Walo para que le escriba personalmente.\n' +
    '- Dice claramente que no le interesa o que eligió a otro → "close": mensaje breve y amable, sin insistir ni ofrecer llamada.\n' +
    '- Si ya tiene una reunión futura registrada, no ofrezcas horarios nuevos salvo que pida cambiarla.\n' +
    '- "summary": una línea para el equipo (qué dijo el lead y qué decidiste).' +
    (lang === 'en' ? '\n- The lead writes in English: write "message" in English.' : '')

  try {
    const client = new Anthropic({ apiKey })
    const response = await client.messages.create({
      model: LEAD_AI_MODEL,
      max_tokens: 600,
      system,
      messages: [{ role: 'user', content: `CONTEXTO DEL LEAD\n${loaded.context}\n\nCONVERSACIÓN RECIENTE (la última línea es el mensaje a responder)\n${loaded.chat}` }],
      tools: [{
        name: 'responder',
        description: 'Define cómo responde Lidia al lead.',
        input_schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ACTIONS },
            message: { type: 'string', description: 'Texto de WhatsApp para el lead.' },
            summary: { type: 'string', description: 'Una línea para el equipo.' },
          },
          required: ['action', 'message', 'summary'],
        },
      }],
      tool_choice: { type: 'tool', name: 'responder' },
    })

    const toolUse = response.content.find(b => b.type === 'tool_use')
    if (!toolUse || toolUse.type !== 'tool_use') return null
    const input = toolUse.input as Partial<LeadReply>
    if (!input.action || !ACTIONS.includes(input.action)) return null
    const message = (input.message ?? '').trim()
    if (!message || message.length > 900) return null
    return { action: input.action, message, summary: (input.summary ?? '').trim().slice(0, 300) }
  } catch (err) {
    console.error('[AI] Lead context reply failed:', err)
    return null
  }
}
