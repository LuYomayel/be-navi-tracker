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
  // El MCP expone toda la seccion Objetivos, no solo el fondo.
  exports: [
    GoalService,
    GoalCalendarService,
    GoalSessionService,
    BrainDumpService,
  ],
})
export class GoalModule {}
