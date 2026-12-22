import { sendGmail } from '@/lib/google-gmail'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendOutboundWhatsAppMessage } from '@/lib/whatsapp-outbound'
import { notifyAll } from '@/lib/push-notify'
import { TEAM_ALERT_EMAILS, TEAM_ALERT_WHATSAPP, alertTeam, sendTeamWhatsApp } from '@/lib/team-alerts'

type AdminClient = ReturnType<typeof createAdminClient>

const BRAND    = '#1B4040'
const BRAND_BG = '#EEF4F4'
const BRAND_LT = '#E0EEEE'
const WA_NUMBER = process.env.WHATSAPP_PHONE_NUMBER ?? '5491140473276'

const DAYS   = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado']
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']

function formatDateAR(date: Date): string {
  const ar = new Date(date.getTime() - 3 * 3_600_000)
  return `${DAYS[ar.getUTCDay()]} ${ar.getUTCDate()} de ${MONTHS[ar.getUTCMonth()]} a las ${ar.getUTCHours().toString().padStart(2, '0')}:${ar.getUTCMinutes().toString().padStart(2, '0')} hs`
}

type ReminderKind = '24h' | '2h' | 'team_booked' | 'team24h' | 'team2h' | 'team30' | 'team_start' | 'asistencia'

/** Meetings of these leads are not announced nor reminded. */
const NO_REMINDER_STAGES = '(cliente_perdido,no_cualificado,testing,basura)'

/**
 * leads.fecha_reunion is a timestamptz (JSON "2026-12-18T00:00:00+00:00") and reunion_hora a time
 * ("08:30:00"): take only the calendar day and HH:MM and read them as Argentina time.
 */
export function meetingMsOf(fecha: string, hora: string): number {
  return new Date(`${String(fecha).slice(0, 10)}T${String(hora).slice(0, 5)}:00-03:00`).getTime()
}

/**
 * Claims a reminder BEFORE sending it: the marker is stored as a regular note (activity_type has no
 * "recordatorio" value) and, if it can't be stored, nothing is sent — so a failure never turns
 * into the same message every 15 minutes. Returns true only for the single caller that got it.
 */
async function claimReminder(admin: AdminClient, leadId: string, tipo: ReminderKind, meetingMs: number): Promise<boolean> {
  const reunion = new Date(meetingMs).toISOString()
  const { data: existing } = await admin
    .from('activities')
    .select('id')
    .eq('lead_id', leadId)
    .eq('tipo', 'nota')
    .eq('metadata->>recordatorio_tipo', tipo)
    .eq('metadata->>reunion', reunion)
    .limit(1)
  if (existing && existing.length > 0) return false

  const { error } = await admin.from('activities').insert({
    lead_id:     leadId,
    user_id:     null,
    tipo:        'nota',
    descripcion: `[recordatorio ${tipo}] Aviso automático de reunión enviado.`,
    metadata:    { recordatorio_tipo: tipo, reunion },
  })
  if (error) {
    console.error(`[Reminders] could not claim ${tipo} for lead=${leadId}:`, error.message)
    return false
  }
  return true
}

interface ReminderLead {
  id: string
  nombre: string | null
  apellido: string | null
  email: string | null
  reunion_link: string | null
  calendar_event_url: string | null
}

async function getWhatsAppConversation(admin: AdminClient, leadId: string): Promise<{ id: string; phone_number: string } | null> {
  const { data } = await admin
    .from('whatsapp_conversations')
    .select('id, phone_number')
    .eq('lead_id', leadId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (data) return data

  const { data: lead } = await admin.from('leads').select('telefono').eq('id', leadId).maybeSingle()
  const digits = (lead?.telefono ?? '').replace(/\D/g, '')
  if (digits.length < 8) return null
  const { data: byPhone } = await admin
    .from('whatsapp_conversations').select('id, phone_number')
    .like('phone_number', `%${digits.slice(-8)}`).order('last_message_at', { ascending: false }).limit(1).maybeSingle()
  if (byPhone) return byPhone
  if (digits.length < 12) return null // without country code we could write to a stranger
  const { data: id } = await admin.rpc('upsert_wa_conversation', { p_phone: digits, p_lead_id: leadId, p_last_text: 'Recordatorio de reunión' })
  return id ? { id: id as string, phone_number: digits } : null
}

/** WhatsApp to the team about a meeting. Marked before sending; unmarked if it fails, to retry. */
async function tellTeam(admin: AdminClient, leadId: string, kind: ReminderKind, meetingMs: number, body: string): Promise<void> {
  if (!(await claimReminder(admin, leadId, kind, meetingMs))) return
  let ok = false
  for (const phone of TEAM_ALERT_WHATSAPP) {
    try { ok = (await sendTeamWhatsApp(admin, phone, body)) || ok }
    catch (err) { console.error(`[Reminders] ${kind} to ${phone} failed:`, err) }
  }
  if (!ok) {
    await admin.from('activities').delete().eq('lead_id', leadId)
      .eq('metadata->>recordatorio_tipo', kind).eq('metadata->>reunion', new Date(meetingMs).toISOString())
  }
}

interface TeamMeeting {
  id: string
  nombre: string | null
  apellido: string | null
  empresa: string | null
  telefono: string | null
  email: string | null
  consulta_detallada: string | null
  reunion_link: string | null
  calendar_event_url: string | null
}

const TEAM_MEETING_COLUMNS = 'id, nombre, apellido, empresa, telefono, email, consulta_detallada, reunion_link, calendar_event_url'

const TEAM_HEADLINE = {
  team_booked: '📅 *Nueva reunión agendada*',
  team24h:     '🗓️ *Mañana tenés reunión*',
  team2h:      '⏰ *Reunión en 2 horas*',
}

function teamMeetingText(kind: keyof typeof TEAM_HEADLINE, lead: TeamMeeting, meetingMs: number): string {
  const name = [lead.nombre, lead.apellido].filter(Boolean).join(' ') || 'Lead'
  const link = lead.reunion_link ?? lead.calendar_event_url
  const about = lead.consulta_detallada?.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  return [
    TEAM_HEADLINE[kind],
    `${name}${lead.empresa ? ` — ${lead.empresa}` : ''}`,
    formatDateAR(new Date(meetingMs)),
    '',
    lead.telefono ? `📱 +${lead.telefono.replace(/\D/g, '')}` : null,
    lead.email ? `✉️ ${lead.email}` : null,
    about ? `💬 ${about.length > 160 ? about.slice(0, 160) + '…' : about}` : null,
    link ? `🔗 ${link}` : null,
    `Ficha: https://alora-crm.vercel.app/leads/${lead.id}`,
  ].filter(line => line !== null).join('\n')
}

/** Tells Walo about a meeting right when it is booked. The reminders cron catches every other way of booking. */
export async function announceMeeting(admin: AdminClient, leadId: string): Promise<void> {
  const { data: lead } = await admin.from('leads').select(`${TEAM_MEETING_COLUMNS}, fecha_reunion, reunion_hora`).eq('id', leadId).maybeSingle()
  if (!lead?.fecha_reunion || !lead.reunion_hora) return
  const meetingMs = meetingMsOf(lead.fecha_reunion, lead.reunion_hora)
  if (!(meetingMs > Date.now())) return
  await tellTeam(admin, leadId, 'team_booked', meetingMs, teamMeetingText('team_booked', lead, meetingMs))
}

async function sendWhatsApp(admin: AdminClient, lead: ReminderLead, body: string): Promise<boolean> {
  const conv = await getWhatsAppConversation(admin, lead.id)
  if (!conv) return false
  const result = await sendOutboundWhatsAppMessage(admin, {
    conversationId: conv.id,
    leadId:         lead.id,
    phone:          conv.phone_number,
    body,
  })
  return !!result
}

async function send24hReminder(admin: AdminClient, lead: ReminderLead, meetingDate: Date): Promise<void> {
  const name      = [lead.nombre, lead.apellido].filter(Boolean).join(' ') || 'ahí'
  const fullLabel = formatDateAR(meetingDate)
  const meetLink  = lead.reunion_link ?? lead.calendar_event_url ?? null

  const waBody = `⏰ ¡Hola ${lead.nombre ?? ''}! Te recordamos que mañana tenés tu llamada de relevamiento con el equipo de Alora.\n\n📅 ${fullLabel}${meetLink ? `\n\n🔗 Link de la videollamada:\n${meetLink}` : ''}\n\nSi necesitás cambiar el horario, avisanos y lo coordinamos 🙂`
  await sendWhatsApp(admin, lead, waBody)

  if (lead.email) {
    const waLink = `https://wa.me/${WA_NUMBER}?text=${encodeURIComponent(`Hola, necesito reprogramar mi reunión de mañana (${fullLabel})`)}`
    await sendGmail({
      from:    'info@globalalora.com',
      to:      lead.email,
      toName:  name,
      subject: `Recordatorio: tu reunión con Alora es mañana — ${fullLabel}`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:${BRAND_BG};padding:32px;border-radius:12px">
          <div style="background:${BRAND};border-radius:8px;padding:24px;text-align:center;margin-bottom:24px">
            <img src="https://globalalora.com/logo-web.png" alt="Alora" style="height:40px;margin-bottom:12px;filter:brightness(0) invert(1)" onerror="this.style.display='none'">
            <h1 style="color:#fff;margin:0;font-size:20px">⏰ Recordatorio de reunión</h1>
          </div>
          <div style="background:#fff;border-radius:8px;padding:24px;border:1px solid #d1e0e0">
            <p style="margin:0 0 16px;font-size:15px;color:#374151">Hola <strong>${name}</strong>,</p>
            <p style="margin:0 0 20px;font-size:15px;color:#374151">Te recordamos que mañana tenés una llamada de relevamiento con el equipo de <strong>Alora</strong>:</p>
            <div style="background:${BRAND_LT};border-left:4px solid ${BRAND};padding:16px;border-radius:0 8px 8px 0;margin-bottom:20px">
              <p style="margin:0;font-size:18px;font-weight:700;color:${BRAND}">📅 ${fullLabel}</p>
            </div>
            ${meetLink ? `<div style="text-align:center;margin-bottom:20px">
              <a href="${meetLink}" style="display:inline-block;background:${BRAND};color:#fff;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px">🔗 Unirse a la videollamada</a>
            </div>` : ''}
            <p style="margin:0;font-size:13px;color:#6b7280;text-align:center">
              Si necesitás cambiar el horario,
              <a href="${waLink}" style="color:${BRAND}">escribinos por WhatsApp</a>
              o respondé este email.
            </p>
          </div>
          <p style="text-align:center;color:#9ca3af;font-size:12px;margin-top:16px">Alora · globalalora.com</p>
        </div>
      `,
    })
  }

}

async function send2hReminder(admin: AdminClient, lead: ReminderLead, meetingDate: Date): Promise<void> {
  const name      = [lead.nombre, lead.apellido].filter(Boolean).join(' ') || 'ahí'
  const fullLabel = formatDateAR(meetingDate)
  const meetLink  = lead.reunion_link ?? lead.calendar_event_url ?? null

  const waBody = `🚀 ¡Hola ${lead.nombre ?? ''}! Tu reunión con Alora es en 2 horas ⏰\n\n📅 ${fullLabel}${meetLink ? `\n\n🔗 Link de la videollamada:\n${meetLink}` : ''}\n\n¿Podés confirmar que vas a estar? Respondé con *"Confirmo"* o avisanos si necesitás reprogramar 🙏`
  await sendWhatsApp(admin, lead, waBody)

  if (lead.email) {
    const waConfirm = `https://wa.me/${WA_NUMBER}?text=${encodeURIComponent(`Confirmo mi asistencia a la reunión de hoy (${fullLabel}) ✅`)}`
    const waCancel  = `https://wa.me/${WA_NUMBER}?text=${encodeURIComponent(`Necesito cancelar o reprogramar la reunión de hoy (${fullLabel})`)}`
    await sendGmail({
      from:    'info@globalalora.com',
      to:      lead.email,
      toName:  name,
      subject: `¡En 2 horas! Tu reunión con Alora — ${fullLabel}`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:${BRAND_BG};padding:32px;border-radius:12px">
          <div style="background:${BRAND};border-radius:8px;padding:24px;text-align:center;margin-bottom:24px">
            <img src="https://globalalora.com/logo-web.png" alt="Alora" style="height:40px;margin-bottom:12px;filter:brightness(0) invert(1)" onerror="this.style.display='none'">
            <h1 style="color:#fff;margin:0;font-size:20px">🚀 ¡Tu reunión es en 2 horas!</h1>
          </div>
          <div style="background:#fff;border-radius:8px;padding:24px;border:1px solid #d1e0e0">
            <p style="margin:0 0 16px;font-size:15px;color:#374151">Hola <strong>${name}</strong>,</p>
            <p style="margin:0 0 20px;font-size:15px;color:#374151">¡Tu llamada de relevamiento con Alora es en menos de 2 horas!</p>
            <div style="background:${BRAND_LT};border-left:4px solid ${BRAND};padding:16px;border-radius:0 8px 8px 0;margin-bottom:24px">
              <p style="margin:0;font-size:18px;font-weight:700;color:${BRAND}">📅 ${fullLabel}</p>
            </div>
            ${meetLink ? `<div style="text-align:center;margin-bottom:24px">
              <a href="${meetLink}" style="display:inline-block;background:${BRAND};color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:700;font-size:15px">🔗 Unirse a la videollamada</a>
            </div>` : ''}
            <div style="border-top:1px solid #e5e7eb;padding-top:20px">
              <p style="margin:0 0 14px;font-size:14px;color:#374151;font-weight:600;text-align:center">¿Podés confirmar tu asistencia?</p>
              <div style="text-align:center">
                <a href="${waConfirm}" style="display:inline-block;background:#22c55e;color:#fff;padding:10px 22px;border-radius:8px;text-decoration:none;font-weight:600;font-size:13px;margin-right:8px">✅ Confirmar</a>
                <a href="${waCancel}" style="display:inline-block;background:#f3f4f6;color:#374151;padding:10px 22px;border-radius:8px;text-decoration:none;font-weight:600;font-size:13px">❌ Cancelar / Reprogramar</a>
              </div>
            </div>
          </div>
          <p style="text-align:center;color:#9ca3af;font-size:12px;margin-top:16px">Alora · globalalora.com</p>
        </div>
      `,
    })
  }

}

// The lead reminders don't help if nobody on the team shows up: this one goes to the team itself.
async function sendTeamAlert(admin: AdminClient, lead: ReminderLead, meetingDate: Date, kind: 'team30' | 'team_start'): Promise<void> {
  const name      = [lead.nombre, lead.apellido].filter(Boolean).join(' ') || 'un lead'
  const fullLabel = formatDateAR(meetingDate)
  const meetLink  = lead.reunion_link ?? lead.calendar_event_url ?? null
  const starting  = kind === 'team_start'
  const title     = starting ? `🔴 Reunión AHORA con ${name}` : `⏰ Reunión en 30 min con ${name}`

  notifyAll({ title, body: fullLabel, url: `/leads/${lead.id}` }).catch(() => {})

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px">
      <h2 style="margin:0 0 12px">${title}</h2>
      <p style="font-size:16px;margin:0 0 12px">📅 ${fullLabel}</p>
      ${starting ? '<p style="margin:0 0 12px"><strong>La reunión está empezando. Si todavía no estás conectado, entrá ahora: el lead ya puede estar esperando.</strong></p>' : ''}
      ${meetLink ? `<p style="margin:0 0 12px"><a href="${meetLink}" style="background:${BRAND};color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700">🔗 Unirse a la videollamada</a></p>` : ''}
      <p style="color:#6b7280;font-size:13px;margin:0">Ficha del lead: https://alora-crm.vercel.app/leads/${lead.id}</p>
    </div>`

  for (const to of TEAM_ALERT_EMAILS) {
    try { await sendGmail({ from: 'info@globalalora.com', to, subject: title, html }) }
    catch (err) { console.error(`[Reminders] team alert email to ${to} failed:`, err) }
  }

  const waBody = starting
    ? `🔴 *Reunión AHORA con ${name}* (${fullLabel}). Si todavía no estás conectado, entrá ya: el lead puede estar esperando.${meetLink ? `\n\n🔗 ${meetLink}` : ''}`
    : `⏰ *Reunión en 30 min con ${name}* (${fullLabel})${meetLink ? `\n\n🔗 ${meetLink}` : ''}`
  for (const phone of TEAM_ALERT_WHATSAPP) {
    try { await sendTeamWhatsApp(admin, phone, waBody) }
    catch (err) { console.error(`[Reminders] team alert WhatsApp to ${phone} failed:`, err) }
  }
}

// Meeting ended (35 min after start) and nobody recorded whether it happened. Reaches the team on
// WhatsApp + email; only meetings from the last 24 h, so old backlog doesn't flood the team.
async function alertMissingAsistencia(admin: AdminClient): Promise<number> {
  // Leads whose meeting already passed and asistencia was never set
  const { data: leads } = await admin
    .from('leads')
    .select('id, nombre, apellido, fecha_reunion, reunion_hora')
    .eq('estado_pipeline', 'reunion_reservada')
    .is('reunion_asistencia', null)
    .is('deleted_at', null)
    .not('fecha_reunion', 'is', null)
    .not('reunion_hora', 'is', null)

  if (!leads?.length) return 0

  let alerted = 0
  for (const lead of leads) {
    const meetingMs = meetingMsOf(lead.fecha_reunion, lead.reunion_hora)
    if (Number.isNaN(meetingMs)) continue
    const sinceStart = Date.now() - meetingMs
    if (sinceStart < 35 * 60_000 || sinceStart > 24 * 3_600_000) continue

    if (!(await claimReminder(admin, lead.id, 'asistencia', meetingMs))) continue

    const name = [lead.nombre, lead.apellido].filter(Boolean).join(' ') || 'un lead'
    await alertTeam(admin, {
      title: `📋 ¿Se hizo la reunión con ${name}?`,
      lines: [
        `La reunión de las ${String(lead.reunion_hora).slice(0, 5)} hs ya pasó y no hay asistencia registrada.`,
        'Marcá "se presentó" o "no se presentó" en la ficha: con "no se presentó" Lidia le escribe sola para reagendar.',
      ],
      path: `/leads/${lead.id}`,
    })

    alerted++
  }
  return alerted
}

export async function runMeetingReminders(admin: AdminClient): Promise<{ sent24h: number; sent2h: number; skipped: number; alerted: number }> {
  const now = Date.now()

  const { data: leads } = await admin
    .from('leads')
    .select(`${TEAM_MEETING_COLUMNS}, fecha_reunion, reunion_hora, reunion_asistencia`)
    .not('estado_pipeline', 'in', NO_REMINDER_STAGES)
    .is('deleted_at', null)
    .not('fecha_reunion', 'is', null)
    .not('reunion_hora', 'is', null)

  if (!leads) return { sent24h: 0, sent2h: 0, skipped: 0, alerted: 0 }

  let sent24h = 0
  let sent2h  = 0
  let skipped = 0

  for (const lead of leads) {
    const meetingMs  = meetingMsOf(lead.fecha_reunion, lead.reunion_hora)
    if (Number.isNaN(meetingMs)) { skipped++; continue }
    const hoursUntil = (meetingMs - now) / 3_600_000

    const meetingDate = new Date(meetingMs)

    if (hoursUntil > -0.25 && hoursUntil <= 0.5) {
      const kind = hoursUntil > 0.1 ? 'team30' : 'team_start'
      if (await claimReminder(admin, lead.id, kind, meetingMs)) {
        try { await sendTeamAlert(admin, lead as ReminderLead, meetingDate, kind) }
        catch (err) { console.error(`[Reminders] team alert failed lead=${lead.id}:`, err) }
      }
    }

    if (hoursUntil < 0 || lead.reunion_asistencia?.startsWith('cancelada')) { skipped++; continue }

    await tellTeam(admin, lead.id, 'team_booked', meetingMs, teamMeetingText('team_booked', lead, meetingMs))
    if (hoursUntil >= 23 && hoursUntil <= 25) await tellTeam(admin, lead.id, 'team24h', meetingMs, teamMeetingText('team24h', lead, meetingMs))
    if (hoursUntil >= 1.5 && hoursUntil <= 2.5) await tellTeam(admin, lead.id, 'team2h', meetingMs, teamMeetingText('team2h', lead, meetingMs))

    if (hoursUntil >= 23 && hoursUntil <= 25) {
      if (!(await claimReminder(admin, lead.id, '24h', meetingMs))) { skipped++; continue }
      try { await send24hReminder(admin, lead as ReminderLead, meetingDate); sent24h++ }
      catch (err) { console.error(`[Reminders] 24h failed lead=${lead.id}:`, err) }
    }

    if (hoursUntil >= 0.25 && hoursUntil <= 2.5) {
      if (!(await claimReminder(admin, lead.id, '2h', meetingMs))) { skipped++; continue }
      try { await send2hReminder(admin, lead as ReminderLead, meetingDate); sent2h++ }
      catch (err) { console.error(`[Reminders] 2h failed lead=${lead.id}:`, err) }
    }
  }

  const alerted = await alertMissingAsistencia(admin)

  return { sent24h, sent2h, skipped, alerted }
}
