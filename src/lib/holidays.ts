/**
 * Days (MM-DD, Argentina) with no meetings and no automated outreach: a call booked on one of these
 * is a call nobody joins.
 */
const NO_MEETING_DAYS = new Set(['12-24', '12-25', '12-31', '01-01'])

/** True if the instant falls, in Argentina time, on a day without meetings. */
export function isHolidayAR(date: Date = new Date()): boolean {
  return NO_MEETING_DAYS.has(new Date(date.getTime() - 3 * 3_600_000).toISOString().slice(5, 10))
}
