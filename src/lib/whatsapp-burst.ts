/**
 * People write in several bubbles. Each inbound message waits BURST_WAIT_MS before reaching the bot:
 * if another one arrived meanwhile, that newer one answers for both.
 */
export const BURST_WAIT_MS = 6_000

export interface BurstMessage {
  id: string
  body: string | null
  media_type: string | null
  created_at: string
}

const gap = (older: BurstMessage, newer: BurstMessage) => Date.parse(newer.created_at) - Date.parse(older.created_at)

/**
 * `recent` are the latest inbound messages of the conversation, in any order, including `mineId`.
 * Returns null if a newer message takes over; otherwise the text the bot must answer (the whole
 * burst, oldest first), or '' if it only carried files.
 */
export function resolveBurst(recent: BurstMessage[], mineId: string): string | null {
  // Stickers are reactions: they neither take over nor add anything.
  const list = recent
    .filter(m => m.id === mineId || m.media_type !== 'sticker')
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
  const i = list.findIndex(m => m.id === mineId)
  if (i < 0) return null

  const next = list[i + 1]
  if (next && gap(list[i], next) < BURST_WAIT_MS) return null

  let first = i
  while (first > 0 && gap(list[first - 1], list[first]) < BURST_WAIT_MS) first--

  return list.slice(first, i + 1).map(m => m.body?.trim()).filter(Boolean).join('\n')
}
