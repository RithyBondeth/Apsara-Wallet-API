/** Cambodia has no daylight-saving transitions: all reporting uses UTC+07. */
export const CAMBODIA_OFFSET_MS = 7 * 60 * 60 * 1000;

/** UTC fields of this Date represent Cambodia wall-clock time. */
export function reportingDate(instant: Date): Date {
  return new Date(instant.getTime() + CAMBODIA_OFFSET_MS);
}

export function reportingMonth(date: Date = new Date()): string {
  const local = reportingDate(date);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** UTC instants bounding a Cambodia calendar month, half-open [start, end). */
export function reportingMonthRange(month: string) {
  const [year, m] = month.split('-').map(Number);
  return {
    start: new Date(Date.UTC(year, m - 1, 1) - CAMBODIA_OFFSET_MS),
    end: new Date(Date.UTC(year, m, 1) - CAMBODIA_OFFSET_MS),
  };
}
