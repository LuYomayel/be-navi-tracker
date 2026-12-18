import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../config/prisma.service';
import { getLocalDateString } from '../../common/utils/date.utils';
import { DayScoreService, shiftDate } from './day-score.service';

/**
 * Cierra el día: recalcula el score de ayer con todo lo cargado. Sin esto la
 * racha y las stats del mes leen el último cálculo que se hizo durante el día.
 */
@Injectable()
export class DayScoreCronService {
  private readonly logger = new Logger(DayScoreCronService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dayScore: DayScoreService,
  ) {}

  @Cron('10 0 * * *', { timeZone: 'America/Argentina/Buenos_Aires' })
  async closeYesterday() {
    const yesterday = shiftDate(getLocalDateString(), -1);
    // Solo quienes ya tienen score de ayer: el resto se calcula al leerlo.
    const scores = await this.prisma.dayScore.findMany({
      where: { date: yesterday },
      select: { userId: true },
    });
    for (const { userId } of scores) {
      try {
        await this.dayScore.calculate(userId, yesterday);
      } catch (err) {
        this.logger.error(
          `No se pudo cerrar el ${yesterday} de ${userId}: ${(err as Error).message}`,
        );
      }
    }
  }
}
