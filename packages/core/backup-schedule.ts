// Five-field numeric cron, Gregorian dates. A repeated local minute at a DST
// transition is one scheduled occurrence; a missing minute is not invented.
const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
function parseField(value: string, min: number, max: number) {
  const result = new Set<number>();
  for (const part of value.split(",")) {
    const match = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(part);
    if (!match || (match[1] === "*" && match[2])) throw new Error("BACKUP_INVALID_CRON");
    const start = match[1] === "*" ? min : Number(match[1]);
    const end = match[2] ? Number(match[2]) : match[1] === "*" || match[3] ? max : start;
    const step = Number(match[3] ?? 1);
    if (start < min || end > max || end < start || step < 1 || step > max - min + 1) throw new Error("BACKUP_INVALID_CRON");
    for (let item = start; item <= end; item += step) result.add(item);
  }
  return result;
}

export function backupScheduleSlot(cron: string, timeZone: string, at = new Date()): string | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("BACKUP_INVALID_CRON");
  const sets = bounds.map(([min, max], i) => parseField(fields[i], min, max));
  if (!/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(timeZone)) throw new Error("BACKUP_INVALID_TIMEZONE");
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(at);
  const { year, month, day, hour, minute } = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const weekday = new Date(Date.UTC(+year, +month - 1, +day)).getUTCDay();
  const dom = sets[2].has(+day);
  const dow = sets[4].has(weekday) || (weekday === 0 && sets[4].has(7));
  const calendarMatches = fields[2].startsWith("*") || fields[4].startsWith("*") ? dom && dow : dom || dow;
  return sets[0].has(+minute) && sets[1].has(+hour) && sets[3].has(+month) && calendarMatches
    ? `${year}-${month}-${day}T${hour}:${minute}` : null;
}
