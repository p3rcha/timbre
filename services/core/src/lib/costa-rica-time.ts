/**
 * Costa Rica's civil clock: a fixed UTC-6 offset, with no daylight-saving
 * time, ever. Every place a wall-clock date or timestamp has to be
 * reproducible regardless of the server's own timezone goes through this
 * module, so the offset arithmetic exists exactly once and every caller
 * agrees on what "today" means.
 *
 * This matters past mere tidiness: `FechaEmision` on a signed invoice and the
 * default `asOf` on a catalog search must resolve to the same calendar date
 * for the same instant, or a search and an invoice issued in the same minute
 * could disagree about which catalog version is in force.
 */

const COSTA_RICA_UTC_OFFSET_MS = 6 * 60 * 60_000;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Format an instant as a Costa Rica (UTC-6, no DST) xs:dateTime string. */
export function toCostaRicaXsdDateTime(instant: Date): string {
  const shifted = new Date(instant.getTime() - COSTA_RICA_UTC_OFFSET_MS);
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}-06:00`
  );
}

/**
 * The Costa Rica calendar date (`YYYY-MM-DD`) an instant falls on. Derived
 * from {@link toCostaRicaXsdDateTime} rather than re-deriving the offset, so
 * the two can never disagree about where the day boundary falls.
 */
export function toCostaRicaDateString(instant: Date): string {
  return toCostaRicaXsdDateTime(instant).slice(0, 10);
}

/**
 * The instant a Costa Rican calendar month began, for the month the given
 * instant falls in.
 *
 * Used to bound a monthly usage count. The offset matters more here than it
 * looks: for the six hours after UTC midnight on the first of a month, UTC
 * and Costa Rica disagree about which month it is — so a count bounded in UTC
 * would, on the last evening of every month, start a customer's new allowance
 * early and could refuse a filing their allowance plainly covered.
 *
 * Derived from {@link toCostaRicaDateString} rather than re-deriving the
 * offset, so every part of this module agrees on where a day, and therefore a
 * month, begins.
 */
export function startOfCostaRicaMonth(instant: Date): Date {
  const [year, month] = toCostaRicaDateString(instant).split("-").map(Number);
  // `Date.UTC(y, m, 1)` is midnight UTC on the first; Costa Rican midnight is
  // six hours later in absolute time, because the clock there is six hours
  // behind.
  return new Date(
    Date.UTC(year!, month! - 1, 1) + COSTA_RICA_UTC_OFFSET_MS,
  );
}
