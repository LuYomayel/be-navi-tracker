import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import OpenAI, { toFile } from 'openai';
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

const str = (v: unknown) =>
  typeof v === 'string' && v.trim() ? v.trim() : null;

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

export interface SpeakingFeedback {
  usedWords: string[];
  suggestions: { said: string; better: string }[];
  summary: string | null;
}

const TRANSCRIBE_MODEL = 'gpt-4o-transcribe';
// Precio aproximado del modelo de transcripcion (USD por millon de tokens).
const TRANSCRIBE_IN_PER_M = 6;
const TRANSCRIBE_OUT_PER_M = 10;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_SUGGESTIONS = 5;

function parseObject(raw: string): any {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** termino normalizado → termino tal cual esta guardado. */
function knownMap(terms: string[]): Map<string, string> {
  return new Map(terms.map((t) => [normalizeTerm(t), t]));
}

/**
 * Devolucion del desafio de hablar. Solo cuenta como usadas las palabras que
 * el usuario tiene guardadas: lo que invente el modelo se descarta.
 */
export function parseSpeakingFeedback(
  raw: string,
  knownTerms: string[],
): SpeakingFeedback {
  const obj = parseObject(raw);
  const known = knownMap(knownTerms);
  const usedWords: string[] = [];
  for (const u of Array.isArray(obj.used) ? obj.used : []) {
    const term = known.get(normalizeTerm(String(u ?? '')));
    if (term && !usedWords.includes(term)) usedWords.push(term);
  }
  const suggestions: { said: string; better: string }[] = [];
  for (const it of Array.isArray(obj.suggestions) ? obj.suggestions : []) {
    const said = str(it?.said);
    const better = str(it?.better);
    if (said && better) suggestions.push({ said, better });
    if (suggestions.length >= MAX_SUGGESTIONS) break;
  }
  return { usedWords, suggestions, summary: str(obj.summary) };
}

/** Nota de voz "que palabras use" → palabras guardadas + como las uso. */
export function parseUsageNote(
  raw: string,
  knownTerms: string[],
): { term: string; note: string | null }[] {
  const known = knownMap(knownTerms);
  const out: { term: string; note: string | null }[] = [];
  for (const it of items(raw)) {
    const term = known.get(normalizeTerm(String(it?.term ?? '')));
    if (!term || out.some((o) => o.term === term)) continue;
    out.push({ term, note: str(it?.how) });
  }
  return out;
}

export interface PronunciationTip {
  word: string;
  /** Como sono, escrito como se lee en castellano. */
  sounded: string | null;
  /** Como decirla, escrito como se lee en castellano. */
  say: string;
  tip: string | null;
}

/** Simbolos foneticos o sonidos entre barras: al usuario no le dicen nada. */
const PHONETIC = /[\u0250-\u02ffæðøœŋθʌɑɒɔəɛɜɪʊ]|\/[^/\s]{1,4}\//;

/**
 * Consejos en castellano. Lo que venga con simbolos foneticos se descarta, y
 * sin un "decilo asi" legible no hay consejo.
 */
export function parsePronunciationTips(
  raw: string,
  words: string[],
): PronunciationTip[] {
  const plain = (v: unknown) => {
    const t = str(v);
    return t && !PHONETIC.test(t) ? t : null;
  };
  const known = knownMap(words);
  const out: PronunciationTip[] = [];
  for (const it of items(raw)) {
    const word = known.get(normalizeTerm(String(it?.word ?? '')));
    const say = plain(it?.say);
    if (!word || !say || out.some((o) => o.word === word)) continue;
    out.push({ word, sounded: plain(it?.sounded), say, tip: plain(it?.tip) });
  }
  return out;
}

/** Significado que propone la IA. Si no vino nada usable, null: no se inventa. */
export function parseMeaning(raw: string): string | null {
  return str(parseObject(raw).meaning);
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
    effort: 'none' | 'low' | 'medium',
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

  /**
   * Que significa una palabra o expresion recien cargada, en castellano. Si
   * vino con la frase donde aparecio, explica ese uso y no otro.
   */
  async explainMeaning(
    userId: string,
    input: { term: string; phrase?: string | null },
  ): Promise<string | null> {
    this.client();
    const phrase = str(input.phrase);
    const prompt = `Sos profesor de ingles de un argentino con nivel avanzado.
Explica que significa ${phrase ? `"${input.term}" en esta frase: "${phrase}"` : `"${input.term}"`}.
Si es una frase entera, explica la frase completa.

Devolve SOLO un objeto JSON: {"meaning":"..."}
Reglas para "meaning":
- En castellano rioplatense, corto: la traduccion natural (como lo diria un argentino) y, si hace falta, una aclaracion de uso o registro (formal, slang, britanico/australiano). Maximo 25 palabras.
- Si tiene varios sentidos, el que corresponde ${phrase ? 'a la frase' : 'al uso mas comun'}.
- Sin simbolos foneticos.`;
    return parseMeaning(
      await this.ask(
        userId,
        'vocab-meaning',
        [{ type: 'text', text: prompt }],
        400,
        'low',
      ),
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

  // ── Voz ─────────────────────────────────────────────────────────────────

  /** Audio grabado (base64) → texto. Sin `language` el modelo lo detecta. */
  async transcribe(
    userId: string,
    input: { audio?: string | null; mime?: string | null; language?: string },
  ): Promise<string> {
    const openai = this.client();
    const b64 = String(input.audio || '').replace(/^data:[^,]*,/, '');
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.length < 1000) {
      throw new BadRequestException('La grabacion esta vacia o es muy corta');
    }
    if (bytes.length > MAX_AUDIO_BYTES) {
      throw new BadRequestException('La grabacion es muy larga');
    }
    const mime = str(input.mime)?.split(';')[0] || 'audio/webm';
    const ext =
      mime.includes('mp4') || mime.includes('m4a')
        ? 'm4a'
        : mime.includes('mpeg')
          ? 'mp3'
          : mime.includes('wav')
            ? 'wav'
            : mime.includes('ogg')
              ? 'ogg'
              : 'webm';

    let res: any;
    try {
      res = await openai.audio.transcriptions.create({
        file: await toFile(bytes, `audio.${ext}`, { type: mime }),
        model: TRANSCRIBE_MODEL,
        ...(input.language ? { language: input.language } : {}),
      });
    } catch (err) {
      this.logger.error(`vocab-transcribe: ${(err as Error).message}`);
      throw new ServiceUnavailableException(
        'No se pudo transcribir el audio. Proba de nuevo en un rato.',
      );
    }

    const usage = res?.usage;
    if (usage && typeof usage.total_tokens === 'number') {
      const inT = Number(usage.input_tokens) || 0;
      const outT = Number(usage.output_tokens) || 0;
      try {
        await this.aiCost.logCost({
          userId,
          service: 'vocab-transcribe',
          model: TRANSCRIBE_MODEL,
          promptTokens: inT,
          completionTokens: outT,
          totalTokens: usage.total_tokens,
          costUsd:
            (inT * TRANSCRIBE_IN_PER_M + outT * TRANSCRIBE_OUT_PER_M) / 1e6,
        });
      } catch {
        // el costo es informativo: no frena la transcripcion
      }
    }

    const text = str(res?.text);
    if (!text) {
      throw new BadRequestException('No se escucho nada en la grabacion');
    }
    return text;
  }

  /** Desafio de hablar: que palabras guardadas uso y que sonaria mas natural. */
  async speakingFeedback(
    userId: string,
    input: { transcript: string; topic?: string | null; terms: string[] },
  ): Promise<SpeakingFeedback> {
    this.client();
    const prompt = `Sos profesor de ingles de un hispanohablante avanzado que quiere sonar natural (ingles de Australia / Nueva Zelanda).
Esta es la TRANSCRIPCION de lo que dijo hablando ${input.topic ? `sobre: "${input.topic}"` : 'libremente'}:
"""${input.transcript.slice(0, 12000)}"""

Palabras y expresiones que tiene guardadas para practicar:
${input.terms.length ? input.terms.map((t) => `- ${t}`).join('\n') : '(ninguna)'}

Devolve SOLO un objeto JSON:
{"used":["las guardadas que realmente uso, escritas tal cual estan en la lista (cuenta cualquier conjugacion)"],"suggestions":[{"said":"lo que dijo, textual","better":"como lo diria un nativo"}],"summary":"una o dos oraciones en espaniol rioplatense: que salio bien y que practicar"}

Reglas: hasta ${MAX_SUGGESTIONS} sugerencias, solo donde de verdad sonaria mas natural o habia un error. No inventes frases que no dijo. Si no uso ninguna guardada, "used" va vacio.`;
    return parseSpeakingFeedback(
      await this.ask(
        userId,
        'vocab-speaking',
        [{ type: 'text', text: prompt }],
        2500,
        'low',
      ),
      input.terms,
    );
  }

  /** Traduce los sonidos que fallaron a consejos que entiende cualquiera. */
  async pronunciationTips(
    userId: string,
    input: {
      text: string;
      words: { word: string; expected: string; heard: string }[];
    },
  ): Promise<PronunciationTip[]> {
    this.client();
    const prompt = `Ayudas a un argentino a pronunciar mejor en ingles. NO sabe fonetica: jamas uses simbolos foneticos ni terminos tecnicos (nada de "schwa", "fonema", "fricativa", "vocal abierta").
Tenia que decir: "${input.text}"
Un programa comparo los sonidos de estas palabras (los datos en IPA son solo para vos; "se escucho" es aproximado):
${input.words
  .map(
    (w) =>
      `- ${w.word}: esperado ${w.expected} | se escucho ${w.heard || '(nada)'}`,
  )
  .join('\n')}

Devolve SOLO un objeto JSON: {"items":[{"word":"la palabra tal cual","sounded":"como sono, escrito como lo leeria un argentino; null si no se escucho","say":"como decirla, escrito como lo leeria un argentino, en silabas separadas por guion y la fuerte en MAYUSCULAS","tip":"UNA oracion corta en rioplatense (vos) con que hacer distinto"}]}

Reglas:
- "sounded" y "say" usan solo letras del castellano (podes usar "sh" y "z"). Ejemplo de tono: word "laptop", sounded "lábto", say "LÁP-top", tip "Cerrá los labios en las dos P; te comiste la última."
- Un argentino lee la Z igual que la S. Para el "th" de "think" escribi "th" y en el tip aclara: como la Z de los espanioles, con la lengua entre los dientes. Para el "th" de "the" escribi "d" suave.
- "sounded" tiene que poder leerse en voz alta: nada de consonantes amontonadas.
- El tip explica lo que fallo segun los datos, con la boca o comparando con un sonido conocido. No inventes otros errores.
- Si la diferencia es minima, decilo asi.`;
    return parsePronunciationTips(
      await this.ask(
        userId,
        'vocab-pronunciation',
        [{ type: 'text', text: prompt }],
        900,
        'none',
      ),
      input.words.map((w) => w.word),
    );
  }

  /** Nota de voz despues de clase: cuales de las guardadas cuenta que uso. */
  async usagesFromNote(
    userId: string,
    input: { transcript: string; terms: string[] },
  ): Promise<{ term: string; note: string | null }[]> {
    this.client();
    const prompt = `Una persona que estudia ingles grabo una nota de voz (puede estar en espaniol, en ingles o mezclada) contando que palabras o expresiones USO en una clase o charla real.
TRANSCRIPCION:
"""${input.transcript.slice(0, 12000)}"""

Sus palabras guardadas:
${input.terms.map((t) => `- ${t}`).join('\n')}

Devolve SOLO un objeto JSON: {"items":[{"term":"la guardada, tal cual esta en la lista","how":"la frase que dijo con esa palabra, si la cuenta; si no, null"}]}
Inclui solo las guardadas que dice haber usado (o que claramente uso al hablar). Si dice que NO la uso, no va.`;
    return parseUsageNote(
      await this.ask(
        userId,
        'vocab-usage-note',
        [{ type: 'text', text: prompt }],
        1500,
        'low',
      ),
      input.terms,
    );
  }
}
