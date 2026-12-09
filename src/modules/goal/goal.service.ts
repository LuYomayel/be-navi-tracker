import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import {
  getLocalDateString,
  toLocalDateString,
} from '../../common/utils/date.utils';
import {
  GOAL_AREAS,
  GOAL_STATUSES,
  HORIZONS,
  METRIC_TYPES,
  addDays,
  computePace,
  computePercent,
  habitAdherence,
  horizonsOf,
} from './goal-progress';
import { GoalCalendarService } from './goal-calendar.service';

export interface CreateGoalInput {
  name: string;
  description?: string;
  why?: string;
  emoji?: string;
  area?: string;
  horizon?: string;
  parentId?: string | null;
  metricType?: string;
  unit?: string;
  startValue?: number | null;
  targetValue?: number | null;
  currentValue?: number | null;
  targetUsd?: number;
  currentUsd?: number;
  startDate?: string;
  targetDate?: string | null;
  calendarSync?: boolean;
}

export interface UpdateGoalInput extends Partial<CreateGoalInput> {
  status?: string;
  order?: number;
}

export interface LogContributionInput {
  amountUsd: number;
  description?: string;
  date?: string;
}

export interface LogCheckinInput {
  value: number;
  note?: string;
  date?: string;
}

export type LinkType = 'habit' | 'task' | 'project';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ADHERENCE_WINDOW_DAYS = 30;

/** Todo lo que hace falta para calcular el avance de los objetivos de un usuario. */
interface GoalContext {
  goals: any[];
  tasks: any[];
  habits: any[];
  projects: any[];
  latestWeight: number | null;
  today: string;
}

/**
 * Objetivos de cualquier tipo. Un objetivo se subdivide en metas (hijos), cada
 * una con su plazo, su fecha limite y su forma de medirse. El fondo Nueva
 * Zelanda es un objetivo mas (metricType "money"): sus aportes siguen
 * registrandose como GoalContribution y acumulan en `currentUsd`.
 */
@Injectable()
export class GoalService {
  constructor(
    private prisma: PrismaService,
    private goalCalendar: GoalCalendarService,
  ) {}

  // ==========================================================================
  // Lectura
  // ==========================================================================

  async getAll(userId: string) {
    return this.prisma.goal.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * El FONDO activo mas reciente (o null). Lo usan el negocio 3D, los gastos y
   * el MCP para imputar plata: por eso filtra metricType "money". Con objetivos
   * de cualquier tipo, "el activo mas reciente" a secas podia ser "bajar de peso".
   */
  async getActive(userId: string) {
    return this.prisma.goal.findFirst({
      where: { userId, status: 'active', metricType: 'money' },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getById(id: string, userId: string) {
    return this.prisma.goal.findFirst({ where: { id, userId } });
  }

  private async own(id: string, userId: string) {
    const goal = await this.getById(id, userId);
    if (!goal) throw new NotFoundException('Objetivo no encontrado');
    return goal;
  }

  private async loadContext(userId: string): Promise<GoalContext> {
    const today = getLocalDateString();
    const since = addDays(today, -ADHERENCE_WINDOW_DAYS);
    const [goals, tasks, habits, projects, weight] = await Promise.all([
      this.prisma.goal.findMany({
        where: { userId },
        orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
      }),
      this.prisma.task.findMany({
        where: { userId, goalId: { not: null } },
        orderBy: [{ completed: 'asc' }, { dueDate: 'asc' }, { order: 'asc' }],
      }),
      this.prisma.activity.findMany({
        where: { userId, goalId: { not: null }, archived: false },
        include: { completions: { where: { date: { gte: since } } } },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.project.findMany({
        where: { userId, goalId: { not: null } },
        include: { tasks: { select: { completed: true } } },
        orderBy: { order: 'asc' },
      }),
      this.prisma.weightEntry.findFirst({
        where: { userId },
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        select: { weight: true },
      }),
    ]);
    return {
      goals,
      tasks,
      habits,
      projects,
      latestWeight: weight?.weight ?? null,
      today,
    };
  }

  private habitView(h: any, today: string) {
    // Fecha LOCAL de alta: en UTC un habito creado a la noche "nace mañana".
    const createdOn = toLocalDateString(new Date(h.createdAt));
    const adherence = habitAdherence(
      h.days as boolean[],
      h.completions ?? [],
      createdOn,
      today,
      ADHERENCE_WINDOW_DAYS,
    );
    return {
      id: h.id,
      name: h.name,
      color: h.color,
      category: h.category,
      days: h.days,
      time: h.time,
      goalId: h.goalId,
      adherence: adherence.percent,
      scheduled: adherence.scheduled,
      done: adherence.done,
      doneToday: (h.completions ?? []).some(
        (c: any) => c.date === today && c.completed,
      ),
    };
  }

  private taskView(t: any) {
    return {
      id: t.id,
      title: t.title,
      dueDate: t.dueDate,
      priority: t.priority,
      status: t.status,
      completed: t.completed,
      goalId: t.goalId,
      projectId: t.projectId,
    };
  }

  private projectView(p: any) {
    const total = p.tasks?.length ?? 0;
    const done = (p.tasks ?? []).filter((t: any) => t.completed).length;
    return {
      id: p.id,
      name: p.name,
      emoji: p.emoji,
      color: p.color,
      status: p.status,
      goalId: p.goalId,
      tasksTotal: total,
      tasksDone: done,
    };
  }

  /**
   * Arma el nodo de un objetivo con su avance ya calculado y sus metas adentro
   * (recursivo). El avance sale de la forma de medirse: ver goal-progress.ts.
   */
  private buildNode(goal: any, ctx: GoalContext): any {
    const children = ctx.goals
      .filter((g) => g.parentId === goal.id)
      .map((g) => this.buildNode(g, ctx));

    const tasks = ctx.tasks.filter((t) => t.goalId === goal.id);
    const habits = ctx.habits
      .filter((h) => h.goalId === goal.id)
      .map((h) => this.habitView(h, ctx.today));

    // checklist = metas vivas (no archivadas) + tareas vinculadas.
    const liveChildren = children.filter((c) => c.status !== 'archived');
    const checklist = {
      done:
        liveChildren.filter((c) => c.status === 'achieved').length +
        tasks.filter((t) => t.completed).length,
      total: liveChildren.length + tasks.length,
    };

    // Constancia = promedio de los habitos vinculados que tienen dias programados.
    const withData = habits.filter((h) => h.adherence != null);
    const adherence = withData.length
      ? Math.round(
          (withData.reduce((s, h) => s + (h.adherence as number), 0) /
            withData.length) *
            10,
        ) / 10
      : null;

    // weight: el valor actual es el ultimo peso registrado, no un campo a mano.
    const currentValue =
      goal.metricType === 'weight'
        ? (ctx.latestWeight ?? goal.currentValue ?? goal.startValue ?? null)
        : (goal.currentValue ?? goal.startValue ?? null);

    const percent = computePercent({
      metricType: goal.metricType,
      status: goal.status,
      targetUsd: goal.targetUsd,
      currentUsd: goal.currentUsd,
      startValue: goal.startValue,
      targetValue: goal.targetValue,
      currentValue,
      checklist,
      adherence,
    });
    const pace = computePace(goal, percent, ctx.today);

    const node = {
      ...goal,
      currentValue,
      percent,
      pace,
      adherence,
      children,
      counts: {
        children: liveChildren.length,
        childrenDone: liveChildren.filter((c) => c.status === 'achieved').length,
        tasks: tasks.length,
        tasksDone: tasks.filter((t) => t.completed).length,
        habits: habits.length,
        projects: ctx.projects.filter((p) => p.goalId === goal.id).length,
      },
    };
    return { ...node, horizons: horizonsOf(node) };
  }

  /**
   * Objetivos de primer nivel con sus metas anidadas y el avance calculado.
   * Por defecto deja afuera los archivados.
   */
  async getTree(userId: string, opts: { includeArchived?: boolean } = {}) {
    const ctx = await this.loadContext(userId);
    const ids = new Set(ctx.goals.map((g) => g.id));
    return ctx.goals
      // Huerfano (el padre no existe): se muestra arriba en vez de perderse.
      .filter((g) => !g.parentId || !ids.has(g.parentId))
      .map((g) => this.buildNode(g, ctx))
      .filter((g) => opts.includeArchived || g.status !== 'archived');
  }

  /** Un objetivo con todo lo que cuelga de el: metas, habitos, tareas, proyectos e historial. */
  async getDetail(id: string, userId: string) {
    const ctx = await this.loadContext(userId);
    const goal = ctx.goals.find((g) => g.id === id);
    if (!goal) throw new NotFoundException('Objetivo no encontrado');

    const [checkins, contributions] = await Promise.all([
      this.prisma.goalCheckin.findMany({
        where: { goalId: id },
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      }),
      this.prisma.goalContribution.findMany({
        where: { goalId: id },
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      }),
    ]);

    // Camino hasta la raiz, para el "volver" de la UI.
    const ancestors: { id: string; name: string; emoji: string | null }[] = [];
    let cursor: any = goal.parentId
      ? ctx.goals.find((g) => g.id === goal.parentId)
      : null;
    while (cursor && ancestors.length < 10) {
      ancestors.unshift({ id: cursor.id, name: cursor.name, emoji: cursor.emoji });
      cursor = cursor.parentId
        ? ctx.goals.find((g) => g.id === cursor.parentId)
        : null;
    }

    return {
      ...this.buildNode(goal, ctx),
      ancestors,
      tasks: ctx.tasks.filter((t) => t.goalId === id).map((t) => this.taskView(t)),
      habits: ctx.habits
        .filter((h) => h.goalId === id)
        .map((h) => this.habitView(h, ctx.today)),
      projects: ctx.projects
        .filter((p) => p.goalId === id)
        .map((p) => this.projectView(p)),
      checkins,
      contributions,
    };
  }

  /**
   * Todo lo que tiene fecha, en orden: fechas limite de objetivos y metas
   * activos + tareas pendientes vinculadas a un objetivo.
   */
  async getTimeline(userId: string) {
    const ctx = await this.loadContext(userId);
    const byId = new Map(ctx.goals.map((g) => [g.id, g]));
    const rootOf = (g: any) => {
      let cur = g;
      let hops = 0;
      while (cur.parentId && byId.has(cur.parentId) && hops++ < 10) {
        cur = byId.get(cur.parentId);
      }
      return cur;
    };

    const items: any[] = [];
    for (const g of ctx.goals) {
      if (g.status !== 'active' || !g.targetDate) continue;
      const node = this.buildNode(g, ctx);
      const root = rootOf(g);
      items.push({
        kind: g.parentId ? 'meta' : 'goal',
        id: g.id,
        goalId: g.id,
        rootId: root.id,
        rootName: root.name,
        title: g.name,
        emoji: g.emoji ?? root.emoji ?? null,
        date: g.targetDate,
        horizon: g.horizon,
        percent: node.percent,
        paceStatus: node.pace.status,
      });
    }
    for (const t of ctx.tasks) {
      if (t.completed || !t.dueDate) continue;
      const g = byId.get(t.goalId);
      if (!g || g.status !== 'active') continue;
      const root = rootOf(g);
      items.push({
        kind: 'task',
        id: t.id,
        goalId: g.id,
        rootId: root.id,
        rootName: root.name,
        title: t.title,
        emoji: null,
        date: t.dueDate,
        horizon: g.horizon,
        percent: null,
        paceStatus: t.dueDate < ctx.today ? 'overdue' : 'on_track',
      });
    }
    return items.sort((a, b) => a.date.localeCompare(b.date));
  }

  // ==========================================================================
  // Escritura
  // ==========================================================================

  /** Valida y normaliza los campos editables. Tira 400 con el motivo. */
  private sanitize(data: UpdateGoalInput, partial: boolean) {
    const out: any = {};
    const str = (v: any) => (typeof v === 'string' ? v.trim() : v);
    const num = (v: any, field: string) => {
      if (v === null || v === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n))
        throw new BadRequestException(`${field} tiene que ser un numero`);
      return n;
    };

    if (data.name !== undefined || !partial) {
      const name = str(data.name);
      if (!name) throw new BadRequestException('El objetivo necesita un nombre');
      out.name = String(name).slice(0, 190);
    }
    for (const f of ['description', 'why', 'emoji', 'unit'] as const) {
      if (data[f] !== undefined) out[f] = str(data[f]) || null;
    }
    if (data.area !== undefined) {
      const area = str(data.area) || null;
      if (area && !GOAL_AREAS.includes(area as any))
        throw new BadRequestException(`Area invalida: ${area}`);
      out.area = area;
    }
    if (data.horizon !== undefined) {
      if (!HORIZONS.includes(data.horizon as any))
        throw new BadRequestException(`Plazo invalido: ${data.horizon}`);
      out.horizon = data.horizon;
    }
    if (data.metricType !== undefined) {
      if (!METRIC_TYPES.includes(data.metricType as any))
        throw new BadRequestException(
          `Forma de medir invalida: ${data.metricType}`,
        );
      out.metricType = data.metricType;
    }
    for (const f of ['startValue', 'targetValue', 'currentValue'] as const) {
      if (data[f] !== undefined) out[f] = num(data[f], f);
    }
    if (data.targetUsd !== undefined) out.targetUsd = num(data.targetUsd, 'targetUsd') ?? 0;
    for (const f of ['startDate', 'targetDate'] as const) {
      if (data[f] === undefined) continue;
      const v = str(data[f]) || null;
      if (v && !DATE_RE.test(v))
        throw new BadRequestException(`${f} tiene que ser YYYY-MM-DD`);
      out[f] = v;
    }
    if (data.calendarSync !== undefined) out.calendarSync = !!data.calendarSync;
    if ((data as any).sessionsCount !== undefined)
      out.sessionsCount = !!(data as any).sessionsCount;
    if (data.order !== undefined) out.order = Math.trunc(Number(data.order) || 0);
    if ((data as any).externalKey !== undefined) {
      const key = String((data as any).externalKey ?? '').trim().toLowerCase();
      if (key && !/^[a-z0-9][a-z0-9-]{1,39}$/.test(key))
        throw new BadRequestException('Clave externa invalida');
      out.externalKey = key || null;
    }
    return out;
  }

  /** El padre tiene que ser del usuario y no puede ser el mismo objetivo ni una de sus metas. */
  private async assertParent(
    userId: string,
    parentId: string,
    selfId?: string,
  ) {
    if (selfId && parentId === selfId)
      throw new BadRequestException('Un objetivo no puede ser meta de si mismo');
    let cursor: any = await this.own(parentId, userId);
    let hops = 0;
    while (cursor?.parentId && hops++ < 20) {
      if (selfId && cursor.parentId === selfId)
        throw new BadRequestException(
          'No se puede mover un objetivo adentro de una de sus propias metas',
        );
      cursor = await this.getById(cursor.parentId, userId);
    }
  }

  async create(data: CreateGoalInput, userId: string) {
    const clean = this.sanitize(data, false);
    // Sin tipo explicito: con plata es un fondo (app vieja / MCP); sin plata, hecho/no hecho.
    if (!clean.metricType) {
      clean.metricType = (clean.targetUsd ?? 0) > 0 ? 'money' : 'boolean';
    }
    if (clean.metricType === 'money' && !((clean.targetUsd ?? 0) > 0)) {
      throw new BadRequestException('Un fondo necesita un monto objetivo en USD');
    }
    if (
      (clean.metricType === 'number' || clean.metricType === 'weight') &&
      clean.targetValue == null
    ) {
      throw new BadRequestException('Falta el valor al que querés llegar');
    }
    if (data.parentId) await this.assertParent(userId, data.parentId);

    // Peso: si no dijo de donde arranca, arranca del ultimo peso registrado.
    if (clean.metricType === 'weight' && clean.startValue == null) {
      const w = await this.prisma.weightEntry.findFirst({
        where: { userId },
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        select: { weight: true },
      });
      clean.startValue = w?.weight ?? null;
    }
    if (clean.metricType === 'number') {
      if (clean.startValue == null) clean.startValue = clean.currentValue ?? 0;
      if (clean.currentValue == null) clean.currentValue = clean.startValue;
    }

    const goal = await this.prisma.goal.create({
      data: {
        ...clean,
        userId,
        parentId: data.parentId || null,
        currentUsd: Number(data.currentUsd) || 0,
        startDate: clean.startDate ?? getLocalDateString(),
      },
    });
    await this.goalCalendar.syncGoal(goal);
    return goal;
  }

  /**
   * Actualiza con chequeo de pertenencia y whitelist de campos. `currentUsd`
   * queda afuera a proposito: el acumulado del fondo solo se mueve registrando
   * aportes (logContribution), no escribiendolo a mano.
   */
  async update(id: string, data: UpdateGoalInput, userId: string) {
    const existing = await this.getById(id, userId);
    // Compat con la app vieja y el MCP: update de algo ajeno/inexistente no tira.
    if (!existing) return { count: 0 };

    const updateData: any = this.sanitize(data, true);

    if (data.status !== undefined && GOAL_STATUSES.includes(data.status as any)) {
      updateData.status = data.status;
      if (data.status === 'achieved' && existing.status !== 'achieved') {
        updateData.achievedAt = new Date();
      }
      if (data.status !== 'achieved') updateData.achievedAt = null;
    }
    if (data.parentId !== undefined) {
      if (data.parentId) await this.assertParent(userId, data.parentId, id);
      updateData.parentId = data.parentId || null;
    }

    const result = await this.prisma.goal.updateMany({
      where: { id, userId },
      data: updateData,
    });

    const touchesCalendar = ['name', 'targetDate', 'status', 'calendarSync', 'emoji'].some(
      (f) => f in updateData,
    );
    if (touchesCalendar) {
      await this.goalCalendar.syncGoal({ ...existing, ...updateData });
    }
    return result;
  }

  /** Todos los ids del subarbol (el objetivo + sus metas, a cualquier profundidad). */
  private async subtreeIds(id: string, userId: string): Promise<string[]> {
    const all = await this.prisma.goal.findMany({
      where: { userId },
      select: { id: true, parentId: true },
    });
    const out = [id];
    for (let i = 0; i < out.length; i++) {
      for (const g of all) if (g.parentId === out[i]) out.push(g.id);
    }
    return out;
  }

  /**
   * Borra el objetivo con sus metas. Habitos, tareas y proyectos vinculados NO
   * se borran: quedan sueltos. Un fondo con movimientos no se borra (perderia
   * el historial de plata): se archiva.
   */
  async remove(id: string, userId: string) {
    await this.own(id, userId);
    const ids = await this.subtreeIds(id, userId);
    const contributions = await this.prisma.goalContribution.count({
      where: { goalId: { in: ids } },
    });
    if (contributions > 0) {
      throw new BadRequestException(
        'Este objetivo tiene movimientos de plata: archivalo en vez de borrarlo',
      );
    }
    await this.goalCalendar.removeForGoals(userId, ids);
    await this.prisma.goal.delete({ where: { id } });
    return { deleted: true, count: ids.length };
  }

  /**
   * Registra un aporte al fondo: crea un GoalContribution e incrementa
   * `currentUsd`. Si no se pasa `goalId`, usa el fondo activo. Marca el
   * objetivo como `achieved` al alcanzar el target.
   * Devuelve `{ goal, contribution }`, o `null` si el usuario no tiene fondo.
   */
  async logContribution(
    userId: string,
    input: LogContributionInput,
    goalId?: string,
  ) {
    const goal = goalId
      ? await this.getById(goalId, userId)
      : await this.getActive(userId);
    if (!goal) return null;

    const contribution = await this.prisma.goalContribution.create({
      data: {
        goalId: goal.id,
        userId,
        amountUsd: input.amountUsd,
        description: input.description,
        date: input.date ?? getLocalDateString(),
      },
    });

    const newCurrent = goal.currentUsd + input.amountUsd;
    const justAchieved = newCurrent >= goal.targetUsd && goal.status === 'active';
    const goalUpdated = await this.prisma.goal.update({
      where: { id: goal.id },
      data: {
        currentUsd: newCurrent,
        ...(justAchieved ? { status: 'achieved', achievedAt: new Date() } : {}),
      },
    });
    if (justAchieved) await this.goalCalendar.syncGoal(goalUpdated);

    return { goal: goalUpdated, contribution };
  }

  /**
   * Registra un avance de un objetivo numerico ("dominada lastrada: 25 kg").
   * El valor actual pasa a ser el del registro MAS RECIENTE por fecha (cargar
   * uno viejo no pisa el actual). Al llegar a la meta se marca lograda.
   */
  async logCheckin(goalId: string, input: LogCheckinInput, userId: string) {
    const goal = await this.own(goalId, userId);
    if (goal.metricType !== 'number') {
      throw new BadRequestException(
        'Solo los objetivos que se miden con un numero a mano llevan registros',
      );
    }
    const value = Number(input.value);
    if (!Number.isFinite(value))
      throw new BadRequestException('El valor tiene que ser un numero');
    const date = input.date ?? getLocalDateString();
    if (!DATE_RE.test(date))
      throw new BadRequestException('La fecha tiene que ser YYYY-MM-DD');

    const checkin = await this.prisma.goalCheckin.create({
      data: { goalId, userId, value, note: input.note?.trim() || null, date },
    });
    const goalUpdated = await this.refreshCurrentValue(goal);
    return { goal: goalUpdated, checkin };
  }

  /**
   * Avance reportado por una app de afuera (los labs de node-bases). Busca el
   * objetivo por `externalKey`, ajusta la meta si cambio el total y deja UN
   * registro por dia (el de hoy se pisa). Sin cambios no escribe nada.
   */
  async syncExternal(
    userId: string,
    key: string,
    input: { value: number; total?: number | null; note?: string | null },
  ) {
    const k = String(key ?? '').trim().toLowerCase();
    const goal = k
      ? await this.prisma.goal.findFirst({ where: { userId, externalKey: k } })
      : null;
    if (!goal)
      throw new NotFoundException(`No hay un objetivo con la clave "${k}"`);
    if (goal.metricType !== 'number')
      throw new BadRequestException('Ese objetivo no se mide con un numero');

    const value = Number(input.value);
    if (!Number.isFinite(value))
      throw new BadRequestException('El valor tiene que ser un numero');
    const total = Number(input.total);
    const newTarget =
      Number.isFinite(total) && total > 0 && total !== goal.targetValue
        ? total
        : null;

    if (value === goal.currentValue && newTarget === null) {
      return { changed: false, goal };
    }

    let current = goal;
    if (newTarget !== null) {
      current = await this.prisma.goal.update({
        where: { id: goal.id },
        data: { targetValue: newTarget },
      });
    }

    const date = getLocalDateString();
    const note = input.note?.trim() || null;
    const today = await this.prisma.goalCheckin.findFirst({
      where: { goalId: goal.id, date },
      orderBy: { createdAt: 'desc' },
    });
    if (today) {
      await this.prisma.goalCheckin.update({
        where: { id: today.id },
        data: { value, note },
      });
    } else {
      await this.prisma.goalCheckin.create({
        data: { goalId: goal.id, userId, value, note, date },
      });
    }
    return { changed: true, goal: await this.refreshCurrentValue(current) };
  }

  async removeCheckin(checkinId: string, userId: string) {
    const checkin = await this.prisma.goalCheckin.findFirst({
      where: { id: checkinId, userId },
    });
    if (!checkin) throw new NotFoundException('Registro no encontrado');
    await this.prisma.goalCheckin.delete({ where: { id: checkinId } });
    const goal = await this.own(checkin.goalId, userId);
    return { goal: await this.refreshCurrentValue(goal) };
  }

  /** Deja `currentValue` = ultimo registro por fecha (o el valor inicial si no quedo ninguno). */
  private async refreshCurrentValue(goal: any) {
    const latest = await this.prisma.goalCheckin.findFirst({
      where: { goalId: goal.id },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    });
    const currentValue = latest?.value ?? goal.startValue ?? null;

    const start = goal.startValue ?? 0;
    const reached =
      goal.targetValue != null &&
      currentValue != null &&
      (goal.targetValue >= start
        ? currentValue >= goal.targetValue
        : currentValue <= goal.targetValue);
    const justAchieved = reached && goal.status === 'active';

    const updated = await this.prisma.goal.update({
      where: { id: goal.id },
      data: {
        currentValue,
        ...(justAchieved ? { status: 'achieved', achievedAt: new Date() } : {}),
      },
    });
    if (justAchieved) await this.goalCalendar.syncGoal(updated);
    return updated;
  }

  /**
   * Vincula (o desvincula, con goalId null) un habito, tarea o proyecto que ya
   * existe. Chequea que el objetivo y el item sean del usuario.
   */
  async setLink(
    userId: string,
    type: LinkType,
    refId: string,
    goalId: string | null,
  ) {
    if (goalId) await this.own(goalId, userId);
    const model =
      type === 'habit'
        ? this.prisma.activity
        : type === 'task'
          ? this.prisma.task
          : type === 'project'
            ? this.prisma.project
            : null;
    if (!model) throw new BadRequestException(`Tipo invalido: ${type}`);

    const res = await (model as any).updateMany({
      where: { id: refId, userId },
      data: { goalId },
    });
    if (res.count === 0) throw new NotFoundException('No encontrado');
    return { linked: !!goalId };
  }

  /**
   * Lo que se puede vincular a un objetivo: habitos activos, tareas pendientes
   * y proyectos no archivados, cada uno con el objetivo que ya tiene (si tiene).
   */
  async getLinkables(userId: string) {
    const [habits, tasks, projects] = await Promise.all([
      this.prisma.activity.findMany({
        where: { userId, archived: false },
        select: { id: true, name: true, color: true, goalId: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.task.findMany({
        where: { userId, completed: false },
        select: { id: true, title: true, dueDate: true, goalId: true },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }],
        take: 300,
      }),
      this.prisma.project.findMany({
        where: { userId, status: { not: 'archived' } },
        select: { id: true, name: true, emoji: true, goalId: true },
        orderBy: { order: 'asc' },
      }),
    ]);
    return { habits, tasks, projects };
  }

  // ==========================================================================
  // Compat: fondo de ahorro (widget de Hoy, briefing, MCP)
  // ==========================================================================

  /**
   * Progreso del FONDO (activo, o el mas reciente si no hay activo):
   * porcentaje (cap 100), USD restantes y dias hasta `targetDate`.
   * Devuelve `null` si el usuario no tiene ningun fondo.
   */
  async getProgress(userId: string) {
    const goal =
      (await this.prisma.goal.findFirst({
        where: { userId, status: 'active', metricType: 'money' },
        orderBy: { createdAt: 'desc' },
        include: { contributions: { orderBy: { date: 'desc' } } },
      })) ??
      (await this.prisma.goal.findFirst({
        where: { userId, metricType: 'money' },
        orderBy: { createdAt: 'desc' },
        include: { contributions: { orderBy: { date: 'desc' } } },
      }));
    if (!goal) return null;

    const percentage =
      goal.targetUsd > 0
        ? Math.min(100, (goal.currentUsd / goal.targetUsd) * 100)
        : 0;
    const remainingUsd = Math.max(0, goal.targetUsd - goal.currentUsd);

    let daysRemaining: number | null = null;
    if (goal.targetDate) {
      const today = new Date(`${getLocalDateString()}T12:00:00`);
      const target = new Date(`${goal.targetDate}T12:00:00`);
      daysRemaining = Math.ceil(
        (target.getTime() - today.getTime()) / 86_400_000,
      );
    }

    return { goal, percentage, remainingUsd, daysRemaining };
  }
}
