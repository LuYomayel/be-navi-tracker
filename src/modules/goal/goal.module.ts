import { Module } from '@nestjs/common';
import { GoalService } from './goal.service';
import { GoalCalendarService } from './goal-calendar.service';
import { BrainDumpService } from './brain-dump.service';
import { GoalSessionService } from './goal-session.service';
import { GoalController } from './goal.controller';
import { BrainDumpController } from './brain-dump.controller';
import { PrismaService } from '../../config/prisma.service';
import { CalendarModule } from '../calendar/calendar.module';

@Module({
  imports: [CalendarModule],
  controllers: [GoalController, BrainDumpController],
  providers: [
    GoalService,
    GoalCalendarService,
    GoalSessionService,
    BrainDumpService,
    PrismaService,
  ],
  exports: [GoalService],
})
export class GoalModule {}
