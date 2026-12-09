import {
  Body,
  Get,
  CanActivate,
  Controller,
  ExecutionContext,
  Injectable,
  Post,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { PrismaService } from '../../config/prisma.service';
import { QuickActionsService } from './quick-actions.service';
import { GoalService } from '../goal/goal.service';
import { QuickFriendlyErrorsInterceptor } from './quick-friendly-errors.interceptor';

/**
 * Guard por token estático para Atajos de iOS (no pueden renovar JWT).
 * Token en header x-quick-token o query ?key=. Sin QUICK_ACTIONS_TOKEN en el
 * .env, el módulo queda deshabilitado.
 */
@Injectable()
export class QuickTokenGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const expected = process.env.QUICK_ACTIONS_TOKEN;
    if (!expected) {
      throw new UnauthorizedException('Quick actions deshabilitadas');
    }
    const req = ctx.switchToHttp().getRequest();
    const provided = req.headers['x-quick-token'] || req.query?.key || '';
    const a = Buffer.from(String(provided));
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new UnauthorizedException('Token inválido');
    }
    return true;
  }
}

@Controller('quick')
@UseGuards(QuickTokenGuard)
@UseInterceptors(QuickFriendlyErrorsInterceptor)
export class QuickActionsController {
  constructor(
    private readonly quick: QuickActionsService,
    private readonly prisma: PrismaService,
    private readonly goals: GoalService,
  ) {}

  private async userId(): Promise<string> {
    const email = process.env.MP_SYNC_USER_EMAIL || undefined;
    const user = await this.prisma.user.findFirst({
      where: email ? { email } : undefined,
      orderBy: { createdAt: 'asc' },
    });
    if (!user) throw new UnauthorizedException('No hay usuario');
    return user.id;
  }

  @Post('agua')
  async agua(@Body() body: { vasos?: number }) {
    // Sin vasos explícitos manda la config (vasos por tap del panel)
    return this.quick.agua(
      await this.userId(),
      body?.vasos ? Number(body.vasos) : undefined,
    );
  }

  @Post('comida-plan')
  async comidaPlan() {
    return this.quick.comidaPlan(await this.userId());
  }

  @Post('comida')
  async comida(@Body() body: { texto: string }) {
    return this.quick.comida(await this.userId(), String(body?.texto || ''));
  }

  @Post('entreno')
  async entreno(
    @Body()
    body: {
      minutos?: number;
      kcal?: number;
      distancia_km?: number;
      tipo?: string;
    },
  ) {
    return this.quick.entreno(await this.userId(), {
      minutos: body?.minutos ? Number(body.minutos) : undefined,
      kcal: body?.kcal ? Number(body.kcal) : undefined,
      distancia_km: body?.distancia_km ? Number(body.distancia_km) : undefined,
      tipo: body?.tipo ? String(body.tipo) : undefined,
    });
  }

  // Cierre del día: automatización de las 22:00 que muestra qué falta.
  @Get('cierre-dia')
  async cierreDia() {
    return this.quick.cierreDia(await this.userId());
  }

  // Atajo de la mañana (automatización "al despertar" del Watch/iPhone).
  // `duracion` acepta "7:45", "7h 30m", horas decimales o minutos.
  @Post('sueno')
  async sueno(
    @Body()
    body: {
      duracion?: number | string;
      minutos?: number | string;
      calidad?: number;
      acoste?: string;
      desperte?: string;
      profundo?: number;
      rem?: number;
      despierto?: number;
      pulsaciones?: number;
    },
  ) {
    return this.quick.sueno(await this.userId(), {
      duracion: body?.duracion ?? body?.minutos,
      calidad: body?.calidad !== undefined ? Number(body.calidad) : undefined,
      acoste: body?.acoste ? String(body.acoste) : undefined,
      desperte: body?.desperte ? String(body.desperte) : undefined,
      profundo: body?.profundo ? Number(body.profundo) : undefined,
      rem: body?.rem ? Number(body.rem) : undefined,
      despierto: body?.despierto ? Number(body.despierto) : undefined,
      pulsaciones: body?.pulsaciones ? Number(body.pulsaciones) : undefined,
    });
  }

  @Post('gasto')
  async gasto(
    @Body()
    body: {
      monto: number | string;
      descripcion: string;
      tarjeta?: boolean | string;
    },
  ) {
    // tarjeta: true = crédito con la Visa propia; texto = otra tarjeta ("Hermano")
    const tarjeta =
      typeof body?.tarjeta === 'string' ? body.tarjeta : !!body?.tarjeta;
    // El monto va CRUDO: el atajo de Wallet manda "$1.500,00" y Number() lo
    // haría NaN antes de que el service lo pueda parsear.
    return this.quick.gasto(
      await this.userId(),
      body?.monto,
      String(body?.descripcion ?? ''),
      tarjeta,
    );
  }

  @Post('nota')
  async nota(@Body() body: { texto: string; mood?: number }) {
    return this.quick.nota(
      await this.userId(),
      String(body?.texto || ''),
      body?.mood !== undefined ? Number(body.mood) : undefined,
    );
  }

  /**
   * Avance de un objetivo reportado por una app de afuera (los labs de
   * node-bases mandan cuantos tests pasan). El objetivo se busca por su clave.
   */
  @Post('objetivo')
  async objetivo(
    @Body() body: { clave: string; valor: number; total?: number; nota?: string },
  ) {
    const res = await this.goals.syncExternal(
      await this.userId(),
      String(body?.clave || ''),
      {
        value: Number(body?.valor),
        total: body?.total !== undefined ? Number(body.total) : undefined,
        note: body?.nota,
      },
    );
    return {
      ok: true,
      changed: res.changed,
      objetivo: res.goal.name,
      valor: res.goal.currentValue,
      meta: res.goal.targetValue,
      estado: res.goal.status,
    };
  }
}
