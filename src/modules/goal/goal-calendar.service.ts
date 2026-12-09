import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { GoogleCalendarService } from '../calendar/google-calendar.service';

interface GoalForCalendar {
  id: string;
  userId: string;
  name: string;
  emoji?: string | null;
  description?: string | null;
  targetDate?: string | null;
  status: string;
  calendarSync?: boolean;
}

/**
 * La fecha limite de un objetivo en el calendario. Cada objetivo activo con
 * fecha tiene UN evento de dia completo (source "goal") en la tabla local, que
 * es lo que leen la agenda y el briefing; si Google Calendar esta conectado se
 * sube tambien ahi. Google es best-effort: si falla, el evento local queda igual.
 */
@Injectable()
export class GoalCalendarService {
  private readonly logger = new Logger(GoalCalendarService.name);

  constructor(
    private prisma: PrismaService,
    private google: GoogleCalendarService,
  ) {}

  private wantsEvent(goal: GoalForCalendar) {
    return (
      !!goal.targetDate && goal.status === 'active' && goal.calendarSync !== false
    );
  }

  /** Deja el evento del objetivo como corresponde a su estado actual (crea, mueve o borra). */
  async syncGoal(goal: GoalForCalendar): Promise<void> {
    try {
      const existing = await this.prisma.calendarEvent.findFirst({
        where: { goalId: goal.id, userId: goal.userId, source: 'goal' },
      });

      if (!this.wantsEvent(goal)) {
        if (existing) await this.removeEvent(goal.userId, existing);
        return;
      }

      const title = `${goal.emoji || '🎯'} ${goal.name}`;
      const date = goal.targetDate as string;
      const data = {
        title,
        description: 'Fecha límite del objetivo (NaviTracker)',
        // Dia completo anclado a hora Argentina, igual que los de Google.
        startTime: new Date(`${date}T00:00:00-03:00`),
        endTime: new Date(`${date}T23:59:59-03:00`),
        allDay: true,
      };

      const event = existing
        ? await this.prisma.calendarEvent.update({
            where: { id: existing.id },
            data,
          })
        : await this.prisma.calendarEvent.create({
            data: { ...data, userId: goal.userId, goalId: goal.id, source: 'goal' },
          });

      try {
        const googleEventId = await this.google.pushAllDayEvent(goal.userId, {
          googleEventId: event.googleEventId,
          title,
          description: data.description,
          date,
        });
        if (googleEventId && googleEventId !== event.googleEventId) {
          await this.prisma.calendarEvent.update({
            where: { id: event.id },
            data: { googleEventId, syncedAt: new Date() },
          });
        }
      } catch (err) {
        this.logger.warn(
          `No se pudo subir a Google la fecha de "${goal.name}": ${(err as Error)?.message ?? err}`,
        );
      }
    } catch (err) {
      // El calendario nunca tiene que impedir guardar un objetivo.
      this.logger.error(
        `Fallo el evento de calendario de "${goal.name}": ${(err as Error)?.message ?? err}`,
      );
    }
  }

  private async removeEvent(userId: string, event: any) {
    if (event.googleEventId) {
      await this.google
        .removeEvent(userId, event.googleEventId)
        .catch((err) =>
          this.logger.warn(
            `No se pudo borrar el evento en Google: ${err?.message ?? err}`,
          ),
        );
    }
    await this.prisma.calendarEvent.delete({ where: { id: event.id } });
  }

  /** Antes de borrar objetivos: saca sus eventos (los locales caen por cascade, los de Google no). */
  async removeForGoals(userId: string, goalIds: string[]): Promise<void> {
    try {
      const events = await this.prisma.calendarEvent.findMany({
        where: {
          userId,
          source: { in: ['goal', 'session'] },
          goalId: { in: goalIds },
        },
      });
      for (const e of events) await this.removeEvent(userId, e);
    } catch (err) {
      this.logger.error(
        `Fallo la limpieza de eventos de objetivos: ${(err as Error)?.message ?? err}`,
      );
    }
  }

  /**
   * Re-sube a Google las fechas de todos los objetivos activos. Para cuando se
   * conecta Google despues de haber cargado objetivos.
   */
  async resyncAll(userId: string): Promise<{ synced: number }> {
    const goals = await this.prisma.goal.findMany({ where: { userId } });
    for (const g of goals) await this.syncGoal(g);
    return { synced: goals.filter((g) => this.wantsEvent(g)).length };
  }
}
