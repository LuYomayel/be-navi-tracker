import { addDays } from '../goal/goal-progress';

/**
 * Logica pura del vocabulario de ingles: repaso espaciado, desafio semanal y
 * estadisticas. Sin Prisma ni fechas del sistema: todo entra por parametro.
 */

export type ReviewResult = 'good' | 'ok' | 'bad';
export type WordStatus = 'new' | 'learning' | 'mastered';
export type UsageContext = 'class' | 'chat' | 'work' | 'challenge' | 'other';

/** Dias de espera de cada escalon. Pasar el ultimo = palabra dominada. */
export const LADDER = [1, 3, 7, 14, 30];

export const WORD_KINDS = ['word', 'phrase', 'phrasal_verb', 'idiom', 'slang'];

/**
 * Que pasa con una palabra despues de un repaso.
 *  - bien: sube un escalon (y despues del ultimo queda dominada, no vuelve).
 *  - mas o menos: se queda donde esta y vuelve en la mitad del tiempo.
 *  - mal: vuelve al principio y aparece maniana.
 */
export function nextReview(
  step: number,
  result: ReviewResult,
  today: string,
): {
  step: number;
  intervalDays: number;
  nextReviewDate: string | null;
  status: WordStatus;
} {
  const current = Math.max(0, Math.min(step, LADDER.length - 1));

  if (result === 'good') {
    const next = current + 1;
    if (next >= LADDER.length) {
      return {
        step: LADDER.length,
        intervalDays: 0,
        nextReviewDate: null,
        status: 'mastered',
      };
    }
    return {
      step: next,
      intervalDays: LADDER[next],
      nextReviewDate: addDays(today, LADDER[next]),
      status: 'learning',
    };
  }

  if (result === 'ok') {
    const interval = Math.max(1, Math.floor(LADDER[current] / 2));
    return {
      step: current,
      intervalDays: interval,
      nextReviewDate: addDays(today, interval),
      status: 'learning',
    };
  }

  return {
    step: 0,
    intervalDays: LADDER[0],
    nextReviewDate: addDays(today, LADDER[0]),
    status: 'learning',
  };
}

const plain = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** "bien" / "mas o menos" / "mal" (o good/ok/bad) → resultado. */
export function parseResult(value?: string | null): ReviewResult | null {
  const v = plain(String(value ?? ''));
  if (['bien', 'good', 'si', 'me la acorde'].includes(v)) return 'good';
  if (['mas o menos', 'ok', 'regular', 'masomenos'].includes(v)) return 'ok';
  if (['mal', 'bad', 'no', 'no me la acorde'].includes(v)) return 'bad';
  return null;
}

/** Contexto de uso tal como se dice ("clase", "charla", "trabajo"...). */
export function parseContext(value?: string | null): UsageContext {
  const v = plain(String(value ?? ''));
  if (['clase', 'class', 'club'].includes(v)) return 'class';
  if (['charla', 'chat', 'conversacion'].includes(v)) return 'chat';
  if (['trabajo', 'work', 'laburo'].includes(v)) return 'work';
  if (['desafio', 'challenge'].includes(v)) return 'challenge';
  return 'other';
}

/** El desafio de hablar es practica: no cuenta como uso real. */
export function isRealUsage(context: string): boolean {
  return context !== 'challenge';
}

/** Clave de comparacion de un termino (el texto se guarda como lo escribio). */
export function normalizeTerm(term: string): string {
  return String(term ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lunes (YYYY-MM-DD) de la semana de esa fecha. */
export function weekStartOf(date: string): string {
  const d = new Date(
    Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)),
  );
  const dow = (d.getUTCDay() + 6) % 7; // 0 = lunes
  return addDays(date, -dow);
}

/**
 * Tiempo del desafio segun cuantos ya hizo (no por calendario: si se saltea
 * una semana, no se le acorta el tiempo). null = sin reloj.
 */
export function challengeMinutes(doneCount: number): number | null {
  if (doneCount < 3) return null;
  if (doneCount < 6) return 3;
  if (doneCount < 9) return 2;
  return 1;
}

export const CHALLENGE_TOPICS = [
  'Contá cómo fue tu semana: qué salió bien y qué te costó.',
  'Explicá un proyecto en el que estás trabajando, como si se lo contaras a un colega nuevo.',
  'Por qué querés ir a Nueva Zelanda y cómo te imaginás el primer mes allá.',
  'Contá una anécdota de un entrenamiento o de un partido.',
  'Describí tu negocio de impresión 3D: qué vendés, a quién y qué aprendiste.',
  'Contá algo que aprendiste hace poco y cómo lo aprendiste.',
  'Describí un día típico tuyo, de la mañana a la noche.',
  'Contá un problema que resolviste en el trabajo y cómo lo encaraste.',
  'Recomendá un libro, serie o podcast y explicá por qué vale la pena.',
  'Contá un viaje o una salida que recuerdes bien.',
  'Qué harías distinto si empezaras tu carrera de nuevo.',
  'Presentate como en una entrevista de trabajo: quién sos y qué buscás.',
];

/** Tema de la semana: fijo dentro de la semana, rota a la siguiente. */
export function pickChallengeTopic(weekStart: string): string {
  const days = Math.floor(
    Date.UTC(
      +weekStart.slice(0, 4),
      +weekStart.slice(5, 7) - 1,
      +weekStart.slice(8, 10),
    ) / 86400000,
  );
  const week = Math.floor(days / 7);
  return CHALLENGE_TOPICS[week % CHALLENGE_TOPICS.length];
}

const STATUS_ORDER: Record<string, number> = { learning: 0, new: 1, mastered: 2 };

/**
 * Palabras para el desafio: las que todavia no uso de verdad, primero las que
 * esta aprendiendo, y dentro de cada grupo las mas recientes.
 */
export function pickChallengeWords(
  words: { term: string; status: string; realUses: number; addedDate: string }[],
  max = 5,
): string[] {
  return words
    .filter((w) => w.realUses === 0 && w.status !== 'mastered')
    .sort(
      (a, b) =>
        (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) ||
        b.addedDate.localeCompare(a.addedDate),
    )
    .slice(0, max)
    .map((w) => w.term);
}

export interface VocabStats {
  total: number;
  byStatus: { new: number; learning: number; mastered: number };
  dueToday: number;
  reviews: { total: number; good: number; ok: number; bad: number };
  /** % de repasos en los que se la acordo bien. null sin repasos. */
  recallPct: number | null;
  /** Palabras distintas usadas en contexto real. */
  usedReal: number;
  /** Cantidad de usos reales (una palabra puede tener varios). */
  realUsages: number;
  usedPct: number | null;
  perWeek: { weekStart: string; added: number }[];
}

export function computeStats(
  words: {
    id: string;
    status: string;
    addedDate: string;
    nextReviewDate: string | null;
  }[],
  reviews: { result: string }[],
  usages: { wordId: string; context: string }[],
  today: string,
  weeks = 8,
): VocabStats {
  const byStatus = { new: 0, learning: 0, mastered: 0 };
  for (const w of words) {
    if (w.status in byStatus) byStatus[w.status as WordStatus]++;
  }

  const count = (r: string) => reviews.filter((x) => x.result === r).length;
  const good = count('good');

  const real = usages.filter((u) => isRealUsage(u.context));
  const usedReal = new Set(real.map((u) => u.wordId)).size;

  const thisWeek = weekStartOf(today);
  const perWeek = Array.from({ length: weeks }, (_, i) => {
    const weekStart = addDays(thisWeek, -7 * (weeks - 1 - i));
    const end = addDays(weekStart, 6);
    return {
      weekStart,
      added: words.filter((w) => w.addedDate >= weekStart && w.addedDate <= end)
        .length,
    };
  });

  return {
    total: words.length,
    byStatus,
    dueToday: words.filter(
      (w) => w.nextReviewDate !== null && w.nextReviewDate <= today,
    ).length,
    reviews: {
      total: reviews.length,
      good,
      ok: count('ok'),
      bad: count('bad'),
    },
    recallPct: reviews.length ? Math.round((good / reviews.length) * 100) : null,
    usedReal,
    realUsages: real.length,
    usedPct: words.length ? Math.round((usedReal / words.length) * 100) : null,
    perWeek,
  };
}
