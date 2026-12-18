/**
 * Motivos por los que se pierde un lead (leads.motivo_perdida). Las keys están
 * limitadas también por el CHECK leads_motivo_perdida_check en la base.
 */
export const LOSS_REASONS = [
  { value: 'precio',             label: 'Precio / presupuesto',            hint: 'Le pareció caro o se le va de presupuesto' },
  { value: 'competencia',        label: 'Eligió a otro proveedor',         hint: 'Otra agencia o freelance con mejor propuesta o precio' },
  { value: 'hacerlo_solo',       label: 'Lo resuelve por su cuenta',       hint: 'Tienda Nube, IA, un conocido, equipo propio' },
  { value: 'sin_respuesta',      label: 'Dejó de responder',               hint: 'Ghosting después de la propuesta o la reunión' },
  { value: 'no_es_momento',      label: 'No es el momento',                hint: 'Posterga el proyecto' },
  { value: 'proyecto_cancelado', label: 'Cancelaron el proyecto',          hint: 'Cambió de idea o desapareció la necesidad' },
  { value: 'mal_fit',            label: 'No era para nosotros',            hint: 'Pedía algo que no hacemos o fuera de alcance' },
  { value: 'nuestra_falla',      label: 'Falla nuestra',                   hint: 'No respondimos, no asistimos o tardamos' },
  { value: 'otro',               label: 'Otro',                            hint: 'Explicalo en el detalle' },
] as const

export type LossReason = (typeof LOSS_REASONS)[number]['value']

export const LOSS_REASON_KEYS: string[] = LOSS_REASONS.map(r => r.value)

export function lossReasonLabel(value: string | null | undefined): string {
  return LOSS_REASONS.find(r => r.value === value)?.label ?? 'Sin motivo registrado'
}
