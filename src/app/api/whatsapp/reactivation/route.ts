import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { enqueueReactivation } from '@/lib/whatsapp-reactivation'
import { outreachBlock } from '@/lib/outreach-guard'

export const maxDuration = 60

async function requireUser() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return user
}

// POST /api/whatsapp/reactivation  { lead_ids: string[], priority?: number, check?: boolean }
// With check=true it only says whether each lead may be written to (nothing is queued or sent).
// Lidia writes a reactivation message for each lead (from its real history) and queues it.
// NOTHING is sent here: the proactive-queue cron sends them weekdays 09–12 ART, 5 per day max.
// The generated text is returned (and stays in wa_outreach_queue) so it can be reviewed first.
export async function POST(req: NextRequest) {
  if (!(await requireUser())) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { lead_ids, priority, check } = await req.json() as { lead_ids?: string[]; priority?: number; check?: boolean }
  if (!Array.isArray(lead_ids) || !lead_ids.length) return NextResponse.json({ error: 'lead_ids es requerido' }, { status: 400 })
  if (lead_ids.length > 10) return NextResponse.json({ error: 'Máximo 10 leads por llamada' }, { status: 400 })

  if (check) {
    const admin = createAdminClient()
    const checks = await Promise.all(lead_ids.map(async id => ({ lead_id: id, block: await outreachBlock(admin, id) })))
    return NextResponse.json({ checks })
  }

  const results = await enqueueReactivation(createAdminClient(), lead_ids, priority ?? 2)
  return NextResponse.json({ results })
}

// GET /api/whatsapp/reactivation → what's waiting in the queue (and what already went out).
export async function GET() {
  if (!(await requireUser())) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  const { data } = await createAdminClient()
    .from('wa_outreach_queue')
    .select('id, nombre, phone, touch, status, not_before, sent_at, error_msg, message')
    .order('status', { ascending: true })
    .order('not_before', { ascending: true })
    .limit(100)
  return NextResponse.json({ queue: data ?? [] })
}
