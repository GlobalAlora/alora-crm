/**
 * Reads the day and/or time a lead asks for ("lunes 28 a las 11 am?", "el jueves a la tarde") and
 * picks what to answer from the calendar's free slots. Pure functions: no I/O.
 */
import { isHolidayAR } from '@/lib/holidays'

export interface SlotRequest {
  date: string | null         // YYYY-MM-DD, in the lead's timezone
  weekday: number | null      // set when they named a weekday without a day number
  weekStart: string | null    // "la semana que viene", without a day
  time: number | null         // minutes from midnight
  from: number | null         // accepted window, in minutes from midnight
  to: number | null
  sameDay: boolean
}

export interface LocalSlot {
  at: Date
  key: string                 // YYYY-MM-DD in the lead's timezone
  minutes: number             // minutes from midnight in the lead's timezone
}

export type Unavailable = 'busy' | 'full' | 'weekend' | 'holiday' | 'same_day' | 'too_far' | 'hours'

const WEEKDAYS: Record<string, number> = {
  domingo: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabado: 6, finde: 6,
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
}
const WEEKDAY = `(${Object.keys(WEEKDAYS).join('|')})`
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']

const NEGATED = new RegExp(`\\bno\\s+(puedo|llego|podria|podre|voy a|me (queda|sirve|viene|cierra|da)|estoy|tengo|va)\\b|\\b(can't|cannot|can not)\\b|\\b${WEEKDAY}\\s+no\\b`)
// "Mañana te confirmo": when they will answer, not when they want the call.
const DEFERRAL = /\b(te|les|lo)\s+(confirmo|aviso|digo|escribo|respondo|contesto|paso|mando|cuento)\b|\blo\s+(veo|charlo|hablo|reviso|pienso|consulto|analizo)\b|\b(i'll|i will) (let you know|confirm|send)\b/
// A number followed by this is a time, not a day of the month.
const NOT_A_TIME = String.raw`(?![\d:/]|\.\d|\s*(?:hs|h\b|horas?|am\b|pm\b))`

const DAY_MS = 86_400_000
const toMs = (key: string) => Date.parse(`${key}T12:00:00Z`)
const toKey = (ms: number) => new Date(ms).toISOString().slice(0, 10)
export const addDays = (key: string, days: number) => toKey(toMs(key) + days * DAY_MS)
export const weekdayOf = (key: string) => new Date(toMs(key)).getUTCDay()

function normalize(text: string): string {
  return text.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\S+@\S+|https?:\/\/\S+|\d{5,}/g, ' ')
    .replace(/\b([ap])\.\s?m\.?/g, '$1m')
    .split(/[;\n?!,]|\.(?!\d)|\bpero\b|\bbut\b/)
    .filter(clause => !NEGATED.test(clause) && !DEFERRAL.test(clause))
    .join(' , ')
}

/** Day of the month `n` (optionally of a given month) on or after tomorrow. */
function nextDate(today: string, n: number, month: number | null): string | null {
  for (let i = 1; i <= 366; i++) {
    const key = addDays(today, i)
    if (Number(key.slice(8)) === n && (month === null || Number(key.slice(5, 7)) === month)) return key
  }
  return null
}

function toMinutes(hourText: string, minuteText: string | undefined, meridiem: string | undefined, context: string): number | null {
  let hour = Number(hourText)
  const minute = Number(minuteText ?? 0)
  if (hour > 23 || minute > 59) return null
  if (meridiem === 'pm') { if (hour < 12) hour += 12 }
  else if (meridiem === 'am') { if (hour === 12) hour = 0 }
  else if (/\bde la (tarde|noche)\b/.test(context)) { if (hour < 12) hour += 12 }
  else if (hour >= 1 && hour <= 6) hour += 12 // "a las 3" is 15:00: calls are during the day
  return Math.round((hour * 60 + minute) / 30) * 30
}

/**
 * `today` is the current date in the lead's timezone and `options` how many numbered slots are on
 * screen. Returns null when the message doesn't ask for a day or time.
 */
export function parseSlotRequest(text: string, today: string, options: number): SlotRequest | null {
  let rest = normalize(text)
  if (/\b(noche|madrugada|medianoche|nocturno)\b/.test(rest) && !/\d/.test(rest)) return null

  const req: SlotRequest = { date: null, weekday: null, weekStart: null, time: null, from: null, to: null, sameDay: false }
  const take = (re: RegExp): RegExpMatchArray | null => {
    const m = rest.match(re)
    if (m) rest = rest.slice(0, m.index) + ' ~ ' + rest.slice(m.index! + m[0].length)
    return m
  }

  // ── Part of the day (before "mañana" can be read as tomorrow) ──
  if (take(/\b(a|por|en) la manana\b|\bde manana\b|\btemprano\b|\bin the morning\b/)) req.to = 12 * 60 + 30
  if (take(/\b(a|por|en) la tarde\b|\bde tarde\b|\bdespues del mediodia\b|\bin the afternoon\b/)) req.from = 13 * 60

  // ── Day ──
  const nextWeek = !!take(/\b(la )?(semana que viene|proxima semana|semana proxima|otra semana)\b|\bnext week\b/)
  take(/\b24\s?\/\s?7\b/)
  const written = take(new RegExp(`\\b(\\d{1,2})\\s+de\\s+(${MONTHS.join('|')})\\b`)) ?? take(/\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/)
  if (written) {
    const month = /^\d+$/.test(written[2]) ? Number(written[2]) : MONTHS.indexOf(written[2]) + 1
    req.date = nextDate(today, Number(written[1]), month)
  }
  const named = take(new RegExp(`\\b${WEEKDAY}\\b(?:\\s+(\\d{1,2})${NOT_A_TIME})?`))
  if (named && !req.date) {
    if (named[2]) req.date = nextDate(today, Number(named[2]), null)
    else {
      req.weekday = WEEKDAYS[named[1]]
      const nextMonday = addDays(today, ((8 - weekdayOf(today)) % 7) || 7)
      req.date = nextWeek
        ? addDays(nextMonday, (req.weekday + 6) % 7)
        : addDays(today, ((req.weekday - weekdayOf(today) + 7) % 7) || 7)
    }
  }
  if (!req.date) {
    const numbered = rest.match(new RegExp(`\\b(?:el|dia)\\s+(?:dia\\s+)?(\\d{1,2})\\b${NOT_A_TIME}`))
    if (numbered && (Number(numbered[1]) > options || /\bdia\b/.test(numbered[0]))) {
      take(new RegExp(numbered[0]))
      req.date = nextDate(today, Number(numbered[1]), null)
    }
  }
  if (!req.date && take(/\bpasado manana\b/)) req.date = addDays(today, 2)
  if (!req.date && take(/\b(manana|tomorrow)\b/)) req.date = addDays(today, 1)
  if (nextWeek && !req.date) req.weekStart = addDays(today, ((8 - weekdayOf(today)) % 7) || 7)
  const saidToday = !req.date && !!take(/\b(hoy|today)\b/)

  // ── Time ──
  const H = String.raw`(\d{1,2})(?:[:.h](\d{2}))?`
  const range = take(new RegExp(`\\b(?:de|entre)\\s+(?:las\\s+)?${H}\\s*(?:hs?\\b|am\\b|pm\\b)?\\s+(?:a|y|hasta)\\s+(?:las\\s+)?${H}(?:\\s*(?:hs?\\b|am\\b|pm\\b))?`))
  const after = range ? null : take(new RegExp(`\\b(?:despues|a partir|luego|after)\\s+(?:de\\s+)?(?:las\\s+)?${H}(?:\\s*(am|pm|hs?)\\b)?`))
  const before = range ? null : take(new RegExp(`\\b(?:antes|before)\\s+(?:de\\s+)?(?:las\\s+)?${H}(?:\\s*(am|pm|hs?)\\b)?`))
  if (range) { req.from = toMinutes(range[1], range[2], undefined, rest); req.to = toMinutes(range[3], range[4], undefined, rest) }
  if (after) req.from = toMinutes(after[1], after[2], after[3], rest)
  if (before) req.to = toMinutes(before[1], before[2], before[3], rest)

  if (!range && !after && !before) {
    take(/\b(en|dentro de|hace|cada|dura)\s+\d+\s*(hs?|horas?)\b/)
    const m =
      rest.match(/\b(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm)\b/) ??
      rest.match(/\b(\d{1,2})[:.](\d{2})\b/) ??
      rest.match(/\b(\d{1,2})(?:[:.h](\d{2}))?\s*(?:hs|h|horas?)\b/) ??
      rest.match(/\b(?:a las|a la(?= 1\b)|tipo|sobre las|de las|at)\s+(\d{1,2})(?:[:.](\d{2}))?/)
    if (m) {
      const tail = rest.slice(m.index! + m[0].length)
      const extra = /^\s*(?:hs?\s+)?y media\b/.test(tail) ? '30' : undefined
      req.time = toMinutes(m[1], m[2] ?? extra, m[3], rest)
      rest = rest.slice(0, m.index) + ' ~ ' + tail
    } else if (take(/\bal mediodia\b|\bat noon\b/)) req.time = 12 * 60
  }

  if (saidToday && req.time !== null) { req.sameDay = true; req.date = today }

  const hasTime = req.time !== null || req.from !== null || req.to !== null
  if (!hasTime && !req.date && !req.weekStart) return null
  // "Viernes 24 1": the trailing number is the option they picked.
  if (!hasTime && [...rest.matchAll(/\b\d{1,2}\b/g)].some(m => Number(m[0]) >= 1 && Number(m[0]) <= options)) return null
  return req
}

export function isWithin(req: SlotRequest, slot: LocalSlot): boolean {
  return (req.from === null || slot.minutes >= req.from) && (req.to === null || slot.minutes <= req.to)
}

/** Up to `n` slots, evenly spread from the first to the last of the list. */
function spread(slots: LocalSlot[], n: number): LocalSlot[] {
  if (slots.length <= n) return slots
  return Array.from({ length: n }, (_, i) => slots[Math.round(i * (slots.length - 1) / (n - 1))])
}

/**
 * `free` are all the open slots, in chronological order. `exact` is the requested one when it is
 * open; otherwise `options` are the closest alternatives and `reason` says why.
 */
export function pickSlots(free: LocalSlot[], req: SlotRequest, today: string): { exact: LocalSlot | null; options: LocalSlot[]; reason: Unavailable | null } {
  let reason: Unavailable | null = null
  if (req.sameDay) reason = 'same_day'
  else if (req.date) {
    const weekday = weekdayOf(req.date)
    if (weekday === 0 || weekday === 6) reason = 'weekend'
    else if (isHolidayAR(new Date(`${req.date}T12:00:00-03:00`))) reason = 'holiday'
    else if (req.date > addDays(today, 44)) reason = 'too_far'
  }
  if (!reason && req.time !== null && !free.some(s => s.minutes === req.time)) reason = 'hours'

  const onDay = req.date ? free.filter(s => s.key === req.date && isWithin(req, s)) : []
  if (req.date && req.time !== null && !reason) {
    const exact = onDay.find(s => s.minutes === req.time)
    if (exact) return { exact, options: [], reason: null }
  }

  if (onDay.length && (!reason || reason === 'hours')) {
    const time = req.time
    const options = time === null
      ? spread(onDay, 6)
      : [...onDay].sort((a, b) => Math.abs(a.minutes - time) - Math.abs(b.minutes - time)).slice(0, 4).sort((a, b) => a.at.getTime() - b.at.getTime())
    return { exact: null, options, reason: reason ?? (time === null ? null : 'busy') }
  }

  if (!reason && req.date) reason = 'full'
  const start = req.date ?? req.weekStart ?? today
  let pool = free.filter(s => s.key >= start && isWithin(req, s))
  if (!pool.length) pool = free.filter(s => isWithin(req, s))
  if (!pool.length) pool = free

  const sameTime = req.time === null ? [] : pool.filter(s => s.minutes === req.time)
  if (sameTime.length) return { exact: null, options: sameTime.slice(0, 3), reason }

  const days = [...new Set(pool.map(s => s.key))].slice(0, 2)
  return { exact: null, options: days.flatMap(day => spread(pool.filter(s => s.key === day), 3)), reason }
}
