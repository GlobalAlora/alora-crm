import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { alertTeam } from '@/lib/team-alerts'
import { runInboundNurture } from '@/lib/whatsapp-nurture'

export const maxDuration = 60

// GET /api/cron/inbound-nurture — weekdays 10:00 ART (see vercel.json).
// Picks up inbound leads that cooled down: queues Lidia's message for the paced outreach queue,
// moves the ones that never answer to Ghosting, and reports leads that wrote and were never answered.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  return run()
}

// POST: same run, started by a logged-in team member (manual "run now").
export async function POST() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  return run()
}

async function run() {
  const admin = createAdminClient()
  try {
    const result = await runInboundNurture(admin)
    return NextResponse.json({ status: 'ok', ...result })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[InboundNurture] falló:', message)
    await alertTeam(admin, {
      title: '🚨 Falló el seguimiento de leads que se enfrían',
      lines: [message, 'Los leads entrantes en frío no se están retomando.'],
    })
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
