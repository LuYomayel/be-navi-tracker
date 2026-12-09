import { BadRequestException, NotFoundException } from '@nestjs/common';
import { GoalSessionService } from './goal-session.service';

describe('GoalSessionService', () => {
  let service: GoalSessionService;
  let prisma: any;
  let google: any;
  let n: number;

  beforeEach(() => {
    n = 0;
    prisma = {
      goal: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'g1', userId: 'u1', name: 'Rodilla', emoji: '🦵' }),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve(data)),
      },
      goalSession: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({ id: `s${++n}`, status: 'planned', ...data }),
        ),
        update: jest.fn().mockImplementation(({ where, data }) =>
          Promise.resolve({
            id: where.id,
            goalId: 'g1',
            userId: 'u1',
            title: 'Kinesiología',
            date: '2026-12-15',
            time: '18:00',
            durationMin: 60,
            location: null,
            status: 'planned',
            ...data,
          }),
        ),
        delete: jest.fn().mockResolvedValue({}),
      },
      calendarEvent: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({ id: 'ev1', googleEventId: null, ...data }),
        ),
        update: jest.fn().mockImplementation(({ where, data }) =>
          Promise.resolve({ id: where.id, googleEventId: 'gg1', ...data }),
        ),
        delete: jest.fn().mockResolvedValue({}),
      },
    };
    google = {
      pushTimedEvent: jest.fn().mockResolvedValue(null),
      removeEvent: jest.fn().mockResolvedValue(undefined),
    };
    service = new GoalSessionService(prisma, google);
  });

  const base = { title: 'Kinesiología', date: '2026-12-15', time: '18:00' };

  describe('create', () => {
    it('crea una sesion con su evento con horario en hora Argentina', async () => {
      const res = await service.create('g1', base, 'u1');

      expect(res).toHaveLength(1);
      expect(prisma.calendarEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'u1',
          goalId: 'g1',
          sessionId: 's1',
          source: 'session',
          title: '🦵 Kinesiología',
          allDay: false,
          startTime: new Date('2026-12-15T21:00:00.000Z'),
          endTime: new Date('2026-12-15T22:00:00.000Z'),
        }),
      });
    });

    it('crea la serie: martes y jueves por 3 semanas = 6 sesiones', async () => {
      const res = await service.create(
        'g1',
        { ...base, weekdays: [1, 3], weeks: 3 },
        'u1',
      );
      expect(res.map((s) => s.date)).toEqual([
        '2026-12-15',
        '2026-12-17',
        '2026-12-22',
        '2026-12-24',
        '2026-12-29',
        '2026-12-31',
      ]);
    });

    it('sube cada sesion a Google y guarda el id', async () => {
      google.pushTimedEvent.mockResolvedValue('gg-new');
      await service.create('g1', base, 'u1');
      expect(google.pushTimedEvent).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ title: '🦵 Kinesiología' }),
      );
      expect(prisma.calendarEvent.update).toHaveBeenCalledWith({
        where: { id: 'ev1' },
        data: expect.objectContaining({ googleEventId: 'gg-new' }),
      });
    });

    it('si Google falla, la sesion se guarda igual', async () => {
      google.pushTimedEvent.mockRejectedValue(new Error('invalid_grant'));
      await expect(service.create('g1', base, 'u1')).resolves.toHaveLength(1);
    });

    it('rechaza sin nombre, con fecha o con hora invalida', async () => {
      await expect(service.create('g1', { ...base, title: ' ' }, 'u1')).rejects.toThrow(BadRequestException);
      await expect(service.create('g1', { ...base, date: '15/12' }, 'u1')).rejects.toThrow(BadRequestException);
      await expect(service.create('g1', { ...base, time: '6pm' }, 'u1')).rejects.toThrow(BadRequestException);
      expect(prisma.goalSession.create).not.toHaveBeenCalled();
    });

    it('rechaza una serie de mas de 60 sesiones', async () => {
      await expect(
        service.create('g1', { ...base, weekdays: [0, 1, 2, 3, 4, 5, 6], weeks: 10 }, 'u1'),
      ).rejects.toThrow(/hasta 60/);
    });

    it('no deja crear en un objetivo ajeno', async () => {
      prisma.goal.findFirst.mockResolvedValue(null);
      await expect(service.create('otro', base, 'u1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('update', () => {
    const existing = {
      id: 's1',
      goalId: 'g1',
      userId: 'u1',
      title: 'Kinesiología',
      date: '2026-12-15',
      time: '18:00',
      durationMin: 60,
      status: 'planned',
      goal: { emoji: '🦵', name: 'Rodilla' },
    };

    it('marcar "fui" cambia el estado y el titulo del evento', async () => {
      prisma.goalSession.findFirst.mockResolvedValue(existing);
      prisma.calendarEvent.findFirst.mockResolvedValue({ id: 'ev1', googleEventId: 'gg1' });

      const res = await service.update('s1', { status: 'done' }, 'u1');

      expect(res.status).toBe('done');
      expect(prisma.calendarEvent.update).toHaveBeenCalledWith({
        where: { id: 'ev1' },
        data: expect.objectContaining({ title: '✅ Kinesiología' }),
      });
      expect(google.pushTimedEvent).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ googleEventId: 'gg1', title: '✅ Kinesiología' }),
      );
    });

    it('mover de dia mueve el evento', async () => {
      prisma.goalSession.findFirst.mockResolvedValue(existing);
      prisma.calendarEvent.findFirst.mockResolvedValue({ id: 'ev1', googleEventId: null });

      await service.update('s1', { date: '2026-12-16', time: '09:30' }, 'u1');

      expect(prisma.calendarEvent.update).toHaveBeenCalledWith({
        where: { id: 'ev1' },
        data: expect.objectContaining({
          startTime: new Date('2026-12-16T12:30:00.000Z'),
        }),
      });
    });

    it('rechaza un estado invalido y una sesion ajena', async () => {
      prisma.goalSession.findFirst.mockResolvedValue(existing);
      await expect(service.update('s1', { status: 'x' }, 'u1')).rejects.toThrow(BadRequestException);
      prisma.goalSession.findFirst.mockResolvedValue(null);
      await expect(service.update('s1', { status: 'done' }, 'u2')).rejects.toThrow(NotFoundException);
    });
  });

  describe('remove', () => {
    it('borra la sesion, su evento local y el de Google', async () => {
      prisma.goalSession.findFirst.mockResolvedValue({ id: 's1', userId: 'u1' });
      prisma.calendarEvent.findFirst.mockResolvedValue({ id: 'ev1', googleEventId: 'gg1' });

      await service.remove('s1', 'u1');

      expect(google.removeEvent).toHaveBeenCalledWith('u1', 'gg1');
      expect(prisma.calendarEvent.delete).toHaveBeenCalledWith({ where: { id: 'ev1' } });
      expect(prisma.goalSession.delete).toHaveBeenCalledWith({ where: { id: 's1' } });
    });
  });

  describe('recount (objetivo que cuenta sesiones)', () => {
    const counting = {
      id: 'g1',
      userId: 'u1',
      metricType: 'number',
      sessionsCount: true,
      startValue: 6,
      targetValue: 10,
      currentValue: 6,
      status: 'active',
    };

    it('valor = punto de partida + sesiones "fui"', async () => {
      prisma.goal.findFirst.mockResolvedValue(counting);
      prisma.goalSession.findMany.mockResolvedValue([
        { status: 'done' },
        { status: 'done' },
        { status: 'missed' },
        { status: 'planned' },
      ]);

      await service.recount('g1', 'u1');

      expect(prisma.goal.update).toHaveBeenCalledWith({
        where: { id: 'g1' },
        data: { currentValue: 8 },
      });
    });

    it('al llegar a la meta lo da por logrado', async () => {
      prisma.goal.findFirst.mockResolvedValue(counting);
      prisma.goalSession.findMany.mockResolvedValue(Array(4).fill({ status: 'done' }));

      await service.recount('g1', 'u1');

      expect(prisma.goal.update).toHaveBeenCalledWith({
        where: { id: 'g1' },
        data: expect.objectContaining({ currentValue: 10, status: 'achieved' }),
      });
    });

    it('si el objetivo no cuenta sesiones no toca nada', async () => {
      prisma.goal.findFirst.mockResolvedValue({ ...counting, sessionsCount: false });
      await service.recount('g1', 'u1');
      expect(prisma.goal.update).not.toHaveBeenCalled();
    });

    it('marcar "fui" dispara el recuento', async () => {
      prisma.goalSession.findFirst.mockResolvedValue({
        id: 's1', goalId: 'g1', userId: 'u1', title: 'Kine', date: '2026-12-15',
        time: '18:00', durationMin: 60, status: 'planned', goal: { emoji: '🦵' },
      });
      prisma.goal.findFirst.mockResolvedValue(counting);
      prisma.goalSession.findMany.mockResolvedValue([{ status: 'done' }]);

      await service.update('s1', { status: 'done' }, 'u1');

      expect(prisma.goal.update).toHaveBeenCalledWith({
        where: { id: 'g1' },
        data: { currentValue: 7 },
      });
    });
  });

  describe('list', () => {
    it('devuelve las sesiones con la asistencia', async () => {
      prisma.goalSession.findMany.mockResolvedValue([
        { date: '2020-01-01', status: 'done' },
        { date: '2020-01-03', status: 'missed' },
      ]);
      const res = await service.list('g1', 'u1');
      expect(res.attendance).toEqual(
        expect.objectContaining({ done: 1, missed: 1, percent: 50 }),
      );
    });
  });
});
