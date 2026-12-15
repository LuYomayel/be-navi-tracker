import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { VocabService } from './vocab.service';
import { PronunciationTip, VocabAiService } from './vocab-ai.service';

export interface AudioInput {
  audio: string;
  mime?: string | null;
}

/** Consejos por grabacion: mas de tres no se practican. */
const MAX_TIPS = 3;
/** Debajo de esto no es mala pronunciacion: no se entendio la grabacion. */
const UNCLEAR_SCORE = 25;
/** Desde aca los "casi" no se explican: una voz nativa tambien los tiene. */
const GOOD_SCORE = 80;

/**
 * Lo que se hace hablando: el desafio semanal grabado (devuelve que palabras
 * guardadas uso y que sonaria mas natural) y la nota de voz despues de clase
 * (marca como uso real las palabras que cuenta haber usado).
 */
@Injectable()
export class VocabSpeechService {
  private readonly logger = new Logger(VocabSpeechService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly vocab: VocabService,
    private readonly ai: VocabAiService,
  ) {}

  private async terms(userId: string): Promise<string[]> {
    const words = await this.prisma.vocabWord.findMany({
      where: { userId },
      select: { term: true },
    });
    return words.map((w) => w.term);
  }

  async challengeFromAudio(userId: string, input: AudioInput) {
    const challenge = await this.vocab.weeklyChallenge(userId);
    const transcript = await this.ai.transcribe(userId, {
      audio: input.audio,
      mime: input.mime,
      language: 'en',
    });
    const feedback = await this.ai.speakingFeedback(userId, {
      transcript,
      topic: challenge.topic,
      terms: await this.terms(userId),
    });

    const notes = [
      feedback.summary,
      ...feedback.suggestions.map((s) => `"${s.said}" → "${s.better}"`),
    ]
      .filter(Boolean)
      .join('\n');
    const done = await this.vocab.completeChallenge(userId, {
      usedWords: feedback.usedWords,
      notes,
    });

    return {
      transcript,
      usedWords: (done.usedWords as string[]) ?? feedback.usedWords,
      suggestions: feedback.suggestions,
      summary: feedback.summary,
      challenge: done,
    };
  }

  async voiceNote(
    userId: string,
    input: AudioInput & { context?: string | null },
  ) {
    const transcript = await this.ai.transcribe(userId, {
      audio: input.audio,
      mime: input.mime,
    });
    const terms = await this.terms(userId);
    const usages = terms.length
      ? await this.ai.usagesFromNote(userId, { transcript, terms })
      : [];

    let usedReal: number | null = null;
    const marked: { term: string; note: string | null }[] = [];
    for (const u of usages) {
      const r = await this.vocab.markUsed(userId, [u.term], {
        context: input.context || 'class',
        note: u.note,
      });
      if (r.marked.length) {
        marked.push(u);
        usedReal = r.usedReal;
      }
    }
    return { transcript, marked, usedReal };
  }

  /** Evalua la grabacion y explica en castellano las palabras que fallaron. */
  async pronunciation(
    userId: string,
    input: {
      word?: string | null;
      text?: string | null;
      samples: Float32Array;
    },
  ) {
    const result = await this.vocab.evaluatePronunciation(userId, input);
    // Una palabra suelta tiene pocos sonidos: mal dicha ya da muy bajo, y ahi
    // es cuando mas hace falta el consejo. Solo se repite si hubo silencio.
    const unclear =
      result.words.length > 1
        ? result.score < UNCLEAR_SCORE
        : !result.words.some((w) => w.heard);
    const rank = { practice: 0, close: 1, ok: 2 };
    // "a", "to", "the": en una frase se dicen a medias y el modelo marca de
    // mas, asi que no se explican ni quedan en rojo.
    const isShort = (w: { expected: string }) =>
      result.words.length > 1 && w.expected.length <= 2;
    const words = result.words.map((w) =>
      isShort(w) && w.status === 'practice'
        ? { ...w, status: 'close' as const }
        : w,
    );
    const toExplain = words
      .filter(
        (w) =>
          !isShort(w) &&
          (w.status === 'practice' ||
            (w.status === 'close' && result.score < GOOD_SCORE)),
      )
      .sort((a, b) => rank[a.status] - rank[b.status])
      .slice(0, MAX_TIPS);

    let tips: PronunciationTip[] = [];
    if (toExplain.length && !unclear) {
      try {
        tips = await this.ai.pronunciationTips(userId, {
          text: result.text,
          words: toExplain,
        });
      } catch (err) {
        // sin consejos igual sirve: se ven las palabras marcadas
        this.logger.warn(
          `consejos de pronunciacion: ${(err as Error).message}`,
        );
      }
    }
    return { ...result, words, unclear, tips };
  }
}
