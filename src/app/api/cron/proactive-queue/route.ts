import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendOutboundWhatsAppMessage } from '@/lib/whatsapp-outbound'

// GET /api/cron/proactive-queue
// Triggered 5×/day by Vercel Cron (every 45 min from 09:00 to 12:00 ART).
// Sends the next pending message from wa_outreach_queue.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (secret) {
    if (req.headers.get('authorization') !== `Bearer ${secret}`) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
    }
  }

  const admin = createAdminClient()

  // Pick the highest-priority pending message (priority ASC, then oldest first)
  const { data: item } = await admin
    .from('wa_outreach_queue')
    .select('id, phone, message, lead_id, nombre')
    .eq('status', 'pending')
    .order('priority', { ascending: true })
    .order('created_at',  { ascending: true })
    .limit(1)
    .maybeSingle()

  if (!item) {
    return NextResponse.json({ status: 'ok', message: 'Cola vacía' })
  }

  // Resolve or create conversation
  const { data: existingConv } = await admin
    .from('whatsapp_conversations')
    .select('id')
    .eq('phone_number', item.phone)
    .maybeSingle()

  let conversationId = existingConv?.id as string | null

  if (!conversationId) {
    const { data: newId } = await admin.rpc('upsert_wa_conversation', {
      p_phone:     item.phone,
      p_lead_id:   item.lead_id ?? null,
      p_last_text: item.message.slice(0, 100),
    })
    conversationId = newId as string | null
  }

  if (!conversationId) {
    await admin.from('wa_outreach_queue').update({ status: 'failed', error_msg: 'No se pudo crear conversación' }).eq('id', item.id)
    return NextResponse.json({ error: 'Sin conversación' }, { status: 500 })
  }

  const sent = await sendOutboundWhatsAppMessage(admin, {
    conversationId,
    leadId:  item.lead_id ?? null,
    phone:   item.phone,
    body:    item.message,
    agentId: null, // mensaje de Lidia (bot)
  })

  if (!sent) {
    await admin.from('wa_outreach_queue').update({ status: 'failed', error_msg: 'sendOutboundWhatsAppMessage devolvió null' }).eq('id', item.id)
    return NextResponse.json({ error: 'Error al enviar' }, { status: 502 })
  }

  await admin.from('wa_outreach_queue').update({ status: 'sent', sent_at: new Date().toISOString() }).eq('id', item.id)

  // followup_count=2 saca la conversación del cron de recordatorios genéricos ("quedamos en contacto..."); Lidia igual responde si contestan
  await admin
    .from('whatsapp_conversations')
    .update({ bot_active: true, followup_count: 2 })
    .eq('id', conversationId)

  console.log(`[ProactiveQueue] ✅ ${item.nombre ?? item.phone}`)
  return NextResponse.json({ status: 'ok', sent_to: item.nombre, phone: item.phone, message_id: sent.id })
}
