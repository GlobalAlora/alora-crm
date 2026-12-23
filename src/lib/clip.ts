/**
 * Cuts a text to `max` characters without splitting an emoji in half: a lone half is not valid
 * text and the AI API rejects the whole request.
 */
export function clip(text: string, max: number): string {
  const cut = text.slice(0, max)
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}
