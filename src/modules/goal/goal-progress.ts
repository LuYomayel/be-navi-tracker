/**
 * Logica pura de objetivos: porcentaje de avance, ritmo contra la fecha limite,
 * constancia de habitos y parseo de la descarga. Sin Prisma ni fechas implicitas:
 * "hoy" siempre entra por parametro (YYYY-MM-DD, hora Argentina).
 */

export const METRIC_TYPES = [
  'money',
  'number',
  'weight',
  'checklist',
  'habit',
  'boolean',
] as const;
export type MetricType = (typeof METRIC_TYPES)[number];

export const HORIZONS = ['short', 'medium', 'long', 'life'] as const;
export type Horizon = (typeof HORIZONS)[number];

export const GOAL_AREAS = [
  'salud',
  'carrera',
  'estudio',
  'finanzas',
  'negocio',
  'personal',
  'relaciones',
  'otro',
] as const;

export const GOAL_STATUSES = ['active', 'paused', 'achieved', 'archived'] as const;

export type PaceStatus =
  | 'achieved'
  | 'overdue'
  | 'behind'
  | 'on_track'
  | 'ahead'
  | 'no_date';

export interface ProgressInput {
  metricType: string;
  status: string;
  targetUsd?: number | null;
  currentUsd?: number | null;
  startValue?: number | null;
  targetValue?: number | null;
  /** Valor actual ya resuelto (para weight: el ultimo peso registrado). */
  currentValue?: number | null;
  /** checklist: metas cumplidas + tareas hechas sobre el total. */
  checklist?: { done: number; total: number };
  /** habit: constancia 0-100 de los habitos vinculados (null = sin datos). */
  adherence?: number | null;
}

const clamp = (n: number) => Math.max(0, Math.min(100, n));
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Porcentaje de avance 0-100 segun la forma de medirse. */
export function computePercent(g: ProgressInput): number {
  if (g.status === 'achieved') return 100;

  switch (g.metricType) {
    case 'money': {
      const target = g.targetUsd ?? 0;
      if (target <= 0) return 0;
      return round1(clamp(((g.currentUsd ?? 0) / target) * 100));
    }
    case 'number':
    case 'weight': {
      if (g.targetValue == null) return 0;
      const start = g.startValue ?? 0;
      const current = g.currentValue ?? start;
      const span = g.targetValue - start;
      // Sin recorrido (start == target): se llego o no se llego.
      if (span === 0) return current === g.targetValue ? 100 : 0;
      // Sirve para subir (10 -> 25) y para bajar (85 -> 78): el signo se cancela.
      return round1(clamp(((current - start) / span) * 100));
    }
    case 'checklist': {
      const total = g.checklist?.total ?? 0;
      if (total <= 0) return 0;
      return round1(clamp(((g.checklist?.done ?? 0) / total) * 100));
    }
    case 'habit':
      return round1(clamp(g.adherence ?? 0));
    default:
      return 0; // boolean: 0 hasta que se marca lograda
  }
}

/** Dias entre dos fechas YYYY-MM-DD (b - a). */
export function daysBetween(a: string, b: string): number {
  const da = Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10));
  const db = Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10));
  return Math.round((db - da) / 86_400_000);
}

export interface Pace {
  status: PaceStatus;
  /** Cuanto deberia llevar hoy si avanzara parejo (null = no se puede calcular). */
  expectedPercent: number | null;
  daysRemaining: number | null;
}

/**
 * Ritmo contra la fecha limite. Compara el avance real con el esperado si se
 * avanzara parejo entre startDate y targetDate: +10 puntos = adelantado,
 * -15 = atrasado. La constancia (habit) no depende del calendario: 70% o mas
 * es "en ritmo".
 */
export function computePace(
  g: {
    metricType: string;
    status: string;
    startDate?: string | null;
    targetDate?: string | null;
  },
  percent: number,
  today: string,
): Pace {
  const daysRemaining = g.targetDate ? daysBetween(today, g.targetDate) : null;

  if (g.status === 'achieved') {
    return { status: 'achieved', expectedPercent: null, daysRemaining };
  }
  if (g.metricType === 'habit') {
    if (daysRemaining != null && daysRemaining < 0) {
      return { status: 'overdue', expectedPercent: null, daysRemaining };
    }
    return {
      status: percent >= 70 ? 'on_track' : 'behind',
      expectedPercent: 70,
      daysRemaining,
    };
  }
  if (!g.targetDate || daysRemaining == null) {
    return { status: 'no_date', expectedPercent: null, daysRemaining: null };
  }
  if (daysRemaining < 0 && percent < 100) {
    return { status: 'overdue', expectedPercent: 100, daysRemaining };
  }
  // Hecho o no hecho: no hay avance parcial contra el que comparar.
  if (g.metricType === 'boolean' || !g.startDate) {
    return { status: 'on_track', expectedPercent: null, daysRemaining };
  }

  const total = daysBetween(g.startDate, g.targetDate);
  if (total <= 0) {
    return { status: 'on_track', expectedPercent: null, daysRemaining };
  }
  const elapsed = Math.max(0, Math.min(total, daysBetween(g.startDate, today)));
  const expectedPercent = round1((elapsed / total) * 100);
  const delta = percent - expectedPercent;
  const status: PaceStatus =
    delta >= 10 ? 'ahead' : delta <= -15 ? 'behind' : 'on_track';
  return { status, expectedPercent, daysRemaining };
}

/** Suma dias a una fecha YYYY-MM-DD. */
export function addDays(date: string, n: number): string {
  const d = new Date(
    Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10) + n),
  );
  return d.toISOString().slice(0, 10);
}

/**
 * Constancia de un habito en los ultimos `windowDays` dias (hoy incluido):
 * dias cumplidos sobre dias programados. `days` es [L,M,X,J,V,S,D]. No cuenta
 * los dias anteriores a que el habito existiera.
 */
export function habitAdherence(
  days: boolean[],
  completions: { date: string; completed: boolean }[],
  createdOn: string,
  today: string,
  windowDays = 30,
): { scheduled: number; done: number; percent: number | null } {
  const doneDates = new Set(
    completions.filter((c) => c.completed).map((c) => c.date),
  );
  let scheduled = 0;
  let done = 0;
  for (let i = 0; i < windowDays; i++) {
    const date = addDays(today, -i);
    if (date < createdOn) break;
    const jsDay = new Date(`${date}T12:00:00Z`).getUTCDay(); // 0 = domingo
    const idx = (jsDay + 6) % 7; // 0 = lunes
    if (!days?.[idx]) continue;
    scheduled++;
    if (doneDates.has(date)) done++;
  }
  return {
    scheduled,
    done,
    percent: scheduled > 0 ? round1((done / scheduled) * 100) : null,
  };
}

/**
 * Parte el texto de la descarga en items: uno por linea, sin vacias, sin la
 * viñeta del principio ("- ", "* ", "• ", "1. ").
 */
export function splitDump(text: string): string[] {
  return (text ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•·]|\d+[.)])\s+/, '').trim())
    .filter((l) => l.length > 0);
}

/** Plazos que cubre un objetivo: el propio + los de todas sus metas, en orden. */
export function horizonsOf(goal: {
  horizon: string;
  children?: { horizon: string; children?: any[] }[];
}): string[] {
  const seen = new Set<string>();
  const walk = (g: { horizon: string; children?: any[] }) => {
    seen.add(g.horizon);
    (g.children ?? []).forEach(walk);
  };
  walk(goal);
  return HORIZONS.filter((h) => seen.has(h));
}
