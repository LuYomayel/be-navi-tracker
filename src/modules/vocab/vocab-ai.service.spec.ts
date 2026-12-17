import { ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import {
  VocabAiService,
  parseCandidates,
  parseSentences,
  parseSpeakingFeedback,
  parseUsageNote,
  parsePronunciationTips,
  parseMeaning,
} from './vocab-ai.service';

describe('vocab-ai', () => {
  describe('parseMeaning', () => {
    it('devuelve el significado limpio', () => {
      expect(parseMeaning('{"meaning":"  a fondo, completo  "}')).toBe(
        'a fondo, completo',
      );
    });

    it('respuesta rota o vacia: null, nunca un texto inventado', () => {
      expect(parseMeaning('no es json')).toBeNull();
      expect(parseMeaning('{"meaning":"   "}')).toBeNull();
      expect(parseMeaning('{}')).toBeNull();
    });
  });

  describe('explainMeaning', () => {
    const aiCost = { logFromCompletion: jest.fn() };
    const build = (create: jest.Mock) => {
      const s = new VocabAiService({} as any, aiCost as any);
      (s as any).openai = { chat: { completions: { create } } };
      return s;
    };

    beforeEach(() => jest.clearAllMocks());

    it('manda el termino y la frase, devuelve el significado y loguea el costo', async () => {
      const create = jest.fn().mockResolvedValue({
        choices: [{ message: { content: '{"meaning":"aunque con dudas"}' } }],
      });
      const r = await build(create).explainMeaning('u1', {
        term: 'albeit',
        phrase: 'He nods, albeit hesitantly.',
      });
      expect(r).toBe('aunque con dudas');
      const sent = JSON.stringify(create.mock.calls[0][0].messages);
      expect(sent).toContain('albeit');
      expect(sent).toContain('He nods, albeit hesitantly.');
      expect(aiCost.logFromCompletion).toHaveBeenCalledWith(
        'u1',
        'vocab-meaning',
        expect.anything(),
      );
    });

    it('sin frase igual explica el termino', async () => {
      const create = jest.fn().mockResolvedValue({
        choices: [{ message: { content: '{"meaning":"tarde (slang australiano)"}' } }],
      });
      expect(await build(create).explainMeaning('u1', { term: 'arvo' })).toBe(
        'tarde (slang australiano)',
      );
    });

    it('si la IA falla avisa, no inventa', async () => {
      const create = jest.fn().mockRejectedValue(new Error('timeout'));
      await expect(
        build(create).explainMeaning('u1', { term: 'arvo' }),
      ).rejects.toThrow(ServiceUnavailableException);
    });
  });

  describe('parseCandidates', () => {
    it('normaliza la lista y descarta lo que no tiene termino', () => {
      const r = parseCandidates(
        JSON.stringify({
          items: [
            { term: ' get away with ', kind: 'phrasal_verb', phrase: 'He got away with it.', meaning: 'salirse con la suya' },
            { term: '', kind: 'word' },
            { term: 'arvo', kind: 'cualquiera' },
          ],
        }),
      );
      expect(r).toEqual([
        { term: 'get away with', kind: 'phrasal_verb', phrase: 'He got away with it.', meaning: 'salirse con la suya' },
        { term: 'arvo', kind: 'word', phrase: null, meaning: null },
      ]);
    });

    it('saca repetidos sin importar mayusculas', () => {
      const r = parseCandidates(
        JSON.stringify({ items: [{ term: 'Arvo' }, { term: 'arvo' }] }),
      );
      expect(r).toHaveLength(1);
    });

    it('respuesta rota: lista vacia', () => {
      expect(parseCandidates('no es json')).toEqual([]);
      expect(parseCandidates('{"otra":1}')).toEqual([]);
    });
  });

  describe('parseSentences', () => {
    it('devuelve las frases de cada palabra pedida', () => {
      const r = parseSentences(
        JSON.stringify({
          items: [
            { term: 'arvo', sentences: ['See you this arvo.', '  ', 'I train in the arvo.'] },
            { term: 'no pedida', sentences: ['x'] },
          ],
        }),
        ['Arvo', 'reckon'],
      );
      expect(r).toEqual([
        { term: 'Arvo', sentences: ['See you this arvo.', 'I train in the arvo.'] },
        { term: 'reckon', sentences: [] },
      ]);
    });
  });

  describe('VocabAiService', () => {
    const aiCost = { logFromCompletion: jest.fn() };
    const prisma = {
      vocabSettings: {
        findUnique: jest.fn().mockResolvedValue({ personalContext: 'dev, calistenia, NZ' }),
      },
    };
    const build = (create?: jest.Mock) => {
      const s = new VocabAiService(prisma as any, aiCost as any);
      (s as any).openai = create ? { chat: { completions: { create } } } : null;
      return s;
    };

    beforeEach(() => jest.clearAllMocks());

    it('sin OpenAI configurado avisa en vez de inventar', async () => {
      await expect(build().extract('u1', { text: 'hola' })).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('extract exige texto o paginas', async () => {
      await expect(build(jest.fn()).extract('u1', {})).rejects.toThrow(
        BadRequestException,
      );
    });

    it('extract manda el texto, devuelve candidatos y loguea el costo', async () => {
      const create = jest.fn().mockResolvedValue({
        choices: [{ message: { content: '{"items":[{"term":"arvo","kind":"slang"}]}' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      const r = await build(create).extract('u1', { text: 'See you this arvo' });
      expect(r).toEqual([{ term: 'arvo', kind: 'slang', phrase: null, meaning: null }]);
      expect(JSON.stringify(create.mock.calls[0][0].messages)).toContain('See you this arvo');
      expect(aiCost.logFromCompletion).toHaveBeenCalledWith('u1', 'vocab-extract', expect.anything());
    });

    it('si la IA falla no devuelve datos inventados', async () => {
      const create = jest.fn().mockRejectedValue(new Error('timeout'));
      await expect(build(create).extract('u1', { text: 'x' })).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('generateSentences usa el contexto personal guardado', async () => {
      const create = jest.fn().mockResolvedValue({
        choices: [{ message: { content: '{"items":[{"term":"arvo","sentences":["I train in the arvo."]}]}' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      const r = await build(create).generateSentences('u1', ['arvo']);
      expect(r).toEqual([{ term: 'arvo', sentences: ['I train in the arvo.'] }]);
      expect(JSON.stringify(create.mock.calls[0][0].messages)).toContain('dev, calistenia, NZ');
    });

    it('generateSentences: el contexto que se manda pisa al guardado', async () => {
      const create = jest.fn().mockResolvedValue({
        choices: [{ message: { content: '{"items":[]}' } }],
      });
      await build(create).generateSentences('u1', ['arvo'], 'mudanza a Auckland');
      const sent = JSON.stringify(create.mock.calls[0][0].messages);
      expect(sent).toContain('mudanza a Auckland');
      expect(sent).not.toContain('calistenia');
    });
  });

  describe('parseSpeakingFeedback', () => {
    it('solo cuenta palabras que estan guardadas y limpia las sugerencias', () => {
      const r = parseSpeakingFeedback(
        JSON.stringify({
          used: ['Arvo', 'inventada', 'arvo'],
          suggestions: [
            { said: 'I have heaps of works', better: 'I have heaps of work' },
            { said: '', better: 'x' },
          ],
          summary: ' Se entendio todo. ',
        }),
        ['arvo', 'to reckon'],
      );
      expect(r).toEqual({
        usedWords: ['arvo'],
        suggestions: [{ said: 'I have heaps of works', better: 'I have heaps of work' }],
        summary: 'Se entendio todo.',
      });
    });

    it('respuesta rota: nada usado, sin sugerencias', () => {
      expect(parseSpeakingFeedback('nope', ['arvo'])).toEqual({
        usedWords: [],
        suggestions: [],
        summary: null,
      });
    });
  });

  describe('parseUsageNote', () => {
    it('devuelve solo las guardadas que la nota dice que uso, con como la uso', () => {
      const r = parseUsageNote(
        JSON.stringify({
          items: [
            { term: 'To Reckon', how: 'I reckon it will rain' },
            { term: 'no guardada', how: 'x' },
            { term: 'arvo' },
          ],
        }),
        ['to reckon', 'arvo'],
      );
      expect(r).toEqual([
        { term: 'to reckon', note: 'I reckon it will rain' },
        { term: 'arvo', note: null },
      ]);
    });
  });

  describe('voz', () => {
    const prisma: any = { vocabSettings: { findUnique: jest.fn().mockResolvedValue(null) } };
    const aiCost: any = { logFromCompletion: jest.fn(), logCost: jest.fn() };
    const build = (transcribe?: jest.Mock, chat?: jest.Mock) => {
      const s = new VocabAiService(prisma, aiCost);
      (s as any).openai = transcribe
        ? {
            audio: { transcriptions: { create: transcribe } },
            chat: { completions: { create: chat } },
          }
        : null;
      return s;
    };
    const audio = Buffer.alloc(4000, 1).toString('base64');

    beforeEach(() => jest.clearAllMocks());

    it('transcribe devuelve el texto y loguea el costo', async () => {
      const create = jest.fn().mockResolvedValue({
        text: ' I reckon so. ',
        usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
      });
      const t = await build(create).transcribe('u1', { audio, mime: 'audio/mp4', language: 'en' });
      expect(t).toBe('I reckon so.');
      expect(create.mock.calls[0][0]).toMatchObject({ model: 'gpt-4o-transcribe', language: 'en' });
      expect(aiCost.logCost).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1', service: 'vocab-transcribe', totalTokens: 25 }),
      );
    });

    it('transcribe rechaza audio vacio o silencio', async () => {
      await expect(build(jest.fn()).transcribe('u1', { audio: '' })).rejects.toThrow(
        BadRequestException,
      );
      const silent = jest.fn().mockResolvedValue({ text: '  ' });
      await expect(build(silent).transcribe('u1', { audio })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('transcribe: si la IA falla avisa, no inventa', async () => {
      const create = jest.fn().mockRejectedValue(new Error('boom'));
      await expect(build(create).transcribe('u1', { audio })).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('speakingFeedback manda la transcripcion y las palabras guardadas', async () => {
      const chat = jest.fn().mockResolvedValue({
        choices: [{ message: { content: '{"used":["arvo"],"suggestions":[],"summary":"ok"}' } }],
      });
      const r = await build(jest.fn(), chat).speakingFeedback('u1', {
        transcript: 'See you this arvo',
        topic: 'tu semana',
        terms: ['arvo'],
      });
      expect(r.usedWords).toEqual(['arvo']);
      const sent = JSON.stringify(chat.mock.calls[0][0].messages);
      expect(sent).toContain('See you this arvo');
      expect(sent).toContain('tu semana');
    });
  });

  describe('parsePronunciationTips', () => {
    it('devuelve el consejo de cada palabra pedida', () => {
      const r = parsePronunciationTips(
        JSON.stringify({
          items: [
            { word: 'Laptop', sounded: 'lábto', say: 'LÁP-top', tip: 'Cerrá los labios al final, sin soltar.' },
            { word: 'otra', sounded: 'x', say: 'x', tip: 'x' },
          ],
        }),
        ['laptop'],
      );
      expect(r).toEqual([
        { word: 'laptop', sounded: 'lábto', say: 'LÁP-top', tip: 'Cerrá los labios al final, sin soltar.' },
      ]);
    });

    it('descarta todo lo que traiga simbolos foneticos', () => {
      const r = parsePronunciationTips(
        JSON.stringify({
          items: [
            { word: 'laptop', sounded: 'ləbto', say: 'LÁP-top', tip: 'Practicá la /p/ final' },
            { word: 'job', sounded: null, say: 'dʒɑb', tip: 'x' },
          ],
        }),
        ['laptop', 'job'],
      );
      expect(r).toEqual([{ word: 'laptop', sounded: null, say: 'LÁP-top', tip: null }]);
    });

    it('respuesta rota: sin consejos', () => {
      expect(parsePronunciationTips('nope', ['laptop'])).toEqual([]);
    });
  });
});
