import { randomUUID } from 'node:crypto';

export const uid = () => randomUUID();
export const nowIso = () => new Date().toISOString();

const pad = (n: number) => String(n).padStart(2, '0');
export const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Today's local date (YYYY-MM-DD). WORKOS_TODAY pins it for tests and recorded demos. */
export function today(): string {
  return process.env.WORKOS_TODAY || ymd(new Date());
}

/** Date string → whole day number (calendar days). */
export function dayNum(s: string): number {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 864e5);
}
export function fromDayNum(n: number): string {
  const d = new Date(n * 864e5);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
export const addDays = (s: string, n: number) => fromDayNum(dayNum(s) + n);
/** An ISO timestamp → local calendar day number. */
export const localDayNum = (iso: string) => dayNum(ymd(new Date(iso)));

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export const notFound = (what = 'Not found') => new HttpError(404, what);
export const forbidden = (what = 'Forbidden') => new HttpError(403, what);
export const bad = (what: string) => new HttpError(400, what);

export const STOP = new Set(
  'a an the and or but of to in on for with at by from is are was were be been being it its this that these those we our you your i me my he she they them their will would can could should just so if as then than into about over very really also too more most going gonna probably maybe heads up hey hi ok okay please'.split(' ')
);

/** Lowercase word tokens without stopwords, with a light plural strip. */
export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) || [])
    .filter((t) => !STOP.has(t))
    .map((t) => (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t));
}

export const json = (s: string | null | undefined, fallback: any = null) => {
  if (!s) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
};
