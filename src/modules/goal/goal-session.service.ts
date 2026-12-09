import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { GoogleCalendarService } from '../calendar/google-calendar.service';
import { getLocalDateString } from '../../common/utils/date.utils';
import {
  MAX_SESSIONS_PER_CREATE,
  SESSION_STATUSES,
  attendance,
  expandDates,
  isDate,
  isTime,
  sessionEventTitle,
  sessionTimes,
  valueFromSessions,
} from './goal-session';

/**
 * Sesiones con dia y hora de un objetivo (kinesiologia, una clase, un
 * entrenamiento). Cada sesion tiene su evento en el calendario (source
 * "session") y, si Google esta conectado, tambien alla. Se marca si fui o no.
 * Google es best-effort: si falla, la sesion queda igual.
 */
@Injectable()
export class GoalSessionService {
  private readonly logger = new Logger(GoalSessionService.name);

  constructor(
    private prisma: PrismaService,
    private google: GoogleCalendarService,
  ) {}

  private async ownedGoal(goalId: string, userId: string) {
    const goal = await this.prisma.goal.findFirst({ where: { id: goalId, userId } });
    if (!goal) throw new NotFoundException('Objetivo no encontrado');
    return goal;
  }

  private async ownedSession(id: string, userId: string) {
    const session = await this.prisma.goalSession.findFirst({
      where: { id, userId },
      include: { goal: { select: { emoji: true, name: true } } },
    });
    if (!session) throw new NotFoundException('Sesión no encontrada');
    return session;
  }

  async list(goalId: string, userId: string) {
    const sessions = await this.prisma.goalSession.findMany({
      where: { goalId, userId },
      orderBy: [{ date: 'asc' }, { time: 'asc' }],
    });
    return { sessions, attendance: attendance(sessions, getLocalDateString()) };
  }

  /** Crea una sesion o una serie (dias de la semana x semanas). */
  async create(goalId: string, body: any, userId: string) {
    const goal = await this.ownedGoal(goalId, userId);

    const title = String(body?.title ?? '').trim();
    if (!title) throw new BadRequestException('Ponele un nombre a la sesión');
    if (!isDate(body?.date)) throw new BadRequestException('Fecha inválida');
    if (!isTime(body?.time)) throw new BadRequestException('Hora inválida');
    const durationMin = Math.min(
      600,
      Math.max(5, Math.round(Number(body?.durationMin) || 60)),
    );
    const location = String(body?.location ?? '').trim() || null;
    const weekdays = Array.isArray(body?.weekdays)
      ? body.weekdays.map((d: any) => Number(d)).filter((d: number) => Number.isInteger(d))
      : [];
    const weeks = Math.min(52, Math.max(1, Math.round(Number(body?.weeks) || 1)));

    const dates = expandDates(body.date, weekdays, weeks);
    if (dates.length === 0)
      throw new BadRequestException('Con esos días no cae ninguna sesión');
    if (dates.length > MAX_SESSIONS_PER_CREATE)
      throw new BadRequestException(
        `Son ${dates.length} sesiones: cargá hasta ${MAX_SESSIONS_PER_CREATE} por vez`,
      );

    const created: any[] = [];
    for (const date of dates) {
      const session = await this.prisma.goalSession.create({
        data: { goalId, userId, title, date, time: body.time, durationMin, location },
      });
      await this.syncEvent(session, goal.emoji);
      created.push(session);
    }
    return created;
  }

  /** Marcar fui / no fui, o mover de dia y hora. */
  async update(id: string, body: any, userId: string) {
    const session = await this.ownedSession(id, userId);
    const data: any = {};

    if (body?.status !== undefined) {
      if (!SESSION_STATUSES.includes(body.status))
        throw new BadRequestException('Estado inválido');
      data.status = body.status;
    }
    if (body?.date !== undefined) {
      if (!isDate(body.date)) throw new BadRequestException('Fecha inválida');
      data.date = body.date;
    }
    if (body?.time !== undefined) {
      if (!isTime(body.time)) throw new BadRequestException('Hora inválida');
      data.time = body.time;
    }
    if (body?.title !== undefined) {
      const title = String(body.title).trim();
      if (!title) throw new BadRequestException('Ponele un nombre a la sesión');
      data.title = title;
    }
    if (body?.durationMin !== undefined) {
      data.durationMin = Math.min(
        600,
        Math.max(5, Math.round(Number(body.durationMin) || 60)),
      );
    }
    if (body?.location !== undefined)
      data.location = String(body.location ?? '').trim() || null;
    if (body?.note !== undefined)
      data.note = String(body.note ?? '').trim() || null;

    const updated = await this.prisma.goalSession.update({ where: { id }, data });
    await this.syncEvent(updated, session.goal?.emoji);
    if (data.status !== undefined) await this.recount(session.goalId, userId);
    return updated;
  }

  async remove(id: string, userId: string) {
    const session = await this.ownedSession(id, userId);
    try {
      const event = await this.prisma.calendarEvent.findFirst({
        where: { sessionId: id, userId },
      });
      if (event) {
        if (event.googleEventId) {
          await this.google
            .removeEvent(userId, event.googleEventId)
            .catch((err) =>
              this.logger.warn(
                `No se pudo borrar la sesión en Google: ${err?.message ?? err}`,
              ),
            );
        }
        await this.prisma.calendarEvent.delete({ where: { id: event.id } });
      }
    } catch (err) {
      this.logger.error(
        `Fallo la limpieza del evento de la sesión: ${(err as Error)?.message ?? err}`,
      );
    }
    await this.prisma.goalSession.delete({ where: { id } });
    await this.recount(session.goalId, userId);
    return { deleted: true };
  }

  /**
   * Si el objetivo cuenta sesiones (numerico con `sessionsCount`), deja su
   * valor actual = punto de partida + sesiones marcadas "fui", y lo da por
   * logrado al llegar a la meta. En cualquier otro objetivo no hace nada.
   */
  async recount(goalId: string, userId: string) {
    const goal = await this.prisma.goal.findFirst({ where: { id: goalId, userId } });
    if (!goal || goal.metricType !== 'number' || !goal.sessionsCount) return null;

    const sessions = await this.prisma.goalSession.findMany({
      where: { goalId, userId },
      select: { status: true },
    });
    const currentValue = valueFromSessions(goal.startValue, sessions);
    const reached = goal.targetValue != null && currentValue >= goal.targetValue;
    const justAchieved = reached && goal.status === 'active';
    if (currentValue === goal.currentValue && !justAchieved) return goal;

    return this.prisma.goal.update({
      where: { id: goalId },
      data: {
        currentValue,
        ...(justAchieved ? { status: 'achieved', achievedAt: new Date() } : {}),
      },
    });
  }

  /** Deja el evento de la sesion (local y en Google) igual a la sesion. */
  private async syncEvent(session: any, emoji?: string | null) {
    try {
      const { start, end } = sessionTimes(
        session.date,
        session.time,
        session.durationMin,
      );
      const title = sessionEventTitle(session.title, session.status, emoji);
      const data = {
        title,
        description: 'Sesión de un objetivo (NaviTracker)',
        location: session.location ?? null,
        startTime: start,
        endTime: end,
        allDay: false,
      };

      const existing = await this.prisma.calendarEvent.findFirst({
        where: { sessionId: session.id, userId: session.userId },
      });
      const event = existing
        ? await this.prisma.calendarEvent.update({
            where: { id: existing.id },
            data,
          })
        : await this.prisma.calendarEvent.create({
            data: {
              ...data,
              userId: session.userId,
              goalId: session.goalId,
              sessionId: session.id,
              source: 'session',
            },
          });

      try {
        const googleEventId = await this.google.pushTimedEvent(session.userId, {
          googleEventId: event.googleEventId,
          title,
          description: data.description,
          location: data.location,
          start,
          end,
        });
        if (googleEventId && googleEventId !== event.googleEventId) {
          await this.prisma.calendarEvent.update({
            where: { id: event.id },
            data: { googleEventId, syncedAt: new Date() },
          });
        }
      } catch (err) {
        this.logger.warn(
          `No se pudo subir a Google la sesión "${session.title}": ${(err as Error)?.message ?? err}`,
        );
      }
    } catch (err) {
      // El calendario nunca tiene que impedir guardar una sesion.
      this.logger.error(
        `Fallo el evento de la sesión "${session.title}": ${(err as Error)?.message ?? err}`,
      );
    }
  }
}
