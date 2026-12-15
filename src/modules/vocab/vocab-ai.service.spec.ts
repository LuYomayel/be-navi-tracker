import { ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import { VocabAiService, parseCandidates, parseSentences } from './vocab-ai.service';

describe('vocab-ai', () => {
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
});
