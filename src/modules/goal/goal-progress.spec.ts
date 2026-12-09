import {
  computePercent,
  computePace,
  habitAdherence,
  splitDump,
  horizonsOf,
  daysBetween,
  addDays,
} from './goal-progress';

describe('goal-progress', () => {
  describe('computePercent', () => {
    it('money: aportes sobre la meta, con tope en 100', () => {
      const base = { metricType: 'money', status: 'active', targetUsd: 8000 };
      expect(computePercent({ ...base, currentUsd: 2000 })).toBe(25);
      expect(computePercent({ ...base, currentUsd: 9000 })).toBe(100);
      expect(computePercent({ ...base, currentUsd: -50 })).toBe(0);
    });

    it('money sin meta no divide por cero', () => {
      expect(
        computePercent({ metricType: 'money', status: 'active', targetUsd: 0 }),
      ).toBe(0);
    });

    it('number: sirve para subir', () => {
      expect(
        computePercent({
          metricType: 'number',
          status: 'active',
          startValue: 10,
          targetValue: 30,
          currentValue: 15,
        }),
      ).toBe(25);
    });

    it('weight: sirve para bajar (85 -> 77, voy en 83)', () => {
      expect(
        computePercent({
          metricType: 'weight',
          status: 'active',
          startValue: 85,
          targetValue: 77,
          currentValue: 83,
        }),
      ).toBe(25);
    });

    it('bajar de peso y subir en vez de bajar da 0, no negativo', () => {
      expect(
        computePercent({
          metricType: 'weight',
          status: 'active',
          startValue: 85,
          targetValue: 77,
          currentValue: 87,
        }),
      ).toBe(0);
    });

    it('number sin valor actual arranca en 0%', () => {
      expect(
        computePercent({
          metricType: 'number',
          status: 'active',
          startValue: 0,
          targetValue: 45,
        }),
      ).toBe(0);
    });

    it('checklist: hechos sobre total; sin items = 0', () => {
      expect(
        computePercent({
          metricType: 'checklist',
          status: 'active',
          checklist: { done: 3, total: 4 },
        }),
      ).toBe(75);
      expect(
        computePercent({
          metricType: 'checklist',
          status: 'active',
          checklist: { done: 0, total: 0 },
        }),
      ).toBe(0);
    });

    it('habit: la constancia es el porcentaje', () => {
      expect(
        computePercent({ metricType: 'habit', status: 'active', adherence: 66.7 }),
      ).toBe(66.7);
      expect(
        computePercent({ metricType: 'habit', status: 'active', adherence: null }),
      ).toBe(0);
    });

    it('boolean: 0 hasta que se logra', () => {
      expect(computePercent({ metricType: 'boolean', status: 'active' })).toBe(0);
    });

    it('lograda siempre es 100, se mida como se mida', () => {
      expect(computePercent({ metricType: 'boolean', status: 'achieved' })).toBe(100);
      expect(
        computePercent({
          metricType: 'number',
          status: 'achieved',
          startValue: 0,
          targetValue: 10,
          currentValue: 2,
        }),
      ).toBe(100);
    });
  });

  describe('computePace', () => {
    const g = {
      metricType: 'number',
      status: 'active',
      startDate: '2027-01-01',
      targetDate: '2027-12-31',
    };

    it('sin fecha limite no hay ritmo', () => {
      expect(
        computePace({ ...g, targetDate: null }, 10, '2027-07-01').status,
      ).toBe('no_date');
    });

    it('a mitad de camino con la mitad hecha: en ritmo', () => {
      const p = computePace(g, 50, '2027-07-02');
      expect(p.status).toBe('on_track');
      expect(p.expectedPercent).toBeCloseTo(50, 0);
      expect(p.daysRemaining).toBe(182);
    });

    it('a mitad de camino con 20%: atrasado', () => {
      expect(computePace(g, 20, '2027-07-02').status).toBe('behind');
    });

    it('a mitad de camino con 70%: adelantado', () => {
      expect(computePace(g, 70, '2027-07-02').status).toBe('ahead');
    });

    it('paso la fecha y no llegue: vencido', () => {
      const p = computePace(g, 80, '2028-01-10');
      expect(p.status).toBe('overdue');
      expect(p.daysRemaining).toBe(-10);
    });

    it('lograda gana sobre todo lo demas', () => {
      expect(
        computePace({ ...g, status: 'achieved' }, 100, '2028-01-10').status,
      ).toBe('achieved');
    });

    it('antes de la fecha de inicio el esperado es 0', () => {
      const p = computePace(g, 0, '2026-12-08');
      expect(p.expectedPercent).toBe(0);
      expect(p.status).toBe('on_track');
    });

    it('boolean con fecha futura: en ritmo, sin esperado', () => {
      const p = computePace({ ...g, metricType: 'boolean' }, 0, '2027-07-02');
      expect(p.status).toBe('on_track');
      expect(p.expectedPercent).toBeNull();
    });

    it('habit: 70% o mas de constancia es en ritmo', () => {
      const h = { ...g, metricType: 'habit' };
      expect(computePace(h, 75, '2027-07-02').status).toBe('on_track');
      expect(computePace(h, 40, '2027-07-02').status).toBe('behind');
    });
  });

  describe('habitAdherence', () => {
    const allDays = [true, true, true, true, true, true, true];

    it('cuenta cumplidos sobre programados en la ventana', () => {
      const r = habitAdherence(
        allDays,
        [
          { date: '2026-12-08', completed: true },
          { date: '2026-12-07', completed: true },
          { date: '2026-12-06', completed: false },
        ],
        '2026-01-01',
        '2026-12-08',
        4,
      );
      expect(r).toEqual({ scheduled: 4, done: 2, percent: 50 });
    });

    it('solo cuenta los dias programados (lunes y miercoles)', () => {
      // 2026-12-07 es lunes, 2026-12-09 miercoles
      const r = habitAdherence(
        [true, false, true, false, false, false, false],
        [{ date: '2026-12-07', completed: true }],
        '2026-01-01',
        '2026-12-13',
        7,
      );
      expect(r).toEqual({ scheduled: 2, done: 1, percent: 50 });
    });

    it('no cuenta dias anteriores a que el habito existiera', () => {
      const r = habitAdherence(allDays, [], '2026-12-07', '2026-12-08', 30);
      expect(r.scheduled).toBe(2);
    });

    it('sin dias programados devuelve null, no 0%', () => {
      const r = habitAdherence(
        [false, false, false, false, false, false, false],
        [],
        '2026-01-01',
        '2026-12-08',
      );
      expect(r.percent).toBeNull();
    });
  });

  describe('splitDump', () => {
    it('un item por linea, sin vacias ni viñetas', () => {
      expect(
        splitDump('- Terminar ingenieria\n\n  * Bajar a 78 kg  \n1. Recuperar la rodilla\n2) Entrevistas'),
      ).toEqual([
        'Terminar ingenieria',
        'Bajar a 78 kg',
        'Recuperar la rodilla',
        'Entrevistas',
      ]);
    });

    it('no rompe un numero que es parte de la frase', () => {
      expect(splitDump('5 años para recibirme')).toEqual(['5 años para recibirme']);
    });

    it('texto vacio = sin items', () => {
      expect(splitDump('  \n \n')).toEqual([]);
      expect(splitDump(undefined as any)).toEqual([]);
    });
  });

  describe('horizonsOf', () => {
    it('junta el plazo propio y el de las metas, ordenado', () => {
      expect(
        horizonsOf({
          horizon: 'long',
          children: [
            { horizon: 'short' },
            { horizon: 'medium', children: [{ horizon: 'short' }] },
          ],
        }),
      ).toEqual(['short', 'medium', 'long']);
    });
  });

  it('daysBetween y addDays cruzan mes y año', () => {
    expect(daysBetween('2026-12-30', '2027-01-02')).toBe(3);
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
  });
});
