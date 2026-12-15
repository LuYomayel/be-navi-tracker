import { registerVocabTools } from './vocab-tools';

describe('tools MCP de vocabulario', () => {
  let vocab: any;
  let ai: any;
  let tools: Record<string, (a: any) => Promise<any>>;
  let configs: Record<string, any>;
  const run = async (name: string, args: any = {}) =>
    (await tools[name](args)).content[0].text as string;

  const word = (over: any = {}) => ({
    id: 'w1',
    term: 'thorough',
    kind: 'word',
    sourcePhrase: 'She did a thorough job.',
    source: 'Atomic Habits',
    meaning: 'a fondo',
    example: 'I did a thorough review.',
    sentences: null,
    status: 'new',
    nextReviewDate: '2026-12-16',
    classDate: null,
    audioTermUrl: 'https://api.test/uploads/vocab/w1-term.mp3',
    audioPhraseUrl: null,
    realUses: 0,
    ...over,
  });

  beforeEach(() => {
    vocab = {
      addWord: jest.fn().mockResolvedValue({ created: true, word: word() }),
      updateWord: jest.fn().mockResolvedValue(word()),
      deleteWord: jest.fn().mockResolvedValue({ deleted: true, term: 'thorough' }),
      dueToday: jest.fn().mockResolvedValue([word()]),
      answerReview: jest.fn().mockResolvedValue({
        term: 'thorough',
        result: 'good',
        status: 'learning',
        intervalDays: 3,
        nextReviewDate: '2026-12-18',
        remaining: 2,
      }),
      markUsed: jest.fn().mockResolvedValue({
        marked: ['thorough'],
        notFound: [],
        date: '2026-12-15',
        context: 'class',
        usedReal: 4,
      }),
      list: jest.fn().mockResolvedValue([word(), word({ id: 'w2', term: 'reckon', realUses: 2 })]),
      wordsOfDay: jest.fn().mockResolvedValue({ date: '2026-12-14', words: [word()] }),
      prepareClass: jest.fn().mockResolvedValue({
        classDate: '2027-02-04',
        words: [word({ sentences: ['I reckon it is thorough.'] })],
      }),
      weeklyChallenge: jest.fn().mockResolvedValue({
        weekStart: '2026-12-14',
        topic: 'Contá tu semana',
        words: ['thorough'],
        minutes: null,
        status: 'pending',
      }),
      completeChallenge: jest.fn().mockResolvedValue({ status: 'done', usedWords: ['thorough'] }),
      stats: jest.fn().mockResolvedValue({
        total: 12,
        byStatus: { new: 4, learning: 6, mastered: 2 },
        dueToday: 3,
        reviews: { total: 20, good: 14, ok: 4, bad: 2 },
        recallPct: 70,
        usedReal: 5,
        realUsages: 8,
        usedPct: 42,
        perWeek: [
          { weekStart: '2026-12-07', added: 7 },
          { weekStart: '2026-12-14', added: 5 },
        ],
        challengesDone: 1,
        pronunciationAvg: 81,
      }),
      getSettings: jest.fn().mockResolvedValue({
        habitId: 'h1',
        voiceId: null,
        personalContext: 'dev, NZ',
        audioEnabled: true,
      }),
      updateSettings: jest.fn().mockResolvedValue({
        habitId: 'h1',
        voiceId: null,
        personalContext: 'nuevo',
        audioEnabled: true,
      }),
      generateAudio: jest.fn().mockResolvedValue({ total: 3, generated: 2, failed: [] }),
    };
    ai = {
      extract: jest.fn().mockResolvedValue([
        { term: 'arvo', kind: 'slang', phrase: 'See you this arvo.', meaning: 'la tarde' },
      ]),
      generateSentences: jest.fn().mockResolvedValue([
        { term: 'arvo', sentences: ['I train in the arvo.', 'See you this arvo.'] },
      ]),
    };
    tools = {};
    configs = {};
    registerVocabTools(
      (name, config, handler) => {
        tools[name] = handler;
        configs[name] = config;
      },
      'user-1',
      { vocab, ai },
    );
  });

  it('registra las tools del doc', () => {
    for (const name of [
      'agregar_palabra',
      'repaso_vocabulario',
      'responder_repaso',
      'marcar_usada',
      'list_vocabulario',
      'palabras_de_ayer',
      'preparar_clase',
      'extraer_vocabulario_pdf',
      'generar_frases',
      'desafio_semanal',
    ]) {
      expect(tools[name]).toBeDefined();
      expect(configs[name].description.length).toBeGreaterThan(20);
    }
  });

  it('agregar_palabra pasa los campos y devuelve el link al audio', async () => {
    const out = await run('agregar_palabra', {
      termino: 'thorough',
      frase: 'She did a thorough job.',
      fuente: 'Atomic Habits',
      significado: 'a fondo',
      ejemplo: 'I did a thorough review.',
      clase: '2027-02-04',
    });
    expect(vocab.addWord).toHaveBeenCalledWith('user-1', {
      term: 'thorough',
      sourcePhrase: 'She did a thorough job.',
      source: 'Atomic Habits',
      meaning: 'a fondo',
      example: 'I did a thorough review.',
      kind: undefined,
      classDate: '2027-02-04',
    });
    expect(out).toContain('thorough');
    expect(out).toContain('https://api.test/uploads/vocab/w1-term.mp3');
  });

  it('agregar_palabra avisa si ya estaba', async () => {
    vocab.addWord.mockResolvedValue({ created: false, word: word() });
    expect(await run('agregar_palabra', { termino: 'thorough' })).toMatch(/ya la tenías/i);
  });

  it('repaso_vocabulario lista las que tocan sin mostrar de entrada el significado', async () => {
    const out = await run('repaso_vocabulario');
    expect(out).toContain('thorough');
    expect(out).toContain('She did a thorough job.');
    expect(out).toMatch(/1 para repasar/);
  });

  it('repaso_vocabulario sin pendientes', async () => {
    vocab.dueToday.mockResolvedValue([]);
    expect(await run('repaso_vocabulario')).toMatch(/no hay nada para repasar/i);
  });

  it('responder_repaso dice cuando vuelve y cuantas quedan', async () => {
    const out = await run('responder_repaso', { palabra: 'thorough', resultado: 'bien' });
    expect(vocab.answerReview).toHaveBeenCalledWith('user-1', 'thorough', 'bien');
    expect(out).toContain('2026-12-18');
    expect(out).toMatch(/quedan 2/i);
  });

  it('responder_repaso avisa cuando termino el repaso del dia', async () => {
    vocab.answerReview.mockResolvedValue({
      term: 'thorough',
      result: 'good',
      status: 'mastered',
      intervalDays: 0,
      nextReviewDate: null,
      remaining: 0,
      habitMarked: false,
    });
    const out = await run('responder_repaso', { palabra: 'thorough', resultado: 'bien' });
    expect(out).toMatch(/dominada/i);
    expect(out).toMatch(/repaso del día/i);
    expect(out).not.toMatch(/hábito/i);

    vocab.answerReview.mockResolvedValue({
      term: 'thorough',
      result: 'good',
      status: 'learning',
      intervalDays: 3,
      nextReviewDate: '2026-12-18',
      remaining: 0,
      habitMarked: true,
    });
    const con = await run('responder_repaso', { palabra: 'thorough', resultado: 'bien' });
    expect(con).toMatch(/hábito de inglés marcado/i);
  });

  it('marcar_usada acepta varias palabras separadas por coma', async () => {
    await run('marcar_usada', {
      palabra: 'thorough, reckon',
      contexto: 'clase',
      nota: 'club',
      fecha: '2027-02-04',
    });
    expect(vocab.markUsed).toHaveBeenCalledWith('user-1', ['thorough', 'reckon'], {
      date: '2027-02-04',
      context: 'clase',
      note: 'club',
    });
  });

  it('marcar_usada informa las que no encontro', async () => {
    vocab.markUsed.mockResolvedValue({
      marked: [],
      notFound: ['xyz'],
      date: '2026-12-15',
      context: 'other',
      usedReal: null,
    });
    expect(await run('marcar_usada', { palabra: 'xyz' })).toMatch(/no encontré.*xyz/i);
  });

  it('list_vocabulario mapea el filtro en espaniol', async () => {
    await run('list_vocabulario', { filtro: 'usadas' });
    expect(vocab.list).toHaveBeenCalledWith('user-1', { filter: 'used', search: undefined });
    await run('list_vocabulario', { filtro: 'por_aprender' });
    expect(vocab.list).toHaveBeenLastCalledWith('user-1', { filter: 'learning', search: undefined });
  });

  it('palabras_de_ayer trae frase, significado y audio', async () => {
    const out = await run('palabras_de_ayer');
    expect(vocab.wordsOfDay).toHaveBeenCalledWith('user-1', undefined);
    expect(out).toContain('She did a thorough job.');
    expect(out).toContain('a fondo');
    expect(out).toContain('w1-term.mp3');
  });

  it('preparar_clase muestra las frases propias', async () => {
    const out = await run('preparar_clase', { fecha: '2027-02-04' });
    expect(vocab.prepareClass).toHaveBeenCalledWith('user-1', '2027-02-04');
    expect(out).toContain('I reckon it is thorough.');
  });

  it('extraer_vocabulario_pdf devuelve la lista numerada para elegir', async () => {
    const out = await run('extraer_vocabulario_pdf', { texto: 'See you this arvo.' });
    expect(ai.extract).toHaveBeenCalledWith('user-1', { text: 'See you this arvo.' });
    expect(out).toMatch(/1\. arvo/);
  });

  it('generar_frases guarda las palabras para la clase con sus frases', async () => {
    const out = await run('generar_frases', { palabras: ['arvo'], clase: '2027-02-04' });
    expect(ai.generateSentences).toHaveBeenCalledWith('user-1', ['arvo'], undefined);
    expect(vocab.addWord).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        term: 'arvo',
        sentences: ['I train in the arvo.', 'See you this arvo.'],
        classDate: '2027-02-04',
      }),
    );
    expect(out).toContain('I train in the arvo.');
  });

  it('generar_frases con guardar=false solo las muestra', async () => {
    await run('generar_frases', { palabras: ['arvo'], guardar: false });
    expect(vocab.addWord).not.toHaveBeenCalled();
  });

  it('desafio_semanal devuelve tema, palabras y tiempo', async () => {
    const out = await run('desafio_semanal');
    expect(out).toContain('Contá tu semana');
    expect(out).toContain('thorough');
    expect(out).toMatch(/sin reloj/i);
  });

  it('completar_desafio registra lo usado y la devolucion', async () => {
    await run('completar_desafio', { palabras_usadas: ['thorough'], devolucion: 'ok' });
    expect(vocab.completeChallenge).toHaveBeenCalledWith('user-1', {
      usedWords: ['thorough'],
      notes: 'ok',
    });
  });

  it('estadisticas_vocabulario resume lo que importa', async () => {
    const out = await run('estadisticas_vocabulario');
    expect(out).toContain('12');
    expect(out).toContain('70%');
    expect(out).toMatch(/5 .*usa/i);
  });
});
