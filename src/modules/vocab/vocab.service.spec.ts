import { Test } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { VocabService } from './vocab.service';
import { VocabAudioService } from './vocab-audio.service';
import { PronunciationEngine } from './pronunciation-engine';
import { VocabAiService } from './vocab-ai.service';
import { PrismaService } from '../../config/prisma.service';
import { CompletionsService } from '../completions/completions.service';
import { GoalService } from '../goal/goal.service';

jest.mock('../../common/utils/date.utils', () => ({
  getLocalDateString: () => '2026-12-15',
}));

describe('VocabService', () => {
  let service: VocabService;
  let prisma: any;
  let completions: any;
  let goals: any;
  let audio: any;
  let engine: any;
  let ai: any;

  const userId = 'user-1';
  const word = (over: Record<string, any> = {}) => ({
    id: 'w1',
    userId,
    term: 'thorough',
    kind: 'word',
    sourcePhrase: 'She did a thorough job.',
    source: 'Atomic Habits',
    meaning: 'completo, a fondo',
    example: 'I did a thorough review of the PR.',
    sentences: null,
    status: 'new',
    step: 0,
    nextReviewDate: '2026-12-15',
    addedDate: '2026-12-14',
    classDate: null,
    audioTermPath: null,
    audioPhrasePath: null,
    audioPhraseText: null,
    ...over,
  });

  beforeEach(async () => {
    prisma = {
      vocabWord: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) => ({ id: 'w1', ...data })),
        update: jest
          .fn()
          .mockImplementation(({ data }) => ({ ...word(), ...data })),
        delete: jest.fn().mockResolvedValue({}),
        count: jest.fn().mockResolvedValue(0),
      },
      vocabReview: {
        create: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
      },
      vocabUsage: {
        create: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
      },
      vocabSettings: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockImplementation(({ create }) => create),
      },
      speakingChallenge: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) => ({ id: 'c1', ...data })),
        update: jest.fn().mockImplementation(({ data }) => ({ id: 'c1', ...data })),
        count: jest.fn().mockResolvedValue(0),
      },
      pronunciationAttempt: {
        create: jest.fn().mockImplementation(({ data }) => ({ id: 'p1', ...data })),
        findMany: jest.fn().mockResolvedValue([]),
      },
      activity: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'h-node', name: 'Estudiar Node 1 hora' },
          { id: 'h-en', name: 'Inglés: leer 15 min + estudiar vocabulario' },
        ]),
        findFirst: jest.fn().mockResolvedValue({ id: 'h-en' }),
      },
      dailyCompletion: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    completions = { toggle: jest.fn().mockResolvedValue({ completed: true }) };
    goals = { syncExternal: jest.fn().mockResolvedValue({ changed: true }) };
    audio = {
      ensureAudio: jest.fn().mockImplementation(async (w) => w),
      url: jest.fn((p) => (p ? `https://api.test/uploads/${p}` : null)),
      removeAudio: jest.fn().mockResolvedValue(undefined),
    };
    engine = {
      expected: jest.fn().mockResolvedValue(['wˈɔːtə']),
      recognize: jest.fn().mockResolvedValue(['w', 'ɔː', 't', 'ə']),
    };
    ai = { explainMeaning: jest.fn().mockResolvedValue('aunque, si bien') };

    const mod = await Test.createTestingModule({
      providers: [
        VocabService,
        { provide: PrismaService, useValue: prisma },
        { provide: CompletionsService, useValue: completions },
        { provide: GoalService, useValue: goals },
        { provide: VocabAudioService, useValue: audio },
        { provide: PronunciationEngine, useValue: engine },
        { provide: VocabAiService, useValue: ai },
      ],
    }).compile();
    service = mod.get(VocabService);
  });

  describe('addWord', () => {
    it('crea la palabra: cargada hoy, primer repaso maniana', async () => {
      const r = await service.addWord(userId, {
        term: '  Thorough ',
        sourcePhrase: 'She did a thorough job.',
      });
      expect(r.created).toBe(true);
      expect(prisma.vocabWord.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          term: 'Thorough',
          status: 'new',
          step: 0,
          addedDate: '2026-12-15',
          nextReviewDate: '2026-12-16',
        }),
      });
    });

    it('sin significado lo completa la IA, segun la frase donde aparecio', async () => {
      const r = await service.addWord(userId, {
        term: 'albeit',
        sourcePhrase: 'He nods, albeit hesitantly.',
      });
      expect(ai.explainMeaning).toHaveBeenCalledWith(userId, {
        term: 'albeit',
        phrase: 'He nods, albeit hesitantly.',
      });
      expect(prisma.vocabWord.update).toHaveBeenCalledWith({
        where: { id: 'w1' },
        data: { meaning: 'aunque, si bien' },
      });
      expect(r.word.meaning).toBe('aunque, si bien');
    });

    it('si el usuario mando el significado no se lo pide a la IA', async () => {
      const r = await service.addWord(userId, {
        term: 'albeit',
        meaning: 'aunque',
      });
      expect(ai.explainMeaning).not.toHaveBeenCalled();
      expect(r.word.meaning).toBe('aunque');
    });

    it('una ya guardada con significado no se vuelve a explicar', async () => {
      prisma.vocabWord.findMany.mockResolvedValue([word()]);
      await service.addWord(userId, { term: 'thorough' });
      expect(ai.explainMeaning).not.toHaveBeenCalled();
    });

    it('una ya guardada sin significado se completa al volver a cargarla', async () => {
      prisma.vocabWord.findMany.mockResolvedValue([word({ meaning: null })]);
      const r = await service.addWord(userId, { term: 'thorough' });
      expect(ai.explainMeaning).toHaveBeenCalledWith(userId, {
        term: 'thorough',
        phrase: 'She did a thorough job.',
      });
      expect(r.word.meaning).toBe('aunque, si bien');
    });

    it('si la IA falla la palabra se guarda igual, sin significado', async () => {
      ai.explainMeaning.mockRejectedValue(new Error('IA caida'));
      const r = await service.addWord(userId, { term: 'albeit' });
      expect(r.created).toBe(true);
      expect(r.word.meaning ?? null).toBeNull();
      expect(prisma.vocabWord.update).not.toHaveBeenCalled();
    });

    it('exige el termino', async () => {
      await expect(service.addWord(userId, { term: '   ' })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('si ya existe la completa sin duplicar ni reiniciar el repaso', async () => {
      prisma.vocabWord.findMany.mockResolvedValue([
        word({ status: 'learning', step: 2, meaning: null }),
      ]);
      const r = await service.addWord(userId, {
        term: 'THOROUGH',
        meaning: 'a fondo',
      });
      expect(r.created).toBe(false);
      expect(prisma.vocabWord.create).not.toHaveBeenCalled();
      const data = prisma.vocabWord.update.mock.calls[0][0].data;
      expect(data.meaning).toBe('a fondo');
      expect(data.step).toBeUndefined();
      expect(data.status).toBeUndefined();
    });

    it('marca sola el habito de ingles del dia', async () => {
      await service.addWord(userId, { term: 'thorough' });
      expect(completions.toggle).toHaveBeenCalledWith('h-en', '2026-12-15', userId);
      // y recuerda cual es el habito
      expect(prisma.vocabSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ habitId: 'h-en' }),
        }),
      );
    });

    it('si el habito ya estaba marcado no lo destilda', async () => {
      prisma.dailyCompletion.findUnique.mockResolvedValue({ completed: true });
      await service.addWord(userId, { term: 'thorough' });
      expect(completions.toggle).not.toHaveBeenCalled();
    });

    it('sin habito de ingles no falla', async () => {
      prisma.activity.findMany.mockResolvedValue([
        { id: 'h-node', name: 'Estudiar Node 1 hora' },
      ]);
      const r = await service.addWord(userId, { term: 'thorough' });
      expect(r.created).toBe(true);
      expect(completions.toggle).not.toHaveBeenCalled();
    });

    it('genera el audio y devuelve los links', async () => {
      audio.ensureAudio.mockImplementation(async (w: any) => ({
        ...w,
        audioTermPath: 'vocab/w1-term.mp3',
      }));
      const r = await service.addWord(userId, { term: 'thorough' });
      expect(r.word.audioTermUrl).toBe('https://api.test/uploads/vocab/w1-term.mp3');
    });

    it('si el audio falla la palabra se guarda igual', async () => {
      audio.ensureAudio.mockRejectedValue(new Error('ElevenLabs caido'));
      const r = await service.addWord(userId, { term: 'thorough' });
      expect(r.created).toBe(true);
      expect(r.word.audioTermUrl).toBeNull();
    });

    it('guarda la clase para la que se prepara', async () => {
      await service.addWord(userId, { term: 'thorough', classDate: '2027-02-04' });
      expect(prisma.vocabWord.create.mock.calls[0][0].data.classDate).toBe(
        '2027-02-04',
      );
    });
  });

  describe('dueToday', () => {
    it('pide las que tocan hoy o estan atrasadas, las mas atrasadas primero', async () => {
      await service.dueToday(userId);
      expect(prisma.vocabWord.findMany).toHaveBeenCalledWith({
        where: { userId, nextReviewDate: { lte: '2026-12-15' } },
        orderBy: [{ nextReviewDate: 'asc' }, { createdAt: 'asc' }],
      });
    });
  });

  describe('answerReview', () => {
    beforeEach(() => {
      prisma.vocabWord.findMany.mockResolvedValue([word()]);
    });

    it('bien: registra el repaso y la mueve al escalon siguiente', async () => {
      const r = await service.answerReview(userId, 'thorough', 'bien');
      expect(prisma.vocabReview.create).toHaveBeenCalledWith({
        data: {
          userId,
          wordId: 'w1',
          date: '2026-12-15',
          result: 'good',
          intervalDays: 3,
          nextReviewDate: '2026-12-18',
        },
      });
      expect(prisma.vocabWord.update).toHaveBeenCalledWith({
        where: { id: 'w1' },
        data: { step: 1, status: 'learning', nextReviewDate: '2026-12-18' },
      });
      expect(r.nextReviewDate).toBe('2026-12-18');
    });

    it('al terminar el repaso avisa si marco el habito, y si no hay habito no lo afirma', async () => {
      prisma.vocabWord.count.mockResolvedValue(0);
      const con = await service.answerReview(userId, 'thorough', 'bien');
      expect(con.habitMarked).toBe(true);

      prisma.activity.findMany.mockResolvedValue([]);
      const sin = await service.answerReview(userId, 'thorough', 'bien');
      expect(sin.habitMarked).toBe(false);
    });

    it('rechaza un resultado que no entiende', async () => {
      await expect(
        service.answerReview(userId, 'thorough', 'quizas'),
      ).rejects.toThrow(BadRequestException);
    });

    it('cuando no queda ninguna por repasar marca el habito', async () => {
      prisma.vocabWord.count.mockResolvedValue(0);
      const r = await service.answerReview(userId, 'thorough', 'bien');
      expect(r.remaining).toBe(0);
      expect(completions.toggle).toHaveBeenCalledWith('h-en', '2026-12-15', userId);
    });

    it('si quedan pendientes todavia no marca el habito', async () => {
      prisma.vocabWord.count.mockResolvedValue(3);
      const r = await service.answerReview(userId, 'thorough', 'mal');
      expect(r.remaining).toBe(3);
      expect(completions.toggle).not.toHaveBeenCalled();
    });

    it('palabra que no existe', async () => {
      prisma.vocabWord.findMany.mockResolvedValue([]);
      await expect(service.answerReview(userId, 'nope', 'bien')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('findWord', () => {
    it('prefiere el match exacto sobre el parcial', async () => {
      prisma.vocabWord.findMany.mockResolvedValue([
        word({ id: 'a', term: 'get away with it' }),
        word({ id: 'b', term: 'get away' }),
      ]);
      expect((await service.findWord(userId, 'Get Away')).id).toBe('b');
    });

    it('si hay varias parciales pide que aclare', async () => {
      prisma.vocabWord.findMany.mockResolvedValue([
        word({ id: 'a', term: 'get away with it' }),
        word({ id: 'b', term: 'get away' }),
      ]);
      await expect(service.findWord(userId, 'get')).rejects.toThrow(
        /get away with it.*get away/,
      );
    });
  });

  describe('markUsed', () => {
    beforeEach(() => {
      prisma.vocabWord.findMany.mockResolvedValue([word()]);
    });

    it('guarda el uso con fecha y contexto', async () => {
      await service.markUsed(userId, ['thorough'], {
        context: 'clase',
        note: 'hablando del laburo',
      });
      expect(prisma.vocabUsage.create).toHaveBeenCalledWith({
        data: {
          userId,
          wordId: 'w1',
          date: '2026-12-15',
          context: 'class',
          note: 'hablando del laburo',
        },
      });
    });

    it('actualiza el avance del objetivo con las palabras usadas de verdad', async () => {
      prisma.vocabUsage.findMany.mockResolvedValue([
        { wordId: 'w1', context: 'class' },
        { wordId: 'w1', context: 'chat' },
        { wordId: 'w2', context: 'work' },
        { wordId: 'w3', context: 'challenge' },
      ]);
      await service.markUsed(userId, ['thorough'], { context: 'clase' });
      expect(goals.syncExternal).toHaveBeenCalledWith(userId, 'vocab-usadas', {
        value: 2,
      });
    });

    it('sin objetivo conectado no falla', async () => {
      goals.syncExternal.mockRejectedValue(new NotFoundException());
      const r = await service.markUsed(userId, ['thorough'], {});
      expect(r.marked).toEqual(['thorough']);
    });

    it('informa las que no encontro sin frenar las demas', async () => {
      const r = await service.markUsed(userId, ['thorough', 'inexistente'], {});
      expect(r.marked).toEqual(['thorough']);
      expect(r.notFound).toEqual(['inexistente']);
    });
  });

  describe('wordsOfDay', () => {
    it('por defecto trae las de ayer', async () => {
      await service.wordsOfDay(userId);
      expect(prisma.vocabWord.findMany).toHaveBeenCalledWith({
        where: { userId, addedDate: '2026-12-14' },
        orderBy: { createdAt: 'asc' },
      });
    });
  });

  describe('prepareClass', () => {
    it('sin fecha toma la proxima clase con palabras', async () => {
      prisma.vocabWord.findFirst.mockResolvedValue({ classDate: '2027-02-04' });
      prisma.vocabWord.findMany.mockResolvedValue([
        word({ classDate: '2027-02-04' }),
      ]);
      const r = await service.prepareClass(userId);
      expect(prisma.vocabWord.findFirst).toHaveBeenCalledWith({
        where: { userId, classDate: { gte: '2026-12-15' } },
        orderBy: { classDate: 'asc' },
      });
      expect(r.classDate).toBe('2027-02-04');
      expect(r.words).toHaveLength(1);
    });

    it('sin palabras para ninguna clase devuelve vacio', async () => {
      const r = await service.prepareClass(userId);
      expect(r).toEqual({ classDate: null, words: [] });
    });
  });

  describe('weeklyChallenge', () => {
    it('arma el de la semana: tema, palabras sin usar y sin reloj al principio', async () => {
      prisma.vocabWord.findMany.mockResolvedValue([
        { ...word(), usages: [] },
        { ...word({ id: 'w2', term: 'reckon' }), usages: [{ context: 'class' }] },
      ]);
      const c = await service.weeklyChallenge(userId);
      expect(prisma.speakingChallenge.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          weekStart: '2026-12-14',
          words: ['thorough'],
          minutes: null,
        }),
      });
      expect(c.topic).toBeTruthy();
    });

    it('si el de la semana nacio sin palabras, las suma cuando ya hay guardadas', async () => {
      prisma.speakingChallenge.findUnique.mockResolvedValue({
        id: 'c1',
        weekStart: '2026-12-14',
        topic: 'x',
        words: [],
        minutes: null,
        status: 'pending',
      });
      prisma.vocabWord.findMany.mockResolvedValue([{ ...word(), usages: [] }]);
      prisma.speakingChallenge.update.mockImplementation(({ data }) => ({
        id: 'c1',
        ...data,
      }));
      const c = await service.weeklyChallenge(userId);
      expect(prisma.speakingChallenge.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: { words: ['thorough'] },
      });
      expect(c.words).toEqual(['thorough']);
    });

    it('si ya existe el de la semana devuelve el mismo', async () => {
      prisma.speakingChallenge.findUnique.mockResolvedValue({
        id: 'c1',
        weekStart: '2026-12-14',
        topic: 'x',
        words: [],
        minutes: null,
        status: 'pending',
      });
      const c = await service.weeklyChallenge(userId);
      expect(c.id).toBe('c1');
      expect(prisma.speakingChallenge.create).not.toHaveBeenCalled();
    });

    it('con 3 desafios hechos pasa a 3 minutos', async () => {
      prisma.speakingChallenge.count.mockResolvedValue(3);
      await service.weeklyChallenge(userId);
      expect(prisma.speakingChallenge.create.mock.calls[0][0].data.minutes).toBe(3);
    });
  });

  describe('completeChallenge', () => {
    it('lo cierra y anota las palabras usadas como practica (no uso real)', async () => {
      prisma.speakingChallenge.findUnique.mockResolvedValue({
        id: 'c1',
        weekStart: '2026-12-14',
        status: 'pending',
      });
      prisma.vocabWord.findMany.mockResolvedValue([word()]);
      await service.completeChallenge(userId, {
        usedWords: ['thorough'],
        notes: 'decir "I reckon" en vez de "I think"',
      });
      expect(prisma.speakingChallenge.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: {
          status: 'done',
          doneDate: '2026-12-15',
          usedWords: ['thorough'],
          notes: 'decir "I reckon" en vez de "I think"',
        },
      });
      expect(prisma.vocabUsage.create.mock.calls[0][0].data.context).toBe(
        'challenge',
      );
    });
  });

  describe('evaluatePronunciation', () => {
    const samples = new Float32Array(16000);

    it('compara lo dicho con lo esperado y guarda el puntaje', async () => {
      prisma.vocabWord.findMany.mockResolvedValue([word({ term: 'water' })]);
      const r = await service.evaluatePronunciation(userId, {
        word: 'water',
        samples,
      });
      expect(engine.expected).toHaveBeenCalledWith('water');
      expect(r.score).toBe(100);
      expect(prisma.pronunciationAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          wordId: 'w1',
          text: 'water',
          date: '2026-12-15',
          score: 100,
        }),
      });
    });

    it('con texto libre evalua la frase sin atarla a una palabra', async () => {
      await service.evaluatePronunciation(userId, {
        text: 'I drink water',
        samples,
      });
      expect(engine.expected).toHaveBeenCalledWith('I drink water');
      expect(prisma.pronunciationAttempt.create.mock.calls[0][0].data.wordId).toBeNull();
    });

    it('rechaza audio vacio o demasiado largo', async () => {
      await expect(
        service.evaluatePronunciation(userId, {
          text: 'water',
          samples: new Float32Array(100),
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.evaluatePronunciation(userId, {
          text: 'water',
          samples: new Float32Array(16000 * 30),
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('briefingSummary', () => {
    it('trae las de ayer, cuantas tocan hoy y la clase de hoy', async () => {
      prisma.vocabWord.findMany
        .mockResolvedValueOnce([word({ audioTermPath: 'vocab/w1-term.mp3' })]) // ayer
        .mockResolvedValueOnce([word({ id: 'w9', term: 'reckon', sentences: ['I reckon so.'] })]); // clase
      prisma.vocabWord.count.mockResolvedValue(4);
      const r = await service.briefingSummary(userId, '2026-12-15');
      expect(prisma.vocabWord.findMany).toHaveBeenNthCalledWith(1, {
        where: { userId, addedDate: '2026-12-14' },
        orderBy: { createdAt: 'asc' },
      });
      expect(r).toEqual({
        yesterday: [
          {
            term: 'thorough',
            phrase: 'She did a thorough job.',
            meaning: 'completo, a fondo',
            audioUrl: 'https://api.test/uploads/vocab/w1-term.mp3',
          },
        ],
        due: 4,
        classToday: [{ term: 'reckon', sentences: ['I reckon so.'] }],
      });
    });

    it('sin nada que mostrar devuelve null', async () => {
      expect(await service.briefingSummary(userId, '2026-12-15')).toBeNull();
    });
  });

  describe('updateWord', () => {
    beforeEach(() => {
      prisma.vocabWord.findMany.mockResolvedValue([word({ term: 'thorough' })]);
      prisma.vocabWord.update.mockImplementation(async ({ data }: any) =>
        word({ term: 'thorough', ...data }),
      );
    });

    it('guardar con el mismo termino no regraba el audio (se paga)', async () => {
      await service.updateWord(userId, 'w1', { term: 'thorough', meaning: 'a fondo' } as any);
      expect(audio.ensureAudio.mock.calls[0][2]).toBe(false);
    });

    it('si el termino cambio, regraba solo el de la palabra', async () => {
      await service.updateWord(userId, 'w1', { term: 'throughout' } as any);
      expect(audio.ensureAudio.mock.calls[0][2]).toBe('term');
    });
  });

  describe('deleteWord', () => {
    it('borra la palabra y sus audios', async () => {
      prisma.vocabWord.findMany.mockResolvedValue([word()]);
      await service.deleteWord(userId, 'w1');
      expect(audio.removeAudio).toHaveBeenCalled();
      expect(prisma.vocabWord.delete).toHaveBeenCalledWith({ where: { id: 'w1' } });
    });
  });
});
