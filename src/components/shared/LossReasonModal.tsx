'use client'

import { useState } from 'react'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { LOSS_REASONS } from '@/lib/loss-reasons'

interface LossReasonModalProps {
  leadName?: string
  onConfirm: (motivo: string, detalle: string | null) => void
  onCancel: () => void
  loading?: boolean
}

/** Pregunta por qué se pierde el lead antes de pasarlo a "Cliente perdido". */
export function LossReasonModal({ leadName, onConfirm, onCancel, loading }: LossReasonModalProps) {
  const [motivo, setMotivo] = useState<string | null>(null)
  const [detalle, setDetalle] = useState('')

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onCancel}>
      <div
        className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[90vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
          <div>
            <h2 className="font-semibold text-slate-800">¿Por qué se perdió?</h2>
            {leadName && <p className="text-xs text-slate-400 mt-0.5">{leadName}</p>}
          </div>
          <button onClick={onCancel} className="text-slate-400 hover:text-slate-600 transition-colors" aria-label="Cancelar">
            <X size={18} />
          </button>
        </div>

        <div className="overflow-y-auto p-6 space-y-2">
          {LOSS_REASONS.map((r) => (
            <button
              key={r.value}
              type="button"
              onClick={() => setMotivo(r.value)}
              className={cn(
                'w-full text-left px-3 py-2 rounded-lg border text-sm transition-colors',
                motivo === r.value
                  ? 'border-blue-500 bg-blue-50'
                  : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'
              )}
            >
              <span className="font-medium text-slate-800">{r.label}</span>
              <span className="block text-xs text-slate-400 mt-0.5">{r.hint}</span>
            </button>
          ))}

          <textarea
            value={detalle}
            onChange={(e) => setDetalle(e.target.value)}
            placeholder="Detalle (opcional): qué dijo, qué otra opción eligió…"
            rows={2}
            className="w-full mt-2 px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>

        <div className="flex justify-end gap-2 px-6 py-4 border-t border-slate-100">
          <button
            onClick={onCancel}
            className="px-4 py-2 text-sm rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
          >
            Cancelar
          </button>
          <button
            disabled={!motivo || loading}
            onClick={() => motivo && onConfirm(motivo, detalle.trim() || null)}
            className="px-4 py-2 text-sm rounded-lg bg-slate-800 text-white font-medium disabled:opacity-40"
          >
            Marcar como perdido
          </button>
        </div>
      </div>
    </div>
  )
}
