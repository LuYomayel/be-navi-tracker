import { GoalCalendarService } from './goal-calendar.service';

describe('GoalCalendarService', () => {
  let service: GoalCalendarService;
  let prisma: any;
  let google: any;

  const goal = {
    id: 'g1',
    userId: 'u1',
    name: 'Terminar ingenieria',
    emoji: '🎓',
    targetDate: '2031-12-20',
    status: 'active',
    calendarSync: true,
  };

  beforeEach(() => {
    prisma = {
      calendarEvent: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({ id: 'ev1', googleEventId: null, ...data }),
        ),
        update: jest.fn().mockImplementation(({ where, data }) =>
          Promise.resolve({ id: where.id, googleEventId: 'gg1', ...data }),
        ),
        delete: jest.fn().mockResolvedValue({}),
      },
      goal: { findMany: jest.fn().mockResolvedValue([]) },
    };
    google = {
      pushAllDayEvent: jest.fn().mockResolvedValue(null),
      removeEvent: jest.fn().mockResolvedValue(undefined),
    };
    service = new GoalCalendarService(prisma, google);
  });

  it('crea un evento de dia completo en hora Argentina para la fecha limite', async () => {
    await service.syncGoal(goal);

    expect(prisma.calendarEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'u1',
        goalId: 'g1',
        source: 'goal',
        title: '🎓 Terminar ingenieria',
        allDay: true,
        startTime: new Date('2031-12-20T03:00:00.000Z'),
        endTime: new Date('2031-12-21T02:59:59.000Z'),
      }),
    });
  });

  it('sin emoji usa el de objetivo', async () => {
    await service.syncGoal({ ...goal, emoji: null });
    expect(prisma.calendarEvent.create.mock.calls[0][0].data.title).toBe(
      '🎯 Terminar ingenieria',
    );
  });

  it('con Google conectado lo sube y guarda el id del evento', async () => {
    google.pushAllDayEvent.mockResolvedValue('gg-new');

    await service.syncGoal(goal);

    expect(google.pushAllDayEvent).toHaveBeenCalledWith('u1', {
      googleEventId: null,
      title: '🎓 Terminar ingenieria',
      description: expect.any(String),
      date: '2031-12-20',
    });
    expect(prisma.calendarEvent.update).toHaveBeenCalledWith({
      where: { id: 'ev1' },
      data: { googleEventId: 'gg-new', syncedAt: expect.any(Date) },
    });
  });

  it('si ya tiene evento lo mueve en vez de duplicarlo', async () => {
    prisma.calendarEvent.findFirst.mockResolvedValue({ id: 'ev1', googleEventId: 'gg1' });
    google.pushAllDayEvent.mockResolvedValue('gg1');

    await service.syncGoal({ ...goal, targetDate: '2032-03-01' });

    expect(prisma.calendarEvent.create).not.toHaveBeenCalled();
    expect(prisma.calendarEvent.update).toHaveBeenCalledTimes(1); // no re-guarda el mismo id
    expect(google.pushAllDayEvent.mock.calls[0][1]).toMatchObject({
      googleEventId: 'gg1',
      date: '2032-03-01',
    });
  });

  it.each([
    ['sin fecha', { targetDate: null }],
    ['pausado', { status: 'paused' }],
    ['logrado', { status: 'achieved' }],
    ['archivado', { status: 'archived' }],
    ['con el calendario apagado', { calendarSync: false }],
  ])('%s: saca el evento local y el de Google', async (_label, over) => {
    prisma.calendarEvent.findFirst.mockResolvedValue({ id: 'ev1', googleEventId: 'gg1' });

    await service.syncGoal({ ...goal, ...over } as any);

    expect(google.removeEvent).toHaveBeenCalledWith('u1', 'gg1');
    expect(prisma.calendarEvent.delete).toHaveBeenCalledWith({ where: { id: 'ev1' } });
    expect(prisma.calendarEvent.create).not.toHaveBeenCalled();
  });

  it('sin fecha y sin evento previo no hace nada', async () => {
    await service.syncGoal({ ...goal, targetDate: null });
    expect(prisma.calendarEvent.create).not.toHaveBeenCalled();
    expect(prisma.calendarEvent.delete).not.toHaveBeenCalled();
  });

  it('si Google falla, el evento local queda y no se propaga el error', async () => {
    google.pushAllDayEvent.mockRejectedValue(new Error('insufficient permissions'));
    await expect(service.syncGoal(goal)).resolves.toBeUndefined();
    expect(prisma.calendarEvent.create).toHaveBeenCalled();
  });

  it('si falla la base tampoco rompe el guardado del objetivo', async () => {
    prisma.calendarEvent.findFirst.mockRejectedValue(new Error('db caida'));
    await expect(service.syncGoal(goal)).resolves.toBeUndefined();
  });

  it('removeForGoals limpia los eventos de todo el subarbol, tambien en Google', async () => {
    prisma.calendarEvent.findMany.mockResolvedValue([
      { id: 'e1', googleEventId: 'gg1' },
      { id: 'e2', googleEventId: null },
    ]);

    await service.removeForGoals('u1', ['g1', 'g2']);

    expect(prisma.calendarEvent.findMany).toHaveBeenCalledWith({
      where: {
        userId: 'u1',
        source: { in: ['goal', 'session'] },
        goalId: { in: ['g1', 'g2'] },
      },
    });
    expect(google.removeEvent).toHaveBeenCalledTimes(1);
    expect(prisma.calendarEvent.delete).toHaveBeenCalledTimes(2);
  });

  it('resyncAll recorre los objetivos y cuenta los que llevan evento', async () => {
    prisma.goal.findMany.mockResolvedValue([
      goal,
      { ...goal, id: 'g2', targetDate: null },
      { ...goal, id: 'g3', status: 'archived' },
    ]);
    const res = await service.resyncAll('u1');
    expect(res).toEqual({ synced: 1 });
    expect(prisma.calendarEvent.create).toHaveBeenCalledTimes(1);
  });
});
