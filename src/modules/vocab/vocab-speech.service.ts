import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { VocabService } from './vocab.service';
import { VocabAiService } from './vocab-ai.service';

export interface AudioInput {
  audio: string;
  mime?: string | null;
}

/**
 * Lo que se hace hablando: el desafio semanal grabado (devuelve que palabras
 * guardadas uso y que sonaria mas natural) y la nota de voz despues de clase
 * (marca como uso real las palabras que cuenta haber usado).
 */
@Injectable()
export class VocabSpeechService {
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
}
