/**
 * Morning list of people who are waiting on the team. Unlike the one-off alerts, an item comes back
 * every weekday until somebody deals with it: replies, leaves a note on the lead, or moves it.
 */
import { createAdminClient } from '@/lib/supabase/admin'
import { alertTeam, TEAM_ALERT_WHATSAPP } from '@/lib/team-alerts'
import { meetingMsOf } from '@/lib/meeting-reminders'

type AdminClient = ReturnType<typeof createAdminClient>

const HOUR = 3_600_000
const DAY  = 24 * HOUR
const NEW_LEAD_MIN_HOURS = 12
const NEW_LEAD_MAX_DAYS  = 45
const CHAT_MIN_HOURS     = 3
const CHAT_MAX_DAYS      = 21
const MAX_PER_SECTION    = 8

const IGNORED_STAGES = new Set(['testing', 'basura', 'no_cualificado'])
// Messages that close a conversation and don't need an answer.
const CLOSER_RE = /^(ok|okay|oki|dale|gracias|muchas gracias|mil gracias|listo|perfecto|genial|buen[ií]simo|excelente|👍|🙏|😊|jaja+|de nada)[\s.!¡]*$|muchos [eé]xitos[\s.!]*$/i

const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)
const fullName = (l: { nombre?: string | null; apellido?: string | null }) =>
  short([l.nombre, l.apellido].filter(Boolean).join(' ') || 'Sin nombre', 40)

function ago(iso: string): string {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / DAY)
  return days === 0 ? 'hoy' : days === 1 ? 'ayer' : `hace ${days} días`
}

/** A person already dealt with it: they logged something on the lead, or recorded a contact. */
async function handledSince(admin: AdminClient, leadId: string, sinceIso: string): Promise<boolean> {
  const { data, error } = await admin
    .from('activities').select('id')
    .eq('lead_id', leadId).gt('created_at', sinceIso)
    .or('user_id.not.is.null,tipo.in.(llamada,email,whatsapp)')
    .limit(1)
  if (error) throw new Error(`activities: ${error.message}`)
  return !!data?.length
}

async function weWroteByWhatsApp(admin: AdminClient, leadId: string, phone: string | null): Promise<boolean> {
  const digits = (phone ?? '').replace(/\D/g, '')
  const byPhone = digits.length >= 8
    ? (await admin.from('whatsapp_conversations').select('id').like('phone_number', `%${digits.slice(-8)}`)).data ?? []
    : []
  const filter = [`lead_id.eq.${leadId}`, ...byPhone.map(c => `conversation_id.eq.${c.id}`)].join(',')
  const { data } = await admin.from('wa_messages').select('id').eq('direction', 'outbound').or(filter).limit(1)
  return !!data?.length
}

/** Leads that didn't come in by WhatsApp (Lidia answers those) and nobody has contacted. */
async function uncontactedLeads(admin: AdminClient): Promise<string[]> {
  const { data, error } = await admin
    .from('leads')
    .select('id, nombre, apellido, empresa, telefono, email, created_at')
    .eq('estado_pipeline', 'lead_entrante')
    .not('fuente', 'in', '(whatsapp,calendario)')
    .is('deleted_at', null)
    .gt('created_at', new Date(Date.now() - NEW_LEAD_MAX_DAYS * DAY).toISOString())
    .lt('created_at', new Date(Date.now() - NEW_LEAD_MIN_HOURS * HOUR).toISOString())
    .order('created_at', { ascending: false })
  if (error) throw new Error(`leads: ${error.message}`)

  const lines: string[] = []
  for (const lead of data ?? []) {
    if (await handledSince(admin, lead.id, lead.created_at)) continue
    if (await weWroteByWhatsApp(admin, lead.id, lead.telefono)) continue
    const contact = [lead.email, lead.telefono].filter(Boolean).join(' / ')
    lines.push(`• ${fullName(lead)}${lead.empresa ? ` (${short(lead.empresa, 30)})` : ''} — ${ago(lead.created_at)}${contact ? ` — ${contact}` : ''}`)
  }
  return lines
}

/** Chats where the last message is theirs. */
async function unansweredChats(admin: AdminClient): Promise<string[]> {
  const { data, error } = await admin
    .from('whatsapp_conversations')
    .select('phone_number, lead_id, last_message_at, last_message_text')
    .eq('last_message_direction', 'inbound')
    .is('opted_out_at', null)
    .gt('last_message_at', new Date(Date.now() - CHAT_MAX_DAYS * DAY).toISOString())
    .lt('last_message_at', new Date(Date.now() - CHAT_MIN_HOURS * HOUR).toISOString())
    .order('last_message_at', { ascending: false })
  if (error) throw new Error(`whatsapp_conversations: ${error.message}`)

  const lines: string[] = []
  for (const chat of data ?? []) {
    const text = (chat.last_message_text ?? '').replace(/\s+/g, ' ').trim()
    if (TEAM_ALERT_WHATSAPP.includes(chat.phone_number) || CLOSER_RE.test(text)) continue

    let name = `+${chat.phone_number}`
    let stage = ''
    if (chat.lead_id) {
      const { data: lead } = await admin.from('leads').select('nombre, apellido, estado_pipeline, deleted_at').eq('id', chat.lead_id).maybeSingle()
      if (lead?.deleted_at || IGNORED_STAGES.has(lead?.estado_pipeline ?? '')) continue
      if (lead) { name = fullName(lead); stage = lead.estado_pipeline }
      if (await handledSince(admin, chat.lead_id, chat.last_message_at)) continue
    }
    lines.push(`• ${name}${stage === 'cliente_ganado' ? ' (cliente)' : ''} — ${ago(chat.last_message_at)}: «${short(text, 70)}»`)
  }
  return lines
}

/** Meetings already past that are still "reserved": no follow-up picks them up until someone marks them. */
async function meetingsWithoutOutcome(admin: AdminClient): Promise<string[]> {
  const { data, error } = await admin
    .from('leads')
    .select('nombre, apellido, telefono, fecha_reunion, reunion_hora')
    .eq('estado_pipeline', 'reunion_reservada')
    .is('reunion_asistencia', null)
    .is('deleted_at', null)
    .not('fecha_reunion', 'is', null)
    .order('fecha_reunion', { ascending: false })
  if (error) throw new Error(`leads: ${error.message}`)

  return (data ?? [])
    .filter(l => meetingMsOf(l.fecha_reunion, l.reunion_hora ?? '00:00') < Date.now() - 12 * HOUR)
    .map(l => {
      const [, month, day] = String(l.fecha_reunion).slice(0, 10).split('-')
      return `• ${fullName(l)} — ${day}/${month}`
    })
}

export async function runTeamDigest(admin: AdminClient, { dry = false } = {}): Promise<{ lines: string[]; sent: boolean }> {
  const sections: [string, string[]][] = [
    ['🌐 Leads nuevos que nadie contactó', await uncontactedLeads(admin)],
    ['💬 Escribieron y nadie contestó', await unansweredChats(admin)],
    ['📅 Reuniones sin marcar si se hicieron', await meetingsWithoutOutcome(admin)],
  ]

  const lines = sections
    .filter(([, items]) => items.length)
    .flatMap(([title, items]) => [
      `${title} (${items.length})`,
      ...items.slice(0, MAX_PER_SECTION),
      ...(items.length > MAX_PER_SECTION ? [`…y ${items.length - MAX_PER_SECTION} más`] : []),
      '',
    ])
  if (!lines.length || dry) return { lines, sent: false }

  await alertTeam(admin, {
    title: '📌 Pendientes de hoy',
    lines: [...lines, 'Salen de la lista cuando les respondés, dejás una nota en la ficha o cambiás la etapa. Las reuniones, al marcar la asistencia.'],
    path: '/pipeline',
  })
  return { lines, sent: true }
}
