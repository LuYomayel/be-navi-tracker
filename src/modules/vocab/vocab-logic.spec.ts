import {
  LADDER,
  nextReview,
  normalizeTerm,
  weekStartOf,
  challengeMinutes,
  pickChallengeTopic,
  pickChallengeWords,
  isRealUsage,
  computeStats,
  parseResult,
  parseContext,
} from './vocab-logic';

describe('vocab-logic', () => {
  describe('nextReview', () => {
    it('bien: sube un escalon y vuelve en el intervalo siguiente', () => {
      expect(nextReview(0, 'good', '2026-12-15')).toEqual({
        step: 1,
        intervalDays: 3,
        nextReviewDate: '2026-12-18',
        status: 'learning',
      });
      expect(nextReview(2, 'good', '2026-12-15').intervalDays).toBe(14);
    });

    it('bien en el ultimo escalon: queda dominada y no vuelve', () => {
      expect(nextReview(LADDER.length - 1, 'good', '2026-12-15')).toEqual({
        step: LADDER.length,
        intervalDays: 0,
        nextReviewDate: null,
        status: 'mastered',
      });
    });

    it('mas o menos: se queda en el escalon y vuelve en la mitad del tiempo', () => {
      expect(nextReview(3, 'ok', '2026-12-15')).toEqual({
        step: 3,
        intervalDays: 7,
        nextReviewDate: '2026-12-22',
        status: 'learning',
      });
      // nunca menos de un dia
      expect(nextReview(0, 'ok', '2026-12-15').intervalDays).toBe(1);
    });

    it('mal: vuelve al principio y aparece maniana', () => {
      expect(nextReview(4, 'bad', '2026-12-31')).toEqual({
        step: 0,
        intervalDays: 1,
        nextReviewDate: '2027-01-01',
        status: 'learning',
      });
    });
  });

  describe('parseResult / parseContext', () => {
    it('acepta lo que se dice por chat', () => {
      expect(parseResult('bien')).toBe('good');
      expect(parseResult('Más o menos')).toBe('ok');
      expect(parseResult('mas_o_menos')).toBe('ok');
      expect(parseResult('MAL')).toBe('bad');
      expect(parseResult('good')).toBe('good');
      expect(parseResult('cualquiera')).toBeNull();
    });

    it('mapea el contexto de uso', () => {
      expect(parseContext('clase')).toBe('class');
      expect(parseContext('charla')).toBe('chat');
      expect(parseContext('trabajo')).toBe('work');
      expect(parseContext('desafio')).toBe('challenge');
      expect(parseContext(undefined)).toBe('other');
      expect(parseContext('algo raro')).toBe('other');
    });
  });

  it('normalizeTerm: sin espacios de mas ni mayusculas', () => {
    expect(normalizeTerm('  Get  Away With it ')).toBe('get away with it');
  });

  it('weekStartOf devuelve el lunes de esa semana', () => {
    expect(weekStartOf('2026-12-14')).toBe('2026-12-14'); // lunes
    expect(weekStartOf('2026-12-20')).toBe('2026-12-14'); // domingo
    expect(weekStartOf('2027-01-01')).toBe('2026-12-28'); // viernes, cruza el anio
  });

  it('challengeMinutes: sin reloj al principio, despues 3, 2 y 1 minuto', () => {
    expect(challengeMinutes(0)).toBeNull();
    expect(challengeMinutes(2)).toBeNull();
    expect(challengeMinutes(3)).toBe(3);
    expect(challengeMinutes(6)).toBe(2);
    expect(challengeMinutes(9)).toBe(1);
    expect(challengeMinutes(40)).toBe(1);
  });

  it('pickChallengeTopic: fijo dentro de la semana, cambia a la siguiente', () => {
    const a = pickChallengeTopic('2026-12-14');
    expect(pickChallengeTopic('2026-12-14')).toBe(a);
    expect(pickChallengeTopic('2026-12-21')).not.toBe(a);
  });

  it('pickChallengeWords: primero las que todavia no uso de verdad, max 5', () => {
    const w = (term: string, status: string, realUses: number, addedDate: string) => ({
      term,
      status,
      realUses,
      addedDate,
    });
    const picked = pickChallengeWords([
      w('used', 'learning', 2, '2026-12-10'),
      w('new-old', 'new', 0, '2026-12-01'),
      w('learning-1', 'learning', 0, '2026-12-02'),
      w('mastered', 'mastered', 0, '2026-12-03'),
      w('learning-2', 'learning', 0, '2026-12-09'),
      w('new-recent', 'new', 0, '2026-12-11'),
      w('new-mid', 'new', 0, '2026-12-05'),
    ]);
    expect(picked).toEqual([
      'learning-2',
      'learning-1',
      'new-recent',
      'new-mid',
      'new-old',
    ]);
  });

  it('isRealUsage: el desafio es practica, no uso real', () => {
    expect(isRealUsage('class')).toBe(true);
    expect(isRealUsage('work')).toBe(true);
    expect(isRealUsage('challenge')).toBe(false);
  });

  describe('computeStats', () => {
    const words = [
      { id: 'a', status: 'new', addedDate: '2026-12-14', nextReviewDate: '2026-12-15' },
      { id: 'b', status: 'learning', addedDate: '2026-12-08', nextReviewDate: '2026-12-13' },
      { id: 'c', status: 'mastered', addedDate: '2026-11-30', nextReviewDate: null },
      { id: 'd', status: 'learning', addedDate: '2026-12-09', nextReviewDate: '2026-12-20' },
    ];
    const reviews = [
      { result: 'good' },
      { result: 'good' },
      { result: 'ok' },
      { result: 'bad' },
    ];
    const usages = [
      { wordId: 'b', context: 'class' },
      { wordId: 'b', context: 'chat' },
      { wordId: 'c', context: 'challenge' },
    ];

    it('cuenta por estado, pendientes de hoy y % recordadas', () => {
      const s = computeStats(words, reviews, usages, '2026-12-15');
      expect(s.total).toBe(4);
      expect(s.byStatus).toEqual({ new: 1, learning: 2, mastered: 1 });
      expect(s.dueToday).toBe(2); // a (hoy) y b (atrasada)
      expect(s.reviews).toEqual({ total: 4, good: 2, ok: 1, bad: 1 });
      expect(s.recallPct).toBe(50);
    });

    it('usadas de verdad: palabras distintas, sin contar el desafio', () => {
      const s = computeStats(words, reviews, usages, '2026-12-15');
      expect(s.usedReal).toBe(1);
      expect(s.realUsages).toBe(2);
      expect(s.usedPct).toBe(25);
    });

    it('palabras por semana: las ultimas 8, la actual al final', () => {
      const s = computeStats(words, reviews, usages, '2026-12-15');
      expect(s.perWeek).toHaveLength(8);
      expect(s.perWeek[7]).toEqual({ weekStart: '2026-12-14', added: 1 });
      expect(s.perWeek[6]).toEqual({ weekStart: '2026-12-07', added: 2 });
      expect(s.perWeek[5]).toEqual({ weekStart: '2026-11-30', added: 1 });
    });

    it('sin datos no divide por cero', () => {
      const s = computeStats([], [], [], '2026-12-15');
      expect(s.recallPct).toBeNull();
      expect(s.usedPct).toBeNull();
    });
  });
});
