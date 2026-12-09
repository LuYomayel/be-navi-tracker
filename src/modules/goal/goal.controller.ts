import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { GoalService, LinkType } from './goal.service';
import { GoalCalendarService } from './goal-calendar.service';
import { GoalSessionService } from './goal-session.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';

@Controller('goals')
@UseGuards(JwtAuthGuard)
export class GoalController {
  constructor(
    private readonly goalService: GoalService,
    private readonly goalCalendar: GoalCalendarService,
    private readonly sessions: GoalSessionService,
  ) {}

  private uid(req: any): string {
    const userId = req.user?.userId;
    if (!userId) throw new HttpException('No autorizado', HttpStatus.UNAUTHORIZED);
    return userId;
  }

  // Las rutas fijas van ANTES de las que llevan :id.

  @Get()
  async getAll(@Req() req: any) {
    return { success: true, data: await this.goalService.getAll(this.uid(req)) };
  }

  /** Compat: progreso del fondo (widget de Hoy). */
  @Get('progress')
  async progress(@Req() req: any) {
    return {
      success: true,
      data: await this.goalService.getProgress(this.uid(req)),
    };
  }

  @Get('tree')
  async tree(@Req() req: any, @Query('archived') archived?: string) {
    return {
      success: true,
      data: await this.goalService.getTree(this.uid(req), {
        includeArchived: archived === 'true' || archived === '1',
      }),
    };
  }

  @Get('timeline')
  async timeline(@Req() req: any) {
    return {
      success: true,
      data: await this.goalService.getTimeline(this.uid(req)),
    };
  }

  @Get('linkables')
  async linkables(@Req() req: any) {
    return {
      success: true,
      data: await this.goalService.getLinkables(this.uid(req)),
    };
  }

  /** Vincula o desvincula (goalId null) un habito, tarea o proyecto existente. */
  @Put('link')
  async link(@Req() req: any, @Body() body: any) {
    return {
      success: true,
      data: await this.goalService.setLink(
        this.uid(req),
        body?.type as LinkType,
        body?.id,
        body?.goalId ?? null,
      ),
    };
  }

  /** Re-sube al calendario (y a Google si esta conectado) las fechas de los objetivos. */
  @Post('calendar/resync')
  async resyncCalendar(@Req() req: any) {
    return {
      success: true,
      data: await this.goalCalendar.resyncAll(this.uid(req)),
    };
  }

  @Delete('checkins/:checkinId')
  async removeCheckin(@Req() req: any, @Param('checkinId') checkinId: string) {
    return {
      success: true,
      data: await this.goalService.removeCheckin(checkinId, this.uid(req)),
    };
  }

  /** Marcar fui / no fui, o mover la sesion. */
  @Put('sessions/:sessionId')
  async updateSession(
    @Req() req: any,
    @Param('sessionId') sessionId: string,
    @Body() body: any,
  ) {
    return {
      success: true,
      data: await this.sessions.update(sessionId, body ?? {}, this.uid(req)),
    };
  }

  @Delete('sessions/:sessionId')
  async removeSession(@Req() req: any, @Param('sessionId') sessionId: string) {
    return {
      success: true,
      data: await this.sessions.remove(sessionId, this.uid(req)),
    };
  }

  @Post()
  async create(@Req() req: any, @Body() body: any) {
    return {
      success: true,
      data: await this.goalService.create(body, this.uid(req)),
    };
  }

  @Get(':id')
  async detail(@Req() req: any, @Param('id') id: string) {
    return {
      success: true,
      data: {
        ...(await this.goalService.getDetail(id, this.uid(req))),
        ...(await this.sessions.list(id, this.uid(req))),
      },
    };
  }

  @Post(':id/sessions')
  async createSessions(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: any,
  ) {
    return {
      success: true,
      data: await this.sessions.create(id, body ?? {}, this.uid(req)),
    };
  }

  @Post(':id/contributions')
  async contribute(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: any,
  ) {
    const res = await this.goalService.logContribution(this.uid(req), body, id);
    if (!res)
      throw new HttpException('Objetivo no encontrado', HttpStatus.NOT_FOUND);
    return { success: true, data: res };
  }

  @Post(':id/checkins')
  async checkin(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    return {
      success: true,
      data: await this.goalService.logCheckin(id, body ?? {}, this.uid(req)),
    };
  }

  @Put(':id')
  async update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    await this.goalService.update(id, body, this.uid(req));
    // Prender "contar sesiones" o cambiar el punto de partida recalcula el valor.
    if (body?.sessionsCount !== undefined || body?.startValue !== undefined) {
      await this.sessions.recount(id, this.uid(req));
    }
    return { success: true };
  }

  @Delete(':id')
  async remove(@Req() req: any, @Param('id') id: string) {
    return {
      success: true,
      data: await this.goalService.remove(id, this.uid(req)),
    };
  }
}
