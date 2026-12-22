/**
 * "No me escriban más": a hard stop, unlike a polite "por ahora no". Once detected, no automated
 * message ever goes to that chat again (enforced in sendOutboundWhatsAppMessage).
 *
 * The verb must close the sentence (or be followed by "más" / "mensajes"), so "no me mandes el mail
 * todavía" is not an opt-out.
 */
const OPT_OUT_PATTERNS: RegExp[] = [
  /\bno\s+(me|le|nos)\s+(mandes?|manden|env[ií]es?|env[ií]en|escribas?|escriban|hables?|hablen|contactes?|contacten|molestes?|molesten|jodas?|jodan)(\s+(m[aá]s(\s+mensajes?|\s+nada)?|mensajes?))?\s*(?=[.!,]|$)/i,
  /\b(dej[aáeé]n?|basta|par[aáeé]n?)\s+(de\s+)?(escribir(me)?|mandar(me)?(\s+mensajes)?|enviar(me)?(\s+mensajes)?|molestar(me)?|mensajes)\b/i,
  /\bno\s+(quiero|deseo)\s+(recibir\s+)?(m[aá]s\s+)?mensajes\b/i,
  /\b(stop (messaging|texting|contacting|writing)|(do not|don'?t) (message|text|contact) me|unsubscribe)\b/i,
  /^\s*(stop|baja)\s*[.!]*\s*$/i,
]

export function isOptOut(text: string | null | undefined): boolean {
  if (!text) return false
  const t = text.trim().normalize('NFC')
  return OPT_OUT_PATTERNS.some(re => re.test(t))
}
