import { VocabSpeechService } from './vocab-speech.service';

describe('VocabSpeechService', () => {
  let prisma: any;
  let vocab: any;
  let ai: any;
  let service: VocabSpeechService;
  const userId = 'user-1';
  const input = { audio: 'AAAA', mime: 'audio/mp4' };

  beforeEach(() => {
    prisma = {
      vocabWord: {
        findMany: jest.fn().mockResolvedValue([{ term: 'arvo' }, { term: 'to reckon' }]),
      },
    };
    vocab = {
      weeklyChallenge: jest.fn().mockResolvedValue({ id: 'c1', topic: 'tu semana', words: ['arvo'] }),
      completeChallenge: jest
        .fn()
        .mockImplementation((_u, o) => ({ id: 'c1', status: 'done', usedWords: o.usedWords, notes: o.notes })),
      markUsed: jest.fn().mockResolvedValue({ marked: ['x'], notFound: [], usedReal: 2 }),
    };
    ai = {
      transcribe: jest.fn().mockResolvedValue('See you this arvo. I have heaps of works.'),
      speakingFeedback: jest.fn().mockResolvedValue({
        usedWords: ['arvo'],
        suggestions: [{ said: 'heaps of works', better: 'heaps of work' }],
        summary: 'Se entendio.',
      }),
      usagesFromNote: jest.fn().mockResolvedValue([
        { term: 'to reckon', note: 'I reckon we can ship it' },
        { term: 'arvo', note: null },
      ]),
    };
    service = new VocabSpeechService(prisma, vocab, ai);
  });

  describe('challengeFromAudio', () => {
    it('transcribe en ingles, pide la devolucion y deja el desafio hecho con lo que uso', async () => {
      const r = await service.challengeFromAudio(userId, input);
      expect(ai.transcribe).toHaveBeenCalledWith(userId, { ...input, language: 'en' });
      expect(ai.speakingFeedback).toHaveBeenCalledWith(userId, {
        transcript: 'See you this arvo. I have heaps of works.',
        topic: 'tu semana',
        terms: ['arvo', 'to reckon'],
      });
      const sent = vocab.completeChallenge.mock.calls[0][1];
      expect(sent.usedWords).toEqual(['arvo']);
      expect(sent.notes).toContain('heaps of work');
      expect(r.transcript).toContain('arvo');
      expect(r.usedWords).toEqual(['arvo']);
      expect(r.suggestions).toHaveLength(1);
      expect(r.challenge.status).toBe('done');
    });
  });

  describe('voiceNote', () => {
    it('marca como uso real cada palabra que la nota cuenta, con como la uso', async () => {
      ai.transcribe.mockResolvedValue('Hoy use to reckon y arvo en la clase');
      const r = await service.voiceNote(userId, { ...input, context: 'clase' });
      expect(ai.transcribe).toHaveBeenCalledWith(userId, input);
      expect(vocab.markUsed).toHaveBeenCalledTimes(2);
      expect(vocab.markUsed).toHaveBeenCalledWith(userId, ['to reckon'], {
        context: 'clase',
        note: 'I reckon we can ship it',
      });
      expect(r.marked).toEqual([
        { term: 'to reckon', note: 'I reckon we can ship it' },
        { term: 'arvo', note: null },
      ]);
      expect(r.usedReal).toBe(2);
    });

    it('si la nota no nombra ninguna guardada no marca nada', async () => {
      ai.usagesFromNote.mockResolvedValue([]);
      const r = await service.voiceNote(userId, input);
      expect(vocab.markUsed).not.toHaveBeenCalled();
      expect(r.marked).toEqual([]);
    });

    it('sin palabras guardadas no gasta la llamada de analisis', async () => {
      prisma.vocabWord.findMany.mockResolvedValue([]);
      const r = await service.voiceNote(userId, input);
      expect(ai.usagesFromNote).not.toHaveBeenCalled();
      expect(r.marked).toEqual([]);
    });
  });

  describe('pronunciation', () => {
    const w = (word: string, status: string, expected = 'abcd') => ({
      word,
      status,
      expected,
      heard: 'ab',
    });
    const samples = new Float32Array(16000);

    beforeEach(() => {
      vocab.evaluatePronunciation = jest.fn();
      ai.pronunciationTips = jest
        .fn()
        .mockResolvedValue([{ word: 'laptop', sounded: 'lábto', say: 'LÁP-top', tip: null }]);
    });

    it('pide consejos para las peores primero, hasta 3, sin palabritas cortas', async () => {
      vocab.evaluatePronunciation.mockResolvedValue({
        score: 60,
        text: 'a b c d e',
        words: [
          w('casi1', 'close'),
          w('a', 'practice', 'a'),
          w('mal1', 'practice'),
          w('bien', 'ok'),
          w('mal2', 'practice'),
          w('casi2', 'close'),
        ],
      });
      const r = await service.pronunciation(userId, { samples });
      expect(ai.pronunciationTips.mock.calls[0][1].words.map((x: any) => x.word)).toEqual([
        'mal1',
        'mal2',
        'casi1',
      ]);
      expect(r.tips).toHaveLength(1);
      expect(r.score).toBe(60);
      // la palabrita corta no queda en rojo sin explicacion
      expect(r.words.find((x: any) => x.word === 'a')!.status).toBe('close');
    });

    it('con buen puntaje no explica los "casi": suelen ser ruido del modelo', async () => {
      vocab.evaluatePronunciation.mockResolvedValue({
        score: 82,
        text: 'x y',
        words: [w('x', 'close'), w('y', 'practice')],
      });
      await service.pronunciation(userId, { samples });
      expect(ai.pronunciationTips.mock.calls[0][1].words.map((x: any) => x.word)).toEqual(['y']);
    });

    it('todo bien: no gasta la llamada', async () => {
      vocab.evaluatePronunciation.mockResolvedValue({ score: 100, text: 'x', words: [w('x', 'ok')] });
      const r = await service.pronunciation(userId, { samples });
      expect(ai.pronunciationTips).not.toHaveBeenCalled();
      expect(r.tips).toEqual([]);
    });

    it('frase que no se entendio: pide repetir, no inventa consejos', async () => {
      vocab.evaluatePronunciation.mockResolvedValue({
        score: 10,
        text: 'x y',
        words: [w('x', 'practice'), w('y', 'practice')],
      });
      const r = await service.pronunciation(userId, { samples });
      expect(ai.pronunciationTips).not.toHaveBeenCalled();
      expect(r.unclear).toBe(true);
    });

    it('palabra suelta muy mal dicha: explica igual, no la manda a repetir', async () => {
      vocab.evaluatePronunciation.mockResolvedValue({ score: 10, text: 'x', words: [w('x', 'practice')] });
      const r = await service.pronunciation(userId, { samples });
      expect(r.unclear).toBe(false);
      expect(r.tips).toHaveLength(1);
    });

    it('palabra suelta en silencio: pide repetir', async () => {
      vocab.evaluatePronunciation.mockResolvedValue({
        score: 0,
        text: 'x',
        words: [{ ...w('x', 'practice'), heard: '' }],
      });
      const r = await service.pronunciation(userId, { samples });
      expect(r.unclear).toBe(true);
    });

    it('si la IA falla igual devuelve el resultado', async () => {
      vocab.evaluatePronunciation.mockResolvedValue({ score: 60, text: 'x', words: [w('x', 'practice')] });
      ai.pronunciationTips.mockRejectedValue(new Error('caida'));
      const r = await service.pronunciation(userId, { samples });
      expect(r.score).toBe(60);
      expect(r.tips).toEqual([]);
    });
  });
});
