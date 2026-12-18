import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { normalizePhone } from '@/lib/whatsapp'
import { startBookingFlow } from '@/lib/whatsapp-bot'

// POST /api/whatsapp/offer-slots  { phone, intro? }
// Makes Lidia send the calendar slots to a lead and leaves the conversation in the booking
// phase, so the lead's reply ("1", "2"…) books the meeting with Walo on its own.
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { phone, intro } = await req.json() as { phone?: string; intro?: string }
  if (!phone?.trim()) return NextResponse.json({ error: 'phone es requerido' }, { status: 400 })

  const admin = createAdminClient()
  const { data: conv } = await admin
    .from('whatsapp_conversations')
    .select('id, lead_id, bot_language')
    .eq('phone_number', normalizePhone(phone))
    .maybeSingle()

  if (!conv?.lead_id) {
    return NextResponse.json({ error: 'No hay conversación con lead para ese teléfono' }, { status: 404 })
  }

  // Lidia has to be active to handle the slot reply; followup_count=2 keeps the generic reminder cron away.
  await admin
    .from('whatsapp_conversations')
    .update({ bot_active: true, followup_count: 2, bot_phase: 'faq', bot_next_question: null })
    .eq('id', conv.id)

  await startBookingFlow(
    admin,
    { leadId: conv.lead_id, conversationId: conv.id, phone: normalizePhone(phone) },
    0,
    intro ? `${intro.trim()}\n\n` : 'Retomando lo que charlamos, te paso los horarios disponibles para dejar agendada la llamada de 30 minutos con Walo 😊\n\n',
    conv.bot_language === 'en' ? 'en' : 'es',
  )

  const { data: after } = await admin
    .from('whatsapp_conversations')
    .select('bot_phase, bot_active')
    .eq('id', conv.id)
    .single()

  if (after?.bot_phase !== 'booking') {
    return NextResponse.json({ error: 'No se pudo ofrecer horarios (sin disponibilidad o falló el envío)' }, { status: 502 })
  }
  return NextResponse.json({ success: true })
}
