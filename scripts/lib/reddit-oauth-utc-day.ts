/** Validate a canonical calendar date and reject the current or future UTC day. */
export function isValidUtcDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const timestamp = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === day;
}

export function isClosedUtcDay(day: string, now: Date): boolean {
  return isValidUtcDay(day) && Number.isFinite(now.getTime()) && day < now.toISOString().slice(0, 10);
}
