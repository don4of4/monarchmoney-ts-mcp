/** Calendar dates as YYYY-MM-DD strings in the server's time zone, never through UTC. */

const pad = (n: number) => String(n).padStart(2, '0');

function isoDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Today, or the date that many days before (negative: after) it. */
export function daysAgo(days = 0): string {
  const now = new Date();
  return isoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days));
}

/** First and last day of a YYYY-MM month, the current one by default. */
export function monthRange(month: string = daysAgo().slice(0, 7)): { startDate: string; endDate: string } {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match) {
    throw new Error(`month must look like 2026-12, not "${month}"`);
  }
  const lastDay = new Date(Number(match[1]), Number(match[2]), 0).getDate();
  return { startDate: `${month}-01`, endDate: `${month}-${lastDay}` };
}
