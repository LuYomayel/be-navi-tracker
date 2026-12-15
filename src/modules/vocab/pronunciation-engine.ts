import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { decodeCtc } from './pronunciation-logic';

/**
 * Motor de fonemas: wav2vec2 (lv-60, entrenado con fonemas de eSpeak) en ONNX
 * para saber que sonidos se dijeron, y eSpeak NG para saber cuales se esperaban.
 *
 * El modelo pesa ~320 MB en disco y ~450 MB cargado, y este server es
 * compartido: se baja la primera vez que se usa, se carga a demanda y se
 * suelta despues de un rato sin uso.
 */
const MODEL_REPO =
  'https://huggingface.co/onnx-community/wav2vec2-lv-60-espeak-cv-ft-ONNX/resolve/main';
const MODEL_FILE = 'model_int8.onnx';
const MODEL_MIN_BYTES = 300 * 1024 * 1024;
const IDLE_MS = 5 * 60 * 1000;

export const SAMPLE_RATE = 16000;
export const MAX_SECONDS = 20;

/** Donde vive el modelo: fuera del repo en prod (MODELS_DIR), ./models en dev. */
export function modelsDir(): string {
  return process.env.MODELS_DIR || path.join(process.cwd(), 'models');
}

@Injectable()
export class PronunciationEngine {
  private readonly logger = new Logger(PronunciationEngine.name);
  private session: any = null;
  private vocab: Record<string, number> | null = null;
  private loading: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  private dir() {
    return path.join(modelsDir(), 'wav2vec2-phonemes');
  }

  /** Baja modelo y vocabulario si faltan (una sola vez). */
  private async download() {
    const dir = this.dir();
    await fs.promises.mkdir(dir, { recursive: true });
    const files: [string, string, number][] = [
      ['vocab.json', `${MODEL_REPO}/vocab.json`, 1000],
      ['model.onnx', `${MODEL_REPO}/onnx/${MODEL_FILE}`, MODEL_MIN_BYTES],
    ];
    for (const [name, url, minBytes] of files) {
      const dest = path.join(dir, name);
      const size = await fs.promises
        .stat(dest)
        .then((s) => s.size)
        .catch(() => 0);
      if (size >= minBytes) continue;
      this.logger.log(`Bajando ${name} del modelo de fonemas...`);
      const res = await fetch(url);
      if (!res.ok || !res.body) {
        throw new Error(`No se pudo bajar ${name}: HTTP ${res.status}`);
      }
      // A un temporal y rename: un corte a mitad no deja un modelo trunco.
      const tmp = `${dest}.part`;
      const { Readable } = await import('stream');
      const { pipeline } = await import('stream/promises');
      await pipeline(
        Readable.fromWeb(res.body as any),
        fs.createWriteStream(tmp),
      );
      const got = (await fs.promises.stat(tmp)).size;
      if (got < minBytes) {
        await fs.promises.unlink(tmp).catch(() => null);
        throw new Error(`${name} llego incompleto (${got} bytes)`);
      }
      await fs.promises.rename(tmp, dest);
    }
  }

  private async load() {
    if (this.session) return;
    if (!this.loading) {
      this.loading = (async () => {
        await this.download();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const ort = require('onnxruntime-node');
        this.vocab = JSON.parse(
          await fs.promises.readFile(path.join(this.dir(), 'vocab.json'), 'utf8'),
        );
        this.session = await ort.InferenceSession.create(
          path.join(this.dir(), 'model.onnx'),
          { intraOpNumThreads: 2 },
        );
        this.logger.log('Modelo de fonemas cargado');
      })().finally(() => {
        this.loading = null;
      });
    }
    await this.loading;
  }

  private touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.unload(), IDLE_MS);
    this.idleTimer.unref?.();
  }

  /** Suelta el modelo para devolverle la memoria al server. */
  async unload() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const s = this.session;
    this.session = null;
    if (s) {
      await s.release?.().catch(() => null);
      this.logger.log('Modelo de fonemas descargado de memoria');
    }
  }

  /** Fonemas que se escuchan en el audio (PCM mono 16 kHz, -1..1). */
  async recognize(samples: Float32Array): Promise<string[]> {
    await this.load();
    this.touch();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ort = require('onnxruntime-node');

    // El modelo espera media 0 y varianza 1.
    let mean = 0;
    for (let i = 0; i < samples.length; i++) mean += samples[i];
    mean /= samples.length || 1;
    let variance = 0;
    for (let i = 0; i < samples.length; i++) variance += (samples[i] - mean) ** 2;
    const sd = Math.sqrt(variance / (samples.length || 1)) + 1e-7;
    const norm = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) norm[i] = (samples[i] - mean) / sd;

    const out = await this.session.run({
      input_values: new ort.Tensor('float32', norm, [1, norm.length]),
    });
    const logits = out[this.session.outputNames[0]];
    const [, frames, size] = logits.dims as number[];
    const data = logits.data as Float32Array;
    const ids: number[] = [];
    for (let t = 0; t < frames; t++) {
      let best = 0;
      let bestValue = -Infinity;
      for (let k = 0; k < size; k++) {
        const v = data[t * size + k];
        if (v > bestValue) {
          bestValue = v;
          best = k;
        }
      }
      ids.push(best);
    }
    return decodeCtc(ids, this.vocab as Record<string, number>);
  }

  /** Pronunciaciones esperadas (britanica y americana) segun eSpeak, en IPA. */
  async expected(text: string): Promise<string[]> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { phonemize } = require('phonemizer');
    const variants: string[] = [];
    for (const lang of ['en-gb', 'en-us']) {
      const lines: string[] = await phonemize(text, lang);
      const ipa = lines.join(' ').trim();
      if (ipa && !variants.includes(ipa)) variants.push(ipa);
    }
    return variants;
  }
}
