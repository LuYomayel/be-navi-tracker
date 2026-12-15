/**
 * Logica pura de la evaluacion de pronunciacion: comparar los fonemas que
 * reconocio el modelo (wav2vec2 entrenado con fonemas de eSpeak) contra los
 * que eSpeak dice que tiene la palabra. Sin audio ni modelos aca adentro.
 */

export type PhonemeStatus = 'ok' | 'close' | 'wrong' | 'missing' | 'extra';

export interface PhonemeOp {
  expected: string | null;
  heard: string | null;
  status: PhonemeStatus;
}

export interface PronunciationResult {
  score: number;
  detail: PhonemeOp[];
  /** Sonidos que no salieron: que se esperaba y que se escucho. */
  toPractice: { expected: string; heard: string | null }[];
  heard: string[];
  expected: string[];
}

/** Unidades de mas de un caracter que son UN sonido. */
const UNITS = [
  'tʃ',
  'dʒ',
  'aɪ',
  'aʊ',
  'eɪ',
  'oʊ',
  'əʊ',
  'ɔɪ',
  'ɪə',
  'eə',
  'ʊə',
];

/**
 * Variantes que para el oido son el mismo sonido: se unifican antes de
 * comparar para no marcar como error una diferencia de acento o de notacion.
 */
const SAME: Record<string, string> = {
  ɾ: 't', // flap americano de "water"
  ɚ: 'ə', // schwa con r
  ɝ: 'ɜ',
  ɐ: 'ə',
  r: 'ɹ',
  g: 'ɡ',
  ɫ: 'l',
  əʊ: 'oʊ',
  ʔ: 't',
};

/** Marcas que no son sonidos: acentos, largo, ligaduras, tonos, basura. */
const NOISE = /[ˈˌːˑ͡‿.\d\s|_-]/g;

/** Texto IPA (de eSpeak o tokens del modelo) → lista de sonidos comparables. */
export function splitPhonemes(ipa: string): string[] {
  const clean = String(ipa ?? '')
    .normalize('NFC')
    .replace(NOISE, '');
  const out: string[] = [];
  let i = 0;
  while (i < clean.length) {
    const unit = UNITS.find((u) => clean.startsWith(u, i));
    const raw = unit ?? clean[i];
    i += raw.length;
    // diacriticos sueltos (nasal, aspirado...) se pegan al sonido anterior y se descartan
    if (/[̀-ͯʰ-˿]/.test(raw)) continue;
    out.push(SAME[raw] ?? raw);
  }
  return out;
}

/**
 * Decodificacion CTC voraz: por cada cuadro llega el id mas probable; se
 * colapsan repetidos y se sacan el blanco (<pad>) y los tokens especiales.
 */
export function decodeCtc(
  frameIds: number[],
  vocab: Record<string, number>,
): string[] {
  const byId = new Map<number, string>();
  for (const [tok, id] of Object.entries(vocab)) byId.set(id, tok);
  const out: string[] = [];
  let prev = -1;
  for (const id of frameIds) {
    if (id !== prev) {
      const tok = byId.get(id);
      if (tok && !/^<.*>$|^\[.*\]$|^\|$/.test(tok)) out.push(tok);
    }
    prev = id;
  }
  return out;
}

/** Grupos de sonidos vecinos: confundirlos es "cerca", no un error. */
const NEIGHBOURS = [
  ['ə', 'ʌ', 'ɜ', 'a'],
  ['ɪ', 'i'],
  ['ʊ', 'u'],
  ['ɑ', 'ɒ', 'ɔ'],
  // vocales abiertas: el acento australiano las mueve y el modelo las cruza
  ['ʌ', 'ɑ', 'ɔ'],
  ['æ', 'ɛ', 'e', 'a'],
  ['oʊ', 'ɔ', 'o'],
  ['eɪ', 'e', 'ɛ'],
  ['θ', 'ð'],
  ['s', 'z'],
  ['t', 'd'],
  ['ʃ', 'ʒ'],
  ['n', 'ŋ'],
];

function substitutionCost(a: string, b: string): number {
  if (a === b) return 0;
  return NEIGHBOURS.some((g) => g.includes(a) && g.includes(b)) ? 0.5 : 1;
}

/** Alinea esperado vs escuchado (distancia de edicion con costos por cercania). */
export function alignPhonemes(
  expected: string[],
  heard: string[],
): PhonemeOp[] {
  const n = expected.length;
  const m = heard.length;
  const INS = 1;
  const DEL = 1;
  const cost: number[][] = Array.from({ length: n + 1 }, () =>
    new Array(m + 1).fill(0),
  );
  for (let i = 1; i <= n; i++) cost[i][0] = i * DEL;
  for (let j = 1; j <= m; j++) cost[0][j] = j * INS;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      cost[i][j] = Math.min(
        cost[i - 1][j - 1] + substitutionCost(expected[i - 1], heard[j - 1]),
        cost[i - 1][j] + DEL,
        cost[i][j - 1] + INS,
      );
    }
  }

  const ops: PhonemeOp[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const sub = substitutionCost(expected[i - 1], heard[j - 1]);
      if (cost[i][j] === cost[i - 1][j - 1] + sub) {
        ops.push({
          expected: expected[i - 1],
          heard: heard[j - 1],
          status: sub === 0 ? 'ok' : sub === 0.5 ? 'close' : 'wrong',
        });
        i--;
        j--;
        continue;
      }
    }
    if (i > 0 && cost[i][j] === cost[i - 1][j] + DEL) {
      ops.push({ expected: expected[i - 1], heard: null, status: 'missing' });
      i--;
      continue;
    }
    ops.push({ expected: null, heard: heard[j - 1], status: 'extra' });
    j--;
  }
  return ops.reverse();
}

/** 0-100: sonidos que salieron (cerca vale la mitad), menos los de mas. */
export function scoreAlignment(ops: PhonemeOp[]): number {
  const expected = ops.filter((o) => o.expected !== null).length;
  if (!expected) return 0;
  const hits = ops.reduce(
    (a, o) => a + (o.status === 'ok' ? 1 : o.status === 'close' ? 0.5 : 0),
    0,
  );
  const extras = ops.filter((o) => o.status === 'extra').length;
  const raw = (hits - extras * 0.5) / expected;
  return Math.max(0, Math.min(100, Math.round(raw * 100)));
}

/**
 * Evalua contra varias pronunciaciones validas (britanica y americana) y se
 * queda con la que mejor calza: decir la r final no es un error.
 */
export function evaluatePronunciation(
  expectedVariants: string[],
  heardTokens: string[],
): PronunciationResult {
  const heard = splitPhonemes(heardTokens.join(''));
  let best: PronunciationResult | null = null;

  for (const variant of expectedVariants) {
    const expected = splitPhonemes(variant);
    if (!expected.length) continue;
    const detail = alignPhonemes(expected, heard);
    const score = scoreAlignment(detail);
    if (!best || score > best.score) {
      const seen = new Set<string>();
      const toPractice: { expected: string; heard: string | null }[] = [];
      for (const o of detail) {
        if (o.expected === null || o.status === 'ok' || o.status === 'close')
          continue;
        const key = `${o.expected}>${o.heard ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        toPractice.push({ expected: o.expected, heard: o.heard });
      }
      best = { score, detail, toPractice, heard, expected };
    }
  }

  return best ?? { score: 0, detail: [], toPractice: [], heard, expected: [] };
}

export interface WordFeedback {
  word: string;
  /** ok = salio · close = casi (pocos sonidos mal) · practice = a practicar */
  status: 'ok' | 'close' | 'practice';
  expected: string;
  heard: string;
}

/** Con hasta un tercio de los sonidos mal, la palabra es "casi". */
const CLOSE_MAX_BAD = 1 / 3;

/**
 * Reparte el resultado por palabra, para mostrar palabras y no fonemas.
 * En una frase los sonidos se pegan y cambian ("of the"), asi que se alinean
 * los de cada palabra suelta contra los esperados de la frase entera.
 */
export function wordFeedback(
  words: { word: string; ipa: string }[],
  detail: PhonemeOp[],
): WordFeedback[] {
  if (!words.length) return [];
  const loose: string[] = [];
  const owner: number[] = [];
  words.forEach((w, i) => {
    for (const p of splitPhonemes(w.ipa)) {
      loose.push(p);
      owner.push(i);
    }
  });
  const phrase = detail.flatMap((o) =>
    o.expected === null ? [] : [o.expected],
  );

  // A que palabra pertenece cada sonido esperado de la frase.
  const wordOf: number[] = [];
  let li = 0;
  let last = 0;
  for (const op of alignPhonemes(loose, phrase)) {
    if (op.expected !== null) last = owner[li++];
    if (op.heard !== null) wordOf.push(last);
  }

  const acc = words.map(() => ({ total: 0, bad: 0, expected: '', heard: '' }));
  let pi = 0;
  let current = 0;
  for (const op of detail) {
    if (op.expected !== null) {
      current = wordOf[pi++] ?? current;
      acc[current].total++;
      acc[current].expected += op.expected;
      if (op.status === 'wrong' || op.status === 'missing') acc[current].bad++;
    }
    acc[current].heard += op.heard ?? '';
  }

  return words.map(({ word }, i) => {
    const { total, bad, expected, heard } = acc[i];
    const status =
      !total || !bad
        ? 'ok'
        : bad / total <= CLOSE_MAX_BAD
          ? 'close'
          : 'practice';
    return { word, status, expected, heard };
  });
}
