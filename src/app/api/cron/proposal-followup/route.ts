import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { alertTeam } from '@/lib/team-alerts'
import { isHolidayAR } from '@/lib/holidays'
import { runProposalFollowups } from '@/lib/whatsapp-proposal-followup'

export const maxDuration = 60

// GET /api/cron/proposal-followup — weekdays 09:30 ART (see vercel.json).
// Drafts Lidia's follow-up for proposals nobody answered; the paced outreach queue sends them.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }
  if (isHolidayAR()) return NextResponse.json({ status: 'ok', message: 'Feriado' })
  return run(false)
}

// POST: manual run by a logged-in team member. {"hold": true} drafts without scheduling (to review first).
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const body = await req.json().catch(() => null) as { hold?: boolean } | null
  return run(body?.hold === true)
}

async function run(hold: boolean) {
  const admin = createAdminClient()
  try {
    const result = await runProposalFollowups(admin, { hold })
    return NextResponse.json({ status: 'ok', ...result })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[ProposalFollowup] falló:', message)
    await alertTeam(admin, {
      title: '🚨 Falló el seguimiento de propuestas',
      lines: [message, 'No se están preparando los mensajes de seguimiento.'],
    })
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
