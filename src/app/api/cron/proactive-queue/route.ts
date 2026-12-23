import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendOutboundWhatsAppMessage } from '@/lib/whatsapp-outbound'
import { startBookingFlow } from '@/lib/whatsapp-bot'
import { getAvailableSlotsByDay } from '@/lib/google-calendar'
import { alertTeam } from '@/lib/team-alerts'
import { isHolidayAR } from '@/lib/holidays'
import { outreachBlock } from '@/lib/outreach-guard'
import { nurtureSkipReason } from '@/lib/whatsapp-nurture'
import { proposalSkipReason, proposalChat, postponeUntil, PROPOSAL_NUDGE_DAYS } from '@/lib/whatsapp-proposal-followup'
import {
  generateReactivationMessage,
  reactivationSkipReason,
  REACTIVATION_NUDGE_DAYS,
  NOT_A_PROSPECT,
  type OutreachMode,
} from '@/lib/whatsapp-reactivation'

type AdminClient = ReturnType<typeof createAdminClient>

// GET /api/cron/proactive-queue
// Vercel Cron, weekdays 10:30–13:30 ART every 45 min (see vercel.json) → at most 5 messages/day,
// paced so the WhatsApp number doesn't get flagged. Each run sends ONE message from wa_outreach_queue.
//
// Reactivation mode: touch 1 is written (and reviewable) when enqueued; touch 2 is scheduled
// REACTIVATION_NUDGE_DAYS after touch 1 is sent and generated at send time. Every message ends with
// calendar slots, so the lead can book the call with Walo by answering with a number.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  if (isHolidayAR()) return NextResponse.json({ status: 'ok', message: 'Feriado: no se envían mensajes' })

  const admin = createAdminClient()
  const skipped: string[] = []

  // A skipped item must not burn the slot: keep looking (bounded) until one is actually sent.
  for (let attempt = 0; attempt < 8; attempt++) {
    const { data: item, error: queueError } = await admin
      .from('wa_outreach_queue')
      .select('id, phone, message, lead_id, nombre, touch, priority, created_at, kind')
      .eq('status', 'pending')
      .lte('not_before', new Date().toISOString())
      .order('priority', { ascending: true })
      .order('touch', { ascending: false }) // nudges to people we already wrote go before new outreach
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle()

    if (queueError) {
      // A DB error must never look like "empty queue" — that's how a permissions bug sent nothing in silence.
      console.error('[ProactiveQueue] No se pudo leer la cola:', queueError.message)
      await alertTeam(admin, {
        title: '🚨 La cola de reactivación falló',
        lines: [`No se pudo leer wa_outreach_queue: ${queueError.message}`, 'No se está enviando ningún mensaje de reactivación.'],
      })
      return NextResponse.json({ error: queueError.message }, { status: 500 })
    }

    if (!item) {
      return NextResponse.json({ status: 'ok', message: skipped.length ? 'Cola sin envíos posibles' : 'Cola vacía', skipped })
    }

    const outcome = await processItem(admin, item)
    if (outcome.type === 'sent') {
      return NextResponse.json({ status: 'ok', sent_to: item.nombre, phone: item.phone, touch: item.touch, skipped })
    }
    if (outcome.type === 'failed') {
      return NextResponse.json({ error: outcome.reason, skipped }, { status: 502 })
    }
    skipped.push(`${item.nombre ?? item.phone}: ${outcome.reason}`)
  }

  return NextResponse.json({ status: 'ok', message: 'Se saltearon varios items', skipped })
}

type QueueItem = {
  id: string; phone: string; message: string | null; lead_id: string | null
  nombre: string | null; touch: number; priority: number; created_at: string; kind: string | null
}
type Outcome = { type: 'sent' } | { type: 'skipped'; reason: string } | { type: 'failed'; reason: string }

async function markSkipped(admin: AdminClient, id: string, reason: string): Promise<Outcome> {
  await admin.from('wa_outreach_queue').update({ status: 'skipped', error_msg: reason }).eq('id', id)
  return { type: 'skipped', reason }
}

async function markFailed(admin: AdminClient, id: string, reason: string): Promise<Outcome> {
  await admin.from('wa_outreach_queue').update({ status: 'failed', error_msg: reason }).eq('id', id)
  return { type: 'failed', reason }
}

async function processItem(admin: AdminClient, item: QueueItem): Promise<Outcome> {
  // ── Is this lead still a valid target? ────────────────────────────────────────────────────────
  if (item.lead_id) {
    const reason = await reactivationSkipReason(admin, item.lead_id)
    if (reason) return markSkipped(admin, item.id, reason)
    if (item.kind === 'nurture') {
      const nurtureReason = await nurtureSkipReason(admin, item.lead_id)
      if (nurtureReason) return markSkipped(admin, item.id, nurtureReason)
    }
    if (item.kind === 'proposal') {
      const proposalReason = await proposalSkipReason(admin, item.lead_id)
      if (proposalReason) return markSkipped(admin, item.id, proposalReason)
      const chat = await proposalChat(admin, item.lead_id)
      if (chat.waitingOnUs) return markSkipped(admin, item.id, 'el lead escribió y está sin responder')
      const later = postponeUntil(chat.lastContact)
      if (later) {
        // Someone was talking to them: keep it queued and try again after a quiet week.
        await admin.from('wa_outreach_queue').update({ not_before: later.toISOString() }).eq('id', item.id)
        return { type: 'skipped', reason: 'hubo contacto reciente: se pospone' }
      }
    }

    // Every kind and every touch, including drafts written days ago.
    const block = await outreachBlock(admin, item.lead_id)
    if (block && 'reason' in block) return markSkipped(admin, item.id, block.reason)
    if (block) {
      await admin.from('wa_outreach_queue').update({ not_before: new Date(Date.now() + 3 * 3_600_000).toISOString() }).eq('id', item.id)
      return { type: 'skipped', reason: block.retry }
    }
  }

  // ── Conversation ──────────────────────────────────────────────────────────────────────────────
  const { data: existingConv } = await admin
    .from('whatsapp_conversations')
    .select('id, bot_active, bot_language, last_message_direction, last_message_at')
    .eq('phone_number', item.phone)
    .maybeSingle()

  let conversationId = (existingConv?.id ?? null) as string | null
  if (!conversationId) {
    const { data: newId } = await admin.rpc('upsert_wa_conversation', {
      p_phone: item.phone, p_lead_id: item.lead_id ?? null, p_last_text: (item.message ?? 'Reactivación').slice(0, 100),
    })
    conversationId = (newId ?? null) as string | null
  }
  if (!conversationId) return markFailed(admin, item.id, 'No se pudo crear la conversación')

  if (existingConv) {
    // The lead wrote recently and nobody answered: a person should handle that, not an automated nudge.
    const wroteRecently = existingConv.last_message_direction === 'inbound'
      && Date.now() - new Date(existingConv.last_message_at).getTime() < 48 * 3_600_000
    if (wroteRecently) return markSkipped(admin, item.id, 'el lead escribió hace menos de 48 h y está sin responder')

    if (item.touch >= 2) {
      // Nudge only if the lead stayed silent since touch 1 and Lidia is still the one handling the chat.
      const { count: replied } = await admin
        .from('wa_messages').select('id', { count: 'exact', head: true })
        .eq('conversation_id', conversationId).eq('direction', 'inbound').gt('created_at', item.created_at)
      if (replied && replied > 0) return markSkipped(admin, item.id, 'el lead ya respondió')
      if (existingConv.bot_active === false) return markSkipped(admin, item.id, 'Lidia está pausada en este chat (lo atiende una persona)')
    }
  }

  // ── Message ───────────────────────────────────────────────────────────────────────────────────
  const mode: OutreachMode = item.kind === 'nurture' || item.kind === 'proposal' ? item.kind : 'reactivation'
  let body = item.message
  if (!body && item.lead_id) body = await generateReactivationMessage(admin, { leadId: item.lead_id, touch: item.touch, mode })
  if (!body) return markFailed(admin, item.id, 'No se pudo generar un mensaje seguro (no se envía uno genérico)')
  if (body === NOT_A_PROSPECT) return markSkipped(admin, item.id, 'según el chat no es un cliente potencial')

  const lang = existingConv?.bot_language === 'en' ? 'en' : 'es'

  // Reset the chat so Lidia owns the reply, and keep the generic reminder cron away (followup_count=2).
  await admin.from('whatsapp_conversations')
    .update({ bot_active: true, followup_count: 2, bot_phase: 'faq', bot_next_question: null })
    .eq('id', conversationId)

  // ── Send: message + calendar slots, so answering with a number books the call ────────────────
  let sentOk = false
  const hasSlots = item.lead_id ? (await getAvailableSlotsByDay(2, 0)).length > 0 : false
  if (item.lead_id && hasSlots) {
    await startBookingFlow(admin, { leadId: item.lead_id, conversationId, phone: item.phone }, 0, `${body}\n\n`, lang)
    const { data: after } = await admin.from('whatsapp_conversations').select('bot_phase').eq('id', conversationId).single()
    sentOk = after?.bot_phase === 'booking'
  } else {
    // No calendar availability (or no lead): still send the message; Lidia picks it up when they reply.
    sentOk = !!(await sendOutboundWhatsAppMessage(admin, {
      conversationId, leadId: item.lead_id ?? null, phone: item.phone, body, agentId: null,
    }))
  }
  if (!sentOk) return markFailed(admin, item.id, 'No se pudo enviar el mensaje')

  await admin.from('wa_outreach_queue').update({ status: 'sent', sent_at: new Date().toISOString(), message: body }).eq('id', item.id)

  // ── Follow-ups ────────────────────────────────────────────────────────────────────────────────
  if (item.lead_id) {
    await admin.from('activities').insert({
      lead_id: item.lead_id, user_id: null, tipo: 'nota',
      descripcion: `[Lidia] ${mode === 'nurture' ? 'Seguimiento de lead que se enfrió' : mode === 'proposal' ? 'Seguimiento de propuesta' : 'Reactivación'} (intento ${item.touch}) enviado: «${body.replace(/\s+/g, ' ').slice(0, 220)}»`,
      metadata: { source: mode, touch: item.touch },
    })

    if (item.touch === 1) {
      const { data: nextTouch } = await admin
        .from('wa_outreach_queue').select('id').eq('lead_id', item.lead_id).eq('kind', mode).eq('touch', 2).limit(1).maybeSingle()
      if (!nextTouch) {
        await admin.from('wa_outreach_queue').insert({
          lead_id: item.lead_id, phone: item.phone, nombre: item.nombre, priority: item.priority, kind: mode,
          touch: 2, message: null, not_before: new Date(Date.now() + (mode === 'proposal' ? PROPOSAL_NUDGE_DAYS : REACTIVATION_NUDGE_DAYS) * 86_400_000).toISOString(),
        })
      }
    }
  }

  console.log(`[ProactiveQueue] ✅ ${item.nombre ?? item.phone} (intento ${item.touch})`)
  return { type: 'sent' }
}
