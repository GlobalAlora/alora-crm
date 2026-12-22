import { sendGmail } from '@/lib/google-gmail'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendTeamWhatsApp, TEAM_ALERT_WHATSAPP } from '@/lib/team-alerts'

const ALERT_TO = 'somosglobalalora@gmail.com'

interface NewLeadAlertInput {
  id: string
  nombre: string
  email: string | null
  telefono: string | null
  empresa: string | null
  pais: string | null
  fuente: string | null
  mensaje: string | null
}

/** WhatsApp to Walo: an email alone gets buried and the lead goes cold. */
async function whatsAppNewLead(lead: NewLeadAlertInput): Promise<void> {
  // Calendar bookings already announce the meeting itself.
  if (lead.fuente === 'calendario' || lead.nombre.trim().toLowerCase() === 'prueba') return
  const message = lead.mensaje?.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  const body = [
    '🆕 *Nuevo lead de la web*',
    `${lead.nombre}${lead.empresa ? ` — ${lead.empresa}` : ''}`,
    '',
    lead.telefono ? `📱 ${lead.telefono}` : null,
    lead.email ? `✉️ ${lead.email}` : null,
    message ? `💬 ${message.length > 200 ? `${message.slice(0, 200)}…` : message}` : null,
    '',
    'Conviene contestarle hoy.',
    `Ficha: https://alora-crm.vercel.app/leads/${lead.id}`,
  ].filter(line => line !== null).join('\n')

  const admin = createAdminClient()
  for (const phone of TEAM_ALERT_WHATSAPP) {
    try { await sendTeamWhatsApp(admin, phone, body) }
    catch (err) { console.error('[leads] Failed to WhatsApp new lead alert:', err instanceof Error ? err.message : err) }
  }
}

/**
 * Notifies the team (WhatsApp + email) whenever a new lead is created from the web.
 * Best-effort: never throws, so a failure here can't block lead creation — just gets logged.
 */
export async function sendNewLeadAlert(lead: NewLeadAlertInput): Promise<void> {
  await whatsAppNewLead(lead).catch(err => console.error('[leads] new lead WhatsApp failed:', err))
  try {
    const crmUrl = `https://alora-crm.vercel.app/leads/${lead.id}`
    await sendGmail({
      from: 'info@globalalora.com',
      to: ALERT_TO,
      subject: `🆕 Nuevo lead: ${lead.nombre}${lead.empresa ? ` (${lead.empresa})` : ''}`,
      html: `
        <p>Entró un lead nuevo desde el sitio web.</p>
        <ul>
          <li><strong>Nombre:</strong> ${lead.nombre}</li>
          ${lead.empresa ? `<li><strong>Empresa:</strong> ${lead.empresa}</li>` : ''}
          ${lead.email ? `<li><strong>Email:</strong> ${lead.email}</li>` : ''}
          ${lead.telefono ? `<li><strong>Teléfono:</strong> ${lead.telefono}</li>` : ''}
          ${lead.pais ? `<li><strong>País:</strong> ${lead.pais}</li>` : ''}
          ${lead.fuente ? `<li><strong>Fuente:</strong> ${lead.fuente}</li>` : ''}
          ${lead.mensaje ? `<li><strong>Mensaje:</strong> ${lead.mensaje}</li>` : ''}
        </ul>
        <p><a href="${crmUrl}">Ver en el CRM →</a></p>
      `,
    })
  } catch (err) {
    console.error('[leads] Failed to send new lead alert email:', err instanceof Error ? err.message : err)
  }
}
