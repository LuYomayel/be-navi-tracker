import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerGoalTools, resolveFund } from './goal-tools';
import { McpServerFactory } from './mcp-server.factory';
import { getLocalDateString } from '../../common/utils/date.utils';

const userId = 'user-1';
const today = getLocalDateString();

const node = (over: any = {}) => ({
  id: 'g1',
  name: 'Curar la rodilla',
  emoji: '🦵',
  status: 'active',
  horizon: 'medium',
  metricType: 'boolean',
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

describe('tools MCP de objetivos', () => {
  let tree: any[];
  let goals: any;
  let sessions: any;
  let dump: any;
  let calendar: any;
  let tools: Record<string, (a: any) => Promise<any>>;
  const run = async (name: string, args: any = {}) =>
    (await tools[name](args)).content[0].text as string;

  beforeEach(() => {
    tree = [
      node(),
      node({ id: 'g2', name: 'Dominada lastrada', metricType: 'number', startValue: 10, targetValue: 25, currentValue: 15 }),
      node({ id: 'g3', name: 'Nueva Zelanda', metricType: 'money', targetUsd: 8000 }),
      node({ id: 'g4', name: 'Estudiar', children: [node({ id: 'g5', name: 'Aprobar Física' })] }),
    ];
    goals = {
      getTree: jest.fn(async () => tree),
      getDetail: jest.fn(async (id: string) => ({
        ...(tree.flatMap((g) => [g, ...g.children]).find((g) => g.id === id) ?? node({ id })),
        ancestors: [], tasks: [], habits: [], projects: [], checkins: [], contributions: [],
      })),
      getTimeline: jest.fn().mockResolvedValue([]),
      getLinkables: jest.fn().mockResolvedValue({
        habits: [{ id: 'h1', name: 'Creatina', goalId: null }],
        tasks: [{ id: 't1', title: 'Sacar turno', goalId: 'g1' }],
        projects: [{ id: 'p1', name: 'EaseTrain', goalId: null }],
      }),
      create: jest.fn(async (d: any) => ({ id: 'new', status: 'active', ...d })),
      update: jest.fn().mockResolvedValue({ count: 1 }),
      remove: jest.fn().mockResolvedValue({ deleted: true, count: 1 }),
      logCheckin: jest.fn().mockResolvedValue({
        goal: { name: 'Dominada lastrada', currentValue: 20, targetValue: 25, status: 'active' },
        checkin: { id: 'ck1' },
      }),
      removeCheckin: jest.fn().mockResolvedValue({ goal: { name: 'Dominada lastrada', currentValue: 10 } }),
      setLink: jest.fn().mockResolvedValue({ linked: true }),
    };
    sessions = {
      list: jest.fn().mockResolvedValue({
        sessions: [
          { id: 's1', title: 'Kine', date: today, time: '18:00', durationMin: 60, status: 'planned' },
          { id: 's2', title: 'Kine', date: '2099-01-05', time: '18:00', durationMin: 60, status: 'planned' },
        ],
        attendance: { total: 2, done: 0, missed: 0, unmarked: 0, upcoming: 2, percent: null },
      }),
      create: jest.fn(async (_g: string, b: any) => [{ id: 's9', ...b }]),
      update: jest.fn(async (id: string, b: any) => ({ id, title: 'Kine', date: today, time: '18:00', status: 'planned', ...b })),
      remove: jest.fn().mockResolvedValue({ deleted: true }),
      recount: jest.fn().mockResolvedValue(null),
    };
    dump = {
      list: jest.fn().mockResolvedValue([
        { id: 'd1', content: 'Aprender a surfear', status: 'inbox', goal: null },
        { id: 'd2', content: 'Comprar moto', status: 'no', goal: null },
      ]),
      add: jest.fn(async (_u: string, t: string) => t.split('\n').map((content, i) => ({ id: `n${i}`, content }))),
      update: jest.fn(async (id: string, _u: string, d: any) => ({ id, content: 'Aprender a surfear', status: 'inbox', ...d })),
      remove: jest.fn().mockResolvedValue({ deleted: true }),
    };
    calendar = { resyncAll: jest.fn().mockResolvedValue({ synced: 3 }) };
    tools = {};
    registerGoalTools((name, _cfg, handler) => { tools[name] = handler; }, userId, {
      goals, sessions, dump, calendar,
    } as any);
  });

  describe('objetivos y metas', () => {
    it('list_objetivos filtra por plazo y area mirando tambien las metas', async () => {
      tree = [
        node({ id: 'a', name: 'Con meta corta', horizon: 'long', area: 'salud', horizons: ['short', 'long'] }),
        node({ id: 'b', name: 'Solo larga', horizon: 'long', area: 'estudio', horizons: ['long'] }),
      ];
      expect(await run('list_objetivos', { plazo: 'corto' })).toContain('Con meta corta');
      expect(await run('list_objetivos', { plazo: 'corto' })).not.toContain('Solo larga');
      expect(await run('list_objetivos', { area: 'estudio' })).not.toContain('Con meta corta');
    });

    it('crear_objetivo crea una meta adentro de otro objetivo', async () => {
      const out = await run('crear_objetivo', { nombre: 'Aprobar Álgebra', dentro_de: 'estudiar', fecha_limite: '2099-12-01' });
      expect(goals.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Aprobar Álgebra', parentId: 'g4', targetDate: '2099-12-01', horizon: 'life', metricType: 'boolean' }),
        userId,
      );
      expect(out).toContain('Estudiar');
    });

    it('crear_objetivo no crea nada si el padre no existe', async () => {
      await run('crear_objetivo', { nombre: 'X', dentro_de: 'zzz' });
      expect(goals.create).not.toHaveBeenCalled();
    });

    it('crear_objetivo desde un item de la descarga lo deja vinculado', async () => {
      await run('crear_objetivo', { nombre: 'Surfear', desde_descarga: 'surfear' });
      expect(dump.update).toHaveBeenCalledWith('d1', userId, { goalId: 'new' });
    });

    it('crear_objetivo con plata guarda lo ya ahorrado en currentUsd', async () => {
      await run('crear_objetivo', { nombre: 'Moto', medida: 'plata', meta: 3000, valor_actual: 500 });
      expect(goals.create).toHaveBeenCalledWith(
        expect.objectContaining({ metricType: 'money', targetUsd: 3000, currentUsd: 500 }),
        userId,
      );
      expect(goals.create.mock.calls[0][0]).not.toHaveProperty('currentValue');
    });

    it('editar_objetivo cambia solo lo pedido (el plazo no se toca solo)', async () => {
      await run('editar_objetivo', { objetivo: 'rodilla', fecha_limite: '2099-01-01' });
      expect(goals.update).toHaveBeenCalledWith('g1', { targetDate: '2099-01-01' }, userId);
      expect(sessions.recount).not.toHaveBeenCalled();
    });

    it('editar_objetivo mueve de padre, o lo saca a primer nivel', async () => {
      await run('editar_objetivo', { objetivo: 'fisica', mover_a: 'rodilla' });
      expect(goals.update).toHaveBeenCalledWith('g5', { parentId: 'g1' }, userId);
      await run('editar_objetivo', { objetivo: 'fisica', a_primer_nivel: true });
      expect(goals.update).toHaveBeenLastCalledWith('g5', { parentId: null }, userId);
    });

    it('editar_objetivo recalcula el valor al prender contar_sesiones', async () => {
      await run('editar_objetivo', { objetivo: 'dominada', contar_sesiones: true });
      expect(goals.update).toHaveBeenCalledWith('g2', { sessionsCount: true }, userId);
      expect(sessions.recount).toHaveBeenCalledWith('g2', userId);
    });

    it('editar_objetivo sin cambios no escribe', async () => {
      await run('editar_objetivo', { objetivo: 'rodilla' });
      expect(goals.update).not.toHaveBeenCalled();
    });

    it('borrar_objetivo pide nombre exacto', async () => {
      await run('borrar_objetivo', { objetivo: 'rodilla' });
      expect(goals.remove).not.toHaveBeenCalled();
      await run('borrar_objetivo', { objetivo: 'Curar la rodilla' });
      expect(goals.remove).toHaveBeenCalledWith('g1', userId);
    });

    it('borrar_objetivo con metas adentro pide confirmar y dice cuales se van', async () => {
      const out = await run('borrar_objetivo', { objetivo: 'Estudiar' });
      expect(out).toContain('Aprobar Física');
      expect(goals.remove).not.toHaveBeenCalled();
      await run('borrar_objetivo', { objetivo: 'Estudiar', confirmar: true });
      expect(goals.remove).toHaveBeenCalledWith('g4', userId);
    });
  });

  describe('avances', () => {
    it('registra un valor en un objetivo numerico', async () => {
      const out = await run('registrar_avance_objetivo', { objetivo: 'dominada', valor: 20, nota: 'limpia' });
      expect(goals.logCheckin).toHaveBeenCalledWith('g2', { value: 20, note: 'limpia', date: undefined }, userId);
      expect(out).toContain('ck1');
    });

    it.each([
      ['Nueva Zelanda', 'log_contribucion'],
      ['rodilla', 'editar_objetivo'],
    ])('en "%s" no escribe y dice que tool usar', async (objetivo, tool) => {
      expect(await run('registrar_avance_objetivo', { objetivo, valor: 1 })).toContain(tool);
      expect(goals.logCheckin).not.toHaveBeenCalled();
    });

    it('si el objetivo cuenta sesiones no deja pisar el valor a mano', async () => {
      tree[1].sessionsCount = true;
      expect(await run('registrar_avance_objetivo', { objetivo: 'dominada', valor: 3 })).toContain('editar_sesion_objetivo');
      expect(goals.logCheckin).not.toHaveBeenCalled();
    });

    it('borra un registro por id', async () => {
      await run('borrar_avance_objetivo', { registro_id: 'ck1' });
      expect(goals.removeCheckin).toHaveBeenCalledWith('ck1', userId);
    });
  });

  describe('vinculos', () => {
    it('vincula un habito por nombre', async () => {
      await run('vincular_a_objetivo', { tipo: 'habito', nombre: 'creatina', objetivo: 'rodilla' });
      expect(goals.setLink).toHaveBeenCalledWith(userId, 'habit', 'h1', 'g1');
    });
    it('desvincula sin necesidad de objetivo', async () => {
      await run('vincular_a_objetivo', { tipo: 'tarea', nombre: 'turno', desvincular: true });
      expect(goals.setLink).toHaveBeenCalledWith(userId, 'task', 't1', null);
    });
    it('sin objetivo ni desvincular no toca nada', async () => {
      await run('vincular_a_objetivo', { tipo: 'tarea', nombre: 'turno' });
      expect(goals.setLink).not.toHaveBeenCalled();
    });
  });

  describe('sesiones', () => {
    it('agenda una serie traduciendo los dias (0 = lunes)', async () => {
      await run('agendar_sesiones_objetivo', {
        objetivo: 'rodilla', titulo: 'Kine', fecha: '2026-12-14', hora: '18:00', dias: ['lun', 'mie'], semanas: 4,
      });
      expect(sessions.create).toHaveBeenCalledWith(
        'g1',
        expect.objectContaining({ title: 'Kine', date: '2026-12-14', time: '18:00', weekdays: [0, 2], weeks: 4 }),
        userId,
      );
    });
    it('sin id marca la sesion de hoy', async () => {
      await run('editar_sesion_objetivo', { objetivo: 'rodilla', estado: 'fui' });
      expect(sessions.update).toHaveBeenCalledWith('s1', { status: 'done' }, userId);
    });
    it('mueve la sesion de una fecha a otra', async () => {
      await run('editar_sesion_objetivo', { objetivo: 'rodilla', fecha: '2099-01-05', nueva_fecha: '2099-01-06', nueva_hora: '10:00' });
      expect(sessions.update).toHaveBeenCalledWith('s2', { date: '2099-01-06', time: '10:00' }, userId);
    });
    it('si ese dia no hay sesion lo dice y no toca nada', async () => {
      await run('editar_sesion_objetivo', { objetivo: 'rodilla', fecha: '2001-01-01', estado: 'fui' });
      expect(sessions.update).not.toHaveBeenCalled();
    });
    it('dos sesiones el mismo dia: pide cual', async () => {
      sessions.list.mockResolvedValue({
        sessions: [
          { id: 's1', title: 'Kine', date: today, time: '09:00', status: 'planned' },
          { id: 's3', title: 'Kine', date: today, time: '18:00', status: 'planned' },
        ],
      });
      expect(await run('borrar_sesion_objetivo', { objetivo: 'rodilla', fecha: today })).toContain('s3');
      expect(sessions.remove).not.toHaveBeenCalled();
      await run('borrar_sesion_objetivo', { objetivo: 'rodilla', fecha: today, hora: '18:00' });
      expect(sessions.remove).toHaveBeenCalledWith('s3', userId);
    });
    it('borrar exige decir cual: nunca asume la de hoy', async () => {
      await run('borrar_sesion_objetivo', { objetivo: 'rodilla' });
      expect(sessions.remove).not.toHaveBeenCalled();
    });
  });

  describe('fechas y calendario', () => {
    it('lista lo que vence, con tope de dias opcional', async () => {
      goals.getTimeline.mockResolvedValue([
        { kind: 'goal', title: 'Cerca', rootName: 'Cerca', date: today, percent: 10, paceStatus: 'behind' },
        { kind: 'task', title: 'Lejos', rootName: 'Cerca', date: '2099-01-01', percent: null, paceStatus: 'on_track' },
      ]);
      expect(await run('fechas_objetivos', {})).toContain('Lejos');
      const out = await run('fechas_objetivos', { proximos_dias: 30 });
      expect(out).toContain('Cerca');
      expect(out).not.toContain('Lejos');
    });
    it('resincroniza el calendario', async () => {
      expect(await run('resync_calendario_objetivos')).toContain('3');
    });
  });

  describe('descarga', () => {
    it('lista por estado', async () => {
      const out = await run('list_descarga', { estado: 'pendiente' });
      expect(out).toContain('surfear');
      expect(out).not.toContain('moto');
    });
    it('agrega un item por linea', async () => {
      expect(await run('agregar_descarga', { texto: 'a\nb' })).toContain('2');
    });
    it('clasifica y vincula', async () => {
      await run('editar_descarga', { item: 'surfear', estado: 'mas_adelante' });
      expect(dump.update).toHaveBeenCalledWith('d1', userId, { status: 'later' });
      await run('editar_descarga', { item: 'surfear', objetivo: 'rodilla' });
      expect(dump.update).toHaveBeenLastCalledWith('d1', userId, { goalId: 'g1' });
    });
    it('borra', async () => {
      await run('borrar_descarga', { item: 'moto' });
      expect(dump.remove).toHaveBeenCalledWith('d2', userId);
    });
  });

  it('un aporte puntual solo va a un fondo en plata (sino lo daria por logrado)', async () => {
    expect(await resolveFund(goals, userId, 'zelanda')).toEqual({ id: 'g3' });
    expect(await resolveFund(goals, userId, 'rodilla')).toHaveProperty('error');
    expect(await resolveFund(goals, userId, 'zzz')).toHaveProperty('error');
  });

  // El server real del MCP: que las tools se publiquen y sus schemas sean validos.
  it('el server publica las tools de objetivos, sin nombres repetidos', async () => {
    const factory = new (McpServerFactory as any)();
    const server = factory.build(userId);
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools: listed } = await client.listTools();
    const names = listed.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(Object.keys(tools)));
    expect(new Set(names).size).toBe(names.length);
    await client.close();
  });
});
