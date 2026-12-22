import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendNewLeadAlert } from '@/lib/lead-alerts'

export async function POST(req: NextRequest) {
  const secret = req.headers.get('x-webhook-secret')
  if (!secret || secret !== process.env.WEBHOOK_SECRET) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  const supabase = createAdminClient()
  const body = await req.json()

  if (!body.nombre?.trim()) {
    return NextResponse.json({ error: 'El nombre es requerido' }, { status: 400 })
  }

  const isTestLead = body.nombre.trim().toLowerCase() === 'prueba'

  // Deduplication: email OR phone in last 24h
  if (body.email || body.telefono) {
    const conditions: string[] = []
    if (body.email) conditions.push(`email.eq.${body.email}`)
    if (body.telefono) conditions.push(`telefono.eq.${body.telefono}`)

    const { data: existing } = await supabase
      .from('leads')
      .select('id, nombre, estado_pipeline')
      .or(conditions.join(','))
      .is('deleted_at', null)
      .limit(1)
      .maybeSingle()

    if (existing) {
      return NextResponse.json({ data: existing }, { status: 200 })
    }
  }

  // Assign all incoming leads to Walo
  const { data: walo } = await supabase
    .from('users')
    .select('id')
    .eq('email', 'somosglobalalora@gmail.com')
    .maybeSingle()

  const responsableId: string | null = walo?.id ?? null

  const { data: maxPos } = await supabase
    .from('leads')
    .select('kanban_position')
    .eq('estado_pipeline', 'lead_entrante')
    .is('deleted_at', null)
    .order('kanban_position', { ascending: false })
    .limit(1)
    .single()

  const { data: lead, error } = await supabase
    .from('leads')
    .insert({
      nombre: body.nombre.trim(),
      email: body.email ?? null,
      telefono: body.telefono ?? null,
      empresa: body.empresa ?? null,
      servicio_interesado: body.servicio_interesado ?? null,
      presupuesto_estimado: body.presupuesto_estimado ?? null,
      fuente: body.fuente ?? 'formulario',
      responsable_id: responsableId,
      created_by: responsableId,
      estado_pipeline: isTestLead ? 'testing' : 'lead_entrante',
      kanban_position: (maxPos?.kanban_position ?? 0) + 1,
    })
    .select('id, nombre, estado_pipeline')
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  await supabase.from('activities').insert({
    lead_id: lead.id,
    user_id: null,
    tipo: 'webhook',
    descripcion: `Lead recibido desde ${body.fuente === 'chatbot' ? 'chatbot' : 'formulario web'}`,
    metadata: body,
  })

  // This path used to create the lead without telling anyone.
  if (!isTestLead) {
    await sendNewLeadAlert({
      id: lead.id,
      nombre: body.nombre.trim(),
      email: body.email ?? null,
      telefono: body.telefono ?? null,
      empresa: body.empresa ?? null,
      pais: body.pais ?? null,
      fuente: body.fuente ?? 'formulario',
      mensaje: body.mensaje ?? body.consulta ?? null,
    })
  }

  return NextResponse.json({ data: lead }, { status: 201 })
}
