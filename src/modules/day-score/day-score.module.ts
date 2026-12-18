import { Module } from '@nestjs/common';
import { DayScoreController } from './day-score.controller';
import { DayScoreService } from './day-score.service';
import { DayScoreCronService } from './day-score-cron.service';
import { PrismaService } from '../../config/prisma.service';
import { XpModule } from '../xp/xp.module';

@Module({
  imports: [XpModule],
  controllers: [DayScoreController],
  providers: [DayScoreService, DayScoreCronService, PrismaService],
  exports: [DayScoreService],
})
export class DayScoreModule {}
