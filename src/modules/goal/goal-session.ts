import { addDays } from './goal-progress';

/**
 * Sesiones de un objetivo: logica pura (sin base ni Google).
 * Fechas "YYYY-MM-DD" y horas "HH:MM", siempre en hora Argentina (UTC-3 fijo).
 */

export const SESSION_STATUSES = ['planned', 'done', 'missed'] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export const MAX_SESSIONS_PER_CREATE = 60;

export const isDate = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

export const isTime = (v: unknown): v is string =>
  typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

/** Dia de la semana de una fecha: 0 = lunes … 6 = domingo (igual que los habitos). */
export function weekdayOf(date: string): number {
  const js = new Date(`${date}T12:00:00Z`).getUTCDay(); // 0 = domingo
  return (js + 6) % 7;
}

/**
 * Fechas de una serie: desde `startDate`, los `weekdays` indicados, durante
 * `weeks` semanas corridas. Sin weekdays, una sola fecha.
 */
export function expandDates(
  startDate: string,
  weekdays: number[] = [],
  weeks = 1,
): string[] {
  const days = [...new Set(weekdays)].filter((d) => d >= 0 && d <= 6);
  if (days.length === 0) return [startDate];
  const out: string[] = [];
  const total = Math.max(1, Math.floor(weeks)) * 7;
  for (let i = 0; i < total; i++) {
    const d = addDays(startDate, i);
    if (days.includes(weekdayOf(d))) out.push(d);
  }
  return out;
}

/** Inicio y fin reales de una sesion. */
export function sessionTimes(date: string, time: string, durationMin: number) {
  const start = new Date(`${date}T${time}:00-03:00`);
  const end = new Date(start.getTime() + Math.max(5, durationMin) * 60_000);
  return { start, end };
}

/** Titulo en el calendario: se ve de un vistazo si fui o no. */
export function sessionEventTitle(
  title: string,
  status: string,
  emoji?: string | null,
): string {
  if (status === 'done') return `✅ ${title}`;
  if (status === 'missed') return `❌ ${title}`;
  return `${emoji || '🎯'} ${title}`;
}

/**
 * Asistencia: de las sesiones que ya pasaron (o ya se marcaron), a cuantas fui.
 * Una sesion pasada sin marcar cuenta como pendiente de marcar, no como falta.
 */
export function attendance(
  sessions: { date: string; status: string }[],
  today: string,
) {
  const done = sessions.filter((s) => s.status === 'done').length;
  const missed = sessions.filter((s) => s.status === 'missed').length;
  const unmarked = sessions.filter(
    (s) => s.status === 'planned' && s.date < today,
  ).length;
  const upcoming = sessions.filter(
    (s) => s.status === 'planned' && s.date >= today,
  ).length;
  const marked = done + missed;
  return {
    total: sessions.length,
    done,
    missed,
    unmarked,
    upcoming,
    percent: marked > 0 ? Math.round((done / marked) * 100) : null,
  };
}

/**
 * Valor de un objetivo numerico que cuenta sesiones: lo que ya traia
 * (startValue) + las marcadas "fui".
 */
export function valueFromSessions(
  startValue: number | null | undefined,
  sessions: { status: string }[],
): number {
  return (startValue ?? 0) + sessions.filter((s) => s.status === 'done').length;
}
