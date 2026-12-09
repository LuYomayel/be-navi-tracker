import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import * as crypto from 'crypto';
import { getLocalDateString } from '../../common/utils/date.utils';

// googleapis is an optional dependency - Google Calendar features
// will only work when GOOGLE_CLIENT_ID is configured
let google: any;
try {
  google = require('googleapis').google;
} catch {
  // googleapis not installed - Google Calendar features disabled
}

const SYNC_DAYS_BACK = 7;
const SYNC_DAYS_AHEAD = 90;
const RECONNECT_ERRORS =
  /invalid_grant|unauthorized_client|invalid_client|insufficient|invalid credentials/i;

function addDays(date: string, n: number): string {
  const d = new Date(
    Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10) + n),
  );
  return d.toISOString().slice(0, 10);
}

/**
 * Inicio y fin de un evento de Google. Los de dia completo vienen como fecha
 * sola y con el fin EXCLUSIVO (un evento del 10 trae end = 11): se anclan a
 * hora Argentina. Antes se hacia `new Date('2026-12-10')` = medianoche UTC =
 * las 21:00 del dia 9 en Argentina, y el evento no aparecia en ningun dia.
 */
export function parseGoogleEventTimes(event: any): {
  startTime: Date;
  endTime: Date;
  allDay: boolean;
} | null {
  if (event?.start?.dateTime) {
    return {
      startTime: new Date(event.start.dateTime),
      endTime: new Date(event.end?.dateTime ?? event.start.dateTime),
      allDay: false,
    };
  }
  const startDate = event?.start?.date;
  if (!startDate) return null;
  const endExclusive = event.end?.date ?? addDays(startDate, 1);
  return {
    startTime: new Date(`${startDate}T00:00:00-03:00`),
    endTime: new Date(
      new Date(`${endExclusive}T00:00:00-03:00`).getTime() - 1000,
    ),
    allDay: true,
  };
}

/** Mensaje util de un error de la API de Google (el code solo no dice nada). */
export function describeGoogleError(err: any): string {
  const detail =
    err?.response?.data?.error_description ||
    err?.response?.data?.error?.message ||
    err?.response?.data?.error ||
    err?.message ||
    String(err);
  return String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(
    0,
    500,
  );
}

@Injectable()
export class GoogleCalendarService {
  private readonly logger = new Logger(GoogleCalendarService.name);
  private oauth2Client: any;

  constructor(private prisma: PrismaService) {
    if (
      google &&
      process.env.GOOGLE_CLIENT_ID &&
      process.env.GOOGLE_CLIENT_SECRET
    ) {
      this.oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        process.env.GOOGLE_REDIRECT_URI,
      );
    }
  }

  private ensureConfigured() {
    if (!this.oauth2Client) {
      throw new NotFoundException(
        'Google Calendar not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI.',
      );
    }
  }

  async getAuthUrl(userId: string, platform?: string) {
    this.ensureConfigured();
    // En mobile marcamos el state para que la pagina de callback rebote el
    // code a la app via deep link (navitracker://oauth-callback).
    const isNative = platform === 'ios' || platform === 'android';
    const url = this.oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: [
        'https://www.googleapis.com/auth/calendar.readonly',
        'https://www.googleapis.com/auth/calendar.events',
      ],
      state: isNative ? `${userId}:native` : userId,
      prompt: 'consent',
    });
    return { url };
  }

  async handleCallback(userId: string, code: string) {
    this.ensureConfigured();
    const { tokens } = await this.oauth2Client.getToken(code);

    await this.prisma.googleCalendarConnection.upsert({
      where: { userId },
      create: {
        userId,
        accessToken: this.encrypt(tokens.access_token),
        refreshToken: this.encrypt(tokens.refresh_token),
        tokenExpiresAt: new Date(tokens.expiry_date),
      },
      update: {
        accessToken: this.encrypt(tokens.access_token),
        ...(tokens.refresh_token
          ? { refreshToken: this.encrypt(tokens.refresh_token) }
          : {}),
        tokenExpiresAt: new Date(tokens.expiry_date),
      },
    });

    await this.sync(userId);
    return { connected: true };
  }

  /**
   * Sincroniza TODAS las conexiones de Google Calendar (best-effort).
   * Un fallo en una conexion no frena las demas. Usado por el cron.
   */
  async syncAllConnections(): Promise<{
    total: number;
    ok: number;
    failed: number;
  }> {
    const connections = await this.prisma.googleCalendarConnection.findMany({
      select: { userId: true },
    });
    let ok = 0;
    let failed = 0;
    for (const conn of connections) {
      try {
        await this.sync(conn.userId);
        ok++;
      } catch (err) {
        failed++;
        // Antes el error se tragaba: el log decia "1 con error" y nada mas.
        this.logger.warn(
          `Sync de ${conn.userId} fallo: ${(err as Error)?.message ?? err}`,
        );
      }
    }
    return { total: connections.length, ok, failed };
  }

  /**
   * Cliente de la API de Calendar para una conexion. Un OAuth2 nuevo por
   * llamada: el cliente compartido guardaba las credenciales del ultimo
   * usuario sincronizado.
   */
  protected calendarApi(connection: {
    accessToken: string;
    refreshToken: string;
  }): any {
    const auth = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      process.env.GOOGLE_REDIRECT_URI,
    );
    auth.setCredentials({
      access_token: this.decrypt(connection.accessToken),
      refresh_token: this.decrypt(connection.refreshToken),
    });
    return google.calendar({ version: 'v3', auth });
  }

  /**
   * Trae de Google la ventana [hoy - 7 dias, hoy + 90 dias] completa y deja la
   * tabla local igual: crea/actualiza lo que vino y borra lo que ya no esta
   * (eventos borrados o movidos fuera de la ventana). Siempre es sync completa
   * de la ventana: el syncToken incremental nunca llego a funcionar (Google no
   * lo emite con orderBy/timeMin), asi que los borrados no se enteraban.
   */
  async sync(userId: string) {
    this.ensureConfigured();
    const connection = await this.prisma.googleCalendarConnection.findUnique({
      where: { userId },
    });
    if (!connection)
      throw new NotFoundException('Google Calendar not connected');

    try {
      const calendar = this.calendarApi(connection);
      const today = getLocalDateString();
      const timeMin = new Date(`${addDays(today, -SYNC_DAYS_BACK)}T00:00:00-03:00`);
      const timeMax = new Date(`${addDays(today, SYNC_DAYS_AHEAD)}T23:59:59-03:00`);

      const events: any[] = [];
      let pageToken: string | undefined;
      do {
        const response = await calendar.events.list({
          calendarId: connection.calendarId || 'primary',
          timeMin: timeMin.toISOString(),
          timeMax: timeMax.toISOString(),
          singleEvents: true,
          orderBy: 'startTime',
          maxResults: 250,
          ...(pageToken ? { pageToken } : {}),
        });
        events.push(...(response.data.items || []));
        pageToken = response.data.nextPageToken || undefined;
      } while (pageToken);

      // Las fechas limite de objetivos las escribe NaviTracker en Google: aca
      // no se pisan ni se borran (la fuente de verdad es el objetivo).
      const goalEvents = await this.prisma.calendarEvent.findMany({
        where: {
          userId,
          source: { in: ['goal', 'session'] },
          googleEventId: { not: null },
        },
        select: { googleEventId: true },
      });
      const ownIds = new Set(goalEvents.map((e) => e.googleEventId));

      const seen: string[] = [];
      let syncedCount = 0;
      for (const event of events) {
        if (!event.id || ownIds.has(event.id)) continue;
        if (event.status === 'cancelled') continue; // lo borra la reconciliacion
        const times = parseGoogleEventTimes(event);
        if (!times) continue;
        seen.push(event.id);

        const data = {
          title: event.summary || '(Sin titulo)',
          description: event.description ?? null,
          location: event.location ?? null,
          startTime: times.startTime,
          endTime: times.endTime,
          allDay: times.allDay,
          syncedAt: new Date(),
        };
        await this.prisma.calendarEvent.upsert({
          where: { googleEventId: event.id },
          create: { userId, googleEventId: event.id, source: 'google', ...data },
          update: data,
        });
        syncedCount++;
      }

      // Lo que esta en la ventana localmente y Google ya no devolvio = borrado.
      const removed = await this.prisma.calendarEvent.deleteMany({
        where: {
          userId,
          source: 'google',
          startTime: { gte: timeMin, lte: timeMax },
          ...(seen.length ? { googleEventId: { notIn: seen } } : {}),
        },
      });

      await this.prisma.googleCalendarConnection.update({
        where: { userId },
        data: { lastSyncAt: new Date(), lastSyncError: null },
      });

      return { synced: syncedCount, removed: removed.count };
    } catch (err: any) {
      const message = describeGoogleError(err);
      await this.prisma.googleCalendarConnection
        .update({ where: { userId }, data: { lastSyncError: message } })
        .catch(() => undefined);
      throw err;
    }
  }

  /**
   * Crea o actualiza en Google un evento de dia completo (la fecha limite de un
   * objetivo). Devuelve el id del evento en Google, o null si el usuario no
   * tiene Google conectado (no es un error: el evento local alcanza).
   */
  async pushAllDayEvent(
    userId: string,
    input: {
      googleEventId?: string | null;
      title: string;
      description?: string | null;
      date: string; // YYYY-MM-DD
    },
  ): Promise<string | null> {
    if (!this.oauth2Client) return null;
    const connection = await this.prisma.googleCalendarConnection.findUnique({
      where: { userId },
    });
    if (!connection) return null;

    const calendar = this.calendarApi(connection);
    const calendarId = connection.calendarId || 'primary';
    const requestBody = {
      summary: input.title,
      description: input.description ?? undefined,
      start: { date: input.date },
      end: { date: addDays(input.date, 1) }, // en Google el fin es exclusivo
      transparency: 'transparent', // no te marca ocupado
    };

    return this.upsertEvent(calendar, calendarId, input.googleEventId, requestBody);
  }

  /**
   * Crea o actualiza en Google un evento con horario (una sesion de un
   * objetivo). Devuelve el id del evento, o null si Google no esta conectado.
   */
  async pushTimedEvent(
    userId: string,
    input: {
      googleEventId?: string | null;
      title: string;
      description?: string | null;
      location?: string | null;
      start: Date;
      end: Date;
    },
  ): Promise<string | null> {
    if (!this.oauth2Client) return null;
    const connection = await this.prisma.googleCalendarConnection.findUnique({
      where: { userId },
    });
    if (!connection) return null;

    const tz = 'America/Argentina/Buenos_Aires';
    return this.upsertEvent(
      this.calendarApi(connection),
      connection.calendarId || 'primary',
      input.googleEventId,
      {
        summary: input.title,
        description: input.description ?? undefined,
        location: input.location ?? undefined,
        start: { dateTime: input.start.toISOString(), timeZone: tz },
        end: { dateTime: input.end.toISOString(), timeZone: tz },
      },
    );
  }

  private async upsertEvent(
    calendar: any,
    calendarId: string,
    googleEventId: string | null | undefined,
    requestBody: any,
  ): Promise<string | null> {
    if (googleEventId) {
      try {
        const res = await calendar.events.patch({
          calendarId,
          eventId: googleEventId,
          requestBody,
        });
        return res.data.id ?? googleEventId;
      } catch (err: any) {
        // Lo borraron a mano en Google: se crea de nuevo.
        if (err?.code !== 404 && err?.code !== 410) throw err;
      }
    }
    const res = await calendar.events.insert({ calendarId, requestBody });
    return res.data.id ?? null;
  }

  /** Borra un evento en Google. Best-effort: si ya no esta, no es un error. */
  async removeEvent(userId: string, googleEventId: string): Promise<void> {
    if (!this.oauth2Client) return;
    const connection = await this.prisma.googleCalendarConnection.findUnique({
      where: { userId },
    });
    if (!connection) return;
    try {
      await this.calendarApi(connection).events.delete({
        calendarId: connection.calendarId || 'primary',
        eventId: googleEventId,
      });
    } catch (err: any) {
      if (err?.code !== 404 && err?.code !== 410) throw err;
    }
  }

  async disconnect(userId: string) {
    await this.prisma.calendarEvent.deleteMany({
      where: { userId, source: 'google' },
    });
    // Las fechas de objetivos siguen en NaviTracker, ya sin su par en Google.
    await this.prisma.calendarEvent.updateMany({
      where: { userId, source: { in: ['goal', 'session'] } },
      data: { googleEventId: null },
    });
    await this.prisma.googleCalendarConnection
      .delete({ where: { userId } })
      .catch(() => {
        // Already disconnected
      });
    return { disconnected: true };
  }

  async getStatus(userId: string) {
    const connection = await this.prisma.googleCalendarConnection.findUnique({
      where: { userId },
    });
    const lastSyncError = connection?.lastSyncError ?? null;
    return {
      configured: !!this.oauth2Client,
      connected: !!connection,
      syncEnabled: connection?.syncEnabled ?? false,
      lastSyncAt: connection?.lastSyncAt,
      calendarId: connection?.calendarId,
      lastSyncError,
      // El permiso se vencio o se revoco: hay que volver a conectar.
      needsReconnect: !!lastSyncError && RECONNECT_ERRORS.test(lastSyncError),
    };
  }

  // AES-256-GCM encryption
  private getEncryptionKey(): Buffer {
    const key = process.env.ENCRYPTION_KEY;
    if (!key) {
      // Fallback: use a derived key from JWT_SECRET (not ideal but functional)
      const secret = process.env.JWT_SECRET || 'navitracker-default-key';
      return crypto.scryptSync(secret, 'salt', 32);
    }
    // If key is hex-encoded 32 bytes
    if (key.length === 64) return Buffer.from(key, 'hex');
    // Otherwise derive from it
    return crypto.scryptSync(key, 'salt', 32);
  }

  private encrypt(text: string): string {
    const key = this.getEncryptionKey();
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
  }

  private decrypt(encryptedText: string): string {
    const key = this.getEncryptionKey();
    const [ivHex, authTagHex, encrypted] = encryptedText.split(':');
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  }
}
