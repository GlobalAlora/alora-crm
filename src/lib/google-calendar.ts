/**
 * Google Calendar integration for Alora CRM.
 *
 * Uses the same service account as Google Drive but with domain-wide delegation
 * so it can create events on behalf of any @globalalora.com user.
 *
 * Required env vars:
 *   GOOGLE_SERVICE_ACCOUNT_EMAIL   — service account email
 *   GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY — private key (with \n)
 *   GOOGLE_CALENDAR_SUBJECT        — @globalalora.com user to impersonate
 *                                    (e.g. "agenda@globalalora.com")
 */

import { google } from 'googleapis'
import { isHolidayAR } from '@/lib/holidays'

// Argentina is UTC-3 (no DST)
const TZ = 'America/Argentina/Buenos_Aires'

// ── Auth ──────────────────────────────────────────────────────────────────────

function getCalendarClient() {
  const email      = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL
  const privateKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n')
  const subject    = process.env.GOOGLE_CALENDAR_SUBJECT

  if (!email || !privateKey || !subject) {
    throw new Error(
      'Missing env vars: GOOGLE_SERVICE_ACCOUNT_EMAIL, ' +
      'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY, GOOGLE_CALENDAR_SUBJECT'
    )
  }

  const auth = new google.auth.JWT({
    email,
    key: privateKey,
    scopes: ['https://www.googleapis.com/auth/calendar'],
    subject, // domain-wide delegation: impersonate this @globalalora.com user
  })

  return google.calendar({ version: 'v3', auth })
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildEventTitle(lead: {
  nombre: string
  apellido: string | null
}): string {
  const fullName = [lead.nombre, lead.apellido].filter(Boolean).join(' ')
  return `Reunión ${fullName} + Alora`
}

/**
 * Build an RFC3339 datetime string for the given date + time in Argentina TZ.
 * fecha: "YYYY-MM-DD"   hora: "HH:MM" or "HH:MM:SS"
 * Falls back to 09:00 if hora is missing.
 */
function buildDateTime(fecha: string, hora: string | null): string {
  const time = hora ? hora.slice(0, 5) : '09:00'
  // Return as a local ISO string — the event will carry the timeZone field
  return `${fecha.slice(0, 10)}T${time}:00`
}

/**
 * Build the end datetime 30 minutes after the start.
 * Falls back to 09:30 when hora is missing.
 */
function buildEndDateTime(fecha: string, hora: string | null): string {
  if (!hora) return `${fecha.slice(0, 10)}T09:30:00`
  const [hStr, mStr] = hora.slice(0, 5).split(':')
  const total = parseInt(hStr, 10) * 60 + parseInt(mStr, 10) + 30
  const h = String(Math.floor(total / 60) % 24).padStart(2, '0')
  const m = String(total % 60).padStart(2, '0')
  return `${fecha.slice(0, 10)}T${h}:${m}:00`
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface CalendarEventResult {
  eventId:  string
  eventUrl: string
  meetLink: string | null  // Google Meet join URL (hangoutLink from Calendar API)
}

export interface CreateCalendarEventInput {
  leadId: string
  nombre: string
  apellido: string | null
  empresa: string | null
  email: string | null          // lead email → invited as attendee
  fecha_reunion: string         // "YYYY-MM-DD" or full ISO
  reunion_hora: string | null   // "HH:MM"
  reunion_link: string | null   // Google Meet / Zoom URL
  responsable_email?: string | null
}

/**
 * Create a new Google Calendar event for a scheduled meeting.
 */
export async function createCalendarEvent(
  input: CreateCalendarEventInput
): Promise<CalendarEventResult> {
  const calendar = getCalendarClient()

  const startLocal = buildDateTime(input.fecha_reunion, input.reunion_hora)
  // Duration: 30 minutes
  const endLocal = buildEndDateTime(input.fecha_reunion, input.reunion_hora)

  const attendees: { email: string }[] = []
  if (input.email) attendees.push({ email: input.email })
  if (input.responsable_email) attendees.push({ email: input.responsable_email })

  const { data: event } = await calendar.events.insert({
    calendarId: 'primary',
    sendUpdates: 'all', // sends email invitation to all attendees
    conferenceDataVersion: 1, // enables automatic Google Meet creation
    requestBody: {
      summary: buildEventTitle(input),
      description: [
        `Lead ID: ${input.leadId}`,
        input.empresa ? `Empresa: ${input.empresa}` : null,
        input.reunion_link ? `Link: ${input.reunion_link}` : null,
        `\nCreado automáticamente por Alora CRM`,
      ].filter(Boolean).join('\n'),
      location: input.reunion_link ?? undefined,
      start: { dateTime: startLocal, timeZone: TZ },
      end:   { dateTime: endLocal,   timeZone: TZ },
      attendees: attendees.length ? attendees : undefined,
      conferenceData: {
        createRequest: {
          requestId: `alora-${Date.now()}`,
          conferenceSolutionKey: { type: 'hangoutsMeet' },
        },
      },
      reminders: {
        useDefault: false,
        overrides: [
          { method: 'email', minutes: 60 },
          { method: 'popup', minutes: 15 },
        ],
      },
    },
  })

  if (!event.id) throw new Error('Calendar API returned no event ID')

  return {
    eventId:  event.id,
    eventUrl: event.htmlLink ?? `https://calendar.google.com/calendar/event?eid=${event.id}`,
    meetLink: event.hangoutLink ?? null,
  }
}

/**
 * Update an existing calendar event (e.g. when fecha_reunion changes).
 */
export async function updateCalendarEvent(
  eventId: string,
  input: CreateCalendarEventInput
): Promise<CalendarEventResult> {
  const calendar = getCalendarClient()

  const startLocal = buildDateTime(input.fecha_reunion, input.reunion_hora)
  // Duration: 30 minutes
  const endLocal = buildEndDateTime(input.fecha_reunion, input.reunion_hora)

  const attendees: { email: string }[] = []
  if (input.email) attendees.push({ email: input.email })
  if (input.responsable_email) attendees.push({ email: input.responsable_email })

  const { data: event } = await calendar.events.patch({
    calendarId: 'primary',
    eventId,
    sendUpdates: 'all', // sends email notification on updates
    conferenceDataVersion: 1,
    requestBody: {
      summary:  buildEventTitle(input),
      location: input.reunion_link ?? undefined,
      start: { dateTime: startLocal, timeZone: TZ },
      end:   { dateTime: endLocal,   timeZone: TZ },
      attendees: attendees.length ? attendees : undefined,
    },
  })

  return {
    eventId:  event.id ?? eventId,
    eventUrl: event.htmlLink ?? `https://calendar.google.com/calendar/event?eid=${eventId}`,
    meetLink: event.hangoutLink ?? null,
  }
}

/**
 * Delete a calendar event (e.g. when lead is cancelled).
 * Non-fatal — errors are swallowed.
 */
export async function deleteCalendarEvent(eventId: string): Promise<void> {
  try {
    const calendar = getCalendarClient()
    await calendar.events.delete({ calendarId: 'primary', eventId })
  } catch {
    // best-effort
  }
}

export interface DaySlots {
  dateLabel: string   // e.g. "lunes 30 jun"
  fecha:     string   // YYYY-MM-DD in AR time
  slots:     Date[]   // UTC Date objects, up to 4 (2 morning + 2 afternoon)
}

/**
 * Returns available 30-min slots grouped by business day (Mon–Fri, AR time).
 * Each day has up to 4 slots: 2 from morning (9–13) + 2 from afternoon (13–18),
 * filling from the fuller half when one side has fewer available.
 *
 * @param daysToShow  How many days to return (default 2)
 * @param skipDays    Skip the first N days that have available slots (for "show more")
 */
export async function getAvailableSlotsByDay(daysToShow = 2, skipDays = 0): Promise<DaySlots[]> {
  const days = await getFreeSlotsByDay()
  return days.slice(skipDays, skipDays + daysToShow).map(day => {
    // Pick up to 2 from each half; if one is short, fill from the other
    const isMorning = (slot: Date) => new Date(slot.getTime() + AR_OFFSET_MS).getUTCHours() < 13
    const morning   = day.slots.filter(isMorning)
    const afternoon = day.slots.filter(slot => !isMorning(slot))
    const mPicks = morning.slice(0, 2)
    const aPicks = afternoon.slice(0, 2)
    const selected =
      mPicks.length >= 2 && aPicks.length >= 2 ? [...mPicks, ...aPicks]
      : mPicks.length < 2 ? [...mPicks, ...afternoon.slice(0, 4 - mPicks.length)]
      : [...morning.slice(0, 4 - aPicks.length), ...aPicks]
    return { ...day, slots: selected.sort((a, b) => a.getTime() - b.getTime()) }
  })
}

/** EVERY open slot of the next 45 days, grouped by day. Use it to answer for a specific day or time. */
export async function getFreeSlotsByDay(): Promise<DaySlots[]> {
  const calendarId = process.env.GOOGLE_CALENDAR_SUBJECT
  if (!calendarId) return []

  try {
    const calendar = getCalendarClient()

    const AR_MS         = -3 * 60 * 60 * 1000
    const SLOT_MS       = 30 * 60 * 1000
    const MIN_NOTICE_MS = 2 * 60 * 60 * 1000
    const nowUTC        = new Date()
    const rangeEnd      = new Date(nowUTC.getTime() + 45 * 24 * 60 * 60 * 1000)

    const { data } = await calendar.freebusy.query({
      requestBody: { timeMin: nowUTC.toISOString(), timeMax: rangeEnd.toISOString(), items: [{ id: calendarId }] },
    })

    const busy = (data.calendars?.[calendarId]?.busy ?? []).map(b => ({
      start: new Date(b.start!), end: new Date(b.end!),
    }))

    function isFree(slotUTC: Date): boolean {
      const end = new Date(slotUTC.getTime() + SLOT_MS)
      return !busy.some(b => slotUTC < b.end && end > b.start)
    }

    function slotsInRange(dayAR: Date, startH: number, endH: number): Date[] {
      const out: Date[] = []
      for (let h = startH; h < endH; h++) {
        for (let m = 0; m < 60; m += 30) {
          if (h === endH - 1 && m > 30) continue
          const slotAR  = new Date(dayAR); slotAR.setHours(h, m, 0, 0)
          const slotUTC = new Date(slotAR.getTime() - AR_MS)
          if (slotUTC.getTime() - nowUTC.getTime() < MIN_NOTICE_MS) continue
          if (isFree(slotUTC)) out.push(slotUTC)
        }
      }
      return out
    }

    const days   = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado']
    const months = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']

    const result: DaySlots[] = []
    const todayAR = new Date(nowUTC.getTime() + AR_MS); todayAR.setHours(0, 0, 0, 0)

    // Start at d = 1 (tomorrow) — never offer same-day slots, regardless of
    // how many hours are left in the day.
    for (let d = 1; d < 45; d++) {
      const dayAR = new Date(todayAR.getTime() + d * 86_400_000)
      const dow   = dayAR.getDay()
      if (dow === 0 || dow === 6) continue
      if (isHolidayAR(new Date(dayAR.getTime() - AR_MS + 12 * 3_600_000))) continue

      const selected = [...slotsInRange(dayAR, 7, 13), ...slotsInRange(dayAR, 13, 19)]
      if (!selected.length) continue

      result.push({
        dateLabel: `${days[dayAR.getDay()]} ${dayAR.getDate()} ${months[dayAR.getMonth()]}`,
        fecha:     dayAR.toISOString().slice(0, 10),
        slots:     selected,
      })
    }

    return result
  } catch (err) {
    console.error('[Calendar] getFreeSlotsByDay failed:', err)
    return []
  }
}

const AR_OFFSET_MS = -3 * 60 * 60 * 1000

/** Format a UTC Date as a human-readable Argentine time string. */
export function formatSlotAR(utcDate: Date): { fecha: string; hora: string; label: string } {
  const ar = new Date(utcDate.getTime() + AR_OFFSET_MS)
  const days   = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado']
  const months = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']
  const h = String(ar.getHours()).padStart(2, '0')
  const m = String(ar.getMinutes()).padStart(2, '0')
  return {
    fecha: ar.toISOString().slice(0, 10),                    // YYYY-MM-DD
    hora:  `${h}:${m}`,                                      // HH:MM
    label: `${days[ar.getDay()]} ${ar.getDate()} ${months[ar.getMonth()]} — ${h}:${m} hs`,
  }
}
