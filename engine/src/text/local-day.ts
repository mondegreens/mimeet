const two = (n: number): string => String(n).padStart(2, '0');
/** The day a stored time falls on where the person is, as YYYY-MM-DD: times are stored in UTC, and an evening call there is already
 *  tomorrow. A bare day stays as it is; an unreadable time gives an empty string. */
export function localDay(stored: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(stored)) return stored;
  const at = new Date(stored);
  if (Number.isNaN(at.getTime())) return '';
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}
/** The time of day where the person is, as HH:MM:SS. */
export function localTime(ms: number): string {
  const at = new Date(ms);
  return `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}
