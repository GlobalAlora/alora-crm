import { createAdminClient } from '@/lib/supabase/admin'
import { extractLeadInfoFromConversation } from '@/lib/ai-lead-extract'
import { runBot } from '@/lib/whatsapp-bot'
import { findExistingLeadByPhone } from '@/lib/whatsapp-lead-lookup'
import { notifyAll } from '@/lib/push-notify'
import { sendOutboundWhatsAppMessage } from '@/lib/whatsapp-outbound'
import { alertTeam } from '@/lib/team-alerts'
import { isOptOut } from '@/lib/whatsapp-optout'
import { BURST_WAIT_MS, resolveBurst } from '@/lib/whatsapp-burst'
import { PAISES, SERVICIOS } from '@/types'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const URL_RE = /^https?:\/\/[^\s]+\.[^\s]+$|^[^\s]+\.[a-z]{2,}([/?#][^\s]*)?$/i

// WhatsApp never carries structured page/locale data — the first message's
// wording is the only signal available. Keyword scoring, same spirit as the
// ES/EN word lists already used on the site's own chatbot widget.
const ES_WORDS = ['hola', 'buenas', 'buenos', 'quiero', 'necesito', 'gracias', 'cómo', 'como', 'qué', 'que', 'información', 'informacion', 'ustedes', 'favor', 'presupuesto', 'cuánto', 'cuanto', 'saludos', 'consulta', 'somos', 'empresa']
const EN_WORDS = ['hello', 'hi', 'hey', 'want', 'need', 'thanks', 'thank', 'how', 'what', 'information', 'please', 'price', 'quote', 'company', 'looking', 'interested']

function detectIdioma(text: string | null): 'es' | 'en' | null {
  if (!text) return null
  const normalized = text.toLowerCase()
  const words = normalized.split(/[^a-zà-ÿñ]+/i).filter(Boolean)
  const esScore = words.filter((w) => ES_WORDS.includes(w)).length + (/[¿¡]/.test(normalized) ? 1 : 0)
  const enScore = words.filter((w) => EN_WORDS.includes(w)).length
  if (esScore === enScore) return null // tie or no signal at all — don't guess
  return esScore > enScore ? 'es' : 'en'
}

type AdminClient = ReturnType<typeof createAdminClient>

export interface InboundWhatsAppMessage {
  phone: string              // digits only (no leading +)
  name: string | null
  text: string | null
  waMessageId: string | null
  mediaType?: string | null
  mediaUrl?: string | null
}

/**
 * Shared by every WhatsApp inbound source (Meta Cloud API, Baileys, etc.):
 * dedupes by wa_message_id, finds/creates the lead by phone, upserts the
 * conversation, and stores the message.
 */
export async function recordInboundWhatsAppMessage(admin: AdminClient, msg: InboundWhatsAppMessage): Promise<void> {
  // Normalize phone: strip everything except digits so "+549..." and "549..." always resolve to the same lead.
  const phone = msg.phone.replace(/\D/g, '')
  const { name, text, waMessageId, mediaType, mediaUrl } = msg

  const leadId = await findOrCreateLeadByPhone(admin, { phone, name, text })

  const previewText = text
    ? (text.length > 100 ? text.slice(0, 100) + '…' : text)
    : '[Mensaje de WhatsApp]'

  const { data: convId, error: convError } = await admin
    .rpc('upsert_wa_conversation', {
      p_phone:     phone,
      p_lead_id:   leadId,
      p_last_text: previewText,
    })

  if (convError || !convId) {
    console.error('[WhatsApp] upsert_wa_conversation failed:', convError?.message)
    return
  }

  // The actual dedup guard: a unique constraint on wa_message_id makes this
  // INSERT the single source of truth, so two near-simultaneous deliveries
  // of the same WhatsApp message (Baileys retries on decrypt failures) can
  // never both proceed past this point, no matter how close together they run.
  const { data: saved, error: msgError } = await admin
    .from('wa_messages')
    .insert({
      conversation_id: convId,
      lead_id:         leadId,
      direction:       'inbound',
      body:            text,
      wa_message_id:   waMessageId ?? null,
      status:          'read',
      media_type:      mediaType ?? null,
      media_url:       mediaUrl ?? null,
    })
    .select('id')
    .single()

  if (msgError) {
    if (msgError.code === '23505') {
      console.log(`[WhatsApp] Duplicate message ignored: ${waMessageId}`)
    } else {
      console.error(`[WhatsApp] Failed to save message from ${phone}:`, msgError.message)
    }
    return
  }

  console.log(`[WhatsApp] Message saved from ${phone}`)

  // The lead replied — they're no longer silent, so reset the follow-up clock.
  await admin
    .from('whatsapp_conversations')
    .update({ last_message_direction: 'inbound', followup_count: 0 })
    .eq('id', convId)

  // Push notification to the team for every inbound message
  const { data: leadInfo } = await admin
    .from('leads').select('nombre, apellido').eq('id', leadId).single()
  const leadLabel = [leadInfo?.nombre, leadInfo?.apellido].filter(Boolean).join(' ') || `+${phone}`
  notifyAll({
    title: `💬 Nuevo mensaje — ${leadLabel}`,
    body:  text ? (text.length > 80 ? text.slice(0, 80) + '…' : text) : 'Mensaje de WhatsApp',
    url:   `/leads/${leadId}`,
  }).catch(() => {})

  // "No me escriban más" is handled here, before the bot: it applies whether Lidia is active or not.
  const { data: optState } = await admin
    .from('whatsapp_conversations').select('opted_out_at').eq('id', convId).maybeSingle()
  if (optState?.opted_out_at) return // already asked us to stop: never answer automatically
  if (isOptOut(text)) {
    await registerOptOut(admin, { leadId, conversationId: convId, phone, text: text as string, label: leadLabel })
    return
  }

  if (mediaType === 'sticker' && !text) return

  // Let the lead finish writing: only the last message of a burst reaches the bot, with all their text.
  await new Promise(resolve => setTimeout(resolve, BURST_WAIT_MS))
  const { data: recent } = await admin
    .from('wa_messages')
    .select('id, body, media_type, created_at')
    .eq('conversation_id', convId)
    .eq('direction', 'inbound')
    .order('created_at', { ascending: false })
    .limit(12)
  const burst = recent && saved ? resolveBurst(recent, saved.id) : (text ?? '')
  if (burst === null) return
  const botText = burst || null

  // Only files (image, document, video): say once that we can't open them, not once per file.
  if (!botText) {
    const { count: alreadySaid } = await admin
      .from('wa_messages').select('id', { count: 'exact', head: true })
      .eq('conversation_id', convId).eq('direction', 'outbound')
      .or('body.ilike.%no puedo abrir archivos%,body.ilike.%open files%')
      .gt('created_at', new Date(Date.now() - 3_600_000).toISOString())
    if (alreadySaid) return
  }

  // Skip AI enrichment when the bot is in qualifying_ai — Sonnet 5 already extracts
  // all fields there via tool_use. Running both is redundant and wastes a Haiku call.
  const { data: convoState } = await admin
    .from('whatsapp_conversations')
    .select('bot_phase')
    .eq('id', convId)
    .maybeSingle()

  if (convoState?.bot_phase !== 'qualifying_ai') {
    await enrichLeadFromConversation(admin, leadId, convId).catch((err) => {
      console.error('[WhatsApp] AI enrichment failed:', err instanceof Error ? err.message : err)
    })
  }

  await runBot(admin, { leadId, conversationId: convId, phone, text: botText }).catch((err) => {
    console.error('[WhatsApp] Bot failed:', err instanceof Error ? err.message : err)
  })
}

async function registerOptOut(
  admin: AdminClient,
  { leadId, conversationId, phone, text, label }: { leadId: string; conversationId: string; phone: string; text: string; label: string },
): Promise<void> {
  await admin.from('whatsapp_conversations')
    .update({ opted_out_at: new Date().toISOString(), bot_active: false, bot_phase: 'faq', bot_next_question: null })
    .eq('id', conversationId)
  await admin.from('wa_outreach_queue')
    .update({ status: 'skipped', error_msg: 'pidió que no le escriban más' })
    .eq('phone', phone).eq('status', 'pending')

  await sendOutboundWhatsAppMessage(admin, {
    conversationId, leadId, phone, allowOptedOut: true,
    body: 'Entendido, no te vamos a escribir más. Disculpá las molestias.',
  })

  const clean = text.replace(/\s+/g, ' ').slice(0, 200)
  await admin.from('activities').insert({
    lead_id: leadId, user_id: null, tipo: 'nota',
    descripcion: `[Lidia] Pidió que no le escriban más: «${clean}». Bloqueados todos los envíos automáticos a este número.`,
  })
  await alertTeam(admin, {
    title: `🚫 ${label} pidió que no le escriban más`,
    lines: [`«${clean}»`, 'Quedaron bloqueados los envíos automáticos a ese número.'],
    path: `/leads/${leadId}`,
  })
}

/**
 * Reads the full conversation so far and fills in empty lead fields
 * (empresa, sitio_web, pais, email, servicios_interesados) from anything
 * the client explicitly mentioned. Never overwrites a field that's already
 * set — only adds what's missing.
 */
async function enrichLeadFromConversation(admin: AdminClient, leadId: string, conversationId: string): Promise<void> {
  const { data: lead } = await admin
    .from('leads')
    .select('empresa, sitio_web, pais, email, servicios_interesados, notas')
    .eq('id', leadId)
    .single()

  if (!lead) return

  const { data: messages } = await admin
    .from('wa_messages')
    .select('direction, body')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: true })
    .limit(50)

  if (!messages || messages.length === 0) return

  const extracted = await extractLeadInfoFromConversation(messages)
  if (!extracted) return

  const updates: Record<string, unknown> = {}
  // Cuando el campo ya tiene un valor y el chat menciona uno distinto, nunca
  // lo pisamos -- se deja anotado en `notas` para que el equipo lo revise y
  // decida a mano, en vez de perder silenciosamente el dato original.
  const conflictNotes: string[] = []

  function fillOrNote(field: 'empresa' | 'sitio_web' | 'email' | 'pais', label: string, current: string | null, incoming: string | null) {
    if (!incoming) return
    if (!current) { updates[field] = incoming; return }
    if (current !== incoming) {
      conflictNotes.push(`${label} distinto mencionado en WhatsApp: "${incoming}" (queda "${current}" en la ficha, revisar)`)
    }
  }

  fillOrNote('empresa', 'Empresa', lead.empresa, extracted.empresa ?? null)
  fillOrNote('sitio_web', 'Sitio web', lead.sitio_web, extracted.sitio_web && URL_RE.test(extracted.sitio_web.trim()) ? extracted.sitio_web.trim() : null)
  fillOrNote('email', 'Email', lead.email, extracted.email && EMAIL_RE.test(extracted.email.trim()) ? extracted.email.trim() : null)
  fillOrNote('pais', 'País', lead.pais, extracted.pais && (PAISES as readonly string[]).includes(extracted.pais) ? extracted.pais : null)

  if (extracted.servicios_interesados?.length) {
    const existing = new Set<string>(lead.servicios_interesados ?? [])
    for (const s of extracted.servicios_interesados) {
      if ((SERVICIOS as readonly string[]).includes(s)) existing.add(s)
    }
    const merged = [...existing]
    if (merged.length !== (lead.servicios_interesados ?? []).length) {
      updates.servicios_interesados = merged
    }
  }

  if (conflictNotes.length) {
    updates.notas = lead.notas ? `${lead.notas}\n\n${conflictNotes.join('\n')}` : conflictNotes.join('\n')
  }

  if (Object.keys(updates).length === 0) return

  const { error } = await admin.from('leads').update(updates).eq('id', leadId)
  if (error) {
    console.error('[WhatsApp] Failed to save AI-enriched lead fields:', error.message)
  } else {
    console.log(`[WhatsApp] Lead ${leadId} enriched from conversation:`, updates)
  }
}

/**
 * Called when the Baileys worker resolves a contact's opaque "LID" to their
 * real phone number (via WhatsApp's contacts sync). Fixes up any lead/
 * conversation that was created using the LID as a stand-in phone number.
 */
export async function resolveLidPhone(admin: AdminClient, oldPhone: string, newPhone: string): Promise<void> {
  const { error: leadError } = await admin
    .from('leads')
    .update({ telefono: newPhone })
    .or(`telefono.eq.${oldPhone},telefono.eq.+${oldPhone}`)

  if (leadError) {
    console.error('[WhatsApp] Failed to migrate lead phone from LID:', leadError.message)
  }

  const { error: convError } = await admin
    .from('whatsapp_conversations')
    .update({ phone_number: newPhone })
    .eq('phone_number', oldPhone)

  if (convError) {
    console.error('[WhatsApp] Failed to migrate conversation phone from LID:', convError.message)
  }

  console.log(`[WhatsApp] Migrated phone ${oldPhone} -> ${newPhone}`)
}

async function findOrCreateLeadByPhone(
  admin: AdminClient,
  { phone, name, text }: { phone: string; name: string | null; text: string | null },
): Promise<string> {
  const withPlus = `+${phone}`
  const existing = await findExistingLeadByPhone(admin, phone)

  if (existing && existing.estado_pipeline !== 'testing') {
    console.log(`[WhatsApp] Existing lead: ${existing.id} (${existing.nombre})`)
    return existing.id
  }

  if (existing?.estado_pipeline === 'testing') {
    console.log(`[WhatsApp] Testing lead ignored — creating new lead for ${phone}`)
    // Free up the phone number so the new lead can use it
    await admin.from('leads').update({ telefono: `test_${phone}` }).eq('id', existing.id)
  }

  // Assign all incoming leads to Walo
  const { data: walo } = await admin
    .from('users')
    .select('id')
    .eq('email', 'somosglobalalora@gmail.com')
    .maybeSingle()

  const responsableId: string | null = walo?.id ?? null

  const { data: maxPos } = await admin
    .from('leads')
    .select('kanban_position')
    .eq('estado_pipeline', 'lead_entrante')
    .is('deleted_at', null)
    .order('kanban_position', { ascending: false })
    .limit(1)
    .maybeSingle()

  // Only use the WhatsApp display name if it looks like an actual name
  // (1-2 words, short). Baileys sometimes sends the first message text as
  // the contact name when no profile name is set (e.g. "Crear una app").
  // 3-word phrases are often sentences/commands, so we reject them here;
  // the qualifying bot will ask for the real name anyway.
  const words = (name ?? '').trim().split(/\s+/)
  const GREETING_RE = /^(buen[ao]s?|hola|buenas|saludos|greetings|good\s+(morning|afternoon|evening|day)|hi|hey)\b/i
  const cleanName = name && words.length <= 2 && name.length <= 30 && !GREETING_RE.test(name.trim()) ? name : null

  const { data: newLead, error } = await admin
    .from('leads')
    .insert({
      nombre:          cleanName || `+${phone}`,
      telefono:        phone,
      fuente:          'whatsapp',
      idioma:          detectIdioma(text),
      estado_pipeline: 'lead_entrante',
      kanban_position: (maxPos?.kanban_position ?? 0) + 1,
      responsable_id:  responsableId,
      created_by:      responsableId,
      notas:           text ? `Primer mensaje: ${text}` : null,
    })
    .select('id, nombre')
    .single()

  if (error || !newLead) {
    // Race condition: another concurrent webhook created the lead a few ms earlier.
    // The unique index on telefono fires a 23505; re-query and return that lead.
    if (error?.code === '23505') {
      const { data: raced } = await admin
        .from('leads')
        .select('id, nombre')
        .in('telefono', [phone, withPlus])
        .is('deleted_at', null)
        .limit(1)
        .maybeSingle()
      if (raced) {
        console.log(`[WhatsApp] Race resolved — existing lead: ${raced.id} (${raced.nombre})`)
        return raced.id
      }
    }
    throw new Error(`Failed to create lead: ${error?.message ?? 'unknown'}`)
  }

  console.log(`[WhatsApp] New lead created: ${newLead.id} (${newLead.nombre})`)
  return newLead.id
}
