import { createAdminClient } from '@/lib/supabase/admin'
import { sendOutboundWhatsAppMessage } from '@/lib/whatsapp-outbound'
import { startBookingFlow } from '@/lib/whatsapp-bot'
import { getAvailableSlotsByDay } from '@/lib/google-calendar'
import { alertTeam } from '@/lib/team-alerts'
import { isHolidayAR } from '@/lib/holidays'
import { outreachBlock } from '@/lib/outreach-guard'

type AdminClient = ReturnType<typeof createAdminClient>

const MARKER_1 = '[noshow-followup-1]'
const MARKER_2 = '[noshow-followup-2]'

// Only recent no-shows are rescued automatically. Older ones go through the paced reactivation queue,
// so a stale backlog never turns into a burst of messages from the WhatsApp number.
const MAX_AGE_DAYS = 14
const MAX_PER_RUN  = 3
const STAGE_AFTER_NOSHOW = 'no_asistio_a_reunion__follow_up'

const MSG_1_FALLBACK = '¡Hola! 😊 Vimos que no pudiste conectarte a la llamada con Walo. ¿Querés reagendar? No hay problema — escribinos y buscamos otro horario que te quede bien.'
const MSG_2 = 'Hola de nuevo. Como no pudimos conectarnos y no recibimos respuesta, vamos a dar por finalizado el proceso por ahora. Si en algún momento querés retomar, escribinos tranquilo — acá vamos a estar 💛'

/**
 * Runs every 30 min. When a meeting is marked "no se presentó", Lidia writes within minutes with new
 * slots (answering a number books it). If the lead stays silent for 24 h she sends a last message, moves
 * the lead to "No asistió - Follow Up" and tells the team — it never closes the lead as lost on its own.
 */
export async function runNoshowFollowups(admin: AdminClient): Promise<{ sent: number; checked: number }> {
  // Never message leads in the middle of the night: 09:00–21:00 ART only.
  const arHour = new Date(Date.now() - 3 * 3_600_000).getUTCHours()
  if (arHour < 9 || arHour >= 21 || isHolidayAR()) return { sent: 0, checked: 0 }

  const since = new Date(Date.now() - MAX_AGE_DAYS * 86_400_000).toISOString()
  const { data: leads } = await admin
    .from('leads')
    .select('id, nombre, apellido, empresa')
    .eq('reunion_asistencia', 'no_se_presento')
    .is('deleted_at', null)
    .gte('fecha_reunion', since)
    .not('estado_pipeline', 'in', '("cliente_perdido","cliente_ganado","no_cualificado","testing","basura")')

  if (!leads?.length) return { sent: 0, checked: 0 }

  let sent = 0

  for (const lead of leads) {
    if (sent >= MAX_PER_RUN) break

    const { data: conv } = await admin
      .from('whatsapp_conversations')
      .select('id, phone_number, last_message_at, last_message_direction, bot_language')
      .eq('lead_id', lead.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (!conv) continue

    const { data: activities } = await admin
      .from('activities')
      .select('descripcion, created_at')
      .eq('lead_id', lead.id)
      .like('descripcion', '%[noshow-followup%')
      .order('created_at', { ascending: true })

    const step1 = activities?.find(a => a.descripcion.includes(MARKER_1))
    const step2 = activities?.find(a => a.descripcion.includes(MARKER_2))

    if (step2) continue

    const block = await outreachBlock(admin, lead.id)
    if (block) {
      // The step-2 marker closes the sequence, so a closed chat isn't re-read every 30 minutes.
      if ('reason' in block) {
        await admin.from('activities').insert({
          lead_id: lead.id, user_id: null, tipo: 'nota',
          descripcion: `${MARKER_2} Lidia no escribe por la no presentación: ${block.reason}.`,
        })
      }
      continue
    }

    const firstName = lead.nombre && !lead.nombre.startsWith('+') ? lead.nombre.split(' ')[0] : null

    if (!step1) {
      // The lead wrote in the last 48 h and nobody answered: a person should handle that, not an automatic nudge.
      const wroteRecently = conv.last_message_direction === 'inbound'
        && Date.now() - new Date(conv.last_message_at).getTime() < 48 * 3_600_000
      if (wroteRecently) continue

      // Claim first: the marker is stored before sending so a failure can't repeat the message.
      const { error: claimError } = await admin.from('activities').insert({
        lead_id: lead.id, user_id: null, tipo: 'nota',
        descripcion: `${MARKER_1} Lidia envió seguimiento automático por no presentación (mensaje 1/2).`,
      })
      if (claimError) { console.error('[Noshow] could not claim step 1:', claimError.message); continue }

      await admin.from('whatsapp_conversations')
        .update({ bot_active: true, followup_count: 2, bot_phase: 'faq', bot_next_question: null })
        .eq('id', conv.id)

      const lang = conv.bot_language === 'en' ? 'en' : 'es'
      const hasSlots = (await getAvailableSlotsByDay(2, 0)).length > 0
      let ok = false
      if (hasSlots) {
        await startBookingFlow(
          admin,
          { leadId: lead.id, conversationId: conv.id, phone: conv.phone_number },
          0,
          lang === 'en'
            ? `Hi${firstName ? ` ${firstName}` : ''}! 😊 We saw you couldn't make it to the call with Walo — no worries at all. Here are some times to reschedule:\n\n`
            : `¡Hola${firstName ? ` ${firstName}` : ''}! 😊 Vimos que no pudiste conectarte a la llamada con Walo, ¡no pasa nada! Te dejo horarios para reagendar:\n\n`,
          lang,
        )
        const { data: after } = await admin.from('whatsapp_conversations').select('bot_phase').eq('id', conv.id).single()
        ok = after?.bot_phase === 'booking'
      } else {
        ok = !!(await sendOutboundWhatsAppMessage(admin, {
          conversationId: conv.id, leadId: lead.id, phone: conv.phone_number, body: MSG_1_FALLBACK,
        }))
      }
      if (ok) sent++
    } else {
      // Step 1 already went out — did the lead answer since?
      const step1Time = new Date(step1.created_at).getTime()
      const responded = conv.last_message_direction === 'inbound' && new Date(conv.last_message_at).getTime() > step1Time
      if (responded) continue

      // Wait at least 24 hours before the final message
      if ((Date.now() - step1Time) / 3_600_000 < 24) continue

      const { error: claimError } = await admin.from('activities').insert({
        lead_id: lead.id, user_id: null, tipo: 'cambio_estado',
        descripcion: `${MARKER_2} Lidia envió el último aviso por no presentación sin respuesta. Movido a "No asistió - Follow Up".`,
      })
      if (claimError) { console.error('[Noshow] could not claim step 2:', claimError.message); continue }

      const ok = await sendOutboundWhatsAppMessage(admin, {
        conversationId: conv.id, leadId: lead.id, phone: conv.phone_number, body: MSG_2,
      })
      if (!ok) continue

      await admin.from('leads').update({ estado_pipeline: STAGE_AFTER_NOSHOW }).eq('id', lead.id)
      const who = [lead.nombre, lead.apellido].filter(Boolean).join(' ') || 'Un lead'
      await alertTeam(admin, {
        title: `🥶 ${who}${lead.empresa ? ` (${lead.empresa})` : ''} no respondió al reagendado`,
        lines: ['Ya le escribimos dos veces tras no presentarse. Quedó en "No asistió - Follow Up": decidí si lo retomás vos o lo cerrás.'],
        path: `/leads/${lead.id}`,
      })
      sent++
    }
  }

  return { sent, checked: leads.length }
}
