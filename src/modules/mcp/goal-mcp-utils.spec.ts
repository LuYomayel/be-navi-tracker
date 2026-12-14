import {
  buildGoalDataFromMcpArgs,
  flattenGoals,
  formatGoalDetail,
  formatGoalLine,
  formatGoalTree,
  matchByName,
  resolveGoal,
  suggestHorizon,
} from './goal-mcp-utils';

const node = (over: any = {}) => ({
  id: 'g1',
  name: 'Terminar ingeniería',
  emoji: '🎓',
  status: 'active',
  horizon: 'long',
  area: 'estudio',
  metricType: 'checklist',
  unit: null,
  targetUsd: 0,
  currentUsd: 0,
  startValue: null,
  targetValue: null,
  currentValue: null,
  targetDate: null,
  sessionsCount: false,
  percent: 0,
  adherence: null,
  pace: { status: 'no_date', expectedPercent: null, daysRemaining: null },
  counts: { children: 0, childrenDone: 0, tasks: 0, tasksDone: 0, habits: 0, projects: 0 },
  children: [],
  ...over,
});

describe('resolveGoal', () => {
  const tree = [
    node({
      id: 'root-1',
      name: 'Terminar ingeniería',
      children: [
        node({ id: 'm1', name: 'Aprobar Física' }),
        node({ id: 'm2', name: 'Aprobar Álgebra' }),
      ],
    }),
    node({ id: 'root-2', name: 'Física nuclear' }),
    node({ id: 'old', name: 'Correr 10K', status: 'archived' }),
    node({ id: 'new', name: 'Correr 10K' }),
  ];

  it('encuentra por id, por nombre exacto y por parte, sin importar tildes', () => {
    expect((resolveGoal(tree, 'm2') as any).goal.id).toBe('m2');
    expect((resolveGoal(tree, 'TERMINAR INGENIERIA') as any).goal.id).toBe('root-1');
    expect((resolveGoal(tree, 'algebra') as any).goal.id).toBe('m2');
  });

  it('nombre ambiguo: no adivina, lista los candidatos con su id', () => {
    const r: any = resolveGoal(tree, 'fisica');
    expect(r.goal).toBeUndefined();
    expect(r.error).toContain('m1');
    expect(r.error).toContain('root-2');
  });

  it('entre uno archivado y uno vivo con el mismo nombre gana el vivo', () => {
    expect((resolveGoal(tree, 'correr 10k') as any).goal.id).toBe('new');
  });

  it('con exacto=true no acepta un match parcial, pero lo sugiere', () => {
    const r: any = resolveGoal(tree, 'algebra', { exact: true });
    expect(r.goal).toBeUndefined();
    expect(r.error).toContain('Aprobar Álgebra');
  });

  it('sin match o vacio devuelve error', () => {
    expect((resolveGoal(tree, 'zzz') as any).error).toContain('zzz');
    expect((resolveGoal(tree, '  ') as any).error).toBeTruthy();
  });

  it('flattenGoals recorre todas las profundidades con su camino', () => {
    expect(flattenGoals(tree).find((x) => x.goal.id === 'm1')?.path).toBe(
      'Terminar ingeniería › Aprobar Física',
    );
  });
});

describe('matchByName', () => {
  const items = [
    { id: 'h1', name: 'Creatina' },
    { id: 'h2', name: 'Leer 10 min' },
    { id: 'h3', name: 'Leer en inglés' },
  ];
  it('exacto, parcial unico o id', () => {
    expect((matchByName(items, 'creatina', (x) => x.name) as any).item.id).toBe('h1');
    expect((matchByName(items, 'ingles', (x) => x.name) as any).item.id).toBe('h3');
    expect((matchByName(items, 'h2', (x) => x.name) as any).item.id).toBe('h2');
  });
  it('ambiguo o inexistente: error con opciones', () => {
    expect((matchByName(items, 'leer', (x) => x.name) as any).error).toContain('Leer 10 min');
    expect((matchByName(items, 'nada', (x) => x.name) as any).error).toContain('nada');
  });
});

describe('suggestHorizon', () => {
  it('acomoda el plazo a la fecha limite, igual que la app', () => {
    const t = '2026-12-14';
    expect(suggestHorizon(t, '2027-02-01')).toBe('short');
    expect(suggestHorizon(t, '2027-10-01')).toBe('medium');
    expect(suggestHorizon(t, '2030-01-01')).toBe('long');
    expect(suggestHorizon(t, '2040-01-01')).toBe('life');
  });
});

describe('buildGoalDataFromMcpArgs', () => {
  it('traduce los argumentos en español al contrato del service', () => {
    const r: any = buildGoalDataFromMcpArgs({
      nombre: 'Dominada 25 kg',
      plazo: 'corto',
      area: 'salud',
      medida: 'numero',
      unidad: 'kg',
      valor_inicial: 10,
      meta: 25,
      fecha_limite: '2027-03-01',
      por_que: 'fuerza',
      en_calendario: false,
    });
    expect(r.data).toEqual({
      name: 'Dominada 25 kg',
      horizon: 'short',
      area: 'salud',
      metricType: 'number',
      unit: 'kg',
      startValue: 10,
      targetValue: 25,
      targetDate: '2027-03-01',
      why: 'fuerza',
      calendarSync: false,
    });
  });

  it('la meta de un fondo va a targetUsd y la de un numero a targetValue', () => {
    expect((buildGoalDataFromMcpArgs({ medida: 'plata', meta: 8000 }) as any).data).toEqual({
      metricType: 'money',
      targetUsd: 8000,
    });
    // Al editar sin cambiar la medida manda el tipo que ya tiene.
    expect(
      (buildGoalDataFromMcpArgs({ meta: 9000 }, { metricType: 'money', targetUsd: 8000 }) as any).data,
    ).toEqual({ targetUsd: 9000 });
    expect(
      (buildGoalDataFromMcpArgs({ meta: 30 }, { metricType: 'number', targetValue: 25 }) as any).data,
    ).toEqual({ targetValue: 30 });
  });

  it('meta en un objetivo que no se mide con un valor: error, no se ignora en silencio', () => {
    expect((buildGoalDataFromMcpArgs({ meta: 5 }, { metricType: 'boolean' }) as any).error).toBeTruthy();
    expect((buildGoalDataFromMcpArgs({ medida: 'constancia', meta: 5 }) as any).error).toBeTruthy();
  });

  it('pasar a numero, peso o plata sin meta: error', () => {
    for (const medida of ['numero', 'peso', 'plata'] as const) {
      expect(
        (buildGoalDataFromMcpArgs({ medida }, { metricType: 'boolean' }) as any).error,
      ).toContain('meta');
    }
  });

  it('contar_sesiones solo sirve para un objetivo numerico', () => {
    expect((buildGoalDataFromMcpArgs({ contar_sesiones: true }, { metricType: 'boolean' }) as any).error).toBeTruthy();
    expect(
      (buildGoalDataFromMcpArgs({ contar_sesiones: true }, { metricType: 'number', targetValue: 20 }) as any).data,
    ).toEqual({ sessionsCount: true });
  });

  it('quitar_fecha la saca; estado se traduce; sin cambios devuelve {}', () => {
    expect((buildGoalDataFromMcpArgs({ quitar_fecha: true }, { metricType: 'boolean' }) as any).data).toEqual({
      targetDate: null,
    });
    expect((buildGoalDataFromMcpArgs({ estado: 'logrado' }, { metricType: 'boolean' }) as any).data).toEqual({
      status: 'achieved',
    });
    expect((buildGoalDataFromMcpArgs({}, { metricType: 'boolean' }) as any).data).toEqual({});
  });
});

describe('formato', () => {
  it('cuenta el avance en las unidades de cada medida', () => {
    expect(formatGoalLine(node({ metricType: 'money', currentUsd: 2000, targetUsd: 8000, percent: 25 }))).toContain(
      'USD 2000 de 8000',
    );
    expect(
      formatGoalLine(node({ metricType: 'number', currentValue: 15, targetValue: 25, unit: 'kg', percent: 33.3 })),
    ).toContain('15 de 25 kg');
    expect(
      formatGoalLine(node({ counts: { children: 2, childrenDone: 1, tasks: 2, tasksDone: 0, habits: 0, projects: 0 } })),
    ).toContain('1 de 4 pasos');
    expect(formatGoalLine(node({ metricType: 'habit', adherence: 80, percent: 80 }))).toContain('constancia 80%');
  });

  it('dice el ritmo y la fecha; pausado no se muestra como atrasado', () => {
    const over = {
      targetDate: '2027-03-01',
      pace: { status: 'behind', expectedPercent: 50, daysRemaining: 77 },
    };
    const active = formatGoalLine(node(over));
    expect(active).toContain('2027-03-01 (faltan 77 días)');
    expect(active).toContain('atrasado');
    const paused = formatGoalLine(node({ ...over, status: 'paused' }));
    expect(paused).toContain('pausado');
    expect(paused).not.toContain('atrasado');
  });

  it('el arbol anida las metas y esconde las archivadas', () => {
    const t = [
      node({
        children: [
          node({ id: 'a', name: 'Meta viva' }),
          node({ id: 'b', name: 'Meta vieja', status: 'archived' }),
        ],
      }),
    ];
    expect(formatGoalTree(t)).toMatch(/\n {3}· .*Meta viva/);
    expect(formatGoalTree(t)).not.toContain('Meta vieja');
    expect(formatGoalTree(t, true)).toContain('Meta vieja');
  });

  it('el detalle trae los ids de registros y sesiones para poder editarlos', () => {
    const out = formatGoalDetail({
      ...node({ metricType: 'number', targetValue: 25, why: 'fuerza' }),
      ancestors: [{ id: 'p', name: 'Estar fuerte', emoji: null }],
      tasks: [{ id: 't1', title: 'Comprar cinturón', completed: false, dueDate: '2026-12-20' }],
      habits: [{ id: 'h1', name: 'Dominadas', adherence: 70 }],
      projects: [{ id: 'p1', name: 'Gym', tasksDone: 1, tasksTotal: 3 }],
      checkins: [{ id: 'ck1', date: '2026-12-01', value: 15, note: 'bien' }],
      contributions: [],
      sessions: [{ id: 's1', title: 'Kine', date: '2026-12-20', time: '18:00', durationMin: 60, status: 'planned' }],
      attendance: { total: 1, done: 0, missed: 0, unmarked: 0, upcoming: 1, percent: null },
    } as any);
    for (const s of ['Estar fuerte', 'fuerza', 'Comprar cinturón', 'Dominadas', 'Gym', 'ck1', 's1', '18:00'])
      expect(out).toContain(s);
  });
});
