import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { alertTeam } from '@/lib/team-alerts'
import { isHolidayAR } from '@/lib/holidays'
import { runTeamDigest } from '@/lib/team-digest'

export const maxDuration = 60

// GET /api/cron/team-digest — weekdays 09:00 ART (see vercel.json).
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (secret && req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }
  if (isHolidayAR()) return NextResponse.json({ status: 'ok', message: 'Feriado' })
  return run(false)
}

// POST: manual run by a logged-in team member. {"dry": true} only returns the list.
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const body = await req.json().catch(() => null) as { dry?: boolean } | null
  return run(body?.dry === true)
}

async function run(dry: boolean) {
  const admin = createAdminClient()
  try {
    return NextResponse.json({ status: 'ok', ...(await runTeamDigest(admin, { dry })) })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[TeamDigest] falló:', message)
    await alertTeam(admin, { title: '🚨 Falló la lista de pendientes', lines: [message] })
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
