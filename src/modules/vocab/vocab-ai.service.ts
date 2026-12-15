import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import OpenAI from 'openai';
import { PrismaService } from '../../config/prisma.service';
import { AICostService } from '../ai-cost/ai-cost.service';
import { aiJsonParams } from '../../common/ai/ai-model';
import { WORD_KINDS, normalizeTerm } from './vocab-logic';

export interface Candidate {
  term: string;
  kind: string;
  phrase: string | null;
  meaning: string | null;
}

const MAX_TEXT = 40000;
const MAX_PAGES = 12;
const MAX_WORDS = 15;

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function items(raw: string): any[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.items) ? parsed.items : [];
  } catch {
    return [];
  }
}

/** Respuesta del modelo → candidatos limpios y sin repetir. */
export function parseCandidates(raw: string): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const it of items(raw)) {
    const term = str(it?.term);
    if (!term) continue;
    const key = normalizeTerm(term);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      term,
      kind: WORD_KINDS.includes(it?.kind) ? it.kind : 'word',
      phrase: str(it?.phrase),
      meaning: str(it?.meaning),
    });
  }
  return out;
}

/** Frases por palabra, en el orden en que se pidieron. */
export function parseSentences(
  raw: string,
  terms: string[],
): { term: string; sentences: string[] }[] {
  const byTerm = new Map<string, string[]>();
  for (const it of items(raw)) {
    const term = str(it?.term);
    if (!term || !Array.isArray(it?.sentences)) continue;
    byTerm.set(
      normalizeTerm(term),
      it.sentences.map(str).filter((s: string | null): s is string => !!s),
    );
  }
  return terms.map((term) => ({
    term,
    sentences: byTerm.get(normalizeTerm(term)) ?? [],
  }));
}

/**
 * IA del vocabulario: leer el material de la academia y proponer que
 * estudiar, y armar frases con el contexto del usuario. Si OpenAI falla,
 * falla: nunca devuelve una lista inventada.
 */
@Injectable()
export class VocabAiService {
  private readonly logger = new Logger(VocabAiService.name);
  private openai: OpenAI | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly aiCost: AICostService,
  ) {
    if (process.env.OPENAI_API_KEY) {
      this.openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    }
  }

  private client(): OpenAI {
    if (!this.openai) {
      throw new ServiceUnavailableException('La IA no esta configurada');
    }
    return this.openai;
  }

  private async ask(
    userId: string,
    service: string,
    content: OpenAI.Chat.Completions.ChatCompletionContentPart[],
    maxTokens: number,
    effort: 'low' | 'medium',
  ): Promise<string> {
    const openai = this.client();
    try {
      const completion = await openai.chat.completions.create({
        ...aiJsonParams(maxTokens, effort),
        messages: [{ role: 'user', content }],
      });
      await this.aiCost.logFromCompletion(userId, service, completion as any);
      return completion.choices?.[0]?.message?.content ?? '';
    } catch (err) {
      this.logger.error(`${service}: ${(err as Error).message}`);
      throw new ServiceUnavailableException(
        'La IA no respondio. Proba de nuevo en un rato.',
      );
    }
  }

  /** Lee el documento entero (texto o paginas como imagen) y extrae que estudiar. */
  async extract(
    userId: string,
    input: { text?: string | null; images?: string[] | null },
  ): Promise<Candidate[]> {
    this.client();
    const text = str(input.text)?.slice(0, MAX_TEXT) ?? null;
    const images = (input.images || []).filter(Boolean).slice(0, MAX_PAGES);
    if (!text && !images.length) {
      throw new BadRequestException('Falta el texto o las paginas del PDF');
    }

    const prompt = `Sos profesor de ingles de un hispanohablante con nivel avanzado que quiere sonar natural, como un nativo.
Lee TODO el material y extrae el vocabulario que vale la pena estudiar: palabras, frases hechas, phrasal verbs, idioms y slang. Deja afuera lo basico que cualquier estudiante intermedio ya sabe.

Devolve SOLO un objeto JSON con esta forma:
{"items":[{"term":"la palabra o expresion, en su forma base","kind":"word|phrase|phrasal_verb|idiom|slang","phrase":"la frase EXACTA del material donde aparece","meaning":"significado corto, en espaniol rioplatense"}]}

Reglas:
- "phrase" se copia textual del material. Si el termino aparece suelto en una lista, sin frase, va null.
- No inventes terminos que no estan en el material.
- Maximo 40 items, los mas utiles primero.${text ? `\n\nMATERIAL:\n${text}` : ''}`;

    const content: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [
      { type: 'text', text: prompt },
      ...images.map((img) => ({
        type: 'image_url' as const,
        image_url: {
          url: img.startsWith('data:') ? img : `data:image/jpeg;base64,${img}`,
          detail: 'high' as const,
        },
      })),
    ];
    return parseCandidates(
      await this.ask(userId, 'vocab-extract', content, 5000, 'medium'),
    );
  }

  /** Una o dos frases por palabra, hablando de la vida del usuario. */
  async generateSentences(
    userId: string,
    terms: string[],
    context?: string | null,
  ): Promise<{ term: string; sentences: string[] }[]> {
    this.client();
    const list = terms.map((t) => String(t).trim()).filter(Boolean);
    if (!list.length) throw new BadRequestException('Faltan las palabras');
    if (list.length > MAX_WORDS) {
      throw new BadRequestException(`Hasta ${MAX_WORDS} palabras por vez`);
    }

    let personal = str(context);
    if (!personal) {
      const settings = await this.prisma.vocabSettings.findUnique({
        where: { userId },
      });
      personal = str(settings?.personalContext);
    }

    const prompt = `Arma frases en ingles para practicar vocabulario antes de una clase de conversacion.
Para CADA termino escribi 2 frases naturales, en primera persona, como las diria un nativo en una charla (ingles de Australia / Nueva Zelanda cuando aplique). Cortas: una oracion cada una.
${personal ? `Las frases tienen que hablar de la vida de esta persona: ${personal}` : 'Usa situaciones cotidianas: trabajo, entrenamiento, viajes.'}

Terminos:
${list.map((t) => `- ${t}`).join('\n')}

Devolve SOLO un objeto JSON: {"items":[{"term":"el termino tal cual","sentences":["frase 1","frase 2"]}]}`;

    return parseSentences(
      await this.ask(
        userId,
        'vocab-sentences',
        [{ type: 'text', text: prompt }],
        2500,
        'low',
      ),
      list,
    );
  }
}
