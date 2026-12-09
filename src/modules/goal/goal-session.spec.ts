import {
  attendance,
  expandDates,
  isDate,
  isTime,
  sessionEventTitle,
  sessionTimes,
  valueFromSessions,
  weekdayOf,
} from './goal-session';

describe('goal-session (logica pura)', () => {
  it('weekdayOf: lunes = 0, domingo = 6', () => {
    expect(weekdayOf('2026-12-14')).toBe(0); // lunes
    expect(weekdayOf('2026-12-20')).toBe(6); // domingo
  });

  it('expandDates sin dias devuelve solo la fecha', () => {
    expect(expandDates('2026-12-15')).toEqual(['2026-12-15']);
  });

  it('expandDates arma la serie martes y jueves por 2 semanas', () => {
    expect(expandDates('2026-12-15', [1, 3], 2)).toEqual([
      '2026-12-15',
      '2026-12-17',
      '2026-12-22',
      '2026-12-24',
    ]);
  });

  it('expandDates arranca en la fecha dada aunque no sea uno de los dias', () => {
    // miercoles 16: el primer martes es el 22
    expect(expandDates('2026-12-16', [1], 1)).toEqual(['2026-12-22']);
  });

  it('sessionTimes ancla la hora a Argentina', () => {
    const { start, end } = sessionTimes('2026-12-15', '18:00', 45);
    expect(start.toISOString()).toBe('2026-12-15T21:00:00.000Z');
    expect(end.toISOString()).toBe('2026-12-15T21:45:00.000Z');
  });

  it('el titulo muestra si fui o no', () => {
    expect(sessionEventTitle('Kine', 'planned', '🦵')).toBe('🦵 Kine');
    expect(sessionEventTitle('Kine', 'done', '🦵')).toBe('✅ Kine');
    expect(sessionEventTitle('Kine', 'missed', '🦵')).toBe('❌ Kine');
  });

  it('valida fecha y hora', () => {
    expect(isDate('2026-12-15')).toBe(true);
    expect(isDate('15/12/2026')).toBe(false);
    expect(isTime('18:30')).toBe(true);
    expect(isTime('25:00')).toBe(false);
  });

  it('attendance: porcentaje sobre las marcadas; las pasadas sin marcar no son faltas', () => {
    const a = attendance(
      [
        { date: '2026-12-01', status: 'done' },
        { date: '2026-12-03', status: 'done' },
        { date: '2026-12-05', status: 'missed' },
        { date: '2026-12-07', status: 'planned' },
        { date: '2026-12-20', status: 'planned' },
      ],
      '2026-12-08',
    );
    expect(a).toEqual({
      total: 5,
      done: 2,
      missed: 1,
      unmarked: 1,
      upcoming: 1,
      percent: 67,
    });
  });

  it('attendance sin nada marcado no inventa porcentaje', () => {
    expect(attendance([{ date: '2026-12-20', status: 'planned' }], '2026-12-08').percent).toBeNull();
  });

  it('valueFromSessions suma las "fui" al punto de partida', () => {
    expect(
      valueFromSessions(6, [{ status: 'done' }, { status: 'missed' }, { status: 'planned' }, { status: 'done' }]),
    ).toBe(8);
    expect(valueFromSessions(null, [{ status: 'done' }])).toBe(1);
  });
});
