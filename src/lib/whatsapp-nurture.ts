import { createAdminClient } from '@/lib/supabase/admin'
import { alertTeam, TEAM_ALERT_WHATSAPP } from '@/lib/team-alerts'
import { enqueueReactivation } from '@/lib/whatsapp-reactivation'

type AdminClient = ReturnType<typeof createAdminClient>

/** Stages of an inbound lead that has not met us yet. */
export const NURTURE_STAGES = ['lead_entrante', 'lead_contactado', 'sin_respuesta']

// Lidia still owns the chat and both generic reminders (30 min / 24 h) are spent → wait this long.
const SILENCE_DAYS_BOT = 3
// A person handled the chat last (Lidia paused) → give them longer before Lidia steps back in.
const SILENCE_DAYS_HUMAN = 7
// Older than this the lead isn't "cooling" anymore, it is a cold contact: not automatic.
const MAX_AGE_DAYS = 30
const MAX_ENQUEUE_PER_RUN = 3
const MAX_ATTEMPTS_PER_RUN = 12
const NURTURE_PRIORITY = 3 // behind reactivation of leads who already had a meeting/proposal
// After the 2nd nurture message with no answer for this long the lead moves to "Ghosting".
const GHOST_AFTER_DAYS = 7

const STALE_UNANSWERED_HOURS = 48
const STALE_UNANSWERED_MAX_DAYS = 60
const TRIVIAL_RE = /^(ok|okay|oki|dale|gracias|muchas gracias|mil gracias|listo|perfecto|genial|buen[ií]simo|excelente|👍|🙏|😊|jaja+|de nada)[\s.!¡]*$/i
const NOT_WORTH_ALERTING = ['testing', 'basura', 'no_cualificado', 'cliente_perdido']

const iso = (ms: number) => new Date(ms).toISOString()
const DAY = 86_400_000

/** Why a nurture message must not go out, or null. Checked again at send time. */
export async function nurtureSkipReason(admin: AdminClient, leadId: string): Promise<string | null> {
  const { data: lead } = await admin.from('leads').select('estado_pipeline').eq('id', leadId).maybeSingle()
  if (!lead || !NURTURE_STAGES.includes(lead.estado_pipeline ?? '')) {
    return `el lead ya no es un entrante en frío (etapa ${lead?.estado_pipeline ?? 'desconocida'})`
  }
  return null
}

export interface NurtureResult {
  enqueued: string[]
  ghosted: string[]
  unanswered: number
  candidates: number
}

/**
 * Daily. Three jobs for inbound leads that cool down:
 *  1. Queue a personalised "picking the thread back up" message from Lidia (goes out paced, 5/day, with
 *     calendar slots) for leads who engaged but went silent after the automatic reminders.
 *  2. Move to Ghosting the ones that never answered the second message.
 *  3. Tell the team about leads who wrote and were never answered for 48 h+ (the 10-minute alarm only
 *     looks 48 h back).
 */
export async function runInboundNurture(admin: AdminClient): Promise<NurtureResult> {
  const now = Date.now()
  const result: NurtureResult = { enqueued: [], ghosted: [], unanswered: 0, candidates: 0 }

  await enqueueCooling(admin, now, result)
  await ghostSilentLeads(admin, now, result)
  await reportStaleUnanswered(admin, now, result)

  return result
}

// ── 1. Queue messages for cooling leads ──────────────────────────────────────────────────────────
async function enqueueCooling(admin: AdminClient, now: number, result: NurtureResult) {
  const { data: convs, error } = await admin
    .from('whatsapp_conversations')
    .select('id, phone_number, lead_id, bot_active, followup_count, last_message_at')
    .eq('last_message_direction', 'outbound')
    .not('lead_id', 'is', null)
    .gte('last_message_at', iso(now - MAX_AGE_DAYS * DAY))
    .lte('last_message_at', iso(now - SILENCE_DAYS_BOT * DAY))
    .order('last_message_at', { ascending: false })
    .limit(200)
  if (error) throw new Error(`No se pudieron leer las conversaciones: ${error.message}`)

  const silent = (convs ?? []).filter(c => {
    if (TEAM_ALERT_WHATSAPP.includes(c.phone_number)) return false
    const days = (now - new Date(c.last_message_at).getTime()) / DAY
    return c.bot_active ? (c.followup_count ?? 0) >= 2 : days >= SILENCE_DAYS_HUMAN
  })
  if (!silent.length) return

  const leadIds = silent.map(c => c.lead_id as string)
  const [{ data: leads }, { data: inbound }] = await Promise.all([
    admin.from('leads').select('id, consulta_detallada')
      .in('id', leadIds).is('deleted_at', null).in('estado_pipeline', NURTURE_STAGES),
    admin.from('wa_messages').select('conversation_id')
      .in('conversation_id', silent.map(c => c.id)).eq('direction', 'inbound'),
  ])
  const leadById = new Map((leads ?? []).map(l => [l.id, l]))
  const inboundCount = new Map<string, number>()
  for (const m of inbound ?? []) inboundCount.set(m.conversation_id, (inboundCount.get(m.conversation_id) ?? 0) + 1)

  // Only people who showed real interest: answered more than once, or described their project.
  const candidates = silent.filter(c => {
    const lead = leadById.get(c.lead_id as string)
    if (!lead) return false
    return (inboundCount.get(c.id) ?? 0) >= 2 || (lead.consulta_detallada?.trim().length ?? 0) >= 30
  })
  result.candidates = candidates.length

  let attempts = 0
  for (const c of candidates) {
    if (result.enqueued.length >= MAX_ENQUEUE_PER_RUN || attempts >= MAX_ATTEMPTS_PER_RUN) break
    attempts++
    const [r] = await enqueueReactivation(admin, [c.lead_id as string], NURTURE_PRIORITY, 'nurture')
    if (r.status === 'queued') result.enqueued.push(r.nombre ?? c.phone_number)
  }
}

// ── 2. Ghosting after two unanswered messages ────────────────────────────────────────────────────
async function ghostSilentLeads(admin: AdminClient, now: number, result: NurtureResult) {
  const { data: rows } = await admin
    .from('wa_outreach_queue')
    .select('lead_id, sent_at, nombre')
    .eq('kind', 'nurture').eq('touch', 2).eq('status', 'sent')
    .lte('sent_at', iso(now - GHOST_AFTER_DAYS * DAY))
    .not('lead_id', 'is', null)
  if (!rows?.length) return

  for (const row of rows) {
    const leadId = row.lead_id as string
    const { data: lead } = await admin
      .from('leads').select('estado_pipeline, nombre, apellido, empresa').eq('id', leadId).is('deleted_at', null).maybeSingle()
    if (!lead || !NURTURE_STAGES.includes(lead.estado_pipeline ?? '')) continue

    const { data: conv } = await admin
      .from('whatsapp_conversations').select('id').eq('lead_id', leadId).order('created_at', { ascending: false }).limit(1).maybeSingle()
    if (conv) {
      const { count } = await admin.from('wa_messages').select('id', { count: 'exact', head: true })
        .eq('conversation_id', conv.id).eq('direction', 'inbound').gt('created_at', row.sent_at as string)
      if (count && count > 0) continue // answered: Lidia is already working the conversation
    }

    const stamp = iso(now)
    const { error } = await admin.from('leads')
      .update({ estado_pipeline: 'ghosting', stage_updated_at: stamp, updated_at: stamp }).eq('id', leadId)
    if (error) { console.error('[Nurture] no se pudo mover a ghosting:', error.message); continue }

    await admin.from('activities').insert({
      lead_id: leadId, user_id: null, tipo: 'cambio_estado',
      descripcion: 'Etapa cambiada a "ghosting": no respondió a los dos mensajes de seguimiento de Lidia.',
      metadata: { estado_anterior: lead.estado_pipeline, estado_nuevo: 'ghosting', source: 'nurture' },
    })
    try { await admin.from('stage_history').insert({ lead_id: leadId, etapa: 'ghosting', fecha_ingreso: stamp }) } catch { /* optional table */ }

    result.ghosted.push([lead.nombre, lead.apellido].filter(Boolean).join(' ') || (row.nombre as string) || leadId)
  }

  if (result.ghosted.length) {
    await alertTeam(admin, {
      title: `🥶 ${result.ghosted.length} ${result.ghosted.length === 1 ? 'lead pasó' : 'leads pasaron'} a Ghosting`,
      lines: [
        ...result.ghosted.map(n => `• ${n}`),
        'No respondieron a los dos mensajes de Lidia. Si escriben de nuevo, Lidia retoma la conversación.',
      ],
      path: '/pipeline',
    })
  }
}

// ── 3. Wrote and never got an answer (older than the 10-minute alarm's window) ────────────────────
async function reportStaleUnanswered(admin: AdminClient, now: number, result: NurtureResult) {
  const { data: convs } = await admin
    .from('whatsapp_conversations')
    .select('id, phone_number, lead_id, last_message_at, last_message_text, bot_active')
    .eq('last_message_direction', 'inbound')
    .is('unanswered_alerted_at', null)
    .lte('last_message_at', iso(now - STALE_UNANSWERED_HOURS * 3_600_000))
    .gte('last_message_at', iso(now - STALE_UNANSWERED_MAX_DAYS * DAY))
    .order('last_message_at', { ascending: false })
    .limit(50)

  const pending = (convs ?? []).filter(c =>
    !TEAM_ALERT_WHATSAPP.includes(c.phone_number) && !TRIVIAL_RE.test((c.last_message_text ?? '').trim()))
  if (!pending.length) return

  const leadIds = pending.map(c => c.lead_id).filter(Boolean) as string[]
  const { data: leads } = leadIds.length
    ? await admin.from('leads').select('id, nombre, apellido, empresa, estado_pipeline').in('id', leadIds)
    : { data: [] as { id: string; nombre: string | null; apellido: string | null; empresa: string | null; estado_pipeline: string | null }[] }
  const leadById = new Map((leads ?? []).map(l => [l.id, l]))

  const reportable = pending.filter(c => !c.lead_id || !NOT_WORTH_ALERTING.includes(leadById.get(c.lead_id)?.estado_pipeline ?? ''))
  if (!reportable.length) return

  const shown = reportable.slice(0, 15)
  const lines = shown.map(c => {
    const l = c.lead_id ? leadById.get(c.lead_id) : null
    const name = [l?.nombre, l?.apellido].filter(Boolean).join(' ') || `+${c.phone_number}`
    const days = Math.floor((now - new Date(c.last_message_at).getTime()) / DAY)
    const text = (c.last_message_text ?? '').replace(/\s+/g, ' ').slice(0, 90)
    return `• ${name}${l?.empresa ? ` (${l.empresa})` : ''} — hace ${days} d, Lidia ${c.bot_active ? 'activa' : 'pausada'}: «${text}»`
  })
  if (reportable.length > shown.length) lines.push(`…y ${reportable.length - shown.length} más en la bandeja de WhatsApp.`)

  await alertTeam(admin, {
    title: `📭 ${reportable.length} ${reportable.length === 1 ? 'lead escribió' : 'leads escribieron'} y nadie les respondió (más de 2 días)`,
    lines,
    path: '/inbox/whatsapp',
  })

  await admin.from('whatsapp_conversations')
    .update({ unanswered_alerted_at: iso(now) }).in('id', reportable.map(c => c.id))
  result.unanswered = reportable.length
}
