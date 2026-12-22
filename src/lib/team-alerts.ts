import { sendGmail } from '@/lib/google-gmail'
import { sendOutboundWhatsAppMessage } from '@/lib/whatsapp-outbound'
import { notifyAll } from '@/lib/push-notify'
import { createAdminClient } from '@/lib/supabase/admin'

type AdminClient = ReturnType<typeof createAdminClient>

export const TEAM_ALERT_EMAILS = ['walo@globalalora.com', 'somosglobalalora@gmail.com']
export const TEAM_ALERT_WHATSAPP = ['5493512112723'] // Walo
const CRM_URL = 'https://alora-crm.vercel.app'

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Returns false if it couldn't be sent, so the caller can retry later. */
export async function sendTeamWhatsApp(admin: AdminClient, phone: string, body: string): Promise<boolean> {
  const { data: existing } = await admin.from('whatsapp_conversations').select('id').eq('phone_number', phone).maybeSingle()
  let conversationId = (existing?.id ?? null) as string | null
  if (!conversationId) {
    const { data: newId } = await admin.rpc('upsert_wa_conversation', { p_phone: phone, p_lead_id: null, p_last_text: body.slice(0, 100) })
    conversationId = (newId ?? null) as string | null
  }
  if (!conversationId) return false
  // Internal chat: Lidia must never answer a team member's replies.
  await admin.from('whatsapp_conversations').update({ bot_active: false }).eq('id', conversationId)
  return !!(await sendOutboundWhatsAppMessage(admin, { conversationId, leadId: null, phone, body }))
}

/**
 * Pushes an alert to the team on every channel that actually reaches them:
 * WhatsApp + email (push too, but nobody has subscribed a device yet).
 * Never throws — an alert must not break the flow that raised it.
 */
export async function alertTeam(
  admin: AdminClient,
  { title, lines, path }: { title: string; lines: string[]; path?: string },
): Promise<void> {
  const link = path ? `${CRM_URL}${path}` : null

  notifyAll({ title, body: lines[0] ?? '', url: path }).catch(() => {})

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px">
      <h2 style="margin:0 0 12px">${esc(title)}</h2>
      ${lines.map(l => `<p style="margin:0 0 8px;font-size:15px">${esc(l)}</p>`).join('')}
      ${link ? `<p style="margin:12px 0 0"><a href="${link}">${link}</a></p>` : ''}
    </div>`
  for (const to of TEAM_ALERT_EMAILS) {
    try { await sendGmail({ from: 'info@globalalora.com', to, subject: title, html }) }
    catch (err) { console.error(`[TeamAlert] email to ${to} failed:`, err) }
  }

  const waBody = `*${title}*\n\n${lines.join('\n')}${link ? `\n\n${link}` : ''}`
  for (const phone of TEAM_ALERT_WHATSAPP) {
    try { await sendTeamWhatsApp(admin, phone, waBody) }
    catch (err) { console.error(`[TeamAlert] WhatsApp to ${phone} failed:`, err) }
  }
}
