import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { CompletionsService } from '../completions/completions.service';
import { GoalService } from '../goal/goal.service';
import { addDays } from '../goal/goal-progress';
import { getLocalDateString } from '../../common/utils/date.utils';
import { VocabAudioService } from './vocab-audio.service';
import { VocabAiService } from './vocab-ai.service';
import {
  MAX_SECONDS,
  PronunciationEngine,
  SAMPLE_RATE,
} from './pronunciation-engine';
import { evaluatePronunciation, wordFeedback } from './pronunciation-logic';
import {
  LADDER,
  WORD_KINDS,
  challengeMinutes,
  computeStats,
  isRealUsage,
  nextReview,
  normalizeTerm,
  parseContext,
  parseResult,
  pickChallengeTopic,
  pickChallengeWords,
  weekStartOf,
} from './vocab-logic';

/** Clave del objetivo que avanza con las palabras usadas en contexto real. */
export const GOAL_KEY = 'vocab-usadas';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HABIT_RE = /ingl[eé]s|english/i;

export interface WordInput {
  term: string;
  kind?: string | null;
  sourcePhrase?: string | null;
  source?: string | null;
  meaning?: string | null;
  example?: string | null;
  sentences?: string[] | null;
  classDate?: string | null;
}

export type WordFilter =
  | 'all'
  | 'new'
  | 'learning'
  | 'mastered'
  | 'used'
  | 'unused'
  | 'due';

const clean = (v?: string | null) => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || null;
};

const cleanSentences = (v?: unknown): string[] | null => {
  if (!Array.isArray(v)) return null;
  const list = v
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : null;
};

@Injectable()
export class VocabService {
  private readonly logger = new Logger(VocabService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly completions: CompletionsService,
    private readonly goals: GoalService,
    private readonly audio: VocabAudioService,
    private readonly engine: PronunciationEngine,
    private readonly ai: VocabAiService,
  ) {}

  /** La palabra como la ven la app y las tools: con los links al audio. */
  view<
    T extends {
      audioTermPath?: string | null;
      audioPhrasePath?: string | null;
    },
  >(word: T) {
    return {
      ...word,
      audioTermUrl: this.audio.url(word.audioTermPath),
      audioPhraseUrl: this.audio.url(word.audioPhrasePath),
    };
  }

  // ── Palabras ────────────────────────────────────────────────────────────

  /**
   * Busca una palabra por id o por texto: exacto primero, despues parcial. Si
   * el texto calza con varias no adivina: pide que aclare.
   */
  async findWord(userId: string, ref: string) {
    const key = normalizeTerm(ref);
    if (!key) throw new BadRequestException('Falta la palabra');
    const all = await this.prisma.vocabWord.findMany({ where: { userId } });
    const exact =
      all.find((w) => w.id === ref) ||
      all.find((w) => normalizeTerm(w.term) === key);
    if (exact) return exact;
    const partial = all.filter((w) => normalizeTerm(w.term).includes(key));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) {
      throw new BadRequestException(
        `"${ref}" puede ser: ${partial.map((w) => w.term).join(', ')}. Decime cual.`,
      );
    }
    throw new NotFoundException(`No tenes guardada "${ref}"`);
  }

  private wordData(dto: WordInput) {
    const data: Record<string, any> = {};
    if (dto.kind !== undefined && dto.kind !== null) {
      data.kind = WORD_KINDS.includes(dto.kind) ? dto.kind : 'word';
    }
    for (const k of ['sourcePhrase', 'source', 'meaning', 'example'] as const) {
      if (dto[k] !== undefined) data[k] = clean(dto[k]);
    }
    if (dto.sentences !== undefined)
      data.sentences = cleanSentences(dto.sentences);
    if (dto.classDate !== undefined) {
      const date = clean(dto.classDate);
      if (date && !DATE_RE.test(date)) {
        throw new BadRequestException('Fecha de clase invalida (YYYY-MM-DD)');
      }
      data.classDate = date;
    }
    return data;
  }

  /**
   * Carga una palabra o expresion. Si ya estaba, completa lo que se mande sin
   * duplicarla ni reiniciarle el repaso. Genera el audio y marca el habito.
   */
  async addWord(userId: string, dto: WordInput) {
    const term = String(dto?.term ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!term) throw new BadRequestException('Falta la palabra o expresion');
    if (term.length > 180) {
      throw new BadRequestException(
        'Es demasiado larga para una palabra o expresion',
      );
    }

    const today = getLocalDateString();
    const all = await this.prisma.vocabWord.findMany({ where: { userId } });
    const existing = all.find(
      (w) => normalizeTerm(w.term) === normalizeTerm(term),
    );

    const data = this.wordData(dto);
    let word: any;
    if (existing) {
      // Lo que no se mando (o vino vacio) no pisa lo que ya tenia.
      const patch = Object.fromEntries(
        Object.entries(data).filter(([, v]) => v !== null),
      );
      word = Object.keys(patch).length
        ? await this.prisma.vocabWord.update({
            where: { id: existing.id },
            data: patch,
          })
        : existing;
    } else {
      word = await this.prisma.vocabWord.create({
        data: {
          userId,
          term,
          kind: 'word',
          ...data,
          status: 'new',
          step: 0,
          addedDate: today,
          nextReviewDate: addDays(today, LADDER[0]),
        },
      });
    }

    // Significado y audio en paralelo: los dos son a prueba de fallos.
    const [meaning, withAudio] = await Promise.all([
      this.autoMeaning(userId, word),
      this.withAudio(userId, word),
    ]);
    word = withAudio;
    if (meaning) {
      await this.prisma.vocabWord.update({
        where: { id: word.id },
        data: { meaning },
      });
      word = { ...word, meaning };
    }
    await this.markHabit(userId, today);
    return { created: !existing, word: this.view(word) };
  }

  /**
   * Si la palabra no tiene significado se lo pide a la IA. Si la IA falla la
   * palabra queda guardada igual, sin significado: nunca uno inventado.
   */
  private async autoMeaning(userId: string, word: any): Promise<string | null> {
    if (word.meaning) return null;
    try {
      return await this.ai.explainMeaning(userId, {
        term: word.term,
        phrase: word.sourcePhrase,
      });
    } catch (err) {
      this.logger.warn(
        `Sin significado para "${word.term}": ${(err as Error).message}`,
      );
      return null;
    }
  }

  /** Audio a prueba de fallos: si ElevenLabs no responde, la palabra queda igual. */
  private async withAudio(
    userId: string,
    word: any,
    force: boolean | 'term' = false,
  ) {
    try {
      const settings = await this.prisma.vocabSettings.findUnique({
        where: { userId },
      });
      return await this.audio.ensureAudio(word, settings?.voiceId, force);
    } catch (err) {
      this.logger.warn(
        `Sin audio para "${word.term}": ${(err as Error).message}`,
      );
      return word;
    }
  }

  async updateWord(userId: string, ref: string, dto: Partial<WordInput>) {
    const word = await this.findWord(userId, ref);
    const data = this.wordData(dto as WordInput);
    if (dto.term !== undefined) {
      const term = String(dto.term).replace(/\s+/g, ' ').trim();
      if (!term) throw new BadRequestException('Falta la palabra o expresion');
      data.term = term;
    }
    let updated: any = Object.keys(data).length
      ? await this.prisma.vocabWord.update({ where: { id: word.id }, data })
      : word;
    // El formulario manda siempre el termino: solo se regraba si cambio.
    const termChanged = !!data.term && data.term !== word.term;
    updated = await this.withAudio(
      userId,
      updated,
      termChanged ? 'term' : false,
    );
    return this.view(updated);
  }

  async deleteWord(userId: string, ref: string) {
    const word = await this.findWord(userId, ref);
    await this.audio.removeAudio(word);
    await this.prisma.vocabWord.delete({ where: { id: word.id } });
    await this.syncGoal(userId);
    return { deleted: true, term: word.term };
  }

  /** Genera el audio que falte (una palabra, o todas las que no tienen). */
  async generateAudio(userId: string, ref?: string | null, force = false) {
    if (!this.audio.enabled()) {
      throw new BadRequestException(
        'El audio esta apagado: falta ELEVENLABS_API_KEY en el servidor',
      );
    }
    const words = ref
      ? [await this.findWord(userId, ref)]
      : await this.prisma.vocabWord.findMany({ where: { userId } });
    const settings = await this.prisma.vocabSettings.findUnique({
      where: { userId },
    });
    let generated = 0;
    const failed: string[] = [];
    for (const w of words) {
      try {
        const after = await this.audio.ensureAudio(w, settings?.voiceId, force);
        if (after !== w) generated++;
      } catch (err) {
        failed.push(`${w.term}: ${(err as Error).message}`);
      }
    }
    return { total: words.length, generated, failed };
  }

  async list(
    userId: string,
    opts: { filter?: WordFilter; search?: string; classDate?: string } = {},
  ) {
    const today = getLocalDateString();
    const words = await this.prisma.vocabWord.findMany({
      where: {
        userId,
        ...(opts.classDate ? { classDate: opts.classDate } : {}),
      },
      include: { usages: { select: { context: true, date: true } } },
      orderBy: { createdAt: 'desc' },
    });
    const filter = opts.filter || 'all';
    const search = normalizeTerm(opts.search || '');
    return words
      .map((w) => {
        const { usages, ...rest } = w;
        const real = usages.filter((u) => isRealUsage(u.context));
        return {
          ...this.view(rest),
          realUses: real.length,
          lastUsedDate:
            real
              .map((u) => u.date)
              .sort()
              .pop() ?? null,
          due: rest.nextReviewDate !== null && rest.nextReviewDate <= today,
        };
      })
      .filter((w) => {
        if (search && !normalizeTerm(w.term).includes(search)) return false;
        if (filter === 'used') return w.realUses > 0;
        if (filter === 'unused') return w.realUses === 0;
        if (filter === 'due') return w.due;
        if (filter === 'all') return true;
        return w.status === filter;
      });
  }

  /** Palabras cargadas un dia (por defecto ayer): el repaso de la maniana. */
  async wordsOfDay(userId: string, date?: string | null) {
    const day = date || addDays(getLocalDateString(), -1);
    if (!DATE_RE.test(day)) {
      throw new BadRequestException('Fecha invalida (YYYY-MM-DD)');
    }
    const words = await this.prisma.vocabWord.findMany({
      where: { userId, addedDate: day },
      orderBy: { createdAt: 'asc' },
    });
    return { date: day, words: words.map((w) => this.view(w)) };
  }

  // ── Repaso espaciado ────────────────────────────────────────────────────

  /** Las que tocan hoy (o quedaron atrasadas), las mas atrasadas primero. */
  async dueToday(userId: string) {
    const today = getLocalDateString();
    const words = await this.prisma.vocabWord.findMany({
      where: { userId, nextReviewDate: { lte: today } },
      orderBy: [{ nextReviewDate: 'asc' }, { createdAt: 'asc' }],
    });
    return words.map((w) => this.view(w));
  }

  async answerReview(userId: string, ref: string, resultText: string) {
    const result = parseResult(resultText);
    if (!result) {
      throw new BadRequestException(
        'El resultado tiene que ser: bien, mas o menos o mal',
      );
    }
    const word = await this.findWord(userId, ref);
    const today = getLocalDateString();
    const next = nextReview(word.step, result, today);

    await this.prisma.vocabReview.create({
      data: {
        userId,
        wordId: word.id,
        date: today,
        result,
        intervalDays: next.intervalDays,
        nextReviewDate: next.nextReviewDate,
      },
    });
    await this.prisma.vocabWord.update({
      where: { id: word.id },
      data: {
        step: next.step,
        status: next.status,
        nextReviewDate: next.nextReviewDate,
      },
    });

    const remaining = await this.prisma.vocabWord.count({
      where: { userId, nextReviewDate: { lte: today } },
    });
    // El repaso del dia esta hecho cuando no queda ninguna pendiente.
    const habitMarked =
      remaining === 0 ? await this.markHabit(userId, today) : false;

    return {
      term: word.term,
      result,
      status: next.status,
      intervalDays: next.intervalDays,
      nextReviewDate: next.nextReviewDate,
      remaining,
      habitMarked,
    };
  }

  // ── Uso real ────────────────────────────────────────────────────────────

  async markUsed(
    userId: string,
    refs: string[],
    opts: {
      date?: string | null;
      context?: string | null;
      note?: string | null;
    },
  ) {
    const date = opts.date || getLocalDateString();
    if (!DATE_RE.test(date)) {
      throw new BadRequestException('Fecha invalida (YYYY-MM-DD)');
    }
    const context = parseContext(opts.context);
    const note = clean(opts.note);
    const marked: string[] = [];
    const notFound: string[] = [];

    for (const ref of refs.map((r) => String(r).trim()).filter(Boolean)) {
      let word;
      try {
        word = await this.findWord(userId, ref);
      } catch {
        notFound.push(ref);
        continue;
      }
      await this.prisma.vocabUsage.create({
        data: { userId, wordId: word.id, date, context, note },
      });
      marked.push(word.term);
    }

    const usedReal = marked.length ? await this.syncGoal(userId) : null;
    return { marked, notFound, date, context, usedReal };
  }

  async usages(userId: string, ref: string) {
    const word = await this.findWord(userId, ref);
    return this.prisma.vocabUsage.findMany({
      where: { userId, wordId: word.id },
      orderBy: { date: 'desc' },
    });
  }

  /**
   * Avance del objetivo = palabras distintas usadas en contexto real. Lo lleva
   * el objetivo que tenga la clave `vocab-usadas`; si no hay ninguno, nada.
   */
  private async syncGoal(userId: string): Promise<number> {
    const usages = await this.prisma.vocabUsage.findMany({
      where: { userId },
      select: { wordId: true, context: true },
    });
    const value = new Set(
      usages.filter((u) => isRealUsage(u.context)).map((u) => u.wordId),
    ).size;
    try {
      await this.goals.syncExternal(userId, GOAL_KEY, { value });
    } catch (err) {
      if (!(err instanceof NotFoundException)) {
        this.logger.warn(
          `No se actualizo el objetivo: ${(err as Error).message}`,
        );
      }
    }
    return value;
  }

  // ── Habito conectado ────────────────────────────────────────────────────

  /**
   * Marca solo el habito de ingles del dia. Nunca rompe la carga: si no hay
   * habito o falla, se loguea y sigue.
   */
  /** Devuelve si el habito quedo marcado (false = no hay habito o fallo). */
  private async markHabit(userId: string, date: string): Promise<boolean> {
    try {
      const habitId = await this.resolveHabit(userId);
      if (!habitId) return false;
      const done = await this.prisma.dailyCompletion.findUnique({
        where: { activityId_date: { activityId: habitId, date } },
      });
      if (done?.completed) return true;
      await this.completions.toggle(habitId, date, userId);
      return true;
    } catch (err) {
      this.logger.warn(`No se marco el habito: ${(err as Error).message}`);
      return false;
    }
  }

  /** El habito elegido en ajustes, o el primero que hable de ingles. */
  private async resolveHabit(userId: string): Promise<string | null> {
    const settings = await this.prisma.vocabSettings.findUnique({
      where: { userId },
    });
    if (settings?.habitId) {
      const alive = await this.prisma.activity.findFirst({
        where: { id: settings.habitId, userId, archived: false },
        select: { id: true },
      });
      if (alive) return alive.id;
    }
    const habits = await this.prisma.activity.findMany({
      where: { userId, archived: false },
      select: { id: true, name: true },
    });
    const match = habits.find((h) => HABIT_RE.test(h.name));
    if (!match) return null;
    await this.prisma.vocabSettings.upsert({
      where: { userId },
      create: { userId, habitId: match.id },
      update: { habitId: match.id },
    });
    return match.id;
  }

  // ── Clase ───────────────────────────────────────────────────────────────

  /** Palabras preparadas para una clase. Sin fecha: la proxima que tenga. */
  async prepareClass(userId: string, date?: string | null) {
    let classDate = clean(date);
    if (classDate && !DATE_RE.test(classDate)) {
      throw new BadRequestException('Fecha invalida (YYYY-MM-DD)');
    }
    if (!classDate) {
      const next = await this.prisma.vocabWord.findFirst({
        where: { userId, classDate: { gte: getLocalDateString() } },
        orderBy: { classDate: 'asc' },
      });
      if (!next?.classDate) return { classDate: null, words: [] };
      classDate = next.classDate;
    }
    const words = await this.prisma.vocabWord.findMany({
      where: { userId, classDate },
      orderBy: { createdAt: 'asc' },
    });
    return { classDate, words: words.map((w) => this.view(w)) };
  }

  // ── Desafio de hablar ───────────────────────────────────────────────────

  /** El desafio de esta semana (se crea la primera vez que se pide). */
  /** Palabras guardadas que conviene meter en el desafio (las sin usar primero). */
  private async challengeWords(userId: string): Promise<string[]> {
    const words = await this.prisma.vocabWord.findMany({
      where: { userId },
      include: { usages: { select: { context: true } } },
    });
    return pickChallengeWords(
      words.map((w) => ({
        term: w.term,
        status: w.status,
        addedDate: w.addedDate,
        realUses: (w.usages || []).filter((u) => isRealUsage(u.context)).length,
      })),
    );
  }

  async weeklyChallenge(userId: string, opts: { topic?: string | null } = {}) {
    const weekStart = weekStartOf(getLocalDateString());
    const existing = await this.prisma.speakingChallenge.findUnique({
      where: { userId_weekStart: { userId, weekStart } },
    });
    const topic = clean(opts.topic);
    if (existing) {
      if (topic && existing.status === 'pending' && topic !== existing.topic) {
        return this.prisma.speakingChallenge.update({
          where: { id: existing.id },
          data: { topic },
        });
      }
      // Nacio sin palabras (se abrio la pantalla antes de cargar ninguna):
      // en cuanto hay guardadas, se suman.
      const empty = !Array.isArray(existing.words) || !existing.words.length;
      if (existing.status === 'pending' && empty) {
        const picked = await this.challengeWords(userId);
        if (picked.length) {
          return this.prisma.speakingChallenge.update({
            where: { id: existing.id },
            data: { words: picked },
          });
        }
      }
      return existing;
    }

    const done = await this.prisma.speakingChallenge.count({
      where: { userId, status: 'done' },
    });
    return this.prisma.speakingChallenge.create({
      data: {
        userId,
        weekStart,
        topic: topic || pickChallengeTopic(weekStart),
        words: await this.challengeWords(userId),
        minutes: challengeMinutes(done),
        status: 'pending',
      },
    });
  }

  /** Cierra el desafio de la semana. Lo usado ahi es practica, no uso real. */
  async completeChallenge(
    userId: string,
    opts: { usedWords?: string[]; notes?: string | null },
  ) {
    const today = getLocalDateString();
    const weekStart = weekStartOf(today);
    const challenge = await this.prisma.speakingChallenge.findUnique({
      where: { userId_weekStart: { userId, weekStart } },
    });
    if (!challenge) {
      throw new NotFoundException('Todavia no hay desafio esta semana');
    }

    const used: string[] = [];
    if (opts.usedWords?.length) {
      const r = await this.markUsed(userId, opts.usedWords, {
        date: today,
        context: 'challenge',
      });
      used.push(...r.marked);
    }

    return this.prisma.speakingChallenge.update({
      where: { id: challenge.id },
      data: {
        status: 'done',
        doneDate: today,
        usedWords: used,
        notes: clean(opts.notes),
      },
    });
  }

  // ── Pronunciacion ───────────────────────────────────────────────────────

  /**
   * Compara lo que dijo (PCM mono 16 kHz) con los sonidos esperados y guarda
   * el puntaje para ver la evolucion.
   */
  async evaluatePronunciation(
    userId: string,
    input: {
      word?: string | null;
      text?: string | null;
      samples: Float32Array;
    },
  ) {
    const samples = input.samples;
    if (!samples || samples.length < SAMPLE_RATE * 0.3) {
      throw new BadRequestException('La grabacion es demasiado corta');
    }
    if (samples.length > SAMPLE_RATE * MAX_SECONDS) {
      throw new BadRequestException(
        `La grabacion es demasiado larga (max ${MAX_SECONDS} segundos)`,
      );
    }
    const word = input.word ? await this.findWord(userId, input.word) : null;
    const text = clean(input.text) || word?.term;
    if (!text) throw new BadRequestException('Falta que habia que decir');

    const [expected, heard] = await Promise.all([
      this.engine.expected(text),
      this.engine.recognize(samples),
    ]);
    const result = evaluatePronunciation(expected, heard);

    const attempt = await this.prisma.pronunciationAttempt.create({
      data: {
        userId,
        wordId: word?.id ?? null,
        text,
        date: getLocalDateString(),
        score: result.score,
        detail: result.detail as any,
      },
    });
    const words = await Promise.all(
      text
        .split(/\s+/)
        .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
        .filter(Boolean)
        .map(async (w) => ({
          word: w,
          ipa: (await this.engine.expected(w))[0] ?? '',
        })),
    );
    return {
      id: attempt.id,
      text,
      ...result,
      words: wordFeedback(words, result.detail),
    };
  }

  async pronunciationHistory(userId: string, ref?: string | null, take = 30) {
    const word = ref ? await this.findWord(userId, ref) : null;
    return this.prisma.pronunciationAttempt.findMany({
      where: { userId, ...(word ? { wordId: word.id } : {}) },
      orderBy: { createdAt: 'desc' },
      take,
      select: { id: true, wordId: true, text: true, date: true, score: true },
    });
  }

  /**
   * Lo de ingles para el briefing de la maniana: las palabras de ayer para
   * releer, cuantas tocan repasar y, si hoy hay clase, las preparadas.
   */
  async briefingSummary(userId: string, date: string) {
    const [yesterday, classWords, due] = await Promise.all([
      this.prisma.vocabWord.findMany({
        where: { userId, addedDate: addDays(date, -1) },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.vocabWord.findMany({
        where: { userId, classDate: date },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.vocabWord.count({
        where: { userId, nextReviewDate: { lte: date } },
      }),
    ]);
    if (!yesterday.length && !classWords.length && !due) return null;
    return {
      yesterday: yesterday.map((w) => ({
        term: w.term,
        phrase: w.sourcePhrase,
        meaning: w.meaning,
        audioUrl: this.audio.url(w.audioTermPath),
      })),
      due,
      classToday: classWords.map((w) => ({
        term: w.term,
        sentences: Array.isArray(w.sentences) ? (w.sentences as string[]) : [],
      })),
    };
  }

  // ── Estadisticas y ajustes ──────────────────────────────────────────────

  async stats(userId: string) {
    const today = getLocalDateString();
    const [words, reviews, usages, challengesDone, attempts] =
      await Promise.all([
        this.prisma.vocabWord.findMany({
          where: { userId },
          select: {
            id: true,
            status: true,
            addedDate: true,
            nextReviewDate: true,
          },
        }),
        this.prisma.vocabReview.findMany({
          where: { userId },
          select: { result: true },
        }),
        this.prisma.vocabUsage.findMany({
          where: { userId },
          select: { wordId: true, context: true },
        }),
        this.prisma.speakingChallenge.count({
          where: { userId, status: 'done' },
        }),
        this.prisma.pronunciationAttempt.findMany({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: { score: true },
        }),
      ]);
    return {
      ...computeStats(words, reviews, usages, today),
      challengesDone,
      pronunciationAvg: attempts.length
        ? Math.round(
            attempts.reduce((a, p) => a + p.score, 0) / attempts.length,
          )
        : null,
    };
  }

  async getSettings(userId: string) {
    const s = await this.prisma.vocabSettings.findUnique({ where: { userId } });
    return {
      habitId: s?.habitId ?? null,
      voiceId: s?.voiceId ?? null,
      personalContext: s?.personalContext ?? null,
      audioEnabled: this.audio.enabled(),
    };
  }

  async updateSettings(
    userId: string,
    dto: {
      habitId?: string | null;
      voiceId?: string | null;
      personalContext?: string | null;
    },
  ) {
    const data: Record<string, string | null> = {};
    for (const k of ['habitId', 'voiceId', 'personalContext'] as const) {
      if (dto[k] !== undefined) data[k] = clean(dto[k]);
    }
    await this.prisma.vocabSettings.upsert({
      where: { userId },
      create: { userId, ...data },
      update: data,
    });
    return this.getSettings(userId);
  }
}
