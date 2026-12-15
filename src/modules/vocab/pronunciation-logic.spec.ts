import {
  splitPhonemes,
  alignPhonemes,
  scoreAlignment,
  evaluatePronunciation,
  decodeCtc,
} from './pronunciation-logic';

describe('pronunciation-logic', () => {
  describe('splitPhonemes', () => {
    it('saca acentos y largos, y mantiene diptongos y africadas juntos', () => {
      expect(splitPhonemes('wˈɔːtə')).toEqual(['w', 'ɔ', 't', 'ə']);
      expect(splitPhonemes('bˈiːtʃ ðɪs')).toEqual(['b', 'i', 'tʃ', 'ð', 'ɪ', 's']);
      expect(splitPhonemes('aɪ ɹˈɛkən')).toEqual(['aɪ', 'ɹ', 'ɛ', 'k', 'ə', 'n']);
    });

    it('unifica variantes que suenan igual (flap, schwa con r, r)', () => {
      // "water" en americano: flap + schwa rotica
      expect(splitPhonemes('wˈɔːɾɚ')).toEqual(['w', 'ɔ', 't', 'ə']);
      expect(splitPhonemes('əl')).toEqual(['ə', 'l']);
      expect(splitPhonemes('r')).toEqual(['ɹ']);
    });

    it('descarta basura del modelo (digitos, puntos)', () => {
      expect(splitPhonemes('ts.h a5')).toEqual(['t', 's', 'h', 'a']);
    });
  });

  describe('decodeCtc', () => {
    it('colapsa repetidos y saca blancos y tokens especiales', () => {
      const vocab = { '<pad>': 0, '<s>': 1, w: 2, 'ɔː': 3, t: 4 };
      expect(decodeCtc([0, 2, 2, 0, 3, 3, 3, 0, 4, 4, 1], vocab)).toEqual([
        'w',
        'ɔː',
        't',
      ]);
    });

    it('un blanco en el medio separa dos sonidos iguales', () => {
      const vocab = { '<pad>': 0, t: 1 };
      expect(decodeCtc([1, 1, 0, 1], vocab)).toEqual(['t', 't']);
    });
  });

  describe('alignPhonemes', () => {
    it('iguales: todo ok', () => {
      const ops = alignPhonemes(['w', 'ɔ', 't', 'ə'], ['w', 'ɔ', 't', 'ə']);
      expect(ops.map((o) => o.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    });

    it('marca el sonido cambiado, el que falto y el que sobro', () => {
      expect(alignPhonemes(['θ', 'ɪ', 'ŋ', 'k'], ['t', 'ɪ', 'ŋ', 'k'])[0]).toEqual({
        expected: 'θ',
        heard: 't',
        status: 'wrong',
      });
      const missing = alignPhonemes(['s', 'k', 'ɛ'], ['k', 'ɛ']);
      expect(missing[0]).toEqual({ expected: 's', heard: null, status: 'missing' });
      const extra = alignPhonemes(['k', 'ɛ'], ['k', 'ə', 'ɛ']);
      expect(extra.find((o) => o.status === 'extra')).toEqual({
        expected: null,
        heard: 'ə',
        status: 'extra',
      });
    });

    it('sonidos vecinos cuentan como "cerca", no como error', () => {
      const ops = alignPhonemes(['θ', 'ʌ', 'ɹ', 'ə'], ['θ', 'ə', 'ɹ', 'ə']);
      expect(ops[1].status).toBe('close');
    });
  });

  it('vocales abiertas con acento australiano cuentan como cerca (caso real "thorough")', () => {
    // voz nativa australiana: el modelo escucho "ð ɔ ɹ a" para θʌɹə
    const r = evaluatePronunciation(['θˈʌɹə'], ['ð', 'ɔ', 'ɹ', 'a']);
    expect(r.score).toBeGreaterThanOrEqual(60);
    expect(r.toPractice).toEqual([]);
  });

  describe('scoreAlignment', () => {
    it('100 si salio todo, 0 si no se parece', () => {
      expect(scoreAlignment(alignPhonemes(['w', 'ɔ'], ['w', 'ɔ']))).toBe(100);
      expect(scoreAlignment(alignPhonemes(['w', 'ɔ'], ['k', 'i']))).toBe(0);
    });

    it('"cerca" vale la mitad y los sonidos de mas restan', () => {
      // 3 ok + 1 cerca sobre 4
      expect(
        scoreAlignment(alignPhonemes(['θ', 'ʌ', 'ɹ', 'ə'], ['θ', 'ə', 'ɹ', 'ə'])),
      ).toBe(88);
      // 2 ok sobre 2, con 1 de mas
      expect(scoreAlignment(alignPhonemes(['k', 'ɛ'], ['k', 'ə', 'ɛ']))).toBe(75);
    });
  });

  describe('evaluatePronunciation', () => {
    it('se queda con la variante (britanica o americana) que mejor calza', () => {
      const r = evaluatePronunciation(['wˈɔːtə', 'wˈɔːɾɚ'], ['w', 'ɔː', 'ɾ', 'ɚ']);
      expect(r.score).toBe(100);
      expect(r.toPractice).toEqual([]);
    });

    it('acepta la r final americana aunque la esperada sea britanica', () => {
      // "car": britanico kɑː, americano kɑːɹ
      const r = evaluatePronunciation(['kˈɑː', 'kˈɑːɹ'], ['k', 'ɑː', 'ɹ']);
      expect(r.score).toBe(100);
    });

    it('control negativo: otra palabra da puntaje bajo', () => {
      // se esperaba "schedule" y se dijo "water"
      const r = evaluatePronunciation(
        ['ʃˈɛdjuːl', 'skˈɛdʒuːl'],
        ['w', 'ɔː', 'ɾ', 'ɚ'],
      );
      expect(r.score).toBeLessThan(30);
    });

    it('lista los sonidos a practicar sin repetir', () => {
      const r = evaluatePronunciation(['θˈɪŋk'], ['t', 'ɪ', 'ŋ', 'k']);
      expect(r.score).toBe(75);
      expect(r.toPractice).toEqual([{ expected: 'θ', heard: 't' }]);
    });

    it('sin audio reconocible: 0 y todo por practicar', () => {
      const r = evaluatePronunciation(['wˈɔːtə'], []);
      expect(r.score).toBe(0);
      expect(r.detail.every((o) => o.status === 'missing')).toBe(true);
    });
  });
});

describe('wordFeedback', () => {
  const { wordFeedback, alignPhonemes, splitPhonemes } = jest.requireActual(
    './pronunciation-logic',
  );
  const run = (words: [string, string][], phrase: string, heard: string) =>
    wordFeedback(
      words.map(([word, ipa]) => ({ word, ipa })),
      alignPhonemes(splitPhonemes(phrase), splitPhonemes(heard)),
    );

  it('reparte los sonidos por palabra y marca solo la que fallo', () => {
    const r = run([['big', 'bɪɡ'], ['laptop', 'læptɑp']], 'bɪɡ læptɑp', 'bɪɡ læbɑ');
    expect(r.map((w: any) => [w.word, w.status])).toEqual([
      ['big', 'ok'],
      ['laptop', 'practice'],
    ]);
    expect(r[1].heard).toContain('l');
  });

  it('un solo sonido mal en una palabra larga es "casi"', () => {
    const r = run([['laptop', 'læptɑp']], 'læptɑp', 'læptɑk');
    expect(r[0].status).toBe('close');
  });

  it('sonidos vecinos (acento) no cuentan como error', () => {
    const r = run([['this', 'ðɪs']], 'ðɪs', 'θiz');
    expect(r[0].status).toBe('ok');
  });

  it('aguanta que en la frase una palabra suene distinta que suelta', () => {
    // "of the": suelto ɒv + ðə, en la frase əvðə pegado
    const r = run([['of', 'ɒv'], ['the', 'ðə'], ['job', 'dʒɑb']], 'əvðə dʒɑb', 'əvðə dʒɑb');
    expect(r.map((w: any) => w.status)).toEqual(['ok', 'ok', 'ok']);
  });

  it('una palabra que no se escucho es para practicar', () => {
    const r = run([['big', 'bɪɡ'], ['job', 'dʒɑb']], 'bɪɡ dʒɑb', 'bɪɡ');
    expect(r[1]).toMatchObject({ word: 'job', status: 'practice', heard: '' });
  });
});
