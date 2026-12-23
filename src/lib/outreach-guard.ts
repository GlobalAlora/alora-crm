import Anthropic from '@anthropic-ai/sdk'
import { createAdminClient } from '@/lib/supabase/admin'
import { LEAD_AI_MODEL } from '@/lib/whatsapp-lead-reply'
import { clip } from '@/lib/clip'

type AdminClient = ReturnType<typeof createAdminClient>

/**
 * Last check before any automated message to a lead: was this conversation already closed?
 * A stage can be changed by mistake or in bulk, so it is not enough on its own: the lead's
 * history and the chat itself are checked too.
 *
 * `reason` → never write. `retry` → it couldn't be verified: don't write now, try later.
 */
export type OutreachBlock = { reason: string } | { retry: string } | null

const DISCARD_STAGES = ['no_cualificado', 'cliente_perdido', 'basura']
// Getting here after a discard means the team really did pick the lead up again.
const PROGRESS_STAGES = ['reunion_reservada', 'propuesta_en_armado', 'reunion_realizada', 'propuesta_enviada', 'follow_up']

export async function outreachBlock(admin: AdminClient, leadId: string): Promise<OutreachBlock> {
  const { data: stages, error } = await admin
    .from('activities')
    .select('created_at, metadata')
    .eq('lead_id', leadId).eq('tipo', 'cambio_estado')
    .order('created_at', { ascending: false })
    .limit(50)
  if (error) return { retry: `no se pudo leer el historial: ${error.message}` }

  // Newest first: whichever comes up first, a discard or real progress, is what holds today.
  for (const a of stages ?? []) {
    const stage = (a.metadata as { estado_nuevo?: string } | null)?.estado_nuevo ?? ''
    if (PROGRESS_STAGES.includes(stage)) break
    if (DISCARD_STAGES.includes(stage)) return { reason: `el equipo ya lo había descartado (${stage}, ${String(a.created_at).slice(0, 10)})` }
  }

  return chatClosed(admin, leadId)
}

async function chatClosed(admin: AdminClient, leadId: string): Promise<OutreachBlock> {
  const { data: convs, error: convError } = await admin.from('whatsapp_conversations').select('id').eq('lead_id', leadId)
  if (convError) return { retry: `no se pudo leer el chat: ${convError.message}` }
  if (!convs?.length) return null

  const { data: msgs, error: msgError } = await admin
    .from('wa_messages')
    .select('direction, body, created_at')
    .in('conversation_id', convs.map(c => c.id))
    .order('created_at', { ascending: false })
    .limit(80)
  if (msgError) return { retry: `no se pudo leer el chat: ${msgError.message}` }

  const chat = (msgs ?? []).slice().reverse()
    .filter(m => m.body)
    .map(m => `[${String(m.created_at).slice(0, 10)}] ${m.direction === 'inbound' ? 'Persona' : 'Alora'}: ${clip(m.body!.replace(/\s+/g, ' '), 400)}`)
    .join('\n')
  if (!chat) return null

  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return { retry: 'sin clave de IA para revisar el chat' }

  try {
    const client = new Anthropic({ apiKey })
    const response = await client.messages.create({
      model: LEAD_AI_MODEL,
      max_tokens: 300,
      system:
        'Alora es una agencia de desarrollo digital. Un sistema automático quiere volver a escribirle por WhatsApp a esta persona para ofrecerle una llamada. ' +
        'Leé TODA la conversación y decidí si ya está cerrada.\n\n' +
        'CERRADA (cerrada=true) si pasó cualquiera de estas cosas y después no se reabrió:\n' +
        '- Alora le dijo que no podía ayudarla o que el servicio no era para ella, le recomendó otra solución o proveedor en lugar de contratar a Alora, se despidió deseándole éxitos o suerte, o dio la consulta por cerrada o terminada.\n' +
        '- La persona dijo que no le interesa, que eligió otra opción, que no le escriban, amenazó con bloquear, o pidió retomar en una fecha que todavía no llegó.\n' +
        '- No es un cliente potencial (busca trabajo, número equivocado, spam, ofrece sus propios servicios).\n\n' +
        'NO es un cierre: que no haya contestado; los recordatorios automáticos por falta de respuesta (por ejemplo "te escribo por última vez para ver si seguís interesado" o "vamos a dar por finalizado el proceso por ahora, si querés retomar escribinos"); que una reunión se haya cancelado o reprogramado por horarios o porque alguien no se conectó; una despedida normal después de acordar próximos pasos; una duda u objeción de precio que quedó abierta.\n' +
        'Los mensajes de seguimiento que Alora haya mandado después del cierre NO reabren la conversación: solo la reabre que la persona vuelva a mostrar interés.',
      messages: [{ role: 'user', content: `Hoy: ${new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10)}\n\nCONVERSACIÓN\n${chat}` }],
      tools: [{
        name: 'veredicto',
        description: 'Indica si la conversación ya está cerrada.',
        input_schema: {
          type: 'object',
          properties: {
            cerrada: { type: 'boolean' },
            motivo: { type: 'string', description: 'Una línea corta.' },
          },
          required: ['cerrada', 'motivo'],
        },
      }],
      tool_choice: { type: 'tool', name: 'veredicto' },
    })

    const toolUse = response.content.find(b => b.type === 'tool_use')
    const verdict = toolUse?.type === 'tool_use' ? toolUse.input as { cerrada?: boolean; motivo?: string } : null
    if (typeof verdict?.cerrada !== 'boolean') return { retry: 'la IA no devolvió un veredicto' }
    return verdict.cerrada ? { reason: `la conversación ya estaba cerrada: ${clip(verdict.motivo ?? '', 200)}` } : null
  } catch (err) {
    console.error('[OutreachGuard] chat check failed:', err)
    return { retry: 'falló la revisión del chat' }
  }
}
