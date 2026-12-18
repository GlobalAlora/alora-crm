import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { alertTeam, TEAM_ALERT_WHATSAPP } from '@/lib/team-alerts'

const WAIT_MINUTES   = 10
const LOOKBACK_HOURS = 48
const TRIVIAL_RE = /^(ok|okay|oki|dale|gracias|muchas gracias|mil gracias|listo|perfecto|genial|buen[ií]simo|excelente|👍|🙏|😊|jaja+|de nada)[\s.!¡]*$/i

// ── GET /api/cron/unanswered-inbound ───────────────────────────────────────────
// Every 10 min (vercel.json). Tells the team about leads who wrote on WhatsApp and
// got no reply for WAIT_MINUTES — whether Lidia failed, is paused, or a human forgot.
// One digest per run; each unanswered message is reported once.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  // Business hours only (08:00–22:00 ART): overnight messages are reported at 08:00.
  const arHour = new Date(Date.now() - 3 * 3_600_000).getUTCHours()
  if (arHour < 8 || arHour >= 22) return NextResponse.json({ status: 'ok', skipped: 'fuera de horario' })

  const admin = createAdminClient()
  const now = Date.now()

  const { data: convs } = await admin
    .from('whatsapp_conversations')
    .select('id, phone_number, lead_id, last_message_at, last_message_text, bot_active, unanswered_alerted_at')
    .eq('last_message_direction', 'inbound')
    .lt('last_message_at', new Date(now - WAIT_MINUTES * 60_000).toISOString())
    .gt('last_message_at', new Date(now - LOOKBACK_HOURS * 3_600_000).toISOString())

  const pending = (convs ?? []).filter(c =>
    !TEAM_ALERT_WHATSAPP.includes(c.phone_number) &&
    (!c.unanswered_alerted_at || new Date(c.unanswered_alerted_at) < new Date(c.last_message_at)) &&
    !TRIVIAL_RE.test((c.last_message_text ?? '').trim()),
  )
  if (!pending.length) return NextResponse.json({ status: 'ok', alerted: 0 })

  const leadIds = pending.map(c => c.lead_id).filter(Boolean) as string[]
  const { data: leads } = leadIds.length
    ? await admin.from('leads').select('id, nombre, apellido, empresa, estado_pipeline').in('id', leadIds)
    : { data: [] as { id: string; nombre: string | null; apellido: string | null; empresa: string | null; estado_pipeline: string | null }[] }
  const leadById = new Map((leads ?? []).map(l => [l.id, l]))

  const reportable = pending.filter(c => !c.lead_id || leadById.get(c.lead_id)?.estado_pipeline !== 'testing')
  if (!reportable.length) return NextResponse.json({ status: 'ok', alerted: 0 })

  const lines = reportable.map(c => {
    const l = c.lead_id ? leadById.get(c.lead_id) : null
    const name = [l?.nombre, l?.apellido].filter(Boolean).join(' ') || `+${c.phone_number}`
    const who = l?.empresa ? `${name} (${l.empresa})` : name
    const mins = Math.round((now - new Date(c.last_message_at).getTime()) / 60_000)
    const ago = mins < 90 ? `${mins} min` : `${Math.round(mins / 60)} h`
    const text = (c.last_message_text ?? '').replace(/\s+/g, ' ').slice(0, 100)
    return `• ${who} — hace ${ago}, Lidia ${c.bot_active ? 'activa' : 'pausada'}: «${text}»`
  })

  await alertTeam(admin, {
    title: `⚠️ ${reportable.length} ${reportable.length === 1 ? 'lead sin respuesta' : 'leads sin respuesta'} en WhatsApp`,
    lines,
    path: '/inbox/whatsapp',
  })

  await admin
    .from('whatsapp_conversations')
    .update({ unanswered_alerted_at: new Date().toISOString() })
    .in('id', reportable.map(c => c.id))

  return NextResponse.json({ status: 'ok', alerted: reportable.length })
}
