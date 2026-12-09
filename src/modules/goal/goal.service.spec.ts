import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { GoalService } from './goal.service';
import { GoalCalendarService } from './goal-calendar.service';
import { PrismaService } from '../../config/prisma.service';
import { getLocalDateString } from '../../common/utils/date.utils';
import { addDays } from './goal-progress';

describe('GoalService', () => {
  let service: GoalService;
  let prisma: any;
  let calendar: { syncGoal: jest.Mock; removeForGoals: jest.Mock };

  const userId = 'user-1';
  const today = getLocalDateString();

  const mockGoal = {
    id: 'goal-1',
    userId,
    name: 'Nueva Zelanda + Imprimime 3D',
    description: 'Working Holiday financiado con lámparas 3D',
    targetUsd: 8000,
    currentUsd: 2000,
    startDate: '2026-06-01',
    targetDate: '2028-06-01',
    status: 'active',
    metricType: 'money',
    horizon: 'long',
    parentId: null,
    emoji: null,
    startValue: null,
    targetValue: null,
    currentValue: null,
    createdAt: new Date('2026-06-01'),
    updatedAt: new Date('2026-06-07'),
  };

  /** Objetivo generico para los tests del arbol. */
  const g = (over: any) => ({
    ...mockGoal,
    targetUsd: 0,
    currentUsd: 0,
    metricType: 'checklist',
    startDate: null,
    targetDate: null,
    ...over,
  });

  beforeEach(async () => {
    calendar = {
      syncGoal: jest.fn().mockResolvedValue(undefined),
      removeForGoals: jest.fn().mockResolvedValue(undefined),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GoalService,
        { provide: GoalCalendarService, useValue: calendar },
        {
          provide: PrismaService,
          useValue: {
            goal: {
              findMany: jest.fn().mockResolvedValue([]),
              findFirst: jest.fn(),
              create: jest.fn(),
              update: jest.fn(),
              updateMany: jest.fn(),
              delete: jest.fn(),
            },
            goalContribution: {
              create: jest.fn(),
              count: jest.fn().mockResolvedValue(0),
              findMany: jest.fn().mockResolvedValue([]),
            },
            goalCheckin: {
              create: jest.fn(),
              findFirst: jest.fn(),
              findMany: jest.fn().mockResolvedValue([]),
              delete: jest.fn(),
            },
            task: {
              findMany: jest.fn().mockResolvedValue([]),
              updateMany: jest.fn(),
            },
            activity: {
              findMany: jest.fn().mockResolvedValue([]),
              updateMany: jest.fn(),
            },
            project: {
              findMany: jest.fn().mockResolvedValue([]),
              updateMany: jest.fn(),
            },
            weightEntry: { findFirst: jest.fn().mockResolvedValue(null) },
          },
        },
      ],
    }).compile();

    service = module.get<GoalService>(GoalService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  describe('getAll', () => {
    it('should return goals ordered by createdAt desc', async () => {
      prisma.goal.findMany.mockResolvedValue([mockGoal]);

      const result = await service.getAll(userId);

      expect(result).toHaveLength(1);
      expect(prisma.goal.findMany).toHaveBeenCalledWith({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      });
    });
  });

  describe('getActive', () => {
    it('devuelve el FONDO activo mas reciente, no cualquier objetivo', async () => {
      prisma.goal.findFirst.mockResolvedValue(mockGoal);

      const result = await service.getActive(userId);

      expect(result).toEqual(mockGoal);
      // El negocio 3D y los gastos imputan plata al "objetivo activo": si no
      // se filtra por money, "bajar de peso" podria recibir la venta de una lampara.
      expect(prisma.goal.findFirst).toHaveBeenCalledWith({
        where: { userId, status: 'active', metricType: 'money' },
        orderBy: { createdAt: 'desc' },
      });
    });
  });

  describe('create', () => {
    it('should create a goal with userId, default currentUsd 0 and default startDate', async () => {
      prisma.goal.create.mockResolvedValue(mockGoal);

      const result = await service.create(
        { name: 'Nueva Zelanda', targetUsd: 8000 },
        userId,
      );

      expect(result).toEqual(mockGoal);
      const arg = prisma.goal.create.mock.calls[0][0];
      expect(arg.data.userId).toBe(userId);
      expect(arg.data.targetUsd).toBe(8000);
      expect(arg.data.currentUsd).toBe(0);
      expect(arg.data.startDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // Compat app vieja / MCP: con monto y sin tipo, es un fondo.
      expect(arg.data.metricType).toBe('money');
    });

    it('sin monto ni tipo es un objetivo de hecho/no hecho', async () => {
      prisma.goal.create.mockResolvedValue({});
      await service.create({ name: 'Recuperar la rodilla' }, userId);
      expect(prisma.goal.create.mock.calls[0][0].data.metricType).toBe('boolean');
    });

    it('guarda area, plazo, fecha limite y forma de medirse', async () => {
      prisma.goal.create.mockResolvedValue({});
      await service.create(
        {
          name: '  Terminar ingenieria  ',
          area: 'estudio',
          horizon: 'long',
          metricType: 'number',
          unit: 'materias',
          targetValue: 45,
          targetDate: '2031-12-20',
          why: 'Recibirme',
        },
        userId,
      );
      const data = prisma.goal.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        name: 'Terminar ingenieria',
        area: 'estudio',
        horizon: 'long',
        metricType: 'number',
        unit: 'materias',
        targetValue: 45,
        startValue: 0, // number sin inicio arranca en 0
        currentValue: 0,
        targetDate: '2031-12-20',
        why: 'Recibirme',
        parentId: null,
      });
    });

    it('una meta cuelga de un objetivo del mismo usuario', async () => {
      prisma.goal.findFirst.mockResolvedValue({ ...mockGoal, id: 'padre' });
      prisma.goal.create.mockResolvedValue({});

      await service.create(
        { name: 'Aprobar 8 materias en 2027', parentId: 'padre', horizon: 'medium' },
        userId,
      );

      expect(prisma.goal.findFirst).toHaveBeenCalledWith({
        where: { id: 'padre', userId },
      });
      expect(prisma.goal.create.mock.calls[0][0].data.parentId).toBe('padre');
    });

    it('no deja colgar una meta de un objetivo ajeno o inexistente', async () => {
      prisma.goal.findFirst.mockResolvedValue(null);
      await expect(
        service.create({ name: 'x', parentId: 'ajeno' }, userId),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.goal.create).not.toHaveBeenCalled();
    });

    it('peso sin valor inicial arranca del ultimo peso registrado', async () => {
      prisma.weightEntry.findFirst.mockResolvedValue({ weight: 84.6 });
      prisma.goal.create.mockResolvedValue({});
      await service.create(
        { name: 'Bajar a 78', metricType: 'weight', targetValue: 78 },
        userId,
      );
      expect(prisma.goal.create.mock.calls[0][0].data.startValue).toBe(84.6);
    });

    it.each([
      [{ name: '   ' }, 'nombre'],
      [{ name: 'x', horizon: 'eterno' }, 'Plazo'],
      [{ name: 'x', area: 'cocina' }, 'Area'],
      [{ name: 'x', metricType: 'magia' }, 'medir'],
      [{ name: 'x', metricType: 'number' }, 'llegar'],
      [{ name: 'x', metricType: 'money' }, 'USD'],
      [{ name: 'x', targetDate: '20/12/2031' }, 'YYYY-MM-DD'],
      [{ name: 'x', metricType: 'number', targetValue: 'mucho' }, 'numero'],
    ])('rechaza datos invalidos %j', async (input: any, msg: string) => {
      await expect(service.create(input, userId)).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.create(input, userId)).rejects.toThrow(msg);
    });

    it('pone la fecha limite en el calendario', async () => {
      const created = { ...mockGoal, id: 'nuevo' };
      prisma.goal.create.mockResolvedValue(created);
      await service.create({ name: 'NZ', targetUsd: 8000 }, userId);
      expect(calendar.syncGoal).toHaveBeenCalledWith(created);
    });
  });

  describe('update', () => {
    beforeEach(() => {
      prisma.goal.findFirst.mockResolvedValue(mockGoal);
      prisma.goal.updateMany.mockResolvedValue({ count: 1 });
    });

    it('should update with ownership check (updateMany by id + userId)', async () => {
      await service.update('goal-1', { status: 'paused' }, userId);

      expect(prisma.goal.updateMany).toHaveBeenCalledWith({
        where: { id: 'goal-1', userId },
        data: { status: 'paused', achievedAt: null },
      });
    });

    it('no toca nada si el objetivo no es del usuario', async () => {
      prisma.goal.findFirst.mockResolvedValue(null);
      const res = await service.update('ajeno', { name: 'x' }, userId);
      expect(res).toEqual({ count: 0 });
      expect(prisma.goal.updateMany).not.toHaveBeenCalled();
    });

    it('should ignore non-whitelisted fields', async () => {
      await service.update(
        'goal-1',
        {
          name: 'Fondo NZ',
          userId: 'otro-user',
          currentUsd: 999999,
          id: 'otro-id',
        } as any,
        userId,
      );

      expect(prisma.goal.updateMany.mock.calls[0][0].data).toEqual({
        name: 'Fondo NZ',
      });
    });

    it('should ignore an invalid status', async () => {
      await service.update(
        'goal-1',
        { name: 'Fondo NZ', status: 'lo-que-sea' } as any,
        userId,
      );

      expect(prisma.goal.updateMany.mock.calls[0][0].data).toEqual({
        name: 'Fondo NZ',
      });
    });

    it('should accept the valid statuses', async () => {
      for (const status of ['active', 'paused', 'achieved', 'archived']) {
        prisma.goal.updateMany.mockClear();
        await service.update('goal-1', { status } as any, userId);
        expect(prisma.goal.updateMany.mock.calls[0][0].data.status).toBe(status);
      }
    });

    it('marcar lograda guarda cuando', async () => {
      await service.update('goal-1', { status: 'achieved' }, userId);
      expect(prisma.goal.updateMany.mock.calls[0][0].data.achievedAt).toBeInstanceOf(
        Date,
      );
    });

    it('no deja que un objetivo sea meta de si mismo', async () => {
      await expect(
        service.update('goal-1', { parentId: 'goal-1' }, userId),
      ).rejects.toThrow('si mismo');
    });

    it('no deja mover un objetivo adentro de una de sus metas (ciclo)', async () => {
      // goal-1 -> hija -> nieta. Mover goal-1 adentro de "nieta" armaria un ciclo.
      prisma.goal.findFirst.mockImplementation(({ where }: any) => {
        const all: any = {
          'goal-1': mockGoal,
          hija: { ...mockGoal, id: 'hija', parentId: 'goal-1' },
          nieta: { ...mockGoal, id: 'nieta', parentId: 'hija' },
        };
        return Promise.resolve(all[where.id] ?? null);
      });
      await expect(
        service.update('goal-1', { parentId: 'nieta' }, userId),
      ).rejects.toThrow('propias metas');
      expect(prisma.goal.updateMany).not.toHaveBeenCalled();
    });

    it('cambiar la fecha limite actualiza el calendario', async () => {
      await service.update('goal-1', { targetDate: '2029-01-01' }, userId);
      expect(calendar.syncGoal).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'goal-1', targetDate: '2029-01-01' }),
      );
    });

    it('cambiar solo la descripcion no toca el calendario', async () => {
      await service.update('goal-1', { description: 'otra' }, userId);
      expect(calendar.syncGoal).not.toHaveBeenCalled();
    });
  });

  describe('getTree', () => {
    it('anida las metas adentro de su objetivo y junta los plazos', async () => {
      prisma.goal.findMany.mockResolvedValue([
        g({ id: 'ing', name: 'Terminar ingenieria', horizon: 'long' }),
        g({ id: 'm1', parentId: 'ing', horizon: 'medium', status: 'achieved' }),
        g({ id: 'm2', parentId: 'ing', horizon: 'short' }),
      ]);

      const tree = await service.getTree(userId);

      expect(tree).toHaveLength(1);
      expect(tree[0].children.map((c: any) => c.id)).toEqual(['m1', 'm2']);
      expect(tree[0].horizons).toEqual(['short', 'medium', 'long']);
      // checklist: 1 meta lograda de 2
      expect(tree[0].percent).toBe(50);
      expect(tree[0].counts).toMatchObject({ children: 2, childrenDone: 1 });
    });

    it('checklist cuenta tambien las tareas vinculadas', async () => {
      prisma.goal.findMany.mockResolvedValue([g({ id: 'a' })]);
      prisma.task.findMany.mockResolvedValue([
        { id: 't1', goalId: 'a', completed: true },
        { id: 't2', goalId: 'a', completed: false },
        { id: 't3', goalId: 'a', completed: false },
        { id: 't4', goalId: 'a', completed: true },
      ]);
      const [node] = await service.getTree(userId);
      expect(node.percent).toBe(50);
      expect(node.counts).toMatchObject({ tasks: 4, tasksDone: 2 });
    });

    it('weight toma el ultimo peso registrado como valor actual', async () => {
      prisma.goal.findMany.mockResolvedValue([
        g({ id: 'p', metricType: 'weight', startValue: 85, targetValue: 77, currentValue: null }),
      ]);
      prisma.weightEntry.findFirst.mockResolvedValue({ weight: 83 });
      const [node] = await service.getTree(userId);
      expect(node.currentValue).toBe(83);
      expect(node.percent).toBe(25);
    });

    it('habit: la constancia sale de los habitos vinculados (ultimos 30 dias)', async () => {
      const allDays = [true, true, true, true, true, true, true];
      prisma.goal.findMany.mockResolvedValue([g({ id: 'cal', metricType: 'habit' })]);
      prisma.activity.findMany.mockResolvedValue([
        {
          id: 'h1',
          goalId: 'cal',
          name: 'Calistenia',
          days: allDays,
          createdAt: new Date(`${addDays(today, -3)}T12:00:00Z`),
          completions: [
            { date: today, completed: true },
            { date: addDays(today, -1), completed: true },
          ],
        },
      ]);
      const [node] = await service.getTree(userId);
      // 4 dias programados (desde que existe), 2 cumplidos
      expect(node.adherence).toBe(50);
      expect(node.percent).toBe(50);
      expect(node.counts.habits).toBe(1);
    });

    it('un fondo calcula con los aportes y el ritmo contra la fecha', async () => {
      prisma.goal.findMany.mockResolvedValue([
        { ...mockGoal, startDate: addDays(today, -100), targetDate: addDays(today, 100) },
      ]);
      const [node] = await service.getTree(userId);
      expect(node.percent).toBe(25);
      expect(node.pace.status).toBe('behind'); // esperado 50, lleva 25
      expect(node.pace.daysRemaining).toBe(100);
    });

    it('deja afuera los archivados salvo que se pidan', async () => {
      prisma.goal.findMany.mockResolvedValue([
        g({ id: 'a' }),
        g({ id: 'b', status: 'archived' }),
      ]);
      expect(await service.getTree(userId)).toHaveLength(1);
      expect(await service.getTree(userId, { includeArchived: true })).toHaveLength(2);
    });

    it('una meta archivada no cuenta para el avance del objetivo', async () => {
      prisma.goal.findMany.mockResolvedValue([
        g({ id: 'a' }),
        g({ id: 'm1', parentId: 'a', status: 'achieved' }),
        g({ id: 'm2', parentId: 'a', status: 'archived' }),
      ]);
      const [node] = await service.getTree(userId);
      expect(node.percent).toBe(100);
    });

    it('una meta cuyo padre no existe se muestra arriba, no se pierde', async () => {
      prisma.goal.findMany.mockResolvedValue([g({ id: 'x', parentId: 'fantasma' })]);
      expect(await service.getTree(userId)).toHaveLength(1);
    });
  });

  describe('getDetail', () => {
    it('trae metas, habitos, tareas, proyectos, historial y el camino a la raiz', async () => {
      prisma.goal.findMany.mockResolvedValue([
        g({ id: 'ing', name: 'Ingenieria', emoji: '🎓' }),
        g({ id: 'm1', parentId: 'ing', name: '2027' }),
      ]);
      prisma.task.findMany.mockResolvedValue([
        { id: 't1', goalId: 'm1', title: 'Inscribirme', completed: false, dueDate: '2027-02-01' },
        { id: 't2', goalId: 'ing', title: 'otra', completed: false },
      ]);
      prisma.project.findMany.mockResolvedValue([
        { id: 'p1', goalId: 'm1', name: 'Facu', tasks: [{ completed: true }, { completed: false }] },
      ]);
      prisma.goalCheckin.findMany.mockResolvedValue([{ id: 'c1', value: 3 }]);

      const d = await service.getDetail('m1', userId);

      expect(d.ancestors).toEqual([{ id: 'ing', name: 'Ingenieria', emoji: '🎓' }]);
      expect(d.tasks.map((t: any) => t.id)).toEqual(['t1']);
      expect(d.projects[0]).toMatchObject({ id: 'p1', tasksTotal: 2, tasksDone: 1 });
      expect(d.checkins).toHaveLength(1);
    });

    it('404 si no es del usuario', async () => {
      prisma.goal.findMany.mockResolvedValue([]);
      await expect(service.getDetail('ajeno', userId)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('getTimeline', () => {
    it('ordena por fecha las fechas limite activas y las tareas pendientes vinculadas', async () => {
      prisma.goal.findMany.mockResolvedValue([
        g({ id: 'ing', name: 'Ingenieria', targetDate: '2031-12-20' }),
        g({ id: 'm1', parentId: 'ing', name: '8 materias', targetDate: '2027-12-20' }),
        g({ id: 'pausado', targetDate: '2027-01-01', status: 'paused' }),
        g({ id: 'sinfecha' }),
      ]);
      prisma.task.findMany.mockResolvedValue([
        { id: 't1', goalId: 'm1', title: 'Inscribirme', completed: false, dueDate: '2027-02-01' },
        { id: 't2', goalId: 'm1', title: 'hecha', completed: true, dueDate: '2027-01-01' },
        { id: 't3', goalId: 'm1', title: 'sin fecha', completed: false, dueDate: null },
      ]);

      const items = await service.getTimeline(userId);

      expect(items.map((i: any) => [i.kind, i.id])).toEqual([
        ['task', 't1'],
        ['meta', 'm1'],
        ['goal', 'ing'],
      ]);
      expect(items[0]).toMatchObject({ rootId: 'ing', rootName: 'Ingenieria' });
    });
  });

  describe('remove', () => {
    it('borra el objetivo y limpia los eventos de calendario de todo el subarbol', async () => {
      prisma.goal.findFirst.mockResolvedValue(g({ id: 'a' }));
      prisma.goal.findMany.mockResolvedValue([
        { id: 'a', parentId: null },
        { id: 'b', parentId: 'a' },
        { id: 'c', parentId: 'b' },
        { id: 'otro', parentId: null },
      ]);

      const res = await service.remove('a', userId);

      expect(calendar.removeForGoals).toHaveBeenCalledWith(userId, ['a', 'b', 'c']);
      expect(prisma.goal.delete).toHaveBeenCalledWith({ where: { id: 'a' } });
      expect(res).toEqual({ deleted: true, count: 3 });
    });

    it('un fondo con movimientos no se borra: se archiva', async () => {
      prisma.goal.findFirst.mockResolvedValue(mockGoal);
      prisma.goal.findMany.mockResolvedValue([{ id: 'goal-1', parentId: null }]);
      prisma.goalContribution.count.mockResolvedValue(12);

      await expect(service.remove('goal-1', userId)).rejects.toThrow('archivalo');
      expect(prisma.goal.delete).not.toHaveBeenCalled();
    });

    it('404 si no es del usuario', async () => {
      prisma.goal.findFirst.mockResolvedValue(null);
      await expect(service.remove('ajeno', userId)).rejects.toThrow(NotFoundException);
      expect(prisma.goal.delete).not.toHaveBeenCalled();
    });
  });

  describe('syncExternal', () => {
    const labs = g({
      id: 'labs',
      metricType: 'number',
      externalKey: 'node-bases',
      startValue: 0,
      targetValue: 91,
      currentValue: 10,
    });

    beforeEach(() => {
      prisma.goalCheckin.update = jest.fn().mockResolvedValue({});
    });

    it('busca el objetivo por clave y registra el avance de hoy', async () => {
      prisma.goal.findFirst.mockResolvedValue(labs);
      prisma.goalCheckin.findFirst
        .mockResolvedValueOnce(null) // no hay registro de hoy
        .mockResolvedValueOnce({ value: 25 }); // el ultimo, para el valor actual
      prisma.goal.update.mockResolvedValue({ ...labs, currentValue: 25 });

      const res = await service.syncExternal(userId, 'Node-Bases', {
        value: 25,
        total: 91,
        note: 'm1 11/11',
      });

      expect(prisma.goal.findFirst).toHaveBeenCalledWith({
        where: { userId, externalKey: 'node-bases' },
      });
      expect(prisma.goalCheckin.create).toHaveBeenCalledWith({
        data: { goalId: 'labs', userId, value: 25, note: 'm1 11/11', date: today },
      });
      expect(res.changed).toBe(true);
      expect(res.goal.currentValue).toBe(25);
    });

    it('el mismo dia pisa el registro en vez de sumar otro', async () => {
      prisma.goal.findFirst.mockResolvedValue(labs);
      prisma.goalCheckin.findFirst
        .mockResolvedValueOnce({ id: 'c-hoy', value: 12 })
        .mockResolvedValueOnce({ value: 30 });
      prisma.goal.update.mockResolvedValue({ ...labs, currentValue: 30 });

      await service.syncExternal(userId, 'node-bases', { value: 30 });

      expect(prisma.goalCheckin.update).toHaveBeenCalledWith({
        where: { id: 'c-hoy' },
        data: { value: 30, note: null },
      });
      expect(prisma.goalCheckin.create).not.toHaveBeenCalled();
    });

    it('sin cambios no escribe nada', async () => {
      prisma.goal.findFirst.mockResolvedValue(labs);

      const res = await service.syncExternal(userId, 'node-bases', { value: 10, total: 91 });

      expect(res.changed).toBe(false);
      expect(prisma.goalCheckin.create).not.toHaveBeenCalled();
      expect(prisma.goal.update).not.toHaveBeenCalled();
    });

    it('si cambio el total de tests, ajusta la meta', async () => {
      prisma.goal.findFirst.mockResolvedValue(labs);
      prisma.goalCheckin.findFirst.mockResolvedValue(null);
      prisma.goal.update.mockResolvedValue({ ...labs, targetValue: 100 });

      await service.syncExternal(userId, 'node-bases', { value: 10, total: 100 });

      expect(prisma.goal.update).toHaveBeenCalledWith({
        where: { id: 'labs' },
        data: { targetValue: 100 },
      });
    });

    it('clave desconocida = 404', async () => {
      prisma.goal.findFirst.mockResolvedValue(null);
      await expect(
        service.syncExternal(userId, 'nada', { value: 1 }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('logCheckin', () => {
    const numeric = g({
      id: 'dom',
      metricType: 'number',
      startValue: 10,
      targetValue: 30,
      currentValue: 10,
    });

    it('registra el avance y actualiza el valor actual', async () => {
      prisma.goal.findFirst.mockResolvedValue(numeric);
      prisma.goalCheckin.create.mockResolvedValue({ id: 'c1', value: 20 });
      prisma.goalCheckin.findFirst.mockResolvedValue({ value: 20 });
      prisma.goal.update.mockResolvedValue({ ...numeric, currentValue: 20 });

      const res = await service.logCheckin('dom', { value: 20, note: ' 3x5 ' }, userId);

      expect(prisma.goalCheckin.create).toHaveBeenCalledWith({
        data: { goalId: 'dom', userId, value: 20, note: '3x5', date: today },
      });
      expect(prisma.goal.update).toHaveBeenCalledWith({
        where: { id: 'dom' },
        data: { currentValue: 20 },
      });
      expect(res.goal.currentValue).toBe(20);
    });

    it('cargar un registro viejo no pisa el valor actual (manda el mas reciente por fecha)', async () => {
      prisma.goal.findFirst.mockResolvedValue({ ...numeric, currentValue: 25 });
      prisma.goalCheckin.create.mockResolvedValue({ id: 'c2' });
      prisma.goalCheckin.findFirst.mockResolvedValue({ value: 25 }); // el ultimo sigue siendo 25
      prisma.goal.update.mockResolvedValue({});

      await service.logCheckin('dom', { value: 15, date: '2026-01-10' }, userId);

      expect(prisma.goalCheckin.findFirst).toHaveBeenCalledWith({
        where: { goalId: 'dom' },
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      });
      expect(prisma.goal.update.mock.calls[0][0].data).toEqual({ currentValue: 25 });
    });

    it('al llegar a la meta se marca lograda', async () => {
      prisma.goal.findFirst.mockResolvedValue(numeric);
      prisma.goalCheckin.create.mockResolvedValue({});
      prisma.goalCheckin.findFirst.mockResolvedValue({ value: 30 });
      prisma.goal.update.mockResolvedValue({ ...numeric, status: 'achieved' });

      await service.logCheckin('dom', { value: 30 }, userId);

      expect(prisma.goal.update.mock.calls[0][0].data).toMatchObject({
        currentValue: 30,
        status: 'achieved',
        achievedAt: expect.any(Date),
      });
    });

    it('un objetivo que baja (5 -> 0) se logra cuando el valor es menor o igual', async () => {
      prisma.goal.findFirst.mockResolvedValue(
        g({ id: 'dolor', metricType: 'number', startValue: 5, targetValue: 0, currentValue: 5 }),
      );
      prisma.goalCheckin.create.mockResolvedValue({});
      prisma.goalCheckin.findFirst.mockResolvedValue({ value: 2 });
      prisma.goal.update.mockResolvedValue({});

      await service.logCheckin('dolor', { value: 2 }, userId);

      expect(prisma.goal.update.mock.calls[0][0].data).toEqual({ currentValue: 2 });
    });

    it('solo los objetivos numericos llevan registros', async () => {
      prisma.goal.findFirst.mockResolvedValue(mockGoal); // money
      await expect(service.logCheckin('goal-1', { value: 1 }, userId)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rechaza un valor que no es numero', async () => {
      prisma.goal.findFirst.mockResolvedValue(numeric);
      await expect(
        service.logCheckin('dom', { value: 'mucho' as any }, userId),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('removeCheckin', () => {
    it('borra el registro y vuelve al anterior (o al valor inicial)', async () => {
      prisma.goalCheckin.findFirst
        .mockResolvedValueOnce({ id: 'c1', goalId: 'dom', userId }) // el que se borra
        .mockResolvedValueOnce(null); // no queda ninguno
      prisma.goal.findFirst.mockResolvedValue(
        g({ id: 'dom', metricType: 'number', startValue: 10, targetValue: 30 }),
      );
      prisma.goal.update.mockResolvedValue({});

      await service.removeCheckin('c1', userId);

      expect(prisma.goalCheckin.delete).toHaveBeenCalledWith({ where: { id: 'c1' } });
      expect(prisma.goal.update.mock.calls[0][0].data).toEqual({ currentValue: 10 });
    });

    it('404 si el registro no es del usuario', async () => {
      prisma.goalCheckin.findFirst.mockResolvedValue(null);
      await expect(service.removeCheckin('ajeno', userId)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('setLink', () => {
    beforeEach(() => prisma.goal.findFirst.mockResolvedValue(mockGoal));

    it.each([
      ['habit', 'activity'],
      ['task', 'task'],
      ['project', 'project'],
    ])('vincula un %s existente chequeando dueño', async (type: any, model: string) => {
      prisma[model].updateMany.mockResolvedValue({ count: 1 });

      const res = await service.setLink(userId, type, 'ref-1', 'goal-1');

      expect(prisma[model].updateMany).toHaveBeenCalledWith({
        where: { id: 'ref-1', userId },
        data: { goalId: 'goal-1' },
      });
      expect(res).toEqual({ linked: true });
    });

    it('desvincula con goalId null sin buscar objetivo', async () => {
      prisma.task.updateMany.mockResolvedValue({ count: 1 });
      const res = await service.setLink(userId, 'task', 't1', null);
      expect(prisma.goal.findFirst).not.toHaveBeenCalled();
      expect(prisma.task.updateMany.mock.calls[0][0].data).toEqual({ goalId: null });
      expect(res).toEqual({ linked: false });
    });

    it('404 si el item no es del usuario', async () => {
      prisma.task.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.setLink(userId, 'task', 'ajena', 'goal-1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('404 si el objetivo no es del usuario', async () => {
      prisma.goal.findFirst.mockResolvedValue(null);
      await expect(service.setLink(userId, 'task', 't1', 'ajeno')).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.task.updateMany).not.toHaveBeenCalled();
    });

    it('rechaza un tipo desconocido', async () => {
      await expect(
        service.setLink(userId, 'nota' as any, 'x', 'goal-1'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('logContribution', () => {
    it('should create a contribution and increment currentUsd on the active goal', async () => {
      prisma.goal.findFirst.mockResolvedValue(mockGoal);
      prisma.goalContribution.create.mockResolvedValue({ id: 'c-1', amountUsd: 500 });
      prisma.goal.update.mockResolvedValue({ ...mockGoal, currentUsd: 2500 });

      const result = await service.logContribution(userId, {
        amountUsd: 500,
        description: 'venta 2 lámparas',
      });

      expect(result).not.toBeNull();
      const contribArg = prisma.goalContribution.create.mock.calls[0][0];
      expect(contribArg.data.goalId).toBe('goal-1');
      expect(contribArg.data.userId).toBe(userId);
      expect(contribArg.data.amountUsd).toBe(500);
      expect(contribArg.data.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(prisma.goal.update).toHaveBeenCalledWith({
        where: { id: 'goal-1' },
        data: { currentUsd: 2500 },
      });
      expect(result!.goal.currentUsd).toBe(2500);
    });

    it('should mark the goal as achieved when reaching the target', async () => {
      prisma.goal.findFirst.mockResolvedValue({ ...mockGoal, currentUsd: 7900 });
      prisma.goalContribution.create.mockResolvedValue({ id: 'c-2' });
      prisma.goal.update.mockResolvedValue({
        ...mockGoal,
        currentUsd: 8100,
        status: 'achieved',
      });

      await service.logContribution(userId, { amountUsd: 200 });

      expect(prisma.goal.update).toHaveBeenCalledWith({
        where: { id: 'goal-1' },
        data: { currentUsd: 8100, status: 'achieved', achievedAt: expect.any(Date) },
      });
    });

    it('should return null when the user has no goal', async () => {
      prisma.goal.findFirst.mockResolvedValue(null);

      const result = await service.logContribution(userId, { amountUsd: 100 });

      expect(result).toBeNull();
      expect(prisma.goalContribution.create).not.toHaveBeenCalled();
      expect(prisma.goal.update).not.toHaveBeenCalled();
    });
  });

  describe('getProgress', () => {
    it('should compute percentage, remaining and daysRemaining', async () => {
      prisma.goal.findFirst.mockResolvedValue(mockGoal);

      const result = await service.getProgress(userId);

      expect(result).not.toBeNull();
      expect(result!.percentage).toBeCloseTo(25); // 2000 / 8000
      expect(result!.remainingUsd).toBe(6000);
      expect(typeof result!.daysRemaining).toBe('number');
    });

    it('should cap percentage at 100 and remaining at 0 when over target', async () => {
      prisma.goal.findFirst.mockResolvedValue({ ...mockGoal, currentUsd: 9000 });

      const result = await service.getProgress(userId);

      expect(result!.percentage).toBe(100);
      expect(result!.remainingUsd).toBe(0);
    });

    it('should return null when the user has no goal', async () => {
      prisma.goal.findFirst.mockResolvedValue(null);

      const result = await service.getProgress(userId);

      expect(result).toBeNull();
    });

    it('mira solo el fondo (money) e incluye los aportes por fecha desc', async () => {
      prisma.goal.findFirst.mockResolvedValue({
        ...mockGoal,
        contributions: [
          { id: 'c-1', amountUsd: 500, date: '2026-06-05', description: 'venta 2 lámparas' },
        ],
      });

      const result = await service.getProgress(userId);

      expect(result!.goal.contributions).toHaveLength(1);
      const arg = prisma.goal.findFirst.mock.calls[0][0];
      expect(arg.where).toEqual({ userId, status: 'active', metricType: 'money' });
      expect(arg.include).toEqual({
        contributions: { orderBy: { date: 'desc' } },
      });
    });
  });
});
