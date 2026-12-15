import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../../config/prisma.service';
import { uploadsDir } from '../printing/photos.service';

/** Charlie: la voz australiana de la biblioteca de ElevenLabs. */
export const DEFAULT_VOICE_ID = 'IKne3meq5aSn9XLyUdCD';
const MAX_CHARS = 400;

export interface AudioWord {
  id: string;
  term: string;
  example?: string | null;
  sourcePhrase?: string | null;
  sentences?: unknown;
  audioTermPath?: string | null;
  audioPhrasePath?: string | null;
  audioPhraseText?: string | null;
}

/** Frase que se graba para una palabra: su ejemplo, o donde la leyo. */
export function phraseToSpeak(word: AudioWord): string | null {
  const own = Array.isArray(word.sentences)
    ? (word.sentences as unknown[]).find(
        (s) => typeof s === 'string' && s.trim(),
      )
    : null;
  const text = (
    word.example ||
    (own as string) ||
    word.sourcePhrase ||
    ''
  ).trim();
  return text ? text.slice(0, MAX_CHARS) : null;
}

/**
 * Como se dice cada palabra: mp3 generado con ElevenLabs (acento australiano)
 * y guardado en el disco de uploads. Sin ELEVENLABS_API_KEY queda apagado y
 * las palabras se guardan sin audio (se puede generar despues).
 */
@Injectable()
export class VocabAudioService {
  private readonly logger = new Logger(VocabAudioService.name);

  constructor(private readonly prisma: PrismaService) {}

  enabled(): boolean {
    return !!process.env.ELEVENLABS_API_KEY;
  }

  /** URL publica absoluta de un audio (los links viajan por MCP y por mail). */
  url(relPath?: string | null): string | null {
    if (!relPath) return null;
    const base = (
      process.env.PUBLIC_API_URL ||
      process.env.MCP_BASE_URL ||
      ''
    ).replace(/\/$/, '');
    return `${base}/uploads/${relPath}`;
  }

  async tts(text: string, voiceId?: string | null): Promise<Buffer> {
    const voice =
      voiceId || process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID;
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': process.env.ELEVENLABS_API_KEY as string,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text,
          model_id: process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2',
        }),
      },
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`ElevenLabs ${res.status}: ${detail.slice(0, 200)}`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 500)
      throw new Error('ElevenLabs devolvio un audio vacio');
    return buffer;
  }

  private async write(relPath: string, buffer: Buffer) {
    const abs = path.join(uploadsDir(), relPath);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, buffer);
  }

  private async unlink(relPath?: string | null) {
    if (!relPath) return;
    await fs.promises
      .unlink(path.join(uploadsDir(), relPath))
      .catch(() => null);
  }

  /**
   * Genera lo que falte: el audio de la palabra sola y el de su frase. Si la
   * frase cambio, se regraba. `force`: true regraba todo, 'term' solo la
   * palabra. Cada grabacion se paga una vez: escuchar sirve el mp3 guardado.
   * El nombre lleva un hash porque /uploads se cachea 7 dias en el celular.
   */
  async ensureAudio<T extends AudioWord>(
    word: T,
    voiceId?: string | null,
    force: boolean | 'term' = false,
  ): Promise<T> {
    if (!this.enabled()) return word;
    const data: Record<string, string | null> = {};
    const hash = (text: string) =>
      createHash('sha1')
        .update(`${voiceId ?? ''}|${text}`)
        .digest('hex')
        .slice(0, 8);

    if (force || !word.audioTermPath) {
      const rel = `vocab/${word.id}-term-${hash(word.term)}.mp3`;
      await this.write(rel, await this.tts(word.term, voiceId));
      if (word.audioTermPath !== rel) await this.unlink(word.audioTermPath);
      data.audioTermPath = rel;
    }

    const phrase = phraseToSpeak(word);
    if (
      phrase &&
      (force === true ||
        phrase !== word.audioPhraseText ||
        !word.audioPhrasePath)
    ) {
      const rel = `vocab/${word.id}-phrase-${hash(phrase)}.mp3`;
      await this.write(rel, await this.tts(phrase, voiceId));
      if (word.audioPhrasePath && word.audioPhrasePath !== rel) {
        await this.unlink(word.audioPhrasePath);
      }
      data.audioPhrasePath = rel;
      data.audioPhraseText = phrase;
    }

    if (!Object.keys(data).length) return word;
    await this.prisma.vocabWord.update({ where: { id: word.id }, data });
    return { ...word, ...data };
  }

  async removeAudio(word: AudioWord) {
    await this.unlink(word.audioTermPath);
    await this.unlink(word.audioPhrasePath);
  }
}
