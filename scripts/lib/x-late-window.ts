/** Explicit future segments whose previous X runs finished before this bound. */
export const xLateWindowStart = (day: string): string | undefined => {
  switch (day) {
    case "2026-11-07": return `${day}T22:00:00.000Z`;
    case "2026-11-04":
    case "2026-11-08":
    case "2026-11-10":
    case "2026-11-11":
    case "2026-11-12":
    case "2026-11-13": return `${day}T21:00:00.000Z`;
    default: return undefined;
  }
};

export type XHistoricalWindow = Readonly<{
  startInclusive: string;
  endExclusive: string;
}>;

/** A strict UTC segment within one day, suitable for an integer-hour X request. */
export const xHistoricalWindow = (
  day: string,
  startInclusive: string | undefined,
  endExclusive: string | undefined,
): XHistoricalWindow => {
  const start = startInclusive === undefined ? NaN : Date.parse(startInclusive);
  const end = endExclusive === undefined ? NaN : Date.parse(endExclusive);
  const dayStart = Date.parse(`${day}T00:00:00.000Z`);
  const hour = 60 * 60 * 1000;
  if (!Number.isFinite(dayStart) || !Number.isFinite(start) || !Number.isFinite(end) ||
      new Date(dayStart).toISOString().slice(0, 10) !== day ||
      new Date(start).toISOString() !== startInclusive ||
      new Date(end).toISOString() !== endExclusive ||
      start < dayStart || end > dayStart + 24 * hour || start >= end ||
      (start - dayStart) % hour !== 0 || (end - dayStart) % hour !== 0 ||
      end - start >= 24 * hour) {
    throw new Error("X segment requires nonempty whole-hour UTC bounds within the requested day");
  }
  return { startInclusive: startInclusive!, endExclusive: endExclusive! };
};
