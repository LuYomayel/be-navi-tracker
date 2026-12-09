import { GoogleCalendarService } from './google-calendar.service';
import { PrismaService } from '../../config/prisma.service';

describe('GoogleCalendarService.syncAllConnections', () => {
  let service: GoogleCalendarService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      googleCalendarConnection: {
        findMany: jest.fn(),
      },
    };
    service = new GoogleCalendarService(prisma as PrismaService);
  });

  it('sincroniza cada conexion y cuenta los exitos', async () => {
    prisma.googleCalendarConnection.findMany.mockResolvedValue([
      { userId: 'u1' },
      { userId: 'u2' },
    ]);
    const syncSpy = jest
      .spyOn(service, 'sync')
      .mockResolvedValue({ synced: 3 } as any);

    const result = await service.syncAllConnections();

    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(syncSpy).toHaveBeenCalledWith('u1');
    expect(syncSpy).toHaveBeenCalledWith('u2');
    expect(result).toEqual({ total: 2, ok: 2, failed: 0 });
  });

  it('si una conexion falla, sigue con las demas', async () => {
    prisma.googleCalendarConnection.findMany.mockResolvedValue([
      { userId: 'u1' },
      { userId: 'u2' },
    ]);
    jest
      .spyOn(service, 'sync')
      .mockRejectedValueOnce(new Error('token expirado'))
      .mockResolvedValueOnce({ synced: 1 } as any);

    const result = await service.syncAllConnections();

    expect(result).toEqual({ total: 2, ok: 1, failed: 1 });
  });

  it('sin conexiones no llama a sync', async () => {
    prisma.googleCalendarConnection.findMany.mockResolvedValue([]);
    const syncSpy = jest.spyOn(service, 'sync');

    const result = await service.syncAllConnections();

    expect(syncSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ total: 0, ok: 0, failed: 0 });
  });
});

import {
  parseGoogleEventTimes,
  describeGoogleError,
} from './google-calendar.service';

describe('parseGoogleEventTimes', () => {
  it('evento con hora: usa dateTime tal cual', () => {
    const r = parseGoogleEventTimes({
      start: { dateTime: '2026-12-10T10:30:00-03:00' },
      end: { dateTime: '2026-12-10T11:15:00-03:00' },
    });
    expect(r).toEqual({
      startTime: new Date('2026-12-10T13:30:00.000Z'),
      endTime: new Date('2026-12-10T14:15:00.000Z'),
      allDay: false,
    });
  });

  it('dia completo: se ancla al dia en Argentina (fin exclusivo de Google)', () => {
    const r = parseGoogleEventTimes({
      start: { date: '2026-12-10' },
      end: { date: '2026-12-11' },
    });
    // 00:00 del 10 en Argentina, no las 21:00 del 9
    expect(r!.startTime).toEqual(new Date('2026-12-10T03:00:00.000Z'));
    // 23:59:59 del mismo dia 10
    expect(r!.endTime).toEqual(new Date('2026-12-11T02:59:59.000Z'));
    expect(r!.allDay).toBe(true);
  });

  it('dia completo de varios dias', () => {
    const r = parseGoogleEventTimes({
      start: { date: '2026-12-24' },
      end: { date: '2026-12-27' },
    });
    expect(r!.endTime).toEqual(new Date('2026-12-27T02:59:59.000Z'));
  });

  it('sin fecha de inicio devuelve null', () => {
    expect(parseGoogleEventTimes({})).toBeNull();
  });
});

describe('describeGoogleError', () => {
  it('prefiere el detalle de la respuesta de Google', () => {
    expect(
      describeGoogleError({
        message: 'Request failed',
        response: { data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } },
      }),
    ).toBe('Token has been expired or revoked.');
    expect(describeGoogleError(new Error('invalid_grant'))).toBe('invalid_grant');
  });
});

describe('GoogleCalendarService (sync y escritura)', () => {
  const userId = 'u1';
  let service: GoogleCalendarService;
  let prisma: any;
  let api: any;
  const connection = {
    userId,
    accessToken: 'enc',
    refreshToken: 'enc',
    calendarId: 'primary',
  };

  beforeAll(() => {
    process.env.GOOGLE_CLIENT_ID = 'id';
    process.env.GOOGLE_CLIENT_SECRET = 'secret';
    process.env.GOOGLE_REDIRECT_URI = 'https://app/auth/google-callback';
  });

  beforeEach(() => {
    prisma = {
      googleCalendarConnection: {
        findUnique: jest.fn().mockResolvedValue(connection),
        update: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
      calendarEvent: {
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    api = {
      events: {
        list: jest.fn(),
        insert: jest.fn(),
        patch: jest.fn(),
        delete: jest.fn(),
      },
    };
    service = new GoogleCalendarService(prisma as PrismaService);
    jest.spyOn(service as any, 'calendarApi').mockReturnValue(api);
  });

  describe('sync', () => {
    it('guarda los eventos, marca lastSyncAt y limpia el error anterior', async () => {
      api.events.list.mockResolvedValue({
        data: {
          items: [
            {
              id: 'g1',
              summary: 'Stand-Up',
              start: { dateTime: '2026-12-10T10:30:00-03:00' },
              end: { dateTime: '2026-12-10T11:15:00-03:00' },
            },
          ],
        },
      });

      const result = await service.sync(userId);

      expect(result.synced).toBe(1);
      expect(prisma.calendarEvent.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { googleEventId: 'g1' },
          create: expect.objectContaining({ source: 'google', title: 'Stand-Up' }),
        }),
      );
      expect(prisma.googleCalendarConnection.update).toHaveBeenCalledWith({
        where: { userId },
        data: { lastSyncAt: expect.any(Date), lastSyncError: null },
      });
    });

    it('no usa syncToken ni lo combina con orderBy', async () => {
      api.events.list.mockResolvedValue({ data: { items: [] } });
      await service.sync(userId);
      const params = api.events.list.mock.calls[0][0];
      expect(params.syncToken).toBeUndefined();
      expect(params.timeMin).toBeDefined();
      expect(params.timeMax).toBeDefined();
    });

    it('recorre todas las paginas', async () => {
      const ev = (id: string) => ({
        id,
        start: { dateTime: '2026-12-10T10:00:00-03:00' },
        end: { dateTime: '2026-12-10T11:00:00-03:00' },
      });
      api.events.list
        .mockResolvedValueOnce({ data: { items: [ev('a')], nextPageToken: 'p2' } })
        .mockResolvedValueOnce({ data: { items: [ev('b')] } });

      const result = await service.sync(userId);

      expect(api.events.list).toHaveBeenCalledTimes(2);
      expect(api.events.list.mock.calls[1][0].pageToken).toBe('p2');
      expect(result.synced).toBe(2);
    });

    it('borra de la ventana lo que Google ya no devuelve', async () => {
      api.events.list.mockResolvedValue({
        data: {
          items: [
            {
              id: 'sigue',
              start: { dateTime: '2026-12-10T10:00:00-03:00' },
              end: { dateTime: '2026-12-10T11:00:00-03:00' },
            },
          ],
        },
      });
      prisma.calendarEvent.deleteMany.mockResolvedValue({ count: 3 });

      const result = await service.sync(userId);

      expect(prisma.calendarEvent.deleteMany).toHaveBeenCalledWith({
        where: {
          userId,
          source: 'google',
          startTime: { gte: expect.any(Date), lte: expect.any(Date) },
          googleEventId: { notIn: ['sigue'] },
        },
      });
      expect(result.removed).toBe(3);
    });

    it('no pisa las fechas limite de objetivos que NaviTracker subio a Google', async () => {
      prisma.calendarEvent.findMany.mockResolvedValue([{ googleEventId: 'meta-1' }]);
      api.events.list.mockResolvedValue({
        data: {
          items: [
            { id: 'meta-1', summary: 'cambiado en Google', start: { date: '2027-03-01' }, end: { date: '2027-03-02' } },
          ],
        },
      });

      const result = await service.sync(userId);

      expect(prisma.calendarEvent.upsert).not.toHaveBeenCalled();
      expect(result.synced).toBe(0);
      // y la reconciliacion solo toca los de source google
      expect(prisma.calendarEvent.deleteMany.mock.calls[0][0].where.source).toBe('google');
    });

    it('si Google falla, guarda el motivo y propaga el error', async () => {
      api.events.list.mockRejectedValue(new Error('invalid_grant'));

      await expect(service.sync(userId)).rejects.toThrow('invalid_grant');

      expect(prisma.googleCalendarConnection.update).toHaveBeenCalledWith({
        where: { userId },
        data: { lastSyncError: 'invalid_grant' },
      });
    });
  });

  describe('getStatus', () => {
    it('avisa que hay que reconectar cuando el permiso se vencio', async () => {
      prisma.googleCalendarConnection.findUnique.mockResolvedValue({
        ...connection,
        syncEnabled: true,
        lastSyncAt: null,
        lastSyncError: 'invalid_grant',
      });
      const s = await service.getStatus(userId);
      expect(s.connected).toBe(true);
      expect(s.needsReconnect).toBe(true);
    });

    it('un error cualquiera no pide reconectar', async () => {
      prisma.googleCalendarConnection.findUnique.mockResolvedValue({
        ...connection,
        lastSyncError: 'ETIMEDOUT',
      });
      const s = await service.getStatus(userId);
      expect(s.needsReconnect).toBe(false);
      expect(s.lastSyncError).toBe('ETIMEDOUT');
    });

    it('sin conexion: desconectado', async () => {
      prisma.googleCalendarConnection.findUnique.mockResolvedValue(null);
      const s = await service.getStatus(userId);
      expect(s.connected).toBe(false);
      expect(s.needsReconnect).toBe(false);
    });
  });

  describe('pushAllDayEvent', () => {
    const input = { title: '🎯 Terminar ingenieria', date: '2031-12-20' };

    it('sin Google conectado devuelve null y no llama a la API', async () => {
      prisma.googleCalendarConnection.findUnique.mockResolvedValue(null);
      expect(await service.pushAllDayEvent(userId, input)).toBeNull();
      expect(api.events.insert).not.toHaveBeenCalled();
    });

    it('crea un evento de dia completo (fin exclusivo) que no marca ocupado', async () => {
      api.events.insert.mockResolvedValue({ data: { id: 'new-1' } });

      const id = await service.pushAllDayEvent(userId, input);

      expect(id).toBe('new-1');
      expect(api.events.insert).toHaveBeenCalledWith({
        calendarId: 'primary',
        requestBody: expect.objectContaining({
          summary: '🎯 Terminar ingenieria',
          start: { date: '2031-12-20' },
          end: { date: '2031-12-21' },
          transparency: 'transparent',
        }),
      });
    });

    it('si ya existe en Google lo actualiza, no lo duplica', async () => {
      api.events.patch.mockResolvedValue({ data: { id: 'g9' } });

      const id = await service.pushAllDayEvent(userId, { ...input, googleEventId: 'g9' });

      expect(id).toBe('g9');
      expect(api.events.patch).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: 'g9' }),
      );
      expect(api.events.insert).not.toHaveBeenCalled();
    });

    it('si lo borraron a mano en Google (404) lo crea de nuevo', async () => {
      api.events.patch.mockRejectedValue({ code: 404 });
      api.events.insert.mockResolvedValue({ data: { id: 'new-2' } });

      const id = await service.pushAllDayEvent(userId, { ...input, googleEventId: 'viejo' });

      expect(id).toBe('new-2');
    });
  });

  describe('pushTimedEvent', () => {
    it('crea un evento con horario en hora Argentina', async () => {
      api.events.insert.mockResolvedValue({ data: { id: 'ses-1' } });

      const id = await service.pushTimedEvent(userId, {
        title: '🦵 Kinesiología',
        location: 'Consultorio',
        start: new Date('2026-12-15T21:00:00.000Z'),
        end: new Date('2026-12-15T22:00:00.000Z'),
      });

      expect(id).toBe('ses-1');
      expect(api.events.insert).toHaveBeenCalledWith({
        calendarId: 'primary',
        requestBody: expect.objectContaining({
          summary: '🦵 Kinesiología',
          location: 'Consultorio',
          start: {
            dateTime: '2026-12-15T21:00:00.000Z',
            timeZone: 'America/Argentina/Buenos_Aires',
          },
        }),
      });
    });

    it('si ya existe lo actualiza', async () => {
      api.events.patch.mockResolvedValue({ data: { id: 'ses-1' } });
      await service.pushTimedEvent(userId, {
        googleEventId: 'ses-1',
        title: '✅ Kinesiología',
        start: new Date('2026-12-15T21:00:00.000Z'),
        end: new Date('2026-12-15T22:00:00.000Z'),
      });
      expect(api.events.patch).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: 'ses-1' }),
      );
      expect(api.events.insert).not.toHaveBeenCalled();
    });
  });

  describe('removeEvent', () => {
    it('borra en Google y tolera que ya no exista', async () => {
      api.events.delete.mockRejectedValue({ code: 410 });
      await expect(service.removeEvent(userId, 'g1')).resolves.toBeUndefined();
      expect(api.events.delete).toHaveBeenCalledWith({ calendarId: 'primary', eventId: 'g1' });
    });
  });

  describe('disconnect', () => {
    it('borra lo importado de Google pero conserva las fechas de objetivos', async () => {
      await service.disconnect(userId);
      expect(prisma.calendarEvent.deleteMany).toHaveBeenCalledWith({
        where: { userId, source: 'google' },
      });
      expect(prisma.calendarEvent.updateMany).toHaveBeenCalledWith({
        where: { userId, source: { in: ['goal', 'session'] } },
        data: { googleEventId: null },
      });
    });
  });
});
