import { Injectable, Logger } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { PrismaService } from '../../config/prisma.service';
import { NutritionService } from '../nutrition/nutrition.service';
import { HydrationService } from '../hydration/hydration.service';
import { CompletionsService } from '../completions/completions.service';
import { ActivitiesService } from '../activities/activities.service';
import { DayScoreService } from '../day-score/day-score.service';
import { TasksService } from '../tasks/tasks.service';
import { ProjectsService } from '../tasks/projects.service';
import { SavedMealsService } from '../saved-meals/saved-meals.service';
import { GoalService } from '../goal/goal.service';
import { GoalSessionService } from '../goal/goal-session.service';
import { GoalCalendarService } from '../goal/goal-calendar.service';
import { BrainDumpService } from '../goal/brain-dump.service';
import { registerGoalTools, resolveFund } from './goal-tools';
import { registerVocabTools } from './vocab-tools';
import { VocabService } from '../vocab/vocab.service';
import { VocabAiService } from '../vocab/vocab-ai.service';
import { BriefingService } from '../briefing/briefing.service';
import { AnalyzeFoodService } from '../analyze-food/analyze-food.service';
import { TrelloService } from '../trello/trello.service';
import { NotesService } from '../notes/notes.service';
import { PhysicalActivitiesService } from '../physical-activities/physical-activities.service';
import { XpService } from '../xp/xp.service';
import { XpAction } from '../xp/dto/xp.dto';
import { getLocalDateString } from '../../common/utils/date.utils';
import {
  matchTaskByTitle,
  buildTaskUpdateFromMcpArgs,
  formatProjectLine,
  formatProjectDetail,
  matchMilestone,
} from './task-edit-utils';
import {
  SleepService,
  formatDuration,
  parseDuration,
} from '../sleep/sleep.service';
import { SweatTestService } from '../sweat-test/sweat-test.service';
import {
  ExpensesService,
  recurringEndPeriod,
} from '../expenses/expenses.service';
import { MercadoPagoService } from '../mercadopago/mercadopago.service';
import { ExpenseCategorizerService } from '../expenses/expense-categorizer.service';
import {
  parseDiasHabito,
  formatDias,
  resolveColorHabito,
} from './habito-utils';
import { PrintingService } from '../printing/printing.service';
import { SettlementService } from '../printing/settlement.service';
import { StockService } from '../printing/stock.service';
import { OrdersService } from '../printing/orders.service';
import { BambuService } from '../printing/bambu.service';
import { PartsService } from '../printing/parts.service';
import { computePrintCost, computeSalePrice, computeProfit } from '../printing/pricing';
import { FILAMENT_COLORS, canonicalColor } from '../printing/colors';
import { hexToColorName } from '../printing/stock';
import {
  selectPendingSales,
  buildSaleUpdateFromMcpArgs,
  buildFilamentUpdateFromMcpArgs,
  formatRoll,
  resolvePart,
} from './printing-mcp-utils';

/** Resultado de tool con texto plano (formato que espera el SDK MCP). */
function text(message: string) {
  return { content: [{ type: 'text' as const, text: message }] };
}

/** Mapea el tipo de comida en español al `mealType` del modelo. */
export const MEAL_TYPE_MAP: Record<string, string> = {
  Desayuno: 'breakfast',
  Almuerzo: 'lunch',
  Merienda: 'merienda',
  Cena: 'dinner',
  Snack: 'snack',
};

/**
 * Firma simplificada de `registerTool`. Se usa `as any` a proposito: los
 * generics de la SDK + zod disparan "Type instantiation is excessively deep"
 * bajo la config TS de este proyecto (module: commonjs / moduleResolution: node).
 * El cast no afecta el runtime ni el JSON Schema publicado por la tool.
 */
type ToolConfig = {
  title?: string;
  description: string;
  inputSchema?: Record<string, z.ZodTypeAny>;
};

/**
 * Tools que solo leen. Se publican con `readOnlyHint` para que los clientes MCP
 * (ej: el widget de iPhone) puedan llamarlas solos, sin pedir un toque.
 * `get_resumen_dia` recalcula el day score (y el XP del dia, una sola vez por
 * accion): son datos derivados, no toca nada de lo que carga el usuario.
 */
export const READ_ONLY_TOOLS = new Set<string>([
  'get_plan_hoy',
  'get_resumen_dia',
  'get_hidratacion_recomendada',
  'list_comidas_guardadas',
  'list_gastos',
  'list_objetivos',
  'ventas_3d',
]);

@Injectable()
export class McpServerFactory {
  private readonly logger = new Logger(McpServerFactory.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly nutrition: NutritionService,
    private readonly hydration: HydrationService,
    private readonly completions: CompletionsService,
    private readonly activities: ActivitiesService,
    private readonly dayScore: DayScoreService,
    private readonly tasks: TasksService,
    private readonly savedMeals: SavedMealsService,
    private readonly goal: GoalService,
    private readonly briefing: BriefingService,
    private readonly analyzeFood: AnalyzeFoodService,
    private readonly trello: TrelloService,
    private readonly notes: NotesService,
    private readonly physicalActivities: PhysicalActivitiesService,
    private readonly xp: XpService,
    private readonly expenses: ExpensesService,
    private readonly mercadoPago: MercadoPagoService,
    private readonly categorizer: ExpenseCategorizerService,
    private readonly sweatTests: SweatTestService,
    private readonly sleep: SleepService,
    private readonly printing: PrintingService,
    private readonly settlements: SettlementService,
    private readonly stock: StockService,
    private readonly orders: OrdersService,
    private readonly bambu: BambuService,
    private readonly parts: PartsService,
    private readonly projects: ProjectsService,
    private readonly goalSessions: GoalSessionService,
    private readonly goalCalendar: GoalCalendarService,
    private readonly brainDump: BrainDumpService,
    private readonly vocab: VocabService,
    private readonly vocabAi: VocabAiService,
  ) {}

  /**
   * Construye un McpServer con todas las tools, atadas al `userId` resuelto
   * desde el token OAuth. Cada request HTTP crea su propio server (stateless).
   */
  build(userId: string): McpServer {
    const server = new McpServer({ name: 'navitracker', version: '1.0.0' });
    const add = (
      name: string,
      config: ToolConfig,
      handler: (args: any) => Promise<any>,
    ) => {
      const published = READ_ONLY_TOOLS.has(name)
        ? { ...config, annotations: { readOnlyHint: true } }
        : config;
      (server.registerTool as any)(name, published, async (args: any) => {
        try {
          return await handler(args || {});
        } catch (err) {
          this.logger.error(`Error en tool ${name}: ${(err as Error).message}`);
          return {
            content: [
              {
                type: 'text' as const,
                text: `No se pudo completar "${name}": ${(err as Error).message}`,
              },
            ],
            isError: true,
          };
        }
      });
    };

    this.registerWriteTools(server, userId, add);
    this.registerReadTools(server, userId, add);
    this.registerNotesAndTasksTools(server, userId, add);
    this.registerProjectTools(server, userId, add);
    this.registerPhysicalActivityTools(server, userId, add);
    this.registerExpenseTools(server, userId, add);
    this.registerSleepTools(server, userId, add);
    this.registerPrintingTools(server, userId, add);
    registerGoalTools(add, userId, {
      goals: this.goal,
      sessions: this.goalSessions,
      dump: this.brainDump,
      calendar: this.goalCalendar,
    });
    registerVocabTools(add, userId, { vocab: this.vocab, ai: this.vocabAi });
    return server;
  }

  /**
   * Resuelve un habito por nombre (exacto y luego parcial, case-insensitive).
   * Devuelve el activity o null. Reutilizado por editar/eliminar habito.
   */
  private async findHabitoByName(
    userId: string,
    nombre: string,
  ): Promise<any | null> {
    const all = (await this.activities.getAll(userId, false)) as any[];
    const lower = nombre.toLowerCase();
    return (
      all.find((act) => act.name?.toLowerCase() === lower) ||
      all.find((act) => act.name?.toLowerCase().includes(lower)) ||
      null
    );
  }

  // ────────────────────────────────────────────────────────────
  //  Tools de escritura (loguear)
  // ────────────────────────────────────────────────────────────

  private registerWriteTools(
    _server: McpServer,
    userId: string,
    add: (n: string, c: ToolConfig, h: (a: any) => Promise<any>) => void,
  ) {
    add(
      'log_comida',
      {
        title: 'Registrar comida',
        description:
          'Registra una comida en el diario nutricional del usuario (desayuno, almuerzo, merienda, cena o snack), con calorias y macros opcionales.',
        inputSchema: {
          tipo: z
            .enum(['Desayuno', 'Almuerzo', 'Merienda', 'Cena', 'Snack'])
            .describe('Tipo de comida'),
          detalle: z.string().describe('Que comio (descripcion libre)'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
          calorias: z.number().optional().describe('Calorias totales (kcal)'),
          proteina_g: z.number().optional().describe('Proteina en gramos'),
          carbos_g: z.number().optional().describe('Carbohidratos en gramos'),
          grasa_g: z.number().optional().describe('Grasa en gramos'),
          fibra_g: z.number().optional().describe('Fibra en gramos'),
          notas: z.string().optional().describe('Notas / contexto adicional'),
          confirmar: z
            .boolean()
            .optional()
            .describe(
              'Pasá true para registrar igual aunque ya exista una comida de ese tipo ese dia (evita duplicados por reintento).',
            ),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const mealType = MEAL_TYPE_MAP[a.tipo] || 'other';
        if (!a.confirmar) {
          const dup = await this.prisma.nutritionAnalysis.findFirst({
            where: { userId, date: fecha, mealType },
          });
          if (dup) {
            const prev = (dup.foods as any)?.[0]?.name || '';
            return text(
              `Ya hay un ${a.tipo} registrado para ${fecha}${prev ? ` ("${prev}", ${dup.totalCalories} kcal)` : ''}. Si querés agregar otro igual, repetí con confirmar=true.`,
            );
          }
        }
        const calorias = a.calorias ?? 0;
        const analysis = await this.nutrition.create(
          {
            date: fecha,
            mealType: MEAL_TYPE_MAP[a.tipo] || 'other',
            foods: [
              {
                name: a.detalle,
                quantity: 1,
                unit: 'porcion',
                calories: calorias,
                confidence: 1,
              },
            ],
            totalCalories: Math.round(calorias),
            macronutrients: {
              protein: a.proteina_g ?? 0,
              carbs: a.carbos_g ?? 0,
              fat: a.grasa_g ?? 0,
              fiber: a.fibra_g ?? 0,
            },
            aiConfidence: 1,
            ...(a.notas ? { context: a.notas } : {}),
          } as any,
          userId,
        );
        return text(
          `Comida registrada (${a.tipo}, ${fecha}): "${a.detalle}" — ${calorias} kcal. id ${analysis.id}.`,
        );
      },
    );

    add(
      'set_habito',
      {
        title: 'Marcar o desmarcar un habito',
        description:
          'Marca (hecho=true) o desmarca (hecho=false) un habito del usuario para una fecha. El habito se identifica por su nombre. Usa list_habitos si no sabes los nombres disponibles.',
        inputSchema: {
          habito: z
            .string()
            .describe('Nombre del habito (ej: "Creatina", "Agua", "Gym")'),
          hecho: z
            .boolean()
            .optional()
            .describe(
              'true para marcarlo como hecho (default), false para desmarcar',
            ),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const desired = a.hecho ?? true;
        const all = await this.activities.getAll(userId, false);
        const target = (all as any[]).find(
          (act) => act.name?.toLowerCase() === a.habito.toLowerCase(),
        );
        const fuzzy =
          target ||
          (all as any[]).find((act) =>
            act.name?.toLowerCase().includes(a.habito.toLowerCase()),
          );
        if (!fuzzy) {
          const names = (all as any[]).map((x) => x.name).join(', ');
          return text(
            `No encontre un habito llamado "${a.habito}". Habitos disponibles: ${names || '(ninguno)'}.`,
          );
        }
        const current = (fuzzy.completions || []).find(
          (c: any) => c.date === fecha,
        );
        const isDone = !!current?.completed;
        if (isDone === desired) {
          return text(
            `"${fuzzy.name}" ya estaba ${desired ? 'marcado' : 'desmarcado'} para ${fecha}. Sin cambios.`,
          );
        }
        await this.completions.toggle(fuzzy.id, fecha, userId);
        return text(
          `Habito "${fuzzy.name}" ${desired ? 'marcado como hecho' : 'desmarcado'} para ${fecha}.`,
        );
      },
    );

    add(
      'crear_habito',
      {
        title: 'Crear un habito',
        description:
          'Crea un nuevo habito (actividad recurrente) para el usuario. Por defecto aplica todos los dias; se puede acotar con "dias" (ej "L,M,V", "lun mie vie", "habiles", "finde").',
        inputSchema: {
          nombre: z.string().describe('Nombre del habito (ej: "3D 5 min")'),
          dias: z
            .string()
            .optional()
            .describe(
              'Dias en que aplica. Ej: "todos", "L,M,V", "lun,mie,vie", "habiles", "finde". Por defecto todos los dias.',
            ),
          descripcion: z
            .string()
            .optional()
            .describe('Descripcion / recordatorio de la version minima.'),
          horario: z
            .string()
            .optional()
            .describe('Horario sugerido (texto libre, ej "08:00").'),
          categoria: z
            .string()
            .optional()
            .describe('Categoria (ej: health, work, personal).'),
          color: z
            .string()
            .optional()
            .describe('Color hex (ej "#22c55e"). Si no se pasa, se asigna uno.'),
        },
      },
      async (a) => {
        if (!a.nombre || !a.nombre.trim()) {
          return text('Necesito un nombre para crear el habito.');
        }
        const existente = await this.findHabitoByName(userId, a.nombre.trim());
        if (existente && existente.name?.toLowerCase() === a.nombre.trim().toLowerCase()) {
          return text(
            `Ya existe un habito llamado "${existente.name}". Usa editar_habito si queres cambiarlo.`,
          );
        }
        const days = parseDiasHabito(a.dias);
        const created = await this.activities.create(
          {
            name: a.nombre.trim(),
            days,
            color: resolveColorHabito(a.color),
            description: a.descripcion,
            time: a.horario,
            category: a.categoria,
          } as any,
          userId,
        );
        return text(
          `Habito "${created.name}" creado (${formatDias(days)}).`,
        );
      },
    );

    add(
      'editar_habito',
      {
        title: 'Editar un habito',
        description:
          'Edita un habito existente identificado por su nombre actual. Solo cambia los campos que pases (nombre, dias, descripcion, horario, categoria, color).',
        inputSchema: {
          habito: z
            .string()
            .describe('Nombre actual del habito a editar.'),
          nuevo_nombre: z.string().optional().describe('Nuevo nombre.'),
          dias: z
            .string()
            .optional()
            .describe('Nuevos dias (ej "L,M,V", "todos", "finde").'),
          descripcion: z.string().optional().describe('Nueva descripcion.'),
          horario: z.string().optional().describe('Nuevo horario.'),
          categoria: z.string().optional().describe('Nueva categoria.'),
          color: z.string().optional().describe('Nuevo color hex.'),
        },
      },
      async (a) => {
        const target = await this.findHabitoByName(userId, a.habito);
        if (!target) {
          const all = (await this.activities.getAll(userId, false)) as any[];
          const names = all.map((x) => x.name).join(', ');
          return text(
            `No encontre un habito llamado "${a.habito}". Habitos: ${names || '(ninguno)'}.`,
          );
        }
        const patch: any = {};
        if (a.nuevo_nombre?.trim()) patch.name = a.nuevo_nombre.trim();
        if (a.dias !== undefined) patch.days = parseDiasHabito(a.dias);
        if (a.descripcion !== undefined) patch.description = a.descripcion;
        if (a.horario !== undefined) patch.time = a.horario;
        if (a.categoria !== undefined) patch.category = a.categoria;
        if (a.color !== undefined) patch.color = resolveColorHabito(a.color);

        if (Object.keys(patch).length === 0) {
          return text('No indicaste ningun cambio. El habito quedo igual.');
        }
        const updated = await this.activities.update(target.id, patch, userId);
        if (!updated) {
          return text(`No pude actualizar el habito "${target.name}".`);
        }
        return text(
          `Habito "${updated.name}" actualizado (${formatDias(updated.days)}).`,
        );
      },
    );

    add(
      'eliminar_habito',
      {
        title: 'Eliminar (archivar) un habito',
        description:
          'Elimina un habito identificado por su nombre. Por defecto lo ARCHIVA (reversible). Pasa permanente=true para borrarlo definitivamente.',
        inputSchema: {
          habito: z.string().describe('Nombre del habito a eliminar.'),
          permanente: z
            .boolean()
            .optional()
            .describe(
              'true = borrado definitivo. false/omitido = archivar (reversible, default).',
            ),
        },
      },
      async (a) => {
        const target = await this.findHabitoByName(userId, a.habito);
        if (!target) {
          const all = (await this.activities.getAll(userId, false)) as any[];
          const names = all.map((x) => x.name).join(', ');
          return text(
            `No encontre un habito llamado "${a.habito}". Habitos: ${names || '(ninguno)'}.`,
          );
        }
        if (a.permanente) {
          const ok = await this.activities.delete(target.id, userId);
          return text(
            ok
              ? `Habito "${target.name}" borrado definitivamente.`
              : `No pude borrar el habito "${target.name}".`,
          );
        }
        const archived = await this.activities.archive(target.id, userId);
        return text(
          archived
            ? `Habito "${target.name}" archivado (lo podes restaurar desde la app).`
            : `No pude archivar el habito "${target.name}".`,
        );
      },
    );

    add(
      'log_peso',
      {
        title: 'Registrar peso',
        description:
          'Registra el peso corporal del usuario (y opcionalmente % de grasa, musculo y agua). Se guarda con la fecha de hoy.',
        inputSchema: {
          peso_kg: z.number().describe('Peso en kilogramos'),
          grasa_corporal_pct: z
            .number()
            .optional()
            .describe('Porcentaje de grasa corporal'),
          masa_muscular_pct: z
            .number()
            .optional()
            .describe('Porcentaje de masa muscular'),
          agua_pct: z
            .number()
            .optional()
            .describe('Porcentaje de agua corporal'),
          notas: z.string().optional().describe('Notas'),
        },
      },
      async (a) => {
        const entry = await this.nutrition.analyzeWeightManual(
          {
            date: getLocalDateString(),
            weight: a.peso_kg,
            bodyFatPercentage: a.grasa_corporal_pct,
            muscleMassPercentage: a.masa_muscular_pct,
            bodyWaterPercentage: a.agua_pct,
            source: 'manual',
            notes: a.notas,
          } as any,
          userId,
        );
        if (!entry) throw new Error('No se pudo guardar el peso');
        return text(
          `Peso registrado: ${a.peso_kg} kg (${entry.date}).` +
            (a.grasa_corporal_pct ? ` Grasa: ${a.grasa_corporal_pct}%.` : ''),
        );
      },
    );

    add(
      'set_agua',
      {
        title: 'Fijar vasos de agua del dia',
        description:
          'Fija la cantidad total de vasos de agua consumidos en una fecha (valor absoluto). Para sumar/restar respecto de lo que ya habia, usa agregar_agua.',
        inputSchema: {
          vasos: z.number().int().describe('Cantidad total de vasos del dia'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const log = await this.hydration.set(userId, {
          date: fecha,
          glasses: a.vasos,
        });
        return text(
          `Hidratacion fijada en ${log.glassesConsumed} vasos (${log.mlConsumed} ml) para ${fecha}.`,
        );
      },
    );

    add(
      'agregar_agua',
      {
        title: 'Sumar o restar vasos de agua',
        description:
          'Suma (delta positivo) o resta (delta negativo) vasos de agua a lo ya registrado en la fecha. Ej: "tome 2 vasos" → delta 2.',
        inputSchema: {
          delta: z
            .number()
            .int()
            .describe('Vasos a sumar (positivo) o restar (negativo)'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const log = await this.hydration.adjust(userId, {
          date: fecha,
          delta: a.delta,
        });
        return text(
          `Hidratacion actualizada: ${log.glassesConsumed} vasos (${log.mlConsumed} ml) para ${fecha}.`,
        );
      },
    );

    add(
      'registrar_test_sudoracion',
      {
        title: 'Registrar test de sudoracion',
        description:
          'Registra un test de sudoracion: peso antes y despues de entrenar (desnudo y seco) + liquido tomado durante. Calcula cuanta agua perdio por hora y que % del peso corporal, que es el dato que define su meta real de hidratacion.',
        inputSchema: {
          peso_antes_kg: z.number().describe('Peso antes de entrenar, en kg'),
          peso_despues_kg: z
            .number()
            .describe('Peso despues de entrenar, en kg'),
          duracion_min: z
            .number()
            .int()
            .describe('Duracion del entrenamiento en minutos'),
          liquido_ml: z
            .number()
            .int()
            .optional()
            .describe('Liquido tomado durante el entrenamiento, en ml'),
          actividad: z
            .string()
            .optional()
            .describe('Que hizo: handball, partido, gimnasio...'),
          cancha_cerrada: z
            .boolean()
            .optional()
            .describe('true si fue bajo techo (se suda mas)'),
          temperatura_c: z.number().optional().describe('Temperatura ambiente'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const test = await this.sweatTests.create(userId, {
          date: a.fecha || getLocalDateString(),
          activity: a.actividad,
          durationMin: a.duracion_min,
          weightBeforeKg: a.peso_antes_kg,
          weightAfterKg: a.peso_despues_kg,
          fluidIntakeMl: a.liquido_ml ?? 0,
          indoor: a.cancha_cerrada,
          temperatureC: a.temperatura_c,
        });
        const stats = await this.sweatTests.getStats(userId);
        return text(
          `Test registrado (${test.date}). Sudaste ${(test.sweatMl / 1000).toFixed(2)} L en ${test.durationMin} min = ${test.sweatRateMlPerHour} ml/h. ` +
            `Perdiste ${test.pctBodyWeightLost}% del peso corporal (nivel: ${test.level}). ` +
            `Reponé ~${Math.round(test.netDeficitMl * 1.3)} ml en las proximas horas. ` +
            `Llevás ${stats.count} test(s), promedio ${stats.avgRateMlPerHour} ml/h.`,
        );
      },
    );

    add(
      'get_hidratacion_recomendada',
      {
        title: 'Cuanta agua necesito por dia',
        description:
          'Calcula cuanta agua deberia tomar por dia segun su peso, su tasa de sudoracion medida (tests de sudoracion) y si entrena o no ese dia. Distingue dia de entrenamiento vs dia de descanso.',
        inputSchema: {
          horas_entrenamiento: z
            .number()
            .optional()
            .describe('Horas que entrena ese dia. Por defecto 2.'),
        },
      },
      async (a) => {
        const rec = await this.sweatTests.getRecommendation(
          userId,
          a.horas_entrenamiento ?? 2,
        );
        const fuente = rec.estimated
          ? `estimada (todavia no hiciste ningun test de sudoracion — hacelo para tener tu numero real)`
          : `medida en ${rec.testsCount} test(s)`;
        return text(
          `Con ${rec.weightKg} kg y una tasa de sudoracion de ${rec.sweatRateMlPerHour} ml/h (${fuente}):\n` +
            `• Dia que entrena ${rec.trainingHours}h: tomar ~${(rec.trainingDay.drinkMl / 1000).toFixed(1)} L (${rec.trainingDay.glasses} vasos)\n` +
            `• Dia de descanso: tomar ~${(rec.restDay.drinkMl / 1000).toFixed(1)} L (${rec.restDay.glasses} vasos)\n` +
            `Meta actual en la app: ${(rec.currentGoalMl / 1000).toFixed(1)} L` +
            (rec.gapTrainingMl > 0
              ? ` → le faltan ${rec.gapTrainingMl} ml los dias que entrena.`
              : ` → alcanza.`),
        );
      },
    );

    add(
      'crear_tarea',
      {
        title: 'Crear tarea',
        description:
          'Crea una tarea / pendiente para el usuario, opcionalmente con fecha y hora, prioridad, proyecto e hito. Usá list_proyectos para ver proyectos e hitos existentes.',
        inputSchema: {
          titulo: z.string().describe('Titulo de la tarea'),
          descripcion: z.string().optional().describe('Detalle de la tarea'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha de vencimiento YYYY-MM-DD'),
          hora: z.string().optional().describe('Hora de vencimiento HH:MM'),
          prioridad: z
            .enum(['low', 'medium', 'high', 'urgent'])
            .optional()
            .describe('Prioridad'),
          categoria: z.string().optional().describe('Categoria'),
          proyecto: z
            .string()
            .optional()
            .describe(
              'Proyecto al que pertenece (ej: "EaseTrain", "Stampia", "Pulpou"). Si no existe se crea. Si no se pasa, se toma del prefijo del titulo ("Stampia - ...").',
            ),
          hito: z
            .string()
            .optional()
            .describe('Hito del proyecto donde va (ej: "Release v2"). Arrastra su proyecto.'),
          en_curso: z.boolean().optional().describe('true si ya está en curso'),
        },
      },
      async (a) => {
        let milestoneId: string | undefined;
        if (a.hito) {
          const r = await this.resolveMilestone(userId, a.hito, a.proyecto);
          if ('error' in r) return text(r.error);
          milestoneId = r.id;
        }
        const task = await this.tasks.create(userId, {
          project: milestoneId ? undefined : a.proyecto,
          milestoneId,
          status: a.en_curso ? 'in_progress' : undefined,
          title: a.titulo,
          description: a.descripcion,
          dueDate: a.fecha,
          dueTime: a.hora,
          priority: a.prioridad,
          category: a.categoria,
        } as any);
        return text(
          `Tarea creada: "${task.title}"${task.project ? ` [${task.project}${task.milestone ? ' › ' + task.milestone.name : ''}]` : ''}${task.dueDate ? ` (vence ${task.dueDate}${task.dueTime ? ' ' + task.dueTime : ''})` : ''}. id ${task.id}.`,
        );
      },
    );

    add(
      'log_comida_guardada',
      {
        title: 'Loguear una comida guardada',
        description:
          'Registra en el diario nutricional una de las comidas guardadas del usuario (plantillas tipo "Desayuno de siempre"), identificada por su nombre. Crea el registro con sus calorias y macros ya conocidos, sin tener que detallarlos. Usa list_comidas_guardadas si no sabes los nombres disponibles.',
        inputSchema: {
          nombre: z
            .string()
            .describe(
              'Nombre de la comida guardada (ej: "Desayuno de siempre")',
            ),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const meals = await this.savedMeals.getAll(userId);
        const q = a.nombre.toLowerCase();
        const target =
          (meals as any[]).find((m) => m.name?.toLowerCase() === q) ||
          (meals as any[]).find((m) => m.name?.toLowerCase().includes(q));
        if (!target) {
          const names = (meals as any[]).map((m) => m.name).join(', ');
          return text(
            `No encontre una comida guardada llamada "${a.nombre}". Guardadas: ${names || '(ninguna)'}.`,
          );
        }
        const res = await this.savedMeals.logAsNutrition(
          target.id,
          userId,
          a.fecha,
        );
        if (!res) return text(`No se pudo loguear "${target.name}".`);
        const fecha = a.fecha || getLocalDateString();
        return text(
          `Comida guardada registrada (${fecha}): "${target.name}" — ${target.totalCalories} kcal. id ${res.analysis.id}.`,
        );
      },
    );

    add(
      'create_objetivo_nz',
      {
        title: 'Crear el objetivo / fondo de ahorro',
        description:
          'Crea un fondo de ahorro en USD (ej: el de Nueva Zelanda). Para cualquier otro tipo de objetivo, o una meta adentro de otro, usá crear_objetivo. Indica nombre, meta en USD y, opcionalmente, fecha objetivo y monto ya ahorrado.',
        inputSchema: {
          nombre: z
            .string()
            .describe(
              'Nombre del objetivo (ej: "Nueva Zelanda + LY Juegos")',
            ),
          meta_usd: z.number().describe('Meta del fondo en USD (ej: 8000)'),
          fecha_objetivo: z
            .string()
            .optional()
            .describe('Fecha objetivo YYYY-MM-DD'),
          monto_inicial_usd: z
            .number()
            .optional()
            .describe('Monto ya ahorrado al crear el objetivo (USD)'),
          descripcion: z.string().optional().describe('Descripcion / contexto'),
        },
      },
      async (a) => {
        const g = await this.goal.create(
          {
            name: a.nombre,
            targetUsd: a.meta_usd,
            currentUsd: a.monto_inicial_usd,
            targetDate: a.fecha_objetivo,
            description: a.descripcion,
          },
          userId,
        );
        return text(
          `Objetivo creado: "${g.name}" — meta USD ${Math.round(g.targetUsd)}` +
            (g.targetDate ? ` para ${g.targetDate}` : '') +
            `. id ${g.id}.`,
        );
      },
    );

    add(
      'log_contribucion',
      {
        title: 'Registrar un aporte al fondo',
        description:
          'Suma un aporte a un fondo de ahorro del usuario (ej: la ganancia de una venta de lamparas). Sin "objetivo" va al fondo activo. Usa monto negativo para corregir o restar.',
        inputSchema: {
          monto_usd: z
            .number()
            .describe('Monto del aporte en USD (negativo para restar)'),
          descripcion: z
            .string()
            .optional()
            .describe('De donde salio (ej: "venta 2 lamparas")'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
          objetivo: z
            .string()
            .optional()
            .describe('Nombre (o parte, o id) del fondo, si no es el activo'),
        },
      },
      async (a) => {
        let fundId: string | undefined;
        if (a.objetivo) {
          const f = await resolveFund(this.goal, userId, a.objetivo);
          if ('error' in f) return text(f.error);
          fundId = f.id;
        }
        const res = await this.goal.logContribution(
          userId,
          {
            amountUsd: a.monto_usd,
            description: a.descripcion,
            date: a.fecha,
          },
          fundId,
        );
        if (!res) {
          return text(
            'El usuario no tiene un objetivo activo. Crealo primero con create_objetivo_nz.',
          );
        }
        const g = res.goal;
        const pct =
          g.targetUsd > 0 ? Math.min(100, (g.currentUsd / g.targetUsd) * 100) : 0;
        const achieved = g.status === 'achieved' ? ' 🎉 ¡Meta alcanzada!' : '';
        return text(
          `Aporte de USD ${a.monto_usd} registrado en "${g.name}". ` +
            `Acumulado: USD ${Math.round(g.currentUsd)} / ${Math.round(g.targetUsd)} (${Math.round(pct)}%).${achieved}`,
        );
      },
    );

    add(
      'crear_comida_guardada',
      {
        title: 'Crear una comida guardada (plantilla)',
        description:
          'Crea una plantilla de comida reutilizable (ej: "Desayuno de siempre") con sus calorias y macros, para despues loguearla rapido con log_comida_guardada.',
        inputSchema: {
          nombre: z
            .string()
            .describe('Nombre de la plantilla (ej: "Merienda de siempre")'),
          tipo: z
            .enum(['Desayuno', 'Almuerzo', 'Merienda', 'Cena', 'Snack'])
            .describe('Tipo de comida'),
          calorias: z.number().describe('Calorias totales (kcal)'),
          proteina_g: z.number().optional().describe('Proteina en gramos'),
          carbos_g: z.number().optional().describe('Carbohidratos en gramos'),
          grasa_g: z.number().optional().describe('Grasa en gramos'),
          fibra_g: z.number().optional().describe('Fibra en gramos'),
          azucar_g: z.number().optional().describe('Azucares en gramos'),
          sodio_mg: z.number().optional().describe('Sodio en miligramos'),
          descripcion: z.string().optional().describe('Descripcion breve'),
        },
      },
      async (a) => {
        const meal = await this.savedMeals.create(
          {
            name: a.nombre,
            description: a.descripcion,
            mealType: MEAL_TYPE_MAP[a.tipo] || 'other',
            foods: [
              {
                name: a.nombre,
                quantity: 1,
                unit: 'porcion',
                calories: a.calorias,
                confidence: 1,
              },
            ],
            totalCalories: Math.round(a.calorias),
            macronutrients: {
              protein: a.proteina_g ?? 0,
              carbs: a.carbos_g ?? 0,
              fat: a.grasa_g ?? 0,
              fiber: a.fibra_g ?? 0,
              sugar: a.azucar_g ?? 0,
              sodium: a.sodio_mg ?? 0,
            },
          },
          userId,
        );
        return text(
          `Comida guardada creada: "${meal.name}" (${a.tipo}) — ${meal.totalCalories} kcal. id ${meal.id}.`,
        );
      },
    );

    add(
      'editar_comida_guardada',
      {
        title: 'Editar una comida guardada',
        description:
          'Edita cualquier campo de una comida guardada existente (identificada por su nombre actual): nombre, tipo, calorias y macros (proteina/carbos/grasa/fibra/azucar/sodio) y descripcion. Solo cambia los campos que le pases; el resto queda igual.',
        inputSchema: {
          nombre: z.string().describe('Nombre actual de la comida guardada'),
          nuevo_nombre: z.string().optional().describe('Nuevo nombre'),
          tipo: z
            .enum(['Desayuno', 'Almuerzo', 'Merienda', 'Cena', 'Snack'])
            .optional()
            .describe('Nuevo tipo de comida'),
          calorias: z
            .number()
            .optional()
            .describe('Nuevas calorias totales (kcal)'),
          proteina_g: z.number().optional().describe('Proteina en gramos'),
          carbos_g: z.number().optional().describe('Carbohidratos en gramos'),
          grasa_g: z.number().optional().describe('Grasa en gramos'),
          fibra_g: z.number().optional().describe('Fibra en gramos'),
          azucar_g: z.number().optional().describe('Azucares en gramos'),
          sodio_mg: z.number().optional().describe('Sodio en miligramos'),
          descripcion: z.string().optional().describe('Nueva descripcion'),
        },
      },
      async (a) => {
        const meals = await this.savedMeals.getAll(userId);
        const q = a.nombre.toLowerCase();
        const target =
          (meals as any[]).find((m) => m.name?.toLowerCase() === q) ||
          (meals as any[]).find((m) => m.name?.toLowerCase().includes(q));
        if (!target) {
          const names = (meals as any[]).map((m) => m.name).join(', ');
          return text(
            `No encontre una comida guardada llamada "${a.nombre}". Guardadas: ${names || '(ninguna)'}.`,
          );
        }

        const patch: {
          name?: string;
          description?: string;
          mealType?: string;
          totalCalories?: number;
          macronutrients?: any;
        } = {};
        if (a.nuevo_nombre !== undefined) patch.name = a.nuevo_nombre;
        if (a.descripcion !== undefined) patch.description = a.descripcion;
        if (a.tipo !== undefined)
          patch.mealType = MEAL_TYPE_MAP[a.tipo] || 'other';
        if (a.calorias !== undefined)
          patch.totalCalories = Math.round(a.calorias);

        // Si tocan algun macro, mergeamos con los existentes para no pisar
        // los que no vengan en el pedido (macronutrients es un Json completo).
        const macroChanged =
          a.proteina_g !== undefined ||
          a.carbos_g !== undefined ||
          a.grasa_g !== undefined ||
          a.fibra_g !== undefined ||
          a.azucar_g !== undefined ||
          a.sodio_mg !== undefined;
        if (macroChanged) {
          const cur = (target.macronutrients as any) || {};
          patch.macronutrients = {
            protein: a.proteina_g ?? cur.protein ?? 0,
            carbs: a.carbos_g ?? cur.carbs ?? 0,
            fat: a.grasa_g ?? cur.fat ?? 0,
            fiber: a.fibra_g ?? cur.fiber ?? 0,
            sugar: a.azucar_g ?? cur.sugar ?? 0,
            sodium: a.sodio_mg ?? cur.sodium ?? 0,
          };
        }

        if (Object.keys(patch).length === 0) {
          return text(
            `No pasaste ningun cambio para "${target.name}". Indica nuevo_nombre, tipo, calorias, macros o descripcion.`,
          );
        }

        await this.savedMeals.update(target.id, patch, userId);
        return text(
          `Comida guardada actualizada: "${patch.name || target.name}".`,
        );
      },
    );

    add(
      'borrar_comida_guardada',
      {
        title: 'Borrar una comida guardada',
        description:
          'Elimina una comida guardada (plantilla) del usuario, identificada por su nombre.',
        inputSchema: {
          nombre: z
            .string()
            .describe('Nombre de la comida guardada a borrar'),
        },
      },
      async (a) => {
        const meals = await this.savedMeals.getAll(userId);
        const q = a.nombre.toLowerCase();
        const target =
          (meals as any[]).find((m) => m.name?.toLowerCase() === q) ||
          (meals as any[]).find((m) => m.name?.toLowerCase().includes(q));
        if (!target) {
          const names = (meals as any[]).map((m) => m.name).join(', ');
          return text(
            `No encontre una comida guardada llamada "${a.nombre}". Guardadas: ${names || '(ninguna)'}.`,
          );
        }
        await this.savedMeals.delete(target.id, userId);
        return text(`Comida guardada borrada: "${target.name}".`);
      },
    );

    add(
      'generar_briefing',
      {
        title: 'Generar el briefing del dia',
        description:
          'Genera (o regenera) y persiste el briefing del dia: resumen de habitos, tareas, nutricion, day-score, hidratacion y objetivo. Con enviar=true tambien lo manda por mail.',
        inputSchema: {
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
          enviar: z
            .boolean()
            .optional()
            .describe('Si true, manda el briefing por mail.'),
        },
      },
      async (a) => {
        if (a.enviar) {
          const { briefing, emailSent } =
            await this.briefing.generateAndSend(userId, a.fecha);
          return text(
            `${briefing.text}\n\n${emailSent ? '📧 Enviado por mail.' : '(mail no enviado: falta configurar RESEND_API_KEY)'}`,
          );
        }
        const briefing = await this.briefing.generate(userId, a.fecha);
        return text(briefing.text);
      },
    );

    add(
      'analizar_comida',
      {
        title: 'Analizar y loguear una comida (IA)',
        description:
          'Estima calorias y macros de una comida descrita en texto libre (con IA) y la registra en el diario. Ideal para loguear rapido cuando no sabes los gramos/macros (ej: "milanesa con pure").',
        inputSchema: {
          tipo: z
            .enum(['Desayuno', 'Almuerzo', 'Merienda', 'Cena', 'Snack'])
            .describe('Tipo de comida'),
          detalle: z.string().describe('Que comiste, en texto libre'),
          porciones: z
            .number()
            .optional()
            .describe('Numero de porciones (default 1)'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const mealType = MEAL_TYPE_MAP[a.tipo] || 'other';
        const r = await this.analyzeFood.analyzeManualFood(
          a.detalle,
          a.porciones || 1,
          mealType as any,
          undefined,
          userId,
        );
        const m = r.macronutrients;
        const analysis = await this.nutrition.create(
          {
            date: fecha,
            mealType,
            foods: r.foods,
            totalCalories: Math.round(r.totalCalories),
            macronutrients: m,
            aiConfidence: r.confidence ?? 1,
          } as any,
          userId,
        );
        return text(
          `Comida analizada y registrada (${a.tipo}, ${fecha}): ~${Math.round(r.totalCalories)} kcal · P ${Math.round(m.protein)} / C ${Math.round(m.carbs)} / G ${Math.round(m.fat)} g. id ${analysis.id}. (confianza ${Math.round((r.confidence ?? 1) * 100)}%)`,
        );
      },
    );

    add(
      'borrar_comida',
      {
        title: 'Borrar una comida registrada',
        description:
          'Borra una comida del diario por su id (usa list_comidas_dia para obtener los ids). Util para sacar duplicados o errores.',
        inputSchema: {
          id: z.string().describe('id de la comida (de list_comidas_dia)'),
        },
      },
      async (a) => {
        const ok = await this.nutrition.delete(a.id, userId);
        return text(
          ok
            ? `Comida borrada (id ${a.id}).`
            : `No se pudo borrar la comida ${a.id} (no existe o no es tuya).`,
        );
      },
    );
  }

  // ────────────────────────────────────────────────────────────
  //  Tools de lectura (briefing)
  // ────────────────────────────────────────────────────────────

  private registerReadTools(
    _server: McpServer,
    userId: string,
    add: (n: string, c: ToolConfig, h: (a: any) => Promise<any>) => void,
  ) {
    add(
      'list_habitos',
      {
        title: 'Listar habitos',
        description:
          'Devuelve los habitos activos del usuario con su nombre y en que dias de la semana aplican. Util para saber que nombre pasar a set_habito.',
      },
      async () => {
        const all = await this.activities.getAll(userId, false);
        if (!all.length) return text('El usuario no tiene habitos cargados.');
        const dias = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
        const lines = (all as any[]).map((h) => {
          const days = Array.isArray(h.days)
            ? h.days
                .map((d: boolean, i: number) => (d ? dias[i] : null))
                .filter(Boolean)
                .join('')
            : 'todos';
          return `• ${h.name}${h.category ? ` [${h.category}]` : ''} (${days || 'sin dias'})`;
        });
        return text(`Habitos:\n${lines.join('\n')}`);
      },
    );

    add(
      'list_comidas_guardadas',
      {
        title: 'Listar comidas guardadas',
        description:
          'Devuelve las comidas guardadas del usuario (plantillas reutilizables tipo "Desayuno de siempre") con su nombre, tipo y calorias. Util para saber que nombre pasar a log_comida_guardada.',
      },
      async () => {
        const meals = await this.savedMeals.getAll(userId);
        if (!meals.length)
          return text('El usuario no tiene comidas guardadas.');
        const lines = (meals as any[]).map((m) => {
          const mn = m.macronutrients || {};
          return `• ${m.name}${m.mealType ? ` [${m.mealType}]` : ''} — ${m.totalCalories} kcal (P${mn.protein ?? 0}/C${mn.carbs ?? 0}/G${mn.fat ?? 0}) · usada ${m.timesUsed ?? 0}x`;
        });
        return text(`Comidas guardadas:\n${lines.join('\n')}`);
      },
    );

    add(
      'get_resumen_dia',
      {
        title: 'Resumen del dia',
        description:
          'Devuelve como viene el dia: comidas y totales de macros vs objetivo, hidratacion, habitos completados, tareas y puntaje del dia.',
        inputSchema: {
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const lines: string[] = [`📅 Resumen ${fecha}`];

        // Nutricion
        const meals = await this.prisma.nutritionAnalysis.findMany({
          where: { userId, date: fecha },
          orderBy: { createdAt: 'asc' },
        });
        const totals = meals.reduce(
          (acc, m: any) => {
            acc.cal += m.totalCalories || 0;
            acc.p += (m.macronutrients as any)?.protein || 0;
            acc.c += (m.macronutrients as any)?.carbs || 0;
            acc.f += (m.macronutrients as any)?.fat || 0;
            return acc;
          },
          { cal: 0, p: 0, c: 0, f: 0 },
        );
        const prefs = await this.prisma.userPreferences.findUnique({
          where: { userId },
        });
        const goal = prefs?.dailyCalorieGoal;
        lines.push(
          `🍽️ Comidas (${meals.length}): ${Math.round(totals.cal)} kcal` +
            (goal ? ` / ${goal} objetivo` : '') +
            ` — P ${Math.round(totals.p)}g · C ${Math.round(totals.c)}g · G ${Math.round(totals.f)}g`,
        );
        if (meals.length) {
          lines.push(
            ...meals.map(
              (m: any) =>
                `   - ${m.mealType}: ${(m.foods as any[])?.[0]?.name ?? '?'} (${m.totalCalories} kcal)`,
            ),
          );
        }

        // Hidratacion
        const water = await this.hydration.getByDate(userId, fecha);
        const waterGoal = await this.hydration.getGoal(userId);
        lines.push(
          `💧 Agua: ${water.glassesConsumed}/${waterGoal.goalGlasses} vasos (${water.mlConsumed} ml)`,
        );

        // Habitos
        const habits = await this.activities.getAll(userId, false);
        const dayIdx = this.weekdayIndex(fecha);
        const scheduled = (habits as any[]).filter(
          (h) => !Array.isArray(h.days) || h.days[dayIdx],
        );
        const done = scheduled.filter((h) =>
          (h.completions || []).some(
            (c: any) => c.date === fecha && c.completed,
          ),
        );
        lines.push(
          `✅ Habitos: ${done.length}/${scheduled.length} completados`,
        );

        // Tareas
        const tasks = await this.tasks.findAll(userId, { date: fecha });
        const tasksDone = (tasks as any[]).filter((t) => t.completed).length;
        lines.push(`📝 Tareas: ${tasksDone}/${tasks.length} completadas`);

        // Day score
        try {
          const score = await this.dayScore.getOrCalculate(userId, fecha);
          lines.push(
            `🏆 Day score: ${Math.round(score.percentage)}% (${score.status})`,
          );
        } catch {
          /* opcional */
        }

        return text(lines.join('\n'));
      },
    );

    add(
      'get_plan_hoy',
      {
        title: 'Plan del dia',
        description:
          'Devuelve el plan del dia: habitos programados para esa fecha y tareas pendientes con vencimiento ese dia.',
        inputSchema: {
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const dayIdx = this.weekdayIndex(fecha);
        const habits = await this.activities.getAll(userId, false);
        const scheduled = (habits as any[]).filter(
          (h) => !Array.isArray(h.days) || h.days[dayIdx],
        );
        const tasks = await this.tasks.findAll(userId, { date: fecha });
        const pending = (tasks as any[]).filter((t) => !t.completed);

        const lines: string[] = [`🗓️ Plan ${fecha}`];
        lines.push(
          `Habitos del dia (${scheduled.length}):` +
            (scheduled.length
              ? '\n' +
                scheduled
                  .map((h) => {
                    const done = (h.completions || []).some(
                      (c: any) => c.date === fecha && c.completed,
                    );
                    return `   ${done ? '✓' : '○'} ${h.name}${h.time ? ` @ ${h.time}` : ''}`;
                  })
                  .join('\n')
              : ' (ninguno)'),
        );
        lines.push(
          `Tareas pendientes (${pending.length}):` +
            (pending.length
              ? '\n' +
                pending
                  .map(
                    (t) =>
                      `   ○ ${t.title}${t.dueTime ? ` @ ${t.dueTime}` : ''} [${t.priority}]`,
                  )
                  .join('\n')
              : ' (ninguna)'),
        );
        return text(lines.join('\n'));
      },
    );

    add(
      'get_comidas',
      {
        title: 'Listar comidas en un rango',
        description:
          'Lista las comidas registradas entre dos fechas (inclusive), con sus calorias y macros. Util para informes (ej: para la nutricionista).',
        inputSchema: {
          desde: z.string().describe('Fecha inicial YYYY-MM-DD'),
          hasta: z.string().describe('Fecha final YYYY-MM-DD'),
        },
      },
      async (a) => {
        const meals = await this.prisma.nutritionAnalysis.findMany({
          where: { userId, date: { gte: a.desde, lte: a.hasta } },
          orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
        });
        if (!meals.length) {
          return text(
            `No hay comidas registradas entre ${a.desde} y ${a.hasta}.`,
          );
        }
        const lines = meals.map((m: any) => {
          const macros = m.macronutrients as any;
          return `${m.date} · ${m.mealType}: ${(m.foods as any[])?.[0]?.name ?? '?'} — ${m.totalCalories} kcal (P${Math.round(macros?.protein || 0)}/C${Math.round(macros?.carbs || 0)}/G${Math.round(macros?.fat || 0)})`;
        });
        const totalCal = meals.reduce(
          (s, m: any) => s + (m.totalCalories || 0),
          0,
        );
        return text(
          `Comidas ${a.desde} → ${a.hasta} (${meals.length}):\n${lines.join('\n')}\n\nTotal: ${totalCal} kcal.`,
        );
      },
    );

    add(
      'get_day_score',
      {
        title: 'Puntaje del dia',
        description:
          'Devuelve el day score (porcentaje de cumplimiento y estado won/partial/lost) de una fecha.',
        inputSchema: {
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const score = await this.dayScore.getOrCalculate(userId, fecha);
        return text(
          `Day score ${fecha}: ${Math.round(score.percentage)}% — ${score.status}. ` +
            `Habitos ${score.habitsCompleted}/${score.habitsTotal}, ` +
            `tareas ${score.tasksCompleted}/${score.tasksTotal}, ` +
            `nutricion ${score.nutritionLogged ? 'sí' : 'no'}, ` +
            `hidratacion ${score.hydrationLogged ? 'sí' : 'no'}.`,
        );
      },
    );

    add(
      'get_objetivo_nz',
      {
        title: 'Ver el objetivo / fondo',
        description:
          'Devuelve el estado del FONDO de ahorro del usuario (ej: Nueva Zelanda). Para todos los objetivos usá list_objetivos. Trae: meta, acumulado, porcentaje, USD restantes y dias hasta la fecha objetivo.',
      },
      async () => {
        const p = await this.goal.getProgress(userId);
        if (!p) {
          return text(
            'El usuario todavia no tiene un objetivo cargado. Se puede crear con create_objetivo_nz.',
          );
        }
        const g = p.goal;
        const dias =
          p.daysRemaining != null
            ? ` · ${p.daysRemaining} dias hasta ${g.targetDate}`
            : '';
        return text(
          `🎯 ${g.name}: USD ${Math.round(g.currentUsd)} / ${Math.round(g.targetUsd)} ` +
            `(${Math.round(p.percentage)}%) — faltan USD ${Math.round(p.remainingUsd)}${dias}. ` +
            `Estado: ${g.status}.`,
        );
      },
    );

    add(
      'get_progreso_nz',
      {
        title: 'Progreso del objetivo',
        description:
          'Devuelve el progreso del fondo: porcentaje, USD restantes, dias hasta la fecha objetivo y cuanto habria que ahorrar por mes para llegar a tiempo.',
      },
      async () => {
        const p = await this.goal.getProgress(userId);
        if (!p) return text('El usuario todavia no tiene un objetivo cargado.');
        const lines: string[] = [
          `🎯 ${p.goal.name}`,
          `Progreso: ${Math.round(p.percentage)}% (USD ${Math.round(p.goal.currentUsd)} / ${Math.round(p.goal.targetUsd)})`,
          `Faltan: USD ${Math.round(p.remainingUsd)}`,
        ];
        if (p.daysRemaining != null) {
          lines.push(`Dias hasta ${p.goal.targetDate}: ${p.daysRemaining}`);
          if (p.daysRemaining > 0 && p.remainingUsd > 0) {
            const perMonth = p.remainingUsd / (p.daysRemaining / 30);
            lines.push(`Ritmo necesario: ~USD ${Math.round(perMonth)}/mes`);
          }
        }
        return text(lines.join('\n'));
      },
    );

    add(
      'get_briefing',
      {
        title: 'Briefing del dia',
        description:
          'Devuelve el briefing del dia (resumen de habitos, tareas, nutricion, score, hidratacion y objetivo). Si todavia no se genero, lo genera al vuelo.',
        inputSchema: {
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const existing = await this.briefing.getByDate(userId, a.fecha);
        if (existing) return text(existing.text);
        const generated = await this.briefing.generate(userId, a.fecha);
        return text(generated.text);
      },
    );

    add(
      'list_comidas_dia',
      {
        title: 'Listar comidas de un dia',
        description:
          'Lista las comidas registradas en una fecha con su id, tipo y calorias. Util para corregir o borrar duplicados (con borrar_comida).',
        inputSchema: {
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const comidas = await this.nutrition.getByDate(fecha, userId);
        if (!comidas.length)
          return text(`Sin comidas registradas para ${fecha}.`);
        const lines = (comidas as any[]).map(
          (c) =>
            `• [${c.id}] ${c.mealType} — ${(c.foods as any)?.[0]?.name || 's/d'} (${c.totalCalories} kcal)`,
        );
        return text(`Comidas de ${fecha}:\n${lines.join('\n')}`);
      },
    );

    add(
      'informe_nutricion',
      {
        title: 'Informe nutricional por rango',
        description:
          'Agrega la nutricion de un rango de fechas: dias con registro, promedio diario de calorias y macros, y adherencia a los objetivos. Util para el informe de la nutricionista.',
        inputSchema: {
          desde: z.string().describe('Fecha inicio YYYY-MM-DD'),
          hasta: z.string().describe('Fecha fin YYYY-MM-DD'),
        },
      },
      async (a) => {
        const dates = this.dateRange(a.desde, a.hasta);
        const sum = { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 };
        let days = 0;
        let goals: any = null;
        for (const d of dates) {
          const bal = await this.nutrition
            .getDailyNutritionBalance(userId, d)
            .catch(() => null);
          if (!bal || (bal.nutritionAnalyses?.length || 0) === 0) continue;
          days++;
          sum.calories += bal.consumed.calories;
          sum.protein += bal.consumed.protein;
          sum.carbs += bal.consumed.carbs;
          sum.fat += bal.consumed.fat;
          sum.fiber += bal.consumed.fiber;
          goals = bal.goals;
        }
        if (days === 0)
          return text(`Sin comidas registradas entre ${a.desde} y ${a.hasta}.`);
        const avg = (x: number) => Math.round(x / days);
        const lines = [
          `📊 Informe nutricional ${a.desde} → ${a.hasta}`,
          `Dias con registro: ${days}`,
          `Promedio diario: ${avg(sum.calories)} kcal · P ${avg(sum.protein)} / C ${avg(sum.carbs)} / G ${avg(sum.fat)} / fibra ${avg(sum.fiber)} g`,
        ];
        if (goals) {
          lines.push(
            `Objetivo: ${goals.dailyCalorieGoal} kcal · proteina ${goals.proteinGoal} g`,
            `Adherencia: calorias ${Math.round((avg(sum.calories) / goals.dailyCalorieGoal) * 100)}% · proteina ${Math.round((avg(sum.protein) / goals.proteinGoal) * 100)}%`,
          );
        }
        return text(lines.join('\n'));
      },
    );

    add(
      'get_tickets',
      {
        title: 'Tickets de trabajo (Trello)',
        description:
          'Devuelve los tickets prioritarios de trabajo desde Trello (boards Stampia, EaseTrain y Platform Dev): en curso, en revisión, próximos y los vencidos / por vencer. Read-only.',
      },
      async () => {
        const summary = await this.trello.getTicketsSummary();
        return text(summary || 'Sin tickets prioritarios.');
      },
    );
  }

  /** Genera las fechas YYYY-MM-DD entre `from` y `to` inclusive (max 366). */
  private dateRange(from: string, to: string): string[] {
    const out: string[] = [];
    const start = new Date(from + 'T12:00:00');
    const end = new Date(to + 'T12:00:00');
    const cur = new Date(start);
    let guard = 0;
    while (cur <= end && guard < 366) {
      out.push(cur.toISOString().slice(0, 10));
      cur.setDate(cur.getDate() + 1);
      guard++;
    }
    return out;
  }

  /** Indice de dia de la semana para el array `days` ([L,M,X,J,V,S,D]). */
  // ────────────────────────────────────────────────────────────
  //  Tools de notas y tareas (captura libre + gestión de pendientes)
  // ────────────────────────────────────────────────────────────

  private registerNotesAndTasksTools(
    _server: McpServer,
    userId: string,
    add: (n: string, c: ToolConfig, h: (a: any) => Promise<any>) => void,
  ) {
    add(
      'crear_nota',
      {
        title: 'Guardar una nota / idea / decisión',
        description:
          'Guarda una nota libre del usuario: una idea, una decisión, algo para documentar. Para pendientes accionables usá crear_tarea; esto es para capturar texto libre.',
        inputSchema: {
          contenido: z.string().describe('El texto de la nota'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const note = await this.notes.create(
          { date: fecha, content: a.contenido, mood: 3 } as any,
          userId,
        );
        return text(
          `Nota guardada (${fecha}): "${a.contenido}". id ${note.id}.`,
        );
      },
    );

    add(
      'editar_nota',
      {
        title: 'Editar una nota',
        description:
          'Reescribe el texto (o la fecha) de una nota guardada. El id sale de get_notas.',
        inputSchema: {
          nota_id: z.string().describe('id de la nota (sale de get_notas)'),
          contenido: z.string().optional().describe('Texto nuevo de la nota'),
          fecha: z.string().optional().describe('Fecha nueva YYYY-MM-DD'),
        },
      },
      async (a) => {
        const data: any = {};
        if (a.contenido !== undefined) data.content = a.contenido;
        if (a.fecha !== undefined) data.date = a.fecha;
        if (!Object.keys(data).length) {
          return text('Decime qué cambiar: contenido o fecha.');
        }
        const note = await this.notes.update(a.nota_id, data, userId);
        if (!note) return text(`No encontré la nota ${a.nota_id}.`);
        return text(`Nota actualizada (${note.date}): "${note.content}".`);
      },
    );

    add(
      'borrar_nota',
      {
        title: 'Borrar una nota',
        description: 'Borra una nota guardada. El id sale de get_notas.',
        inputSchema: {
          nota_id: z.string().describe('id de la nota (sale de get_notas)'),
        },
      },
      async (a) => {
        const all = (await this.notes.getAll(userId)) as any[];
        const note = all.find((n) => n.id === a.nota_id);
        if (!note) return text(`No encontré la nota ${a.nota_id}.`);
        await this.notes.delete(a.nota_id, userId);
        return text(`Nota borrada: "${note.content}".`);
      },
    );

    add(
      'get_notas',
      {
        title: 'Listar notas',
        description:
          'Devuelve las notas / ideas / decisiones guardadas del usuario (las últimas, o filtradas por fecha).',
        inputSchema: {
          fecha: z.string().optional().describe('Filtrar por fecha YYYY-MM-DD'),
        },
      },
      async (a) => {
        const all = (await this.notes.getAll(userId)) as any[];
        const filtered = a.fecha ? all.filter((n) => n.date === a.fecha) : all;
        const recent = filtered.slice(-15);
        if (!recent.length) {
          return text(
            a.fecha ? `Sin notas para ${a.fecha}.` : 'No hay notas guardadas.',
          );
        }
        const lines = recent.map(
          (n) =>
            `• [${n.date}] ${n.content}${n.customComment ? ` — ${n.customComment}` : ''} (id ${n.id})`,
        );
        return text(
          `Notas${a.fecha ? ` (${a.fecha})` : ' (últimas)'}:\n${lines.join('\n')}`,
        );
      },
    );

    add(
      'list_tareas',
      {
        title: 'Listar tareas',
        description:
          'Lista las tareas/pendientes del usuario. Por defecto solo las pendientes y sin las de proyectos pausados/archivados. Filtros: fecha, proyecto, hito, solo en curso. Para ver un proyecto entero agrupado por hito usá ver_proyecto.',
        inputSchema: {
          fecha: z
            .string()
            .optional()
            .describe('Filtrar por fecha de vencimiento YYYY-MM-DD'),
          incluir_completadas: z
            .boolean()
            .optional()
            .describe('Incluir las ya completadas (default false)'),
          proyecto: z
            .string()
            .optional()
            .describe('Solo las de este proyecto (ej: "Stampia")'),
          hito: z.string().optional().describe('Solo las de este hito'),
          solo_en_curso: z.boolean().optional(),
          incluir_pausados: z
            .boolean()
            .optional()
            .describe('Incluir tareas de proyectos pausados/archivados (default false)'),
        },
      },
      async (a) => {
        const tasks = (await this.tasks.findAll(
          userId,
          a.fecha ? { date: a.fecha } : {},
        )) as any[];
        const q = a.proyecto?.trim().toLowerCase();
        const h = a.hito?.trim().toLowerCase();
        const list = tasks.filter(
          (t) =>
            (a.incluir_completadas || !t.completed) &&
            // Pedir un proyecto por nombre lo muestra aunque este pausado.
            (a.incluir_pausados ||
              !!q ||
              (t.projectStatus !== 'paused' &&
                t.projectStatus !== 'archived')) &&
            (!q || t.project?.toLowerCase() === q) &&
            (!h || t.milestone?.name?.toLowerCase().includes(h)) &&
            (!a.solo_en_curso || t.status === 'in_progress'),
        );
        if (!list.length) {
          return text(
            'No hay tareas' +
              (a.fecha ? ` para ${a.fecha}` : ' pendientes') +
              '.',
          );
        }
        const lines = list.map(
          (t) =>
            `${t.completed ? '✓' : '○'} ${t.title}${t.project ? ` {${t.project}${t.milestone ? ' › ' + t.milestone.name : ''}}` : ''}${t.status === 'in_progress' && !t.completed ? ' [en curso]' : ''}${t.dueDate ? ` (${t.dueDate}${t.dueTime ? ' ' + t.dueTime : ''})` : ''} [${t.priority}]`,
        );
        return text(`Tareas (${list.length}):\n${lines.join('\n')}`);
      },
    );

    add(
      'completar_tarea',
      {
        title: 'Completar una tarea',
        description:
          'Marca como completada una tarea del usuario, identificada por su título (o parte). Usá list_tareas si no sabés el nombre exacto.',
        inputSchema: {
          titulo: z
            .string()
            .describe('Título (o parte) de la tarea a completar'),
        },
      },
      async (a) => {
        const tasks = (await this.tasks.findAll(userId, {})) as any[];
        const pend = tasks.filter((t) => !t.completed);
        const q = a.titulo.toLowerCase();
        const target =
          pend.find((t) => t.title?.toLowerCase() === q) ||
          pend.find((t) => t.title?.toLowerCase().includes(q));
        if (!target) {
          const names = pend.map((t) => t.title).join(', ');
          return text(
            `No encontré una tarea pendiente "${a.titulo}". Pendientes: ${names || '(ninguna)'}.`,
          );
        }
        await this.tasks.toggle(userId, target.id);
        return text(`Tarea completada: "${target.title}". 💪`);
      },
    );

    add(
      'editar_tarea',
      {
        title: 'Editar / mover una tarea',
        description:
          'Edita una tarea existente identificada por su título (o parte): cambiar fecha/hora de vencimiento, título, descripción, prioridad, categoría, proyecto, hito o estado (en curso / pendiente). NO crea una tarea nueva — usala para mover tareas de fecha sin duplicarlas. Usá list_tareas si no sabés el nombre exacto.',
        inputSchema: {
          titulo: z
            .string()
            .describe('Título (o parte) de la tarea a editar'),
          nuevo_titulo: z.string().optional().describe('Nuevo título'),
          descripcion: z.string().optional().describe('Nueva descripción'),
          fecha: z
            .string()
            .optional()
            .describe('Nueva fecha de vencimiento YYYY-MM-DD'),
          hora: z.string().optional().describe('Nueva hora HH:MM'),
          prioridad: z
            .enum(['low', 'medium', 'high', 'urgent'])
            .optional()
            .describe('Nueva prioridad'),
          categoria: z.string().optional().describe('Nueva categoría'),
          quitar_fecha: z
            .boolean()
            .optional()
            .describe('true para sacarle la fecha de vencimiento'),
          proyecto: z
            .string()
            .optional()
            .describe('Nuevo proyecto (ej: "EaseTrain")'),
          quitar_proyecto: z
            .boolean()
            .optional()
            .describe('true para dejarla sin proyecto'),
          hito: z
            .string()
            .optional()
            .describe('Mover al hito (ej: "Release v2"). Usa `proyecto` para desambiguar.'),
          quitar_hito: z.boolean().optional().describe('true para sacarla del hito'),
          estado: z
            .enum(['pendiente', 'en_curso'])
            .optional()
            .describe('Marcarla en curso o volverla a pendiente'),
        },
      },
      async (a) => {
        const tasks = (await this.tasks.findAll(userId, {})) as any[];
        const target = matchTaskByTitle(tasks, a.titulo);
        if (!target) {
          const names = tasks
            .filter((t) => !t.completed)
            .map((t) => t.title)
            .join(', ');
          return text(
            `No encontré una tarea "${a.titulo}". Pendientes: ${names || '(ninguna)'}.`,
          );
        }
        let update = buildTaskUpdateFromMcpArgs(a);
        if (a.hito) {
          const r = await this.resolveMilestone(userId, a.hito, a.proyecto);
          if ('error' in r) return text(r.error);
          // El hito arrastra su proyecto: no mandar el nombre tambien.
          const { project: _p, ...rest } = update ?? {};
          update = { ...rest, milestoneId: r.id };
        }
        if (!update) {
          return text(
            `No indicaste ningún cambio para "${target.title}". Podés cambiar fecha, hora, título, descripción, prioridad, categoría, proyecto, hito o estado.`,
          );
        }
        const updated = await this.tasks.update(
          userId,
          target.id,
          update as any,
        );
        return text(
          `Tarea actualizada: "${updated.title}"${
            updated.dueDate
              ? ` (vence ${updated.dueDate}${updated.dueTime ? ' ' + updated.dueTime : ''})`
              : ' (sin fecha)'
          } [${updated.priority}]${
            updated.project
              ? ` {${updated.project}${updated.milestone ? ' › ' + updated.milestone.name : ''}}`
              : ''
          }${updated.status === 'in_progress' ? ' [en curso]' : ''}.`,
        );
      },
    );

    add(
      'borrar_tarea',
      {
        title: 'Borrar una tarea',
        description:
          'Elimina una tarea identificada por su título (o parte). Es definitivo: si solo está terminada, usá completar_tarea.',
        inputSchema: {
          titulo: z.string().describe('Título (o parte) de la tarea'),
        },
      },
      async (a) => {
        const tasks = (await this.tasks.findAll(userId, {})) as any[];
        const target = matchTaskByTitle(tasks, a.titulo);
        if (!target) return text(`No encontré una tarea "${a.titulo}".`);
        await this.tasks.remove(userId, target.id);
        return text(`Tarea eliminada: "${target.title}".`);
      },
    );
  }

  // ────────────────────────────────────────────────────────────
  //  Tools de gastos
  // ────────────────────────────────────────────────────────────
  private registerExpenseTools(
    _server: McpServer,
    userId: string,
    add: (n: string, c: ToolConfig, h: (a: any) => Promise<any>) => void,
  ) {
    const ars = (n: number) =>
      `$${Math.round(n).toLocaleString('es-AR')}`;
    const usdLabel = (e: any) =>
      e.originalCurrency === 'USD'
        ? ` (USD ${e.originalAmount}${e.exchangeRate ? ` a ${ars(e.exchangeRate)}` : ''})`
        : '';
    const monedaSchema = {
      moneda: z
        .enum(['ARS', 'USD'])
        .optional()
        .describe('Moneda del monto. USD → el monto va en dólares y hace falta cotizacion. Default ARS.'),
      cotizacion: z
        .number()
        .optional()
        .describe('Pesos por dólar (ej MEP 1560). Obligatoria si moneda=USD; queda guardada.'),
    };
    // monto + moneda → campos del DTO (ARS: amount; USD: amountUsd + rate)
    const montoDto = (monto: number | undefined, moneda?: string, cotizacion?: number) =>
      moneda === 'USD'
        ? { amountUsd: monto, exchangeRate: cotizacion }
        : cotizacion !== undefined && monto === undefined
          ? { exchangeRate: cotizacion }
          : { amount: monto };
    // tarjeta del MCP (true / nombre) → card del service (null = la propia)
    const cardOf = (t: boolean | string | undefined) =>
      typeof t === 'string' &&
      !['visa', 'mia', 'mía', 'propia', 'true'].includes(t.trim().toLowerCase())
        ? t.trim()
        : null;
    const findCategoryId = async (nombre?: string) => {
      if (!nombre) return undefined;
      const cats = await this.expenses.getCategories(userId);
      const q = nombre.toLowerCase();
      const cat =
        cats.find((c) => c.name.toLowerCase() === q) ||
        cats.find((c) => c.name.toLowerCase().includes(q));
      return cat?.id;
    };

    add(
      'registrar_gasto',
      {
        title: 'Registrar un gasto',
        description:
          'Registra un gasto: monto, descripción y opcionalmente categoría (por nombre) y fecha. En pesos por defecto; con moneda=USD + cotizacion guarda los dólares y la cotización y lo suma en pesos. Usá resumen_gastos para ver el estado del mes.',
        inputSchema: {
          monto: z
            .number()
            .describe('Monto en pesos argentinos (o en dólares si moneda=USD)'),
          ...monedaSchema,
          descripcion: z
            .string()
            .describe('Qué fue el gasto (ej: "Supermercado Coto")'),
          categoria: z
            .string()
            .optional()
            .describe('Nombre de la categoría (si existe, se asocia)'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
          inversion_3d: z
            .boolean()
            .optional()
            .describe(
              'true si es una inversión del negocio de impresión 3D (filamento, repuestos, muestras) — se linkea al objetivo NZ',
            ),
          tarjeta: z
            .union([z.boolean(), z.string()])
            .optional()
            .describe(
              'Consumo con tarjeta de CRÉDITO: true = la Visa propia, o el nombre de otra tarjeta (ej "Hermano"). Va al buffer del próximo resumen, NO al gasto del mes.',
            ),
        },
      },
      async (a) => {
        let categoryId: string | undefined;
        let catLabel = '';
        if (a.categoria) {
          const cats = await this.expenses.getCategories(userId);
          const q = a.categoria.toLowerCase();
          const cat =
            cats.find((c) => c.name.toLowerCase() === q) ||
            cats.find((c) => c.name.toLowerCase().includes(q));
          if (cat) {
            categoryId = cat.id;
            catLabel = ` [${cat.icon ? cat.icon + ' ' : ''}${cat.name}]`;
          } else {
            catLabel = ` (categoría "${a.categoria}" no encontrada — quedó sin categoría)`;
          }
        }
        let goalId: string | undefined;
        if (a.inversion_3d) {
          const active = await this.goal.getActive(userId);
          goalId = active?.id;
        }
        const fecha = a.fecha || getLocalDateString();
        const card = typeof a.tarjeta === 'string' ? a.tarjeta.trim() : null;
        const exp = await this.expenses.createExpense(userId, {
          date: fecha,
          ...montoDto(a.monto, a.moneda, a.cotizacion),
          description: a.descripcion,
          categoryId,
          goalId,
          tarjeta: !!a.tarjeta,
          card,
        });
        if (a.tarjeta) {
          return text(
            `💳 Anotado en el próximo resumen (${card || 'Visa'}): ${ars(exp.amount)}${usdLabel(exp)} — ${exp.description}${catLabel}. No cuenta como gasto del mes hasta que llegue el resumen. id ${exp.id}.`,
          );
        }
        return text(
          `Gasto registrado (${fecha}): ${ars(exp.amount)}${usdLabel(exp)} — ${exp.description}${catLabel}${goalId ? ' 🖨️ inversión del negocio 3D' : ''}. id ${exp.id}.`,
        );
      },
    );

    add(
      'registrar_ingreso_3d',
      {
        title: 'Registrar ingreso del negocio 3D',
        description:
          'Registra un ingreso del negocio de impresión 3D (ej: lo que paga Marcelito por los juegos): monto cobrado y porción de costo. La ganancia (monto - costo) es lo que alimenta el fondo NZ. Usá resumen_negocio_3d para el balance.',
        inputSchema: {
          monto: z.number().describe('Monto cobrado en ARS'),
          costo: z
            .number()
            .optional()
            .describe(
              'Porción del monto que es costo de producción (recupera inversión). Ganancia = monto - costo',
            ),
          descripcion: z
            .string()
            .describe('Qué fue (ej: "Tetris x2 vendidos por Marcelito")'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const active = await this.goal.getActive(userId);
        const inc = await this.expenses.createIncome(userId, {
          date: a.fecha || getLocalDateString(),
          description: a.descripcion,
          amount: a.monto,
          cost: a.costo ?? 0,
          goalId: active?.id,
        });
        const profit = inc.amount - inc.cost;
        return text(
          `Ingreso 3D registrado (${inc.date}): ${ars(inc.amount)} — ${inc.description}. Costo ${ars(inc.cost)} · Ganancia ${ars(profit)}. id ${inc.id}.`,
        );
      },
    );

    add(
      'resumen_negocio_3d',
      {
        title: 'Balance del negocio 3D',
        description:
          'Balance del negocio de impresión 3D: inversión total (gastos marcados como inversión), ingresos, costo recuperado, ganancia limpia y cuánto falta para recuperar la inversión. Espejo del sheet de seguimiento.',
        inputSchema: {},
      },
      async () => {
        const s = await this.expenses.getBusinessSummary(userId);
        return text(
          [
            `🖨️ LY Juegos:`,
            `Invertido: ${ars(s.invested)} (${s.investmentsCount} gastos)`,
            `Ingresos: ${ars(s.incomeTotal)} (${s.incomesCount} ventas) — costo recuperado ${ars(s.costRecovered)}`,
            `Ganancia limpia: ${ars(s.profit)}`,
            `Balance: ${s.balance >= 0 ? '+' : ''}${ars(s.balance)}`,
            s.toRecover > 0
              ? `Para recuperar la inversión faltan ${ars(s.toRecover)} de ganancia.`
              : `✅ Inversión recuperada.`,
          ].join('\n'),
        );
      },
    );

    add(
      'list_gastos',
      {
        title: 'Listar gastos del mes',
        description:
          'Lista los gastos de un mes (por defecto el actual), con categoría y total.',
        inputSchema: {
          mes: z
            .string()
            .optional()
            .describe('Mes YYYY-MM. Por defecto el actual.'),
        },
      },
      async (a) => {
        const mes = a.mes || getLocalDateString().slice(0, 7);
        const list = (await this.expenses.getExpenses(userId, mes)) as any[];
        if (!list.length) return text(`Sin gastos registrados en ${mes}.`);
        const total = list.reduce((acc, e) => acc + e.amount, 0);
        const lines = list.map(
          (e) =>
            `• ${e.date} ${ars(e.amount)}${usdLabel(e)} — ${e.description}${e.category ? ` [${e.category.name}]` : ''}${e.source === 'recurring' ? ' (recurrente)' : ''}${e.source === 'resumen-tarjeta' ? ` 💳 pago de resumen ${e.card || 'Visa'}` : ''} (id ${e.id})`,
        );
        return text(
          `Gastos de ${mes} (${list.length}, total ${ars(total)}):\n${lines.join('\n')}`,
        );
      },
    );

    add(
      'resumen_gastos',
      {
        title: 'Resumen de gastos del mes',
        description:
          'Resumen del mes: total, comparación con el mes anterior, por categoría con estado de budget, suscripciones y top gastos.',
        inputSchema: {
          mes: z
            .string()
            .optional()
            .describe('Mes YYYY-MM. Por defecto el actual.'),
        },
      },
      async (a) => {
        const mes = a.mes || getLocalDateString().slice(0, 7);
        const s = await this.expenses.getSummary(userId, mes);
        const lines: string[] = [
          `Gastos de ${mes}: ${ars(s.total)}` +
            (s.deltaPct !== null
              ? ` (${s.deltaPct >= 0 ? '+' : ''}${s.deltaPct}% vs mes anterior)`
              : ''),
        ];
        for (const c of s.byCategory) {
          lines.push(
            `• ${c.icon ? c.icon + ' ' : ''}${c.name}: ${ars(c.amount)}` +
              (c.budget
                ? ` / budget ${ars(c.budget)} (${c.budgetPct}%)${(c.budgetPct as number) > 100 ? ' ⚠️' : ''}`
                : ''),
          );
        }
        if (s.uncategorized > 0)
          lines.push(`• Sin categoría: ${ars(s.uncategorized)}`);
        if (s.subscriptionsMonthly > 0)
          lines.push(`Suscripciones activas: ${ars(s.subscriptionsMonthly)}/mes`);
        if (s.overBudget.length)
          lines.push(`⚠️ Sobre budget: ${s.overBudget.join(', ')}`);
        if (s.topExpenses.length) {
          lines.push(
            `Top: ${s.topExpenses
              .slice(0, 3)
              .map((t) => `${t.description} ${ars(t.amount)}`)
              .join(' · ')}`,
          );
        }
        return text(lines.join('\n'));
      },
    );

    add(
      'crear_gasto_recurrente',
      {
        title: 'Crear pago recurrente / suscripción / cuotas',
        description:
          'Crea un pago recurrente o suscripción mensual (ej: Netflix, alquiler) o un plan de CUOTAS con fin (ej: "12 cuotas de la heladera"). Se registra solo como gasto cada mes. Con cuotas + primer_mes (puede ser un mes pasado, ej arrancaste a pagar en marzo) el sistema deriva cuántas van pagadas, avisa cuándo termina y se desactiva solo en la última.',
        inputSchema: {
          descripcion: z.string().describe('Qué es (ej: "Netflix", "Cuota heladera")'),
          monto: z.number().describe('Monto mensual en ARS (o en dólares si moneda=USD)'),
          ...monedaSchema,
          inversion_3d: z
            .boolean()
            .optional()
            .describe('true si es inversión del negocio 3D (ej: impresora en cuotas): cada cuota cuenta como inversión'),
          dia_del_mes: z
            .number()
            .describe('Día del mes en que se cobra (1-28)'),
          tipo: z
            .enum(['recurring', 'subscription'])
            .optional()
            .describe('subscription para suscripciones, recurring para pagos fijos'),
          categoria: z.string().optional().describe('Nombre de la categoría'),
          cuotas: z
            .number()
            .optional()
            .describe('Cantidad total de cuotas (ej: 12). Sin esto, no tiene fin.'),
          primer_mes: z
            .string()
            .optional()
            .describe(
              'Mes de la primera cuota YYYY-MM. Puede ser pasado (ej: "2026-03" si arrancaste en marzo) o futuro. Los meses ya transcurridos cuentan como cuotas pagadas.',
            ),
          cuotas_pagadas: z
            .number()
            .optional()
            .describe('Override manual de cuotas ya pagadas (si no querés usar primer_mes)'),
          tarjeta: z
            .union([z.boolean(), z.string()])
            .optional()
            .describe(
              'Se paga con tarjeta de CRÉDITO: true = la Visa propia, o el nombre de otra tarjeta (ej "Hermano"). Cada mes va a la deuda del próximo resumen de esa tarjeta en vez de restar de la plata del mes.',
            ),
        },
      },
      async (a) => {
        const categoryId = await findCategoryId(a.categoria);
        const goalId = a.inversion_3d
          ? (await this.goal.getActive(userId))?.id
          : undefined;
        const rec = await this.expenses.createRecurring(userId, {
          description: a.descripcion,
          ...montoDto(a.monto, a.moneda, a.cotizacion),
          goalId,
          dayOfMonth: a.dia_del_mes,
          kind: a.tipo,
          categoryId,
          totalInstallments: a.cuotas,
          installmentsPaid: a.cuotas_pagadas,
          startPeriod: a.primer_mes,
          tarjeta: !!a.tarjeta,
          card: cardOf(a.tarjeta),
        });
        const label =
          rec.kind === 'subscription' ? 'Suscripción' : 'Pago recurrente';
        const tarjetaLabel = rec.tarjeta
          ? ` 💳 se paga con la tarjeta ${rec.card || 'Visa'} (va a la deuda del próximo resumen, no al gasto del mes)`
          : '';
        if (!rec.totalInstallments) {
          return text(
            `${label} creado: "${rec.description}" ${ars(rec.amount)}${usdLabel(rec)}/mes el día ${rec.dayOfMonth}.${tarjetaLabel} id ${rec.id}.`,
          );
        }
        const end = recurringEndPeriod(rec as any);
        return text(
          `${label} en cuotas creado: "${rec.description}" ${ars(rec.amount)}${usdLabel(rec)}/mes el día ${rec.dayOfMonth} — van ${rec.installmentsPaid}/${rec.totalInstallments} pagadas.` +
            (rec.active && end
              ? ` Última cuota: ${end} (ahí se liberan ${ars(rec.amount)}/mes).`
              : ' ✅ Ya está terminado.') +
            tarjetaLabel +
            ` id ${rec.id}.`,
        );
      },
    );

    add(
      'list_recurrentes',
      {
        title: 'Listar recurrentes, suscripciones y cuotas',
        description:
          'Lista los pagos recurrentes: suscripciones, pagos fijos y planes en cuotas, con cuántas cuotas van, cuándo termina cada uno y cuánta plata se libera por mes al terminar.',
        inputSchema: {},
      },
      async () => {
        const list = (await this.expenses.getRecurring(userId)) as any[];
        if (!list.length) return text('No hay pagos recurrentes cargados.');
        const active = list.filter((r) => r.active);
        const lines: string[] = [];
        const monthlyTotal = active.reduce((acc, r) => acc + r.amount, 0);
        lines.push(
          `Pagos recurrentes activos: ${active.length} — ${ars(monthlyTotal)}/mes`,
        );
        for (const r of list) {
          const end = recurringEndPeriod(r);
          const cuotaInfo = r.totalInstallments
            ? ` · cuota ${r.installmentsPaid}/${r.totalInstallments}${end ? ` · termina ${end}` : ' · ✅ terminado'}`
            : '';
          const tarjetaInfo = r.tarjeta ? ` · 💳 ${r.card || 'Visa'}` : '';
          lines.push(
            `• ${r.active ? '' : '(inactivo) '}${r.description}: ${ars(r.amount)}${usdLabel(r)}/mes el día ${r.dayOfMonth}${r.kind === 'subscription' ? ' [sub]' : ''}${cuotaInfo}${tarjetaInfo}${r.goalId ? ' 🖨️' : ''} (id ${r.id})`,
          );
        }
        const liberations = active
          .map((r) => ({ r, end: recurringEndPeriod(r) }))
          .filter((x) => x.end)
          .sort((a, b) => a.end!.localeCompare(b.end!));
        if (liberations.length) {
          lines.push('💸 Plata que se libera:');
          for (const { r, end } of liberations) {
            lines.push(`• ${end}: +${ars(r.amount)}/mes (termina ${r.description})`);
          }
        }
        return text(lines.join('\n'));
      },
    );

    // Resuelve un gasto por id exacto o por descripción (en un mes).
    // Devuelve { gasto } o { error: texto para el usuario }.
    const resolveExpense = async (
      query: string,
      mes: string,
    ): Promise<{ gasto?: any; error?: string }> => {
      // Gastos del mes + consumos de tarjeta sin pagar (de cualquier fecha)
      const [delMes, buffer] = await Promise.all([
        this.expenses.getExpenses(userId, mes) as Promise<any[]>,
        this.expenses.getCardPending(userId) as Promise<any[]>,
      ]);
      const list = [...delMes, ...buffer];
      const byId = list.find((e) => e.id === query);
      if (byId) return { gasto: byId };
      const q = query.toLowerCase();
      const matches = list.filter((e) =>
        e.description.toLowerCase().includes(q),
      );
      if (matches.length === 1) return { gasto: matches[0] };
      if (matches.length === 0) {
        return {
          error: `No encontré un gasto "${query}" en ${mes}. Usá list_gastos para ver los del mes.`,
        };
      }
      return {
        error:
          `Hay ${matches.length} gastos que matchean "${query}" en ${mes}:\n` +
          matches
            .map(
              (e) =>
                `• ${e.date} ${ars(e.amount)} — ${e.description}${e.source === 'tarjeta-pendiente' ? ` 💳 ${e.card || 'Visa'}` : ''} (id ${e.id})`,
            )
            .join('\n') +
          '\nRepetí indicando el id.',
      };
    };

    const incomeTipo = (source: string) =>
      ({
        '3d': '🖨️ 3D',
        sueldo: '💼 sueldo',
        devolucion: '↩️ devolución',
        venta: '🏷️ venta',
        otro: 'otro',
      })[source] || source;

    const incomeLine = (i: any) =>
      `• ${i.date} ${ars(i.amount)} — ${i.description} [${incomeTipo(i.source)}]${i.status === 'pending' ? ' ⏳ por cobrar' : ''} (id ${i.id})`;

    // Ídem para ingresos: por id o descripción; los pendientes matchean siempre.
    const resolveIncome = async (
      query: string,
      mes: string,
    ): Promise<{ ingreso?: any; error?: string }> => {
      const [monthIncomes, pending] = await Promise.all([
        this.expenses.getIncomes(userId, mes) as Promise<any[]>,
        this.expenses.getPendingIncomes(userId) as Promise<any[]>,
      ]);
      const seen = new Set<string>();
      const list = [...monthIncomes, ...pending].filter((i) => {
        if (seen.has(i.id)) return false;
        seen.add(i.id);
        return true;
      });
      const byId = list.find((i) => i.id === query);
      if (byId) return { ingreso: byId };
      const q = query.toLowerCase();
      const matches = list.filter((i) =>
        i.description.toLowerCase().includes(q),
      );
      if (matches.length === 1) return { ingreso: matches[0] };
      if (matches.length === 0) {
        return {
          error: `No encontré un ingreso "${query}" (mes ${mes} ni pendientes). Usá list_ingresos.`,
        };
      }
      return {
        error:
          `Hay ${matches.length} ingresos que matchean "${query}":\n` +
          matches.map(incomeLine).join('\n') +
          '\nRepetí indicando el id.',
      };
    };

    add(
      'editar_gasto',
      {
        title: 'Editar un gasto',
        description:
          'Edita un gasto existente identificado por su descripción (o su id): monto, descripción, fecha o categoría. Usá list_gastos si no sabés cuál es.',
        inputSchema: {
          gasto: z
            .string()
            .describe('Descripción (o parte) del gasto a editar, o su id'),
          mes: z
            .string()
            .optional()
            .describe('Mes YYYY-MM donde buscarlo. Por defecto el actual.'),
          monto: z
            .number()
            .optional()
            .describe('Nuevo monto en ARS (o en dólares si moneda=USD)'),
          ...monedaSchema,
          descripcion: z.string().optional().describe('Nueva descripción'),
          fecha: z.string().optional().describe('Nueva fecha YYYY-MM-DD'),
          categoria: z
            .string()
            .optional()
            .describe('Nueva categoría por nombre ("ninguna" para sacarla)'),
        },
      },
      async (a) => {
        const mes = a.mes || getLocalDateString().slice(0, 7);
        const { gasto, error } = await resolveExpense(a.gasto, mes);
        if (error) return text(error);
        const update: any = {};
        if (a.monto !== undefined || a.cotizacion !== undefined) {
          Object.assign(update, montoDto(a.monto, a.moneda, a.cotizacion));
        }
        if (a.descripcion) update.description = a.descripcion;
        if (a.fecha) update.date = a.fecha;
        if (a.categoria !== undefined) {
          if (['ninguna', 'sin categoria', 'sin categoría', ''].includes(a.categoria.toLowerCase())) {
            update.categoryId = null;
          } else {
            const cats = await this.expenses.getCategories(userId);
            const q = a.categoria.toLowerCase();
            const cat =
              cats.find((c) => c.name.toLowerCase() === q) ||
              cats.find((c) => c.name.toLowerCase().includes(q));
            if (!cat) {
              return text(
                `No existe la categoría "${a.categoria}". Existentes: ${cats.map((c) => c.name).join(', ') || '(ninguna)'}.`,
              );
            }
            update.categoryId = cat.id;
          }
        }
        if (!Object.keys(update).length) {
          return text(
            `No indicaste ningún cambio para "${gasto.description}". Podés cambiar monto (y moneda/cotización), descripción, fecha o categoría.`,
          );
        }
        const upd = await this.expenses.updateExpense(userId, gasto.id, update);
        return text(
          `Gasto actualizado: ${upd.date} ${ars(upd.amount)}${usdLabel(upd)} — ${upd.description}${(upd as any).category ? ` [${(upd as any).category.name}]` : ''}.`,
        );
      },
    );

    add(
      'borrar_gasto',
      {
        title: 'Borrar un gasto',
        description:
          'Borra un gasto identificado por su descripción (o su id). También encuentra consumos de tarjeta todavía sin pagar (buffer del próximo resumen), de cualquier fecha. Si hay varios parecidos, lista los candidatos para que elijas.',
        inputSchema: {
          gasto: z
            .string()
            .describe('Descripción (o parte) del gasto a borrar, o su id'),
          mes: z
            .string()
            .optional()
            .describe('Mes YYYY-MM donde buscarlo. Por defecto el actual.'),
        },
      },
      async (a) => {
        const mes = a.mes || getLocalDateString().slice(0, 7);
        const { gasto, error } = await resolveExpense(a.gasto, mes);
        if (error) return text(error);
        await this.expenses.deleteExpense(userId, gasto.id);
        return text(
          `Gasto borrado: ${gasto.date} ${ars(gasto.amount)} — ${gasto.description}.`,
        );
      },
    );

    add(
      'registrar_ingreso',
      {
        title: 'Registrar un ingreso',
        description:
          'Registra un ingreso de plata: sueldo, una devolución que te hicieron, una venta (ej: la cafetera) u otro. Si todavía no lo cobraste, marcalo pendiente=true y queda "por cobrar" (no suma al balance hasta que uses cobrar_ingreso). Para ventas del negocio 3D usá registrar_ingreso_3d.',
        inputSchema: {
          monto: z.number().describe('Monto en ARS'),
          descripcion: z
            .string()
            .describe('Qué es (ej: "Sueldo julio", "Venta cafetera", "Devolución Mercado Pago")'),
          tipo: z
            .enum(['sueldo', 'devolucion', 'venta', 'otro'])
            .optional()
            .describe('Tipo de ingreso. Por defecto "otro". "devolucion" descuenta de los gastos del mes.'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
          pendiente: z
            .boolean()
            .optional()
            .describe('true si todavía no lo cobraste (queda "por cobrar")'),
          notas: z.string().optional().describe('Notas opcionales'),
        },
      },
      async (a) => {
        const inc = await this.expenses.createIncome(userId, {
          date: a.fecha || getLocalDateString(),
          description: a.descripcion,
          amount: a.monto,
          source: a.tipo || 'otro',
          status: a.pendiente ? 'pending' : 'received',
          notes: a.notas,
        });
        return text(
          a.pendiente
            ? `Ingreso pendiente registrado: ${ars(inc.amount)} — ${inc.description} [${incomeTipo(inc.source)}]. Cuando lo cobres, usá cobrar_ingreso. id ${inc.id}.`
            : `Ingreso registrado (${inc.date}): ${ars(inc.amount)} — ${inc.description} [${incomeTipo(inc.source)}]. id ${inc.id}.`,
        );
      },
    );

    add(
      'cobrar_ingreso',
      {
        title: 'Marcar un ingreso pendiente como cobrado',
        description:
          'Marca como cobrado un ingreso que estaba "por cobrar" (venta, devolución, pago pendiente). Pasa a sumar en el balance del mes en que lo cobraste.',
        inputSchema: {
          ingreso: z
            .string()
            .describe('Descripción (o parte) del ingreso pendiente, o su id'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha del cobro YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const pending = (await this.expenses.getPendingIncomes(
          userId,
        )) as any[];
        const q = a.ingreso.toLowerCase();
        const matches = pending.filter(
          (i) =>
            i.id === a.ingreso || i.description.toLowerCase().includes(q),
        );
        if (!matches.length) {
          return text(
            pending.length
              ? `No encontré un pendiente "${a.ingreso}". Por cobrar:\n${pending.map(incomeLine).join('\n')}`
              : 'No hay ingresos pendientes de cobro. 🎉',
          );
        }
        if (matches.length > 1) {
          return text(
            `Hay ${matches.length} pendientes que matchean:\n${matches.map(incomeLine).join('\n')}\nRepetí indicando el id.`,
          );
        }
        const upd = await this.expenses.markIncomeReceived(
          userId,
          matches[0].id,
          a.fecha,
        );
        return text(
          `Cobrado ✅ (${upd.date}): ${ars(upd.amount)} — ${upd.description}. Ya suma al balance del mes.`,
        );
      },
    );

    add(
      'list_ingresos',
      {
        title: 'Listar ingresos del mes',
        description:
          'Lista los ingresos de un mes (sueldo, ventas, devoluciones, 3D) + todo lo pendiente de cobro, con total.',
        inputSchema: {
          mes: z
            .string()
            .optional()
            .describe('Mes YYYY-MM. Por defecto el actual.'),
        },
      },
      async (a) => {
        const mes = a.mes || getLocalDateString().slice(0, 7);
        const [incomes, pending] = await Promise.all([
          this.expenses.getIncomes(userId, mes) as Promise<any[]>,
          this.expenses.getPendingIncomes(userId) as Promise<any[]>,
        ]);
        const received = incomes.filter((i) => i.status !== 'pending');
        const lines: string[] = [];
        if (received.length) {
          const total = received.reduce((acc, i) => acc + i.amount, 0);
          lines.push(
            `Ingresos de ${mes} (${received.length}, total ${ars(total)}):`,
            ...received.map(incomeLine),
          );
        } else {
          lines.push(`Sin ingresos cobrados en ${mes}.`);
        }
        if (pending.length) {
          const total = pending.reduce((acc, i) => acc + i.amount, 0);
          lines.push(
            `⏳ Por cobrar (${ars(total)}):`,
            ...pending.map(incomeLine),
          );
        }
        return text(lines.join('\n'));
      },
    );

    add(
      'editar_ingreso',
      {
        title: 'Editar un ingreso',
        description:
          'Edita un ingreso existente identificado por su descripción (o su id): monto, descripción, fecha, tipo o notas.',
        inputSchema: {
          ingreso: z
            .string()
            .describe('Descripción (o parte) del ingreso a editar, o su id'),
          mes: z
            .string()
            .optional()
            .describe('Mes YYYY-MM donde buscarlo. Por defecto el actual.'),
          monto: z.number().optional().describe('Nuevo monto en ARS'),
          descripcion: z.string().optional().describe('Nueva descripción'),
          fecha: z.string().optional().describe('Nueva fecha YYYY-MM-DD'),
          tipo: z
            .enum(['3d', 'sueldo', 'devolucion', 'venta', 'otro'])
            .optional()
            .describe('Nuevo tipo'),
          costo: z
            .number()
            .optional()
            .describe('Nueva porción de costo (solo ingresos 3D)'),
          notas: z.string().optional().describe('Nuevas notas'),
        },
      },
      async (a) => {
        const mes = a.mes || getLocalDateString().slice(0, 7);
        const { ingreso, error } = await resolveIncome(a.ingreso, mes);
        if (error) return text(error);
        const update: any = {};
        if (a.monto !== undefined) update.amount = a.monto;
        if (a.descripcion) update.description = a.descripcion;
        if (a.fecha) update.date = a.fecha;
        if (a.tipo) update.source = a.tipo;
        if (a.costo !== undefined) update.cost = a.costo;
        if (a.notas !== undefined) update.notes = a.notas;
        if (!Object.keys(update).length) {
          return text(
            `No indicaste ningún cambio para "${ingreso.description}".`,
          );
        }
        const upd = await this.expenses.updateIncome(
          userId,
          ingreso.id,
          update,
        );
        return text(
          `Ingreso actualizado: ${upd.date} ${ars(upd.amount)} — ${upd.description} [${incomeTipo(upd.source)}]${upd.status === 'pending' ? ' ⏳ por cobrar' : ''}.`,
        );
      },
    );

    add(
      'borrar_ingreso',
      {
        title: 'Borrar un ingreso',
        description:
          'Borra un ingreso identificado por su descripción (o su id). Si hay varios parecidos, lista los candidatos.',
        inputSchema: {
          ingreso: z
            .string()
            .describe('Descripción (o parte) del ingreso a borrar, o su id'),
          mes: z
            .string()
            .optional()
            .describe('Mes YYYY-MM donde buscarlo. Por defecto el actual.'),
        },
      },
      async (a) => {
        const mes = a.mes || getLocalDateString().slice(0, 7);
        const { ingreso, error } = await resolveIncome(a.ingreso, mes);
        if (error) return text(error);
        await this.expenses.deleteIncome(userId, ingreso.id);
        return text(
          `Ingreso borrado: ${ingreso.date} ${ars(ingreso.amount)} — ${ingreso.description}.`,
        );
      },
    );

    add(
      'sync_mercadopago',
      {
        title: 'Importar gastos desde Mercado Pago',
        description:
          'Importa los gastos desde el reporte de Mercado Pago para un rango de días (por defecto hoy). Dedup automático: nunca duplica lo ya importado ni lo cargado a mano, y saltea retiros a cuenta propia. Con simular=true muestra qué importaría sin escribir nada. El cron lo corre solo todos los días a las 07:20.',
        inputSchema: {
          desde: z
            .string()
            .optional()
            .describe('Día inicial YYYY-MM-DD (ART). Por defecto hoy.'),
          hasta: z
            .string()
            .optional()
            .describe('Día final YYYY-MM-DD exclusivo. Por defecto hoy.'),
          simular: z
            .boolean()
            .optional()
            .describe('true = dry-run: muestra qué importaría sin escribir'),
        },
      },
      async (a) => {
        if (!this.mercadoPago.isEnabled()) {
          return text(
            'El sync de Mercado Pago está deshabilitado: falta MP_ACCESS_TOKEN en el .env del server.',
          );
        }
        const s = await this.mercadoPago.sync({
          from: a.desde,
          to: a.hasta,
          dryRun: a.simular,
        });
        const lines: string[] = [
          `${s.dryRun ? '🔍 Simulación' : '✅ Sync'} MP ${s.from} → ${s.to}: ${s.imported} gasto(s) ${s.dryRun ? 'a importar' : 'importados'}, ${s.skipped} salteados.`,
        ];
        for (const d of s.detalles.slice(0, 20)) {
          lines.push(
            `• ${d.accion === 'importado' ? '+' : '–'} ${d.date} ${ars(d.amount)} ${d.description}${d.motivo ? ` (${d.motivo})` : ''}`,
          );
        }
        if (s.ingresosDetectados.length) {
          lines.push(
            `Ingresos detectados (no se autocargan): ${s.ingresosDetectados
              .map((i) => `${i.date} ${ars(i.amount)} ${i.description}`)
              .join(' · ')}`,
          );
        }
        return text(lines.join('\n'));
      },
    );

    add(
      'categorizar_gastos',
      {
        title: 'Categorizar gastos automáticamente',
        description:
          'Pasa los gastos SIN categoría por el categorizador (reglas por comercio → historial de tus correcciones → IA con umbral de confianza). Con simular=true muestra qué categorizaría sin escribir. Los que quedan sin categoría son los ambiguos (ej: transferencias a personas) — esos se arreglan con editar_gasto y el sistema aprende para la próxima.',
        inputSchema: {
          mes: z
            .string()
            .optional()
            .describe('Mes YYYY-MM. Sin mes procesa TODOS los sin categoría.'),
          simular: z
            .boolean()
            .optional()
            .describe('true = solo mostrar, no escribir'),
        },
      },
      async (a) => {
        const r = await this.categorizer.backfill(userId, {
          month: a.mes,
          dryRun: a.simular,
        });
        if (!r.procesados) {
          return text('No hay gastos sin categoría. 🎉');
        }
        const lines = [
          `${a.simular ? '🔍 Simulación' : '✅ Categorización'}: ${r.categorizados}/${r.procesados} gastos categorizados.`,
        ];
        for (const d of r.detalles) {
          lines.push(
            `${d.categoria ? '•' : '∅'} ${d.date} ${ars(d.amount)} ${d.description} → ${d.categoria ? `${d.categoria} (${d.fuente})` : 'sin categoría (decidilo vos)'}`,
          );
        }
        return text(lines.join('\n'));
      },
    );

    // Resuelve un recurrente (activo o no) por id o descripción parcial.
    const resolveRecurring = async (
      query: string,
    ): Promise<{ rec?: any; error?: string }> => {
      const list = (await this.expenses.getRecurring(userId)) as any[];
      const byId = list.find((r) => r.id === query);
      if (byId) return { rec: byId };
      const q = query.toLowerCase();
      const matches = list.filter((r) => r.description.toLowerCase().includes(q));
      if (matches.length === 1) return { rec: matches[0] };
      if (!matches.length) {
        return { error: `No encontré un recurrente "${query}". Usá list_recurrentes.` };
      }
      return {
        error:
          `Hay ${matches.length} recurrentes que matchean "${query}":\n` +
          matches
            .map((r) => `• ${r.active ? '' : '(inactivo) '}${r.description} ${ars(r.amount)} (id ${r.id})`)
            .join('\n') +
          '\nRepetí indicando el id.',
      };
    };

    add(
      'editar_recurrente',
      {
        title: 'Editar / pausar / terminar un recurrente o plan en cuotas',
        description:
          'Corrige un pago recurrente, suscripción o plan en cuotas (por descripción o id): monto (ARS o USD), día, cuotas totales/pagadas, primer mes, tarjeta, categoría, inversión 3D. activo=false lo pausa; terminado=true lo da por pagado (ej: cuotas pagadas por adelantado) y no se cobra más. Con primer_mes la cuota de cada mes sale del calendario: si cuotas_pagadas ya cubre la de este mes, no se vuelve a cobrar.',
        inputSchema: {
          recurrente: z.string().describe('Descripción (o parte) o id del recurrente'),
          descripcion: z.string().optional().describe('Nueva descripción'),
          monto: z.number().optional().describe('Nuevo monto mensual (ARS, o USD si moneda=USD)'),
          ...monedaSchema,
          dia_del_mes: z.number().optional().describe('Nuevo día de cobro (1-28)'),
          cuotas: z.number().optional().describe('Cantidad total de cuotas (0 = sin fin)'),
          cuotas_pagadas: z.number().optional().describe('Cuotas ya pagadas'),
          primer_mes: z.string().optional().describe('Mes de la 1ª cuota YYYY-MM'),
          activo: z.boolean().optional().describe('false = pausarlo, true = reactivarlo'),
          terminado: z
            .boolean()
            .optional()
            .describe('true = ya está pago entero / terminado: marca todas las cuotas pagas y lo apaga'),
          tarjeta: z
            .union([z.boolean(), z.string()])
            .optional()
            .describe('true = Visa propia, nombre = otra tarjeta (ej "Leandro"), false = no va con tarjeta'),
          categoria: z.string().optional().describe('Categoría por nombre'),
          inversion_3d: z.boolean().optional().describe('true/false: cuenta como inversión del negocio 3D'),
        },
      },
      async (a) => {
        const { rec, error } = await resolveRecurring(a.recurrente);
        if (error) return text(error);
        const dto: any = {};
        if (a.descripcion) dto.description = a.descripcion;
        if (a.monto !== undefined || a.cotizacion !== undefined) {
          Object.assign(dto, montoDto(a.monto, a.moneda, a.cotizacion));
        }
        if (a.dia_del_mes !== undefined) dto.dayOfMonth = a.dia_del_mes;
        if (a.cuotas !== undefined) dto.totalInstallments = a.cuotas > 0 ? a.cuotas : null;
        if (a.cuotas_pagadas !== undefined) dto.installmentsPaid = a.cuotas_pagadas;
        if (a.primer_mes !== undefined) dto.startPeriod = a.primer_mes || null;
        if (a.activo !== undefined) dto.active = a.activo;
        if (a.terminado) dto.finished = true;
        if (a.tarjeta !== undefined) {
          dto.tarjeta = a.tarjeta !== false;
          dto.card = a.tarjeta === false ? null : cardOf(a.tarjeta);
        }
        if (a.categoria !== undefined) {
          const categoryId = await findCategoryId(a.categoria);
          if (!categoryId) return text(`No existe la categoría "${a.categoria}".`);
          dto.categoryId = categoryId;
        }
        if (a.inversion_3d !== undefined) {
          dto.goalId = a.inversion_3d ? (await this.goal.getActive(userId))?.id ?? null : null;
        }
        if (!Object.keys(dto).length) {
          return text(`No indicaste ningún cambio para "${rec.description}".`);
        }
        const upd: any = await this.expenses.updateRecurring(userId, rec.id, dto);
        const end = recurringEndPeriod(upd);
        return text(
          `Recurrente actualizado: ${upd.active ? '' : '(inactivo) '}"${upd.description}" ${ars(upd.amount)}${usdLabel(upd)}/mes el día ${upd.dayOfMonth}` +
            (upd.totalInstallments
              ? ` · cuota ${upd.installmentsPaid}/${upd.totalInstallments}${end ? ` · termina ${end}` : ' · ✅ terminado'}`
              : '') +
            (upd.tarjeta ? ` · 💳 ${upd.card || 'Visa'}` : '') +
            (upd.goalId ? ' · 🖨️ inversión 3D' : '') +
            `. id ${upd.id}.`,
        );
      },
    );

    add(
      'borrar_recurrente',
      {
        title: 'Borrar un recurrente',
        description:
          'Borra un pago recurrente / plan en cuotas (por descripción o id). Los gastos que ya generó quedan. Si solo terminó o lo pagaste, preferí editar_recurrente con terminado=true (queda el historial).',
        inputSchema: {
          recurrente: z.string().describe('Descripción (o parte) o id del recurrente'),
        },
      },
      async (a) => {
        const { rec, error } = await resolveRecurring(a.recurrente);
        if (error) return text(error);
        await this.expenses.deleteRecurring(userId, rec.id);
        return text(`Recurrente borrado: "${rec.description}" ${ars(rec.amount)}/mes.`);
      },
    );

    add(
      'pagar_resumen_tarjeta',
      {
        title: 'Cargar / pagar el resumen de una tarjeta',
        description:
          'Carga el resumen real de una tarjeta de crédito como gasto del mes en que se paga (fecha puede ser futura = queda agendado en la proyección) y salda el buffer de esa tarjeta: los consumos anotados hasta el cierre pasan a ser el detalle de ese resumen (no cuentan doble). Parte en pesos y parte en USD con su cotización. Para la tarjeta de otra persona (ej la adicional del hermano) es lo que le transferís. Devuelve cuánto del resumen no estaba anotado.',
        inputSchema: {
          tarjeta: z
            .union([z.boolean(), z.string()])
            .describe('true = la Visa propia, o el nombre de la otra tarjeta (ej "Leandro")'),
          monto: z.number().optional().describe('Parte en PESOS del resumen'),
          monto_usd: z.number().optional().describe('Parte en DÓLARES del resumen'),
          cotizacion: z.number().optional().describe('Pesos por dólar con que pagás la parte USD'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha de pago YYYY-MM-DD (puede ser futura). Default: el próximo vencimiento de la tarjeta (configurar_tarjeta).'),
          cierre: z
            .string()
            .optional()
            .describe('Fecha de cierre YYYY-MM-DD: salda los consumos del buffer hasta ese día. Default: el cierre del ciclo que vence en el mes de pago. Lo posterior queda para el próximo resumen.'),
          descripcion: z.string().optional().describe('Descripción (default "Resumen tarjeta <nombre>")'),
        },
      },
      async (a) => {
        const r = await this.expenses.payCardStatement(userId, {
          card: cardOf(a.tarjeta),
          amount: a.monto,
          amountUsd: a.monto_usd,
          exchangeRate: a.cotizacion,
          date: a.fecha,
          closingDate: a.cierre,
          description: a.descripcion,
        });
        const lines = [
          `💳 Resumen ${r.label} cargado para el ${r.date} (cierre ${r.closing}): ${ars(r.total)}`,
          ...r.expenses.map((e: any) => `  • ${ars(e.amount)}${usdLabel(e)} — ${e.description} (id ${e.id})`),
        ];
        if (r.settled.length) {
          lines.push(`Saldados del buffer (${r.settled.length}, ${ars(r.settledTotal)}):`);
          for (const e of r.settled) lines.push(`  • ${e.date} ${ars(e.amount)} — ${e.description}`);
        }
        lines.push(
          r.untracked > 0
            ? `No estaba anotado: ${ars(r.untracked)}.`
            : r.untracked < 0
              ? `⚠️ El buffer saldado (${ars(r.settledTotal)}) supera el resumen por ${ars(-r.untracked)}: revisá el cierre o si algún consumo va a otra tarjeta.`
              : 'El buffer cerraba justo con el resumen ✅',
        );
        if (r.remaining.length) {
          lines.push(
            `Quedan para el próximo resumen: ${r.remaining.length} consumos (${ars(r.remaining.reduce((s: number, e: any) => s + e.amount, 0))}).`,
          );
        }
        return text(lines.join('\n'));
      },
    );

    add(
      'configurar_tarjeta',
      {
        title: 'Configurar una tarjeta / cuenta a pagar',
        description:
          'Crea o corrige una tarjeta (la propia o la adicional de otra persona, ej "Leandro") con su ciclo: día de cierre y día de vencimiento. Con eso cada consumo, cuota o fijo con esa tarjeta cae en su ciclo, proyeccion_mes descuenta el resumen en el mes en que vence (también el mes en curso) y pagar_resumen_tarjeta saca fecha y cierre solos. estimado_variable = gasto variable por ciclo (ej combustible) que se proyecta si los consumos anotados no llegan.',
        inputSchema: {
          nombre: z
            .string()
            .describe('Nombre de la tarjeta. Para otra persona, el mismo que usás en tarjeta="..." (ej "Leandro"). Para la propia, el que quieras mostrar (ej "Visa 4112")'),
          propia: z.boolean().optional().describe('true = tu tarjeta (los consumos con tarjeta=true)'),
          cierre: z.number().describe('Día de cierre del ciclo (1-31)'),
          vencimiento: z.number().describe('Día de vencimiento / pago (1-31)'),
          etiqueta: z.string().optional().describe('Nombre largo para mostrar (ej "Hermano (Leandro) – adicional Visa Santander 7809")'),
          tipo: z.enum(['propia', 'adicional', 'acreedor']).optional(),
          paga_a: z.string().optional().describe('A quién se le paga (banco o persona)'),
          estimado_variable: z.number().optional().describe('Gasto variable estimado por ciclo en ARS (0 = sacarlo)'),
        },
      },
      async (a) => {
        const c: any = await this.expenses.upsertCard(userId, {
          name: a.nombre,
          isOwn: a.propia,
          label: a.etiqueta,
          kind: a.tipo,
          payee: a.paga_a,
          closingDay: a.cierre,
          dueDay: a.vencimiento,
          variableEstimate: a.estimado_variable,
        });
        return text(
          `💳 ${c.label || c.name}${c.isOwn ? ' (propia)' : ''}: cierra el ${c.closingDay}, vence el ${c.dueDay}` +
            (c.payee ? ` · se le paga a ${c.payee}` : '') +
            (c.variableEstimate ? ` · variable estimado ${ars(c.variableEstimate)}/ciclo` : '') +
            `. Usá ver_tarjeta para ver el ciclo.`,
        );
      },
    );

    add(
      'ver_tarjeta',
      {
        title: 'Ver una tarjeta / lo que le debo a alguien',
        description:
          'Todo lo de una tarjeta o persona (ej "Leandro", la adicional del hermano): resumen a pagar y ciclo abierto (total ARS + USD, ítems con tipo consumo / cuota X/N / fijo), ítems fijos y en cuotas (cuántas faltan, cuándo terminan, cuánto lleva pagado cada uno), consumos de ciclos ya vencidos sin saldar y resúmenes pagados. Sin tarjeta, lista todas.',
        inputSchema: {
          tarjeta: z
            .union([z.boolean(), z.string()])
            .optional()
            .describe('true = la propia, o el nombre (ej "Leandro"). Vacío = resumen de todas'),
        },
      },
      async (a) => {
        if (a.tarjeta === undefined) {
          const cards = await this.expenses.listCards(userId);
          if (!cards.length) return text('No hay tarjetas con consumos ni recurrentes.');
          return text(
            [
              '💳 Tarjetas:',
              ...cards.map(
                (c) =>
                  `• ${c.label}${c.closingDay ? ` (cierra ${c.closingDay}, vence ${c.dueDay})` : ' (sin ciclo configurado)'}: anotado sin pagar ${ars(c.pendiente)} · fijos/cuotas ${ars(c.mensual)}/mes`,
              ),
            ].join('\n'),
          );
        }
        const d = await this.expenses.getCardDetail(userId, cardOf(a.tarjeta));
        const tipoLabel = { consumo: '', cuota: '', fijo: ' [fijo]', estimado: ' [estimado]' };
        const cycleLines = (titulo: string, c: any) => {
          const out = [
            `${titulo} (${c.cycle.start} → cierre ${c.cycle.closing}, vence ${c.cycle.due}): ${ars(c.total)}${c.totalUsd ? ` (incluye USD ${c.totalUsd})` : ''}`,
          ];
          for (const i of c.items) {
            out.push(
              `  • ${i.date} ${ars(i.amount)}${usdLabel(i)} — ${i.description}${(tipoLabel as any)[i.tipo]}${i.pending ? ' (por venir)' : ''}`,
            );
          }
          return out;
        };
        const lines = [
          `💳 ${d.label}` +
            (d.config
              ? ` — cierra el ${d.config.closingDay}, vence el ${d.config.dueDay}${d.config.payee ? `, se le paga a ${d.config.payee}` : ''}`
              : ' — sin ciclo configurado (configurar_tarjeta)'),
          ...cycleLines(
            d.aPagar.yaCargado ? 'Resumen a pagar (pago YA cargado)' : 'Resumen a pagar',
            d.aPagar,
          ),
          ...cycleLines('Ciclo abierto', d.cicloAbierto),
          `Fijos y cuotas activos: ${ars(d.mensualActivo)}/mes`,
        ];
        for (const i of d.items) {
          lines.push(
            `• ${i.active ? '' : '(inactivo) '}${i.description}: ${ars(i.amount)}${usdLabel(i)}/mes el día ${i.dayOfMonth}` +
              (i.totalInstallments
                ? ` · cuota ${i.installmentsPaid}/${i.totalInstallments} · faltan ${i.cuotasRestantes}${i.endPeriod ? ` · termina ${i.endPeriod}` : ' · ✅ terminado'}`
                : ' · sin fin') +
              ` · pagado ${ars(i.pagado)} (id ${i.id})`,
          );
        }
        if (d.vencidosSinSaldar.length) {
          lines.push(
            `⚠️ Consumos de ciclos ya vencidos sin saldar (${ars(d.vencidosSinSaldar.reduce((s: number, e: any) => s + e.amount, 0))}) — se saldan al cargar el resumen con pagar_resumen_tarjeta, o borralos con borrar_gasto si no existen:`,
          );
          for (const e of d.vencidosSinSaldar) lines.push(`  • ${e.date} ${ars(e.amount)} — ${e.description} (id ${e.id})`);
        }
        if (d.resumenesPagados.length) {
          lines.push('Resúmenes pagados / agendados:');
          for (const e of d.resumenesPagados.slice(0, 6)) {
            lines.push(`  • ${e.date} ${ars(e.amount)}${usdLabel(e)} — ${e.description}`);
          }
        }
        return text(lines.join('\n'));
      },
    );

    add(
      'proyeccion_mes',
      {
        title: 'Proyección del resto del mes',
        description:
          'Cuánta plata disponés REALMENTE para lo que queda del mes: saldo de hoy menos los gastos ya agendados a futuro (ej: sesión de psicóloga de la semana que viene) y las cuotas/recurrentes que faltan pagar, más los ingresos esperados (ej: aguinaldo pendiente). También resta el resumen de cada tarjeta que vence en el mes (su ciclo de consumos + cuotas + fijos; configurar_tarjeta define cierre y vencimiento) salvo que ya esté cargado con pagar_resumen_tarjeta. Para agendar un gasto futuro usá registrar_gasto con fecha futura; para un ingreso esperado, registrar_ingreso con pendiente=true.',
        inputSchema: {
          mes: z
            .string()
            .optional()
            .describe('Mes YYYY-MM. Por defecto el actual.'),
        },
      },
      async (a) => {
        const mes = a.mes || getLocalDateString().slice(0, 7);
        const pr = await this.expenses.getMonthProjection(userId, mes);
        const lines: string[] = [
          `📊 Proyección de ${mes} (al ${pr.today}):`,
          `Saldo del mes hoy: ${pr.saldoHoy >= 0 ? '+' : ''}${ars(pr.saldoHoy)} (ingresos ${ars(pr.ingresosCobrados)} − gastos ${ars(pr.gastosEjecutados)})`,
        ];
        if (pr.gastosFuturos.length) {
          lines.push(`Gastos agendados (${ars(pr.gastosFuturosTotal)}):`);
          for (const g of pr.gastosFuturos)
            lines.push(`  • ${g.date} ${ars(g.amount)} — ${g.description}`);
        }
        if (pr.recurrentesPorVenir.length) {
          lines.push(`Cuotas/recurrentes por pagar (${ars(pr.recurrentesPorVenirTotal)}):`);
          for (const r of pr.recurrentesPorVenir)
            lines.push(`  • día ${r.dayOfMonth} ${ars(r.amount)} — ${r.description}${r.cuota ? ` (cuota ${r.cuota})` : ''}`);
        }
        if (pr.ingresosEsperados.length) {
          lines.push(`Ingresos esperados (+${ars(pr.ingresosEsperadosTotal)}):`);
          for (const i of pr.ingresosEsperados)
            lines.push(`  • ${i.date} ${ars(i.amount)} — ${i.description}`);
        }
        if (pr.resumenesEstimados.length) {
          lines.push(
            `Resúmenes de tarjeta que vencen este mes (${ars(pr.resumenesEstimadosTotal)}) — estimados con su ciclo; se reemplazan al cargar el real con pagar_resumen_tarjeta:`,
          );
          for (const t of pr.resumenesEstimados) {
            lines.push(`  ${t.label} (vence ${t.due}): ${ars(t.total)}`);
            for (const c of t.items)
              lines.push(`    • ${c.date} ${ars(c.amount)} — ${c.description}`);
          }
        }
        lines.push(
          `💰 Disponible real para el resto del mes: ${pr.disponibleProyectado >= 0 ? '+' : ''}${ars(pr.disponibleProyectado)}`,
        );
        if (pr.tarjetaPendienteTotal > 0) {
          lines.push(
            `💳 Anotado en tarjetas sin pagar (${ars(pr.tarjetaPendienteTotal)}) — cuenta en el disponible del mes en que vence cada ciclo:`,
          );
          for (const t of pr.tarjetaPendientePorTarjeta) {
            lines.push(`  ${t.label}: ${ars(t.total)}`);
            for (const c of t.items)
              lines.push(`    • ${c.date} ${ars(c.amount)} — ${c.description}`);
          }
        }
        return text(lines.join('\n'));
      },
    );

    add(
      'balance_mes',
      {
        title: 'Balance del mes (ingresos vs gastos)',
        description:
          'Balance financiero del mes: ingresos cobrados (sueldo, ventas, 3D), gastos, devoluciones que descuentan, resultado neto y lo pendiente de cobro.',
        inputSchema: {
          mes: z
            .string()
            .optional()
            .describe('Mes YYYY-MM. Por defecto el actual.'),
        },
      },
      async (a) => {
        const mes = a.mes || getLocalDateString().slice(0, 7);
        const b = await this.expenses.getMonthlyBalance(userId, mes);
        const lines: string[] = [`💰 Balance de ${mes}:`];
        lines.push(
          `Ingresos: ${ars(b.incomesTotal)}` +
            (b.bySource.length
              ? ` (${b.bySource.map((s) => `${incomeTipo(s.source)} ${ars(s.amount)}`).join(' · ')})`
              : ''),
        );
        lines.push(
          `Gastos: ${ars(b.expensesTotal)}` +
            (b.refundsTotal > 0
              ? ` − devoluciones ${ars(b.refundsTotal)} = neto ${ars(b.netExpenses)}`
              : ''),
        );
        lines.push(
          `Resultado: ${b.balance >= 0 ? '+' : ''}${ars(b.balance)} ${b.balance >= 0 ? '✅' : '⚠️ mes en rojo'}`,
        );
        if (b.pending.length) {
          lines.push(
            `⏳ Por cobrar (${ars(b.pendingTotal)}):`,
            ...b.pending.map(
              (i) => `• ${ars(i.amount)} — ${i.description} (desde ${i.date})`,
            ),
          );
        }
        return text(lines.join('\n'));
      },
    );
  }

  // ────────────────────────────────────────────────────────────
  //  Tools de actividad física / entrenamiento (CRUD)
  // ────────────────────────────────────────────────────────────
  private registerPhysicalActivityTools(
    _server: McpServer,
    userId: string,
    add: (n: string, c: ToolConfig, h: (a: any) => Promise<any>) => void,
  ) {
    const resumen = (x: any) =>
      [
        x.exerciseMinutes ? `${x.exerciseMinutes} min` : null,
        x.activeEnergyKcal ? `${x.activeEnergyKcal} kcal` : null,
        x.steps ? `${x.steps} pasos` : null,
        x.distanceKm ? `${x.distanceKm} km` : null,
      ]
        .filter(Boolean)
        .join(' · ');

    add(
      'registrar_actividad_fisica',
      {
        title: 'Registrar actividad física / entrenamiento',
        description:
          'Registra un entrenamiento o actividad física del día (gym, handball, running, etc.) con minutos y calorías. Otorga +60 XP, igual que desde la app.',
        inputSchema: {
          minutos: z
            .number()
            .optional()
            .describe('Minutos de ejercicio (exerciseMinutes)'),
          calorias: z
            .number()
            .optional()
            .describe('Calorías quemadas (activeEnergyKcal)'),
          pasos: z.number().optional().describe('Cantidad de pasos'),
          distancia_km: z
            .number()
            .optional()
            .describe('Distancia recorrida en km'),
          horas_de_pie: z
            .number()
            .optional()
            .describe('Horas de pie (standHours)'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const activity = await this.physicalActivities.create(
          {
            date: fecha,
            exerciseMinutes: a.minutos,
            activeEnergyKcal: a.calorias,
            steps: a.pasos,
            distanceKm: a.distancia_km,
            standHours: a.horas_de_pie,
            source: 'manual',
          },
          userId,
        );
        // Paridad con el endpoint REST: la actividad física otorga +60 XP.
        await this.xp.addXp(
          userId,
          {
            action: XpAction.PHYSICAL_ACTIVITY,
            xpAmount: 60,
            description: 'Actividad física registrada',
            metadata: { activityType: 'manual', calories: a.calorias },
          },
          fecha,
        );
        const det = resumen(activity);
        return text(
          `Actividad física registrada (${fecha})${det ? `: ${det}` : ''}. +60 XP 💪`,
        );
      },
    );

    add(
      'list_actividad_fisica',
      {
        title: 'Listar actividad física',
        description:
          'Devuelve los entrenamientos / actividad física registrados (todos o filtrados por fecha).',
        inputSchema: {
          fecha: z
            .string()
            .optional()
            .describe('Filtrar por fecha YYYY-MM-DD'),
        },
      },
      async (a) => {
        const all = (await this.physicalActivities.getAll(userId)) as any[];
        const filtered = a.fecha
          ? all.filter((x) => x.date === a.fecha)
          : all;
        const recent = filtered.slice(-15);
        if (!recent.length) {
          return text(
            a.fecha
              ? `Sin actividad física para ${a.fecha}.`
              : 'No hay actividad física registrada.',
          );
        }
        const lines = recent.map(
          (x) => `• [${x.date}] ${resumen(x) || 'sin datos'}`,
        );
        return text(
          `Actividad física${a.fecha ? ` (${a.fecha})` : ' (últimas)'}:\n${lines.join('\n')}`,
        );
      },
    );

    add(
      'editar_actividad_fisica',
      {
        title: 'Editar actividad física',
        description:
          'Edita la actividad física de una fecha (por defecto hoy). Solo se actualizan los campos que pases.',
        inputSchema: {
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD de la actividad a editar. Por defecto hoy.'),
          minutos: z.number().optional(),
          calorias: z.number().optional(),
          pasos: z.number().optional(),
          distancia_km: z.number().optional(),
          horas_de_pie: z.number().optional(),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const all = (await this.physicalActivities.getAll(userId)) as any[];
        const target = all.filter((x) => x.date === fecha).slice(-1)[0];
        if (!target) {
          return text(`No encontré actividad física para ${fecha}.`);
        }
        const patch: Record<string, number> = {};
        if (a.minutos !== undefined) patch.exerciseMinutes = a.minutos;
        if (a.calorias !== undefined) patch.activeEnergyKcal = a.calorias;
        if (a.pasos !== undefined) patch.steps = a.pasos;
        if (a.distancia_km !== undefined) patch.distanceKm = a.distancia_km;
        if (a.horas_de_pie !== undefined) patch.standHours = a.horas_de_pie;
        if (!Object.keys(patch).length) {
          return text('No pasaste ningún campo para editar.');
        }
        const upd = await this.physicalActivities.update(
          target.id,
          patch as any,
          userId,
        );
        if (!upd) return text('No se pudo actualizar la actividad física.');
        return text(
          `Actividad física de ${fecha} actualizada: ${resumen(upd) || 'sin datos'}.`,
        );
      },
    );

    add(
      'borrar_actividad_fisica',
      {
        title: 'Borrar actividad física',
        description:
          'Borra la actividad física de una fecha (por defecto hoy).',
        inputSchema: {
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
        },
      },
      async (a) => {
        const fecha = a.fecha || getLocalDateString();
        const all = (await this.physicalActivities.getAll(userId)) as any[];
        const target = all.filter((x) => x.date === fecha).slice(-1)[0];
        if (!target) {
          return text(`No encontré actividad física para ${fecha}.`);
        }
        const ok = await this.physicalActivities.delete(target.id, userId);
        return text(
          ok
            ? `Actividad física de ${fecha} borrada.`
            : 'No se pudo borrar la actividad física.',
        );
      },
    );
  }

  private weekdayIndex(fecha: string): number {
    // Mediodia para evitar corrimientos por zona horaria.
    const jsDay = new Date(`${fecha}T12:00:00`).getDay(); // 0=Dom..6=Sab
    return (jsDay + 6) % 7; // 0=Lun..6=Dom
  }

  /** Sueño: registrar la noche y consultar cómo viene la semana. */
  /** Hito por nombre (opcionalmente dentro de un proyecto) → id, o el error para Claude. */
  private async resolveMilestone(
    userId: string,
    hito: string,
    proyecto?: string,
  ): Promise<{ id: string } | { error: string }> {
    const all = await this.projects.list(userId, getLocalDateString(), true);
    const m = matchMilestone(all, hito, proyecto);
    if (m) return { id: m.id };
    const names = all
      .flatMap((p) => p.milestones.map((x) => `${x.name} (${p.name})`))
      .join(', ');
    return {
      error: `No encontré un hito único "${hito}"${proyecto ? ` en ${proyecto}` : ''}. Hitos: ${names || '(ninguno)'}. Si hay dos con el mismo nombre, pasá también el proyecto.`,
    };
  }

  // ────────────────────────────────────────────────────────────
  //  Tools de proyectos e hitos
  // ────────────────────────────────────────────────────────────
  private registerProjectTools(
    _server: McpServer,
    userId: string,
    add: (n: string, c: ToolConfig, h: (a: any) => Promise<any>) => void,
  ) {
    const findProject = async (nombre: string) => {
      const all = await this.projects.list(userId, getLocalDateString(), true);
      const q = nombre.trim().toLowerCase();
      return (
        all.find((p) => p.name.toLowerCase() === q) ||
        all.find((p) => p.name.toLowerCase().includes(q)) ||
        null
      );
    };

    add(
      'list_proyectos',
      {
        title: 'Listar proyectos',
        description:
          'Lista los proyectos de tareas (EaseTrain, Stampia, Pulpou...) con su avance: tareas hechas/total, vencidas, próxima fecha y sus hitos. Los pausados se marcan; los archivados solo si se piden.',
        inputSchema: {
          incluir_archivados: z.boolean().optional(),
        },
      },
      async (a) => {
        const list = await this.projects.list(
          userId,
          getLocalDateString(),
          !!a.incluir_archivados,
        );
        if (!list.length) return text('No hay proyectos todavía.');
        return text(
          `Proyectos (${list.length}):\n${list.map(formatProjectLine).join('\n')}`,
        );
      },
    );

    add(
      'crear_proyecto',
      {
        title: 'Crear proyecto',
        description: 'Crea un proyecto de tareas nuevo.',
        inputSchema: {
          nombre: z.string().describe('Nombre (ej: "EMA Bonos")'),
          emoji: z.string().optional(),
          descripcion: z.string().optional(),
        },
      },
      async (a) => {
        try {
          const p = await this.projects.create(userId, {
            name: a.nombre,
            emoji: a.emoji,
            description: a.descripcion,
          });
          return text(
            `Proyecto creado: ${p.emoji ? p.emoji + ' ' : ''}${p.name}. id ${p.id}.`,
          );
        } catch (e: any) {
          return text(e?.message || 'No se pudo crear el proyecto.');
        }
      },
    );

    add(
      'editar_proyecto',
      {
        title: 'Editar / pausar / archivar un proyecto',
        description:
          'Cambia un proyecto identificado por su nombre (o parte): renombrar, emoji, o estado. "paused" esconde sus tareas de la lista sin borrarlas; "archived" lo da por terminado; "active" lo reanuda.',
        inputSchema: {
          nombre: z.string().describe('Nombre (o parte) del proyecto'),
          nuevo_nombre: z.string().optional(),
          emoji: z.string().optional(),
          estado: z.enum(['active', 'paused', 'archived']).optional(),
        },
      },
      async (a) => {
        const p = await findProject(a.nombre);
        if (!p) return text(`No encontré el proyecto "${a.nombre}".`);
        try {
          const u = await this.projects.update(userId, p.id, {
            name: a.nuevo_nombre,
            emoji: a.emoji,
            status: a.estado,
          });
          return text(`Proyecto actualizado: ${u.name} (${u.status}).`);
        } catch (e: any) {
          return text(e?.message || 'No se pudo editar el proyecto.');
        }
      },
    );

    add(
      'crear_hito',
      {
        title: 'Crear hito en un proyecto',
        description:
          'Crea un hito (ej: "Release v2") dentro de un proyecto, para agrupar tareas. Opcionalmente asigna tareas existentes por título.',
        inputSchema: {
          proyecto: z.string().describe('Nombre (o parte) del proyecto'),
          nombre: z.string().describe('Nombre del hito'),
          fecha: z.string().optional().describe('Fecha objetivo YYYY-MM-DD'),
          tareas: z
            .array(z.string())
            .optional()
            .describe('Títulos (o partes) de tareas a mover a este hito'),
        },
      },
      async (a) => {
        const p = await findProject(a.proyecto);
        if (!p) return text(`No encontré el proyecto "${a.proyecto}".`);
        const m = await this.projects.createMilestone(userId, p.id, {
          name: a.nombre,
          dueDate: a.fecha,
        });
        const moved: string[] = [];
        const missing: string[] = [];
        if (a.tareas?.length) {
          const tasks = (await this.tasks.findAll(userId, {})) as any[];
          for (const q of a.tareas as string[]) {
            const t = matchTaskByTitle(tasks, q);
            if (!t) {
              missing.push(q);
              continue;
            }
            await this.tasks.update(userId, t.id, { milestoneId: m.id } as any);
            moved.push(t.title);
          }
        }
        return text(
          `Hito "${m.name}" creado en ${p.name}.` +
            (moved.length ? ` Tareas asignadas: ${moved.join('; ')}.` : '') +
            (missing.length ? ` No encontré: ${missing.join('; ')}.` : ''),
        );
      },
    );

    add(
      'ver_proyecto',
      {
        title: 'Ver un proyecto con sus tareas',
        description:
          'Muestra un proyecto entero: avance, descripción, cada hito con sus tareas (las "subtareas") y las tareas sin hito. Por defecto solo pendientes.',
        inputSchema: {
          nombre: z.string().describe('Nombre (o parte) del proyecto'),
          incluir_completadas: z.boolean().optional(),
        },
      },
      async (a) => {
        const p = await findProject(a.nombre);
        if (!p) return text(`No encontré el proyecto "${a.nombre}".`);
        const tasks = ((await this.tasks.findAll(userId, {})) as any[]).filter(
          (t) => t.projectId === p.id,
        );
        return text(formatProjectDetail(p, tasks, !!a.incluir_completadas));
      },
    );

    add(
      'editar_hito',
      {
        title: 'Editar un hito',
        description:
          'Renombra un hito, le cambia/saca la fecha objetivo o lo marca cumplido / lo reabre.',
        inputSchema: {
          hito: z.string().describe('Nombre (o parte) del hito'),
          proyecto: z.string().optional().describe('Proyecto, si hay hitos con el mismo nombre'),
          nuevo_nombre: z.string().optional(),
          fecha: z.string().optional().describe('Nueva fecha objetivo YYYY-MM-DD'),
          quitar_fecha: z.boolean().optional(),
          cumplido: z.boolean().optional().describe('true = cumplido, false = reabrir'),
        },
      },
      async (a) => {
        const r = await this.resolveMilestone(userId, a.hito, a.proyecto);
        if ('error' in r) return text(r.error);
        const m = await this.projects.updateMilestone(userId, r.id, {
          name: a.nuevo_nombre,
          dueDate: a.quitar_fecha ? null : a.fecha,
          done: a.cumplido,
        });
        return text(
          `Hito actualizado: ${m.name}${m.dueDate ? ` (vence ${m.dueDate})` : ''}${m.done ? ' ✓ cumplido' : ''}.`,
        );
      },
    );

    add(
      'borrar_hito',
      {
        title: 'Borrar un hito',
        description:
          'Elimina un hito. Sus tareas NO se borran: siguen en el proyecto, sin hito.',
        inputSchema: {
          hito: z.string().describe('Nombre (o parte) del hito'),
          proyecto: z.string().optional(),
        },
      },
      async (a) => {
        const r = await this.resolveMilestone(userId, a.hito, a.proyecto);
        if ('error' in r) return text(r.error);
        await this.projects.removeMilestone(userId, r.id);
        return text(`Hito "${a.hito}" eliminado; sus tareas quedaron sin hito.`);
      },
    );

    add(
      'borrar_proyecto',
      {
        title: 'Borrar un proyecto',
        description:
          'Elimina un proyecto y sus hitos. Sus tareas NO se borran: quedan sin proyecto. Si el proyecto solo terminó, mejor editar_proyecto con estado "archived".',
        inputSchema: {
          nombre: z.string().describe('Nombre exacto del proyecto'),
        },
      },
      async (a) => {
        const p = await findProject(a.nombre);
        // Borrar pide el nombre exacto: un match parcial no alcanza.
        if (!p || p.name.toLowerCase() !== a.nombre.trim().toLowerCase()) {
          return text(
            `Para borrar necesito el nombre exacto del proyecto${p ? ` (¿"${p.name}"?)` : ''}.`,
          );
        }
        await this.projects.remove(userId, p.id);
        return text(
          `Proyecto "${p.name}" eliminado. ${p.stats.total} tareas quedaron sin proyecto.`,
        );
      },
    );
  }

  private registerSleepTools(
    _server: McpServer,
    userId: string,
    add: (n: string, c: ToolConfig, h: (a: any) => Promise<any>) => void,
  ) {
    add(
      'registrar_sueno',
      {
        title: 'Registrar cuánto dormí',
        description:
          'Guarda el sueño de una noche. La fecha es el día en que te DESPERTASTE (si dormiste del 5 al 6, va el 6). Se puede correr de nuevo el mismo día: pisa el dato en vez de duplicar.',
        inputSchema: {
          duracion: z
            .union([z.number(), z.string()])
            .describe('Cuánto dormiste: minutos (465), "7:45" o "7h 30m"'),
          fecha: z
            .string()
            .optional()
            .describe('Día en que te despertaste YYYY-MM-DD. Por defecto hoy.'),
          calidad: z
            .number()
            .optional()
            .describe('Qué tan bien dormiste, 1 a 5'),
          acoste: z.string().optional().describe('Hora en que te acostaste HH:mm'),
          desperte: z.string().optional().describe('Hora en que te despertaste HH:mm'),
          notas: z.string().optional().describe('Nota libre (ej: "me desperté 3 veces")'),
        },
      },
      async (a) => {
        const minutos = parseDuration(a.duracion);
        if (!minutos) {
          return text(
            'No entendí la duración. Pasame minutos (465), "7:45" o "7h 30m".',
          );
        }
        const fecha = a.fecha || getLocalDateString();
        const log = await this.sleep.upsertSleep(userId, {
          date: fecha,
          minutesAsleep: minutos,
          quality: a.calidad,
          bedTime: a.acoste,
          wakeTime: a.desperte,
          notes: a.notas,
          source: 'manual',
        });
        return text(
          `😴 Sueño del ${fecha}: ${formatDuration(log.minutesAsleep)}` +
            (log.quality ? ` · calidad ${log.quality}/5` : '') +
            (log.bedTime && log.wakeTime
              ? ` (${log.bedTime} → ${log.wakeTime})`
              : ''),
        );
      },
    );

    add(
      'get_sueno',
      {
        title: 'Cómo vengo durmiendo',
        description:
          'Promedio de sueño de las últimas noches, calidad promedio, mejor y peor noche, y el detalle noche por noche.',
        inputSchema: {
          dias: z
            .number()
            .optional()
            .describe('Cuántas noches mirar hacia atrás (por defecto 7)'),
        },
      },
      async (a) => {
        const stats = await this.sleep.getStats(userId, a.dias || 7);
        if (stats.noches === 0) {
          return text('Todavía no hay noches registradas.');
        }
        const lines = [
          `😴 Últimas ${stats.noches} noches: promedio ${stats.promedioTexto}` +
            (stats.calidadPromedio
              ? ` · calidad ${stats.calidadPromedio}/5`
              : ''),
        ];
        if (stats.mejorNoche && stats.peorNoche) {
          lines.push(
            `Mejor: ${stats.mejorNoche.date} (${formatDuration(stats.mejorNoche.minutesAsleep)}) · Peor: ${stats.peorNoche.date} (${formatDuration(stats.peorNoche.minutesAsleep)})`,
          );
        }
        for (const l of stats.logs) {
          lines.push(
            `• ${l.date}: ${formatDuration(l.minutesAsleep)}` +
              (l.quality ? ` · ${l.quality}/5` : '') +
              (l.bedTime && l.wakeTime ? ` (${l.bedTime}→${l.wakeTime})` : ''),
          );
        }
        return text(lines.join('\n'));
      },
    );
  }

  // ────────────────────────────────────────────────────────────
  //  Tools del negocio de impresion 3D (autonomo, ver CLAUDE.md)
  // ────────────────────────────────────────────────────────────
  private registerPrintingTools(
    _server: McpServer,
    userId: string,
    add: (n: string, c: ToolConfig, h: (a: any) => Promise<any>) => void,
  ) {
    const ars = (n: number) => `$${Math.round(n).toLocaleString('es-AR')}`;

    // Resuelve un producto por id exacto o por nombre parcial (case-insensitive).
    const resolveProduct = async (
      query: string,
    ): Promise<{ producto?: any; error?: string }> => {
      const list = (await this.printing.getProducts(userId)) as any[];
      const byId = list.find((p) => p.id === query);
      if (byId) return { producto: byId };
      const q = query.toLowerCase();
      const matches = list.filter((p) => p.name.toLowerCase().includes(q));
      if (matches.length === 1) return { producto: matches[0] };
      if (matches.length === 0) {
        return {
          error: `No encontré un producto "${query}" en el catálogo. Usá list_catalogo_3d para ver los que hay.`,
        };
      }
      return {
        error:
          `Hay ${matches.length} productos que matchean "${query}":\n` +
          matches.map((p) => `• ${p.name} (id ${p.id})`).join('\n') +
          '\nRepetí indicando el nombre completo o el id.',
      };
    };

    add(
      'list_catalogo_3d',
      {
        title: 'Catálogo de productos del negocio 3D',
        description:
          'Lista los productos del catálogo del negocio de impresión 3D con costo real, precio a revendedores y ganancia (datos internos, no el catálogo público). Incluye si tienen licencia para vender.',
        inputSchema: {
          soloActivos: z
            .boolean()
            .optional()
            .describe('true para listar solo los productos activos'),
        },
      },
      async (a) => {
        const list = (await this.printing.getProducts(userId, {
          activeOnly: a.soloActivos,
        })) as any[];
        if (!list.length) return text('Todavía no cargaste productos en el catálogo.');
        const lines = list.map(
          (p) =>
            `• ${p.name}${p.author ? ` (${p.author})` : ''} — costo ${ars(p.cost)}${p.costIsManual ? ' (a mano)' : ''} · a revendedores ${ars(p.priceToMarcelito)}${p.priceIsManual ? ' (a mano)' : ''} · ganancia ${ars(p.profit)}${p.profit <= 0 ? ' ⚠️ NO GANÁS NADA' : ''}${p.licenseOk ? '' : ' ⚠️ sin licencia para vender'}${p.publicVisible === false ? ' 🙈 oculto para los revendedores' : ''}`,
        );
        return text(`Catálogo (${list.length} productos):\n${lines.join('\n')}`);
      },
    );

    add(
      'cotizar_producto_3d',
      {
        title: 'Cotizar una impresión sin guardarla',
        description:
          'Calcula costo, precio a revendedores y ganancia para unos gramos/horas dados, usando los parámetros de costeo actuales. No guarda nada, es solo para cotizar.',
        inputSchema: {
          gramos: z.number().describe('Gramos de filamento que consume'),
          horas: z.number().describe('Horas de impresión'),
          markup: z
            .number()
            .optional()
            .describe('Multiplicador propio (ej 1.5). Por defecto el markup default de las settings.'),
        },
      },
      async (a) => {
        const settings = await this.printing.getSettings(userId);
        const cost = computePrintCost({
          grams: a.gramos,
          hours: a.horas,
          costPerGram: settings.costPerGram,
          wastePct: settings.wastePct,
          powerPerHour: settings.powerPerHour,
        });
        const priceToMarcelito = computeSalePrice(
          cost,
          a.markup ?? settings.defaultMarkup,
        );
        const profit = computeProfit(priceToMarcelito, cost);
        return text(
          `Costo ${ars(cost)} · precio a revendedores ${ars(priceToMarcelito)} · ganancia ${ars(profit)} (${a.gramos}g, ${a.horas}h).`,
        );
      },
    );

    add(
      'registrar_filamento',
      {
        title: 'Registrar una compra de filamento',
        description:
          'Registra la compra de un rollo de filamento (inversión del negocio 3D). Crea también el gasto correspondiente, linkeado al objetivo activo si hay uno.',
        inputSchema: {
          marca: z.string().describe('Marca (ej "Bambu Lab")'),
          material: z.string().describe('Material (ej "PLA Lite")'),
          color: z
            .string()
            .describe(`Color de la paleta: ${FILAMENT_COLORS.join(', ')}`),
          colorHex: z
            .string()
            .optional()
            .describe('Hex del color (ej "#FF6910") para matchear lo que reporta la impresora'),
          precioPagado: z.number().describe('Lo pagado en ARS'),
          gramos: z
            .number()
            .optional()
            .describe('Gramos del rollo. Por defecto 1000.'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha de compra YYYY-MM-DD. Por defecto hoy.'),
          notas: z.string().optional().describe('Notas (ej "sin carrete", "recarga")'),
        },
      },
      async (a) => {
        const filament = await this.printing.createFilament(userId, {
          brand: a.marca,
          material: a.material,
          color: a.color,
          colorHex: a.colorHex,
          pricePaid: a.precioPagado,
          grams: a.gramos,
          purchasedAt: a.fecha || getLocalDateString(),
          notes: a.notas,
        });
        return text(
          `Filamento registrado: ${filament.brand} ${filament.material} ${filament.color} — ${ars(filament.pricePaid)} (${filament.grams}g, ${ars(filament.pricePerGram)}/g). id ${filament.id}.`,
        );
      },
    );

    add(
      'ajustar_precio_3d',
      {
        title: 'Cargar a mano el costo o el precio de un producto 3D',
        description:
          'Pisa con un valor manual el costo real y/o el precio a revendedores de un producto del catálogo. Sirve cuando la fórmula (que usa un único $/g) no representa el filamento real usado, ej un PLA Wood más caro. Con volverAutomatico revertís al cálculo. Si cargás solo el costo, el precio a revendedores se recalcula con el markup sobre ese costo real.',
        inputSchema: {
          producto: z.string().describe('Nombre (o parte) del producto, o su id'),
          costo: z
            .number()
            .optional()
            .describe('Costo real en ARS (lo que te sale imprimirlo de verdad)'),
          precio: z
            .number()
            .optional()
            .describe('Precio a revendedores en ARS. Sin esto, se calcula con el markup sobre el costo.'),
          volverAutomatico: z
            .enum(['costo', 'precio', 'ambos'])
            .optional()
            .describe('Borra el valor manual y vuelve a la fórmula.'),
        },
      },
      async (a) => {
        const { producto, error } = await resolveProduct(a.producto);
        if (error) return text(error);
        const dto: any = {};
        if (a.costo !== undefined) dto.costOverride = a.costo;
        if (a.precio !== undefined) dto.priceOverride = a.precio;
        if (a.volverAutomatico === 'costo' || a.volverAutomatico === 'ambos') {
          dto.costOverride = null;
        }
        if (a.volverAutomatico === 'precio' || a.volverAutomatico === 'ambos') {
          dto.priceOverride = null;
        }
        if (!Object.keys(dto).length) {
          return text(
            'Decime qué querés cargar: un costo, un precio, o volverAutomatico para usar la fórmula.',
          );
        }
        const up: any = await this.printing.updateProduct(
          userId,
          producto.id,
          dto,
        );
        return text(
          `${up.name}: costo ${ars(up.cost)}${up.costIsManual ? ' (a mano)' : ' (calculado)'} · a revendedores ${ars(up.priceToMarcelito)}${up.priceIsManual ? ' (a mano)' : ' (calculado)'} · ganancia ${ars(up.profit)}` +
            (up.profit <= 0
              ? ' ⚠️ ojo: con ese precio no ganás nada.'
              : ''),
        );
      },
    );

    add(
      'crear_producto_3d',
      {
        title: 'Agregar un producto al catálogo 3D',
        description:
          'Crea un producto en el catálogo del negocio 3D (gramos y horas salen del perfil de MakerWorld). Con visibleParaMarcelito=false queda oculto en el catálogo público de los revendedores pero sigue activo para ventas, pedidos e impresiones.',
        inputSchema: {
          nombre: z.string().describe('Nombre del producto'),
          gramos: z.number().describe('Gramos de filamento por unidad'),
          horas: z.number().describe('Horas de impresión por unidad'),
          colores: z
            .string()
            .optional()
            .describe('Cantidad de colores ("1", "3", "multi"). Por defecto "1".'),
          autor: z.string().optional().describe('Autor del diseño en MakerWorld'),
          makerworldUrl: z.string().optional().describe('Link al modelo/perfil'),
          medidas: z.string().optional().describe('Medidas en mm, ej "60x60x60"'),
          costo: z.number().optional().describe('Costo real a mano (pisa la fórmula)'),
          precio: z.number().optional().describe('Precio a revendedores a mano (pisa el markup)'),
          precioPublico: z.number().optional().describe('Precio sugerido de venta al público'),
          licenciaOk: z.boolean().optional().describe('La licencia del autor permite vender'),
          visibleParaMarcelito: z
            .boolean()
            .optional()
            .describe('false = oculto en el catálogo público de los revendedores. Por defecto true.'),
          notas: z.string().optional(),
        },
      },
      async (a) => {
        const p: any = await this.printing.createProduct(userId, {
          name: a.nombre,
          grams: a.gramos,
          hours: a.horas,
          colorsLabel: a.colores || '1',
          author: a.autor,
          makerworldUrl: a.makerworldUrl,
          sizeMm: a.medidas,
          costOverride: a.costo,
          priceOverride: a.precio,
          publicPrice: a.precioPublico,
          licenseOk: a.licenciaOk,
          publicVisible: a.visibleParaMarcelito,
          notes: a.notas,
        });
        return text(
          `Producto creado: ${p.name} — costo ${ars(p.cost)}${p.costIsManual ? ' (a mano)' : ''} · a revendedores ${ars(p.priceToMarcelito)}${p.priceIsManual ? ' (a mano)' : ''} · ganancia ${ars(p.profit)}${p.publicVisible === false ? ' · 🙈 oculto para los revendedores' : ' · visible para los revendedores'}. id ${p.id}.`,
        );
      },
    );

    add(
      'visibilidad_producto_3d',
      {
        title: 'Mostrar u ocultar un producto en el catálogo de los revendedores',
        description:
          'Oculta o vuelve a mostrar un producto en el catálogo público de los revendedores. No lo desactiva: sigue disponible para registrar ventas, pedidos e impresiones.',
        inputSchema: {
          producto: z.string().describe('Nombre (o parte) del producto, o su id'),
          visible: z.boolean().describe('true = los revendedores lo ven · false = oculto para todos'),
        },
      },
      async (a) => {
        const { producto, error } = await resolveProduct(a.producto);
        if (error) return text(error);
        const up: any = await this.printing.updateProduct(userId, producto.id, {
          publicVisible: a.visible,
        });
        return text(
          `${up.name}: ${up.publicVisible === false ? '🙈 oculto para los revendedores' : 'visible para los revendedores'}.`,
        );
      },
    );

    add(
      'registrar_venta_3d',
      {
        title: 'Registrar una venta o muestra del negocio 3D',
        description:
          'Registra una venta (o una muestra regalada) de un producto del catálogo, identificado por nombre parcial (ej "tetris"). Para cargar rápido desde la feria por voz. Usá liquidar_ventas_3d cuando Marcelito ya pagó.',
        inputSchema: {
          producto: z.string().describe('Nombre (o parte) del producto, o su id'),
          cantidad: z.number().optional().describe('Cantidad vendida. Por defecto 1.'),
          tipo: z
            .enum(['venta', 'muestra'])
            .optional()
            .describe('"muestra" para regalar sin cobrar. Por defecto "venta".'),
          fecha: z
            .string()
            .optional()
            .describe('Fecha YYYY-MM-DD. Por defecto hoy.'),
          precioUnitario: z
            .number()
            .optional()
            .describe('Precio cobrado por unidad. Por defecto el precio a revendedores calculado.'),
          canal: z.string().optional().describe('Canal de venta (ej "feria", "Marcelito")'),
        },
      },
      async (a) => {
        const { producto, error } = await resolveProduct(a.producto);
        if (error) return text(error);
        const sale = await this.printing.createSale(userId, {
          date: a.fecha || getLocalDateString(),
          productId: producto.id,
          kind: a.tipo || 'venta',
          qty: a.cantidad ?? 1,
          chargedUnit: a.precioUnitario,
          channel: a.canal,
        });
        const total = sale.qty * sale.chargedUnit;
        return text(
          `${sale.kind === 'muestra' ? 'Muestra' : 'Venta'} registrada (${sale.date}): ${sale.qty}x ${producto.name}${sale.chargedUnit ? ` — ${ars(total)}` : ' — regalada'}. Estado: ${sale.status}. id ${sale.id}.`,
        );
      },
    );

    add(
      'liquidar_ventas_3d',
      {
        title: 'Liquidar ventas del negocio 3D (total o parcial)',
        description:
          'Registra pagos de ventas pendientes (un revendedor pagó) creando el ingreso correspondiente. Sin filtros liquida TODO lo pendiente. Con "monto" o "cantidad" registra un pago PARCIAL sobre una sola venta (ej: pagó 3 de los 5 tetris) — en ese caso tiene que matchear una única venta pendiente: usá venta_id (sale de ventas_3d) o el filtro de producto.',
        inputSchema: {
          venta_id: z
            .string()
            .optional()
            .describe('id de la venta (sale de ventas_3d). Desempata dos ventas del mismo producto.'),
          producto: z
            .string()
            .optional()
            .describe('Filtrar por nombre parcial del producto. Sin esto, liquida todas.'),
          monto: z
            .number()
            .optional()
            .describe('Pago parcial en ARS sobre UNA venta (requiere que el filtro matchee una sola).'),
          cantidad: z
            .number()
            .optional()
            .describe('Pago parcial en unidades (ej: 3 de los 5). Alternativa a monto.'),
        },
      },
      async (a) => {
        const sales = (await this.printing.getSales(userId)) as any[];
        const pending = selectPendingSales(sales, {
          ventaId: a.venta_id,
          producto: a.producto,
        });
        if (!pending.length) {
          return text(
            'No hay ventas a liquidar' +
              (a.venta_id ? ` con id ${a.venta_id}` : '') +
              (a.producto ? ` de "${a.producto}"` : '') +
              '.',
          );
        }

        // Pago parcial: una sola venta objetivo.
        if (a.monto !== undefined || a.cantidad !== undefined) {
          if (pending.length > 1) {
            return text(
              `Hay ${pending.length} ventas pendientes que matchean; para un pago parcial afiná el filtro:\n` +
                pending
                  .map(
                    (s) =>
                      `• ${s.date} ${s.qty}x ${s.product?.name ?? ''} — resta ${ars(s.remaining)} (id ${s.id})`,
                  )
                  .join('\n'),
            );
          }
          const sale = pending[0];
          const res = await this.settlements.add(userId, sale.id, {
            amount: a.monto,
            qty: a.cantidad,
          });
          const info = `${ars(res.settlement.amount)} de ${ars(sale.total)}`;
          return text(
            res.sale.status === 'liquidado'
              ? `Pago registrado (${info}): la venta de ${sale.qty}x ${sale.product?.name ?? ''} quedó LIQUIDADA.`
              : `Pago parcial registrado (${info}): restan ${ars(sale.remaining - res.settlement.amount)} de ${sale.qty}x ${sale.product?.name ?? ''}.`,
          );
        }

        let total = 0;
        const lines: string[] = [];
        for (const sale of pending) {
          const res = await this.settlements.add(userId, sale.id, {});
          total += res.settlement.amount;
          lines.push(
            `• ${sale.date} ${sale.qty}x ${sale.product?.name ?? ''} — ${ars(res.settlement.amount)}`,
          );
        }
        return text(
          `Liquidadas ${pending.length} ventas por ${ars(total)}:\n${lines.join('\n')}`,
        );
      },
    );

    add(
      'ventas_3d',
      {
        title: 'Listar ventas del negocio 3D (con ids y pagos)',
        description:
          'Lista las ventas/muestras con su id, total, cobrado, saldo y los pagos registrados (con id). Sirve para corregir cargas con editar_venta_3d, borrar_venta_3d o borrar_pago_3d.',
        inputSchema: {
          producto: z.string().optional().describe('Filtrar por nombre parcial del producto'),
          soloPendientes: z
            .boolean()
            .optional()
            .describe('true = solo las que tienen saldo por cobrar'),
        },
      },
      async (a) => {
        let sales = (await this.printing.getSales(userId)) as any[];
        if (a.producto) {
          const q = a.producto.toLowerCase();
          sales = sales.filter((s) => s.product?.name?.toLowerCase().includes(q));
        }
        if (a.soloPendientes) sales = selectPendingSales(sales, {});
        if (!sales.length) return text('No hay ventas que matcheen.');
        const lines = sales.slice(0, 30).map((s) => {
          const pagos = (s.settlements ?? [])
            .map((st: any) => `\n    💵 ${st.date} ${ars(st.amount)} (pago id ${st.id})`)
            .join('');
          return (
            `• ${s.date} ${s.qty}x ${s.product?.name ?? '?'}${s.kind === 'muestra' ? ' (muestra)' : ''} — total ${ars(s.total)} · cobrado ${ars(s.settledAmount)} · saldo ${ars(s.remaining)} [${s.status}]` +
            (s.channel ? ` · ${s.channel}` : '') +
            ` (venta id ${s.id})` +
            pagos
          );
        });
        return text(`🧾 Ventas (${sales.length}):\n${lines.join('\n')}`);
      },
    );

    add(
      'editar_venta_3d',
      {
        title: 'Corregir una venta del negocio 3D',
        description:
          'Corrige cantidad, precio por unidad, fecha, canal o notas de una venta (ej: se cargaron 19 soportes y se entregaron 17). El estado se recalcula contra lo ya cobrado. El id sale de ventas_3d.',
        inputSchema: {
          venta_id: z.string().describe('id de la venta (sale de ventas_3d)'),
          cantidad: z.number().optional().describe('Cantidad real'),
          precioUnitario: z.number().optional().describe('Precio cobrado por unidad'),
          fecha: z.string().optional().describe('Fecha YYYY-MM-DD'),
          canal: z.string().optional(),
          notas: z.string().optional(),
        },
      },
      async (a) => {
        const dto = buildSaleUpdateFromMcpArgs(a);
        if (!Object.keys(dto).length) {
          return text('Decime qué corregir: cantidad, precioUnitario, fecha, canal o notas.');
        }
        await this.printing.updateSale(userId, a.venta_id, dto as any);
        const s = ((await this.printing.getSales(userId)) as any[]).find(
          (x) => x.id === a.venta_id,
        );
        return text(
          `Venta corregida: ${s.qty}x ${s.product?.name ?? ''} — total ${ars(s.total)} · cobrado ${ars(s.settledAmount)} · saldo ${ars(s.remaining)} [${s.status}].`,
        );
      },
    );

    add(
      'borrar_venta_3d',
      {
        title: 'Borrar una venta del negocio 3D',
        description:
          'Borra una venta mal cargada junto con sus pagos y los ingresos que generaron (el balance deja de contarla). El id sale de ventas_3d.',
        inputSchema: {
          venta_id: z.string().describe('id de la venta (sale de ventas_3d)'),
        },
      },
      async (a) => {
        const s = ((await this.printing.getSales(userId)) as any[]).find(
          (x) => x.id === a.venta_id,
        );
        if (!s) return text(`No encontré la venta ${a.venta_id}.`);
        await this.printing.deleteSale(userId, a.venta_id);
        return text(
          `Venta borrada: ${s.date} ${s.qty}x ${s.product?.name ?? ''} (${ars(s.total)})` +
            ((s.settlements ?? []).length
              ? `, con ${s.settlements.length} pago(s) por ${ars(s.settledAmount)} y sus ingresos.`
              : '.'),
        );
      },
    );

    add(
      'borrar_pago_3d',
      {
        title: 'Borrar un pago de una venta 3D',
        description:
          'Borra un pago (liquidación) cargado por error, con su ingreso, y la venta vuelve a quedar con saldo. El id del pago sale de ventas_3d.',
        inputSchema: {
          pago_id: z.string().describe('id del pago (sale de ventas_3d)'),
        },
      },
      async (a) => {
        await this.settlements.remove(userId, a.pago_id);
        return text(`Pago ${a.pago_id} borrado (y su ingreso). La venta vuelve a tener ese saldo.`);
      },
    );

    add(
      'desglose_producto_3d',
      {
        title: 'Cargar el consumo por color de un producto 3D',
        description:
          'Guarda cuántos gramos de cada color usa una unidad del producto (habilita check_stock_3d por color). Reemplaza el desglose anterior. Colores de la paleta.',
        inputSchema: {
          producto: z.string().describe('Nombre (o parte) del producto, o su id'),
          consumos: z
            .array(
              z.object({
                color: z.string().describe(`Color de la paleta: ${FILAMENT_COLORS.join(', ')}`),
                gramos: z.number().describe('Gramos de ese color por unidad'),
              }),
            )
            .describe('Consumo por color de UNA unidad'),
        },
      },
      async (a) => {
        const { producto, error } = await resolveProduct(a.producto);
        if (error) return text(error);
        const up: any = await this.printing.updateProduct(userId, producto.id, {
          colorBreakdown: a.consumos.map((c: any) => ({ color: c.color, grams: c.gramos })),
        });
        const total = (up.colorBreakdown ?? []).reduce((acc: number, b: any) => acc + b.grams, 0);
        return text(
          `${up.name}: desglose guardado (${Math.round(total)}g por unidad)\n` +
            (up.colorBreakdown ?? []).map((b: any) => `• ${b.color}: ${b.grams}g`).join('\n'),
        );
      },
    );

    add(
      'balance_3d',
      {
        title: 'Balance de LY Juegos',
        description:
          'Balance completo del negocio 3D (módulo propio, no depende del objetivo NZ): invertido en filamento, invertido en muestras regaladas, ganancia de ventas (liquidadas y a liquidar), resultado neto y cuánto falta ganar para cubrir el filamento.',
        inputSchema: {},
      },
      async () => {
        const s = await this.printing.getSummary(userId);
        return text(
          [
            '🖨️ LY Juegos:',
            `Invertido en filamento: ${ars(s.investedFilament)} (${s.filamentsCount} compras)`,
            `Invertido en muestras: ${ars(s.investedSamples)} (${s.samplesCount} regaladas)`,
            `Ganancia de ventas: ${ars(s.profitSalesTotal)} — liquidada ${ars(s.profitSalesSettled)} · a liquidar ${ars(s.profitSalesPending)}`,
            `Resultado (ganancia - muestras): ${s.result >= 0 ? '+' : ''}${ars(s.result)}`,
            s.missingToCoverFilament > 0
              ? `Para cubrir el filamento faltan ${ars(s.missingToCoverFilament)} de ganancia en ventas.`
              : '✅ Filamento cubierto.',
          ].join('\n'),
        );
      },
    );

    add(
      'stock_filamento',
      {
        title: 'Stock de filamento por color',
        description:
          'Cuánto filamento queda de cada color, rollo por rollo (con id, marca, gramos y hex). El id sirve para editar_filamento y terminar_filamento. Avisa si hay rollos sin trackear.',
        inputSchema: {},
      },
      async () => {
        const stock = await this.stock.getStock(userId);
        if (!stock.colors.length) {
          return text(
            'No hay stock trackeado todavía. Cargale los gramos restantes a los rollos activos desde /negocio → Filamentos.',
          );
        }
        const filaments = (await this.printing.getFilaments(userId)) as any[];
        const byId = new Map(filaments.map((f) => [f.id, f]));
        const lines = stock.colors.map(
          (c: any) =>
            `• ${c.color}: ${Math.round(c.totalGrams)}g en ${c.rolls.length} rollo${c.rolls.length > 1 ? 's' : ''}` +
            c.rolls
              .map((r: any) => `\n    - ${formatRoll(byId.get(r.id) ?? r)}`)
              .join(''),
        );
        if (stock.untrackedRolls) {
          lines.push(
            `⚠️ ${stock.untrackedRolls} rollo(s) activos sin stock trackeado (no suman acá).`,
          );
        }
        return text(`🧵 Stock de filamento:\n${lines.join('\n')}`);
      },
    );

    add(
      'check_stock_3d',
      {
        title: '¿Alcanza el stock para imprimir un producto?',
        description:
          'Chequea si el stock actual de filamento alcanza para imprimir N unidades de un producto del catálogo (por color si el producto tiene el desglose cargado; sino por gramos totales).',
        inputSchema: {
          producto: z.string().describe('Nombre (o parte) del producto, o su id'),
          cantidad: z.number().optional().describe('Unidades a imprimir. Default 1.'),
        },
      },
      async (a) => {
        const { producto, error } = await resolveProduct(a.producto);
        if (error) return text(error);
        const res = await this.stock.check(userId, [
          { productId: producto.id, qty: a.cantidad ?? 1 },
        ]);
        const lines: string[] = [];
        for (const c of res.perColor) {
          lines.push(
            c.missing > 0
              ? `• ${c.color}: faltan ${Math.round(c.missing)}g (necesitás ${Math.round(c.needed)}g, hay ${Math.round(c.available)}g)`
              : `• ${c.color}: ok (${Math.round(c.needed)}g de ${Math.round(c.available)}g)`,
          );
        }
        if (res.fallback) {
          lines.push(
            `• total (sin desglose por color): ${res.fallback.ok ? 'ok' : 'NO alcanza'} — necesitás ${Math.round(res.fallback.needed)}g y hay ${Math.round(res.fallback.available)}g`,
          );
        }
        if (res.untrackedRolls) {
          lines.push(`⚠️ ${res.untrackedRolls} rollo(s) sin stock trackeado.`);
        }
        return text(
          `${res.ok ? '✅ Te alcanza' : '❌ NO te alcanza'} para ${a.cantidad ?? 1}x ${producto.name}:\n${lines.join('\n')}`,
        );
      },
    );

    add(
      'registrar_impresion',
      {
        title: 'Registrar una impresión (descuenta stock)',
        description:
          'Registra una impresión hecha y descuenta el filamento usado del stock, por color (FIFO entre rollos). Para carga por voz: "imprimí 2 tetris, 120g de negro y 80g de rojo".',
        inputSchema: {
          titulo: z.string().describe('Qué se imprimió (ej "TETRIS x2")'),
          producto: z
            .string()
            .optional()
            .describe('Producto del catálogo al que corresponde (nombre o id)'),
          consumos: z
            .array(
              z.object({
                color: z.string().describe('Color del filamento (ej "negro")'),
                gramos: z.number().describe('Gramos consumidos de ese color'),
              }),
            )
            .describe('Consumo por color'),
          horas: z.number().optional().describe('Horas de impresión'),
          fecha: z.string().optional().describe('Fecha YYYY-MM-DD. Default hoy.'),
        },
      },
      async (a) => {
        let productId: string | undefined;
        if (a.producto) {
          const { producto, error } = await resolveProduct(a.producto);
          if (error) return text(error);
          productId = producto.id;
        }
        const res = await this.stock.createJob(userId, {
          title: a.titulo,
          productId,
          date: a.fecha,
          hours: a.horas,
          filamentsUsed: (a.consumos ?? []).map((c: any) => ({
            color: c.color,
            grams: c.gramos,
          })),
        });
        const applied = res.applied
          .map((st: any) => `${Math.round(st.grams)}g`)
          .join(' + ');
        return text(
          `Impresión registrada: ${a.titulo}.` +
            (res.applied.length ? ` Descontado del stock: ${applied}.` : '') +
            (res.unmatchedGrams > 0
              ? ` ⚠️ ${Math.round(res.unmatchedGrams)}g sin rollo que matchee (revisá los colores del stock).`
              : ''),
        );
      },
    );

    add(
      'editar_filamento',
      {
        title: 'Corregir un rollo de filamento',
        description:
          'Ajusta un rollo puntual por id (sale de stock_filamento): gramos que le quedan (pesado en balanza), gramos totales del rollo, color de la paleta, hex, marca, material o notas.',
        inputSchema: {
          filamento_id: z.string().describe('id del rollo (sale de stock_filamento)'),
          gramosRestantes: z.number().optional().describe('Gramos netos que le quedan'),
          gramos: z.number().optional().describe('Gramos totales del rollo (recalcula el $/g)'),
          color: z
            .string()
            .optional()
            .describe(`Color de la paleta: ${FILAMENT_COLORS.join(', ')}`),
          colorHex: z.string().optional().describe('Hex del color, ej "#FF6910"'),
          marca: z.string().optional(),
          material: z.string().optional(),
          notas: z.string().optional(),
        },
      },
      async (a) => {
        const dto = buildFilamentUpdateFromMcpArgs(a);
        if (!Object.keys(dto).length) return text('Decime qué corregir del rollo.');
        const f: any = await this.printing.updateFilament(userId, a.filamento_id, dto as any);
        return text(`Rollo corregido: ${f.color} — ${formatRoll(f)}.`);
      },
    );

    add(
      'impresiones_3d',
      {
        title: 'Últimas impresiones y qué color descontaron',
        description:
          'Lista las últimas impresiones (sincronizadas de la P1S / A1 Mini o cargadas a mano) con la impresora, el color que reportó Bambu y de qué rollo/color se descontó el filamento. Sirve para detectar un descuento equivocado y corregirlo con corregir_impresion_3d.',
        inputSchema: {
          cantidad: z.number().optional().describe('Cuántas listar. Default 10.'),
        },
      },
      async (a) => {
        const jobs = (await this.stock.listJobs(userId, a.cantidad ?? 10)) as any[];
        if (!jobs.length) return text('No hay impresiones registradas.');
        const lines = jobs.map((j) => {
          const reported = ((j.filamentsUsed ?? []) as any[])
            .map((e) => {
              const hex = e.colorHex ?? e.reportedHex;
              const what = e.filamentId
                ? 'rollo elegido a mano'
                : e.color ?? (hex ? `hex #${String(hex).slice(0, 6)} (${hexToColorName(hex) ?? '?'})` : '?');
              return `${Math.round(e.grams)}g ${what}`;
            })
            .join(' + ');
          const deducted = (j.deducted ?? [])
            .map((d: any) => `${Math.round(d.grams)}g de ${d.color ?? '?'} (${d.brand ?? ''}, rollo ${d.filamentId})`)
            .join(' + ');
          return (
            `• ${j.date} [${j.printer ?? j.source}] ${j.title}${j.status === 'fallida' ? ' ⚠️ fallida' : ''}\n` +
            `    reportó: ${reported || '—'}\n` +
            `    descontó: ${deducted || (j.stockApplied ? '—' : 'nada (no aplicada al stock)')}\n` +
            ((j.partsAdded ?? []).length
              ? `    piezas: ${(j.partsAdded as any[]).map((p) => `${p.qty} ${p.partName ?? '?'} ${p.color}`).join(' + ')}\n`
              : '') +
            `    (impresion id ${j.id})`
          );
        });
        return text(`🖨️ Impresiones:\n${lines.join('\n')}`);
      },
    );

    add(
      'corregir_impresion_3d',
      {
        title: 'Corregir de qué color salió una impresión',
        description:
          'Corrige el color (o el rollo) de una impresión que se descontó mal, ej: la A1 Mini reportó verde porque el slot tenía el color viejo y se imprimió en rojo, o reportó naranja y era marrón. Devuelve al stock lo descontado y vuelve a descontar del color correcto (rollo abierto primero). Con un solo consumo alcanza con "color"; con varios, pasá "consumos" con los gramos de cada uno. El id sale de impresiones_3d.',
        inputSchema: {
          impresion_id: z.string().describe('id de la impresión (sale de impresiones_3d)'),
          color: z
            .string()
            .optional()
            .describe(`Color real (impresión de un solo color): ${FILAMENT_COLORS.join(', ')}`),
          filamento_id: z
            .string()
            .optional()
            .describe('Rollo exacto (impresión de un solo color), sale de stock_filamento'),
          consumos: z
            .array(
              z.object({
                color: z.string().optional().describe('Color de la paleta'),
                filamento_id: z.string().optional().describe('Rollo exacto'),
                gramos: z.number().describe('Gramos de ese consumo'),
              }),
            )
            .optional()
            .describe('Para impresiones de varios colores: todos los consumos con sus gramos'),
          seImprimio: z
            .boolean()
            .optional()
            .describe('true si Bambu la marcó fallida/cancelada pero se imprimió igual: la pasa a ok y descuenta. Sin esto una fallida guarda el color pero no descuenta.'),
          recordarColor: z
            .boolean()
            .optional()
            .describe('true = el hex que reportó Bambu queda guardado en los rollos de ese color, así la próxima impresión se descuenta sola bien. NO usar si solo se olvidó de cambiar el color del slot en Handy.'),
        },
      },
      async (a) => {
        const entries = a.consumos?.length
          ? a.consumos.map((c: any) => ({ color: c.color, filamentId: c.filamento_id, grams: c.gramos }))
          : [{ color: a.color, filamentId: a.filamento_id }];
        if (!a.consumos?.length && !a.color && !a.filamento_id) {
          return text('Decime el color real (o el rollo) de la impresión.');
        }
        const res: any = await this.stock.reassignJob(userId, a.impresion_id, entries, {
          learnHex: a.recordarColor === true,
          markOk: a.seImprimio === true,
        });
        if (res.notApplied === 'fallida') {
          return text(
            'Guardé el color, pero NO descontó: Bambu marcó esa impresión como fallida/cancelada. Si salió igual, repetí con seImprimio=true (y bajá los gramos si se cortó a la mitad).',
          );
        }
        const filaments = (await this.printing.getFilaments(userId)) as any[];
        const byId = new Map(filaments.map((f) => [f.id, f]));
        const applied = (res.applied ?? [])
          .map((st: any) => {
            const f = byId.get(st.filamentId);
            return `${Math.round(st.grams)}g de ${f?.color ?? '?'} (${f?.brand ?? ''}, quedan ${Math.round(f?.gramsLeft ?? 0)}g)`;
          })
          .join(' + ');
        return text(
          `Impresión corregida. Se devolvió lo descontado antes y ahora se descontó: ${applied || 'nada'}.` +
            ((res.learned ?? []) as any[])
              .map(
                (l) =>
                  ` 🎯 Recordado: ${l.hex} = ${l.color} (${l.rolls} rollo${l.rolls > 1 ? 's' : ''})` +
                  (l.removedFrom.length ? `, se lo saqué a ${l.removedFrom.join(', ')}` : '') +
                  '.',
              )
              .join('') +
            (res.unmatchedGrams > 0
              ? ` ⚠️ ${Math.round(res.unmatchedGrams)}g sin rollo de ese color con stock.`
              : ''),
        );
      },
    );

    add(
      'terminar_filamento',
      {
        title: 'Marcar un rollo de filamento como terminado',
        description:
          'Da de baja un rollo del stock ("se me terminó el PLA negro"): queda en el historial de compras, sale del stock. Mejor por filamento_id (sale de stock_filamento); por descripción, si matchean varios se elige el más viejo.',
        inputSchema: {
          filamento_id: z
            .string()
            .optional()
            .describe('id exacto del rollo (sale de stock_filamento)'),
          filamento: z
            .string()
            .optional()
            .describe('Descripción del rollo (ej "negro", "PLA Lite negro")'),
        },
      },
      async (a) => {
        const filaments = (await this.printing.getFilaments(userId)) as any[];
        if (a.filamento_id) {
          const roll = filaments.find((f) => f.id === a.filamento_id);
          if (!roll) return text(`No encontré el rollo ${a.filamento_id}.`);
          await this.stock.finishFilament(userId, roll.id);
          return text(
            `Listo: ${roll.brand} ${roll.material} ${roll.color} (comprado ${roll.purchasedAt}) dado de baja, fuera del stock.`,
          );
        }
        if (!a.filamento) return text('Pasame el filamento_id o una descripción del rollo.');
        const q = a.filamento.toLowerCase();
        const active = filaments.filter((f) => !f.discarded && !f.finishedAt);
        const matches = active.filter((f) =>
          `${f.brand} ${f.material} ${f.color}`.toLowerCase().includes(q.trim()),
        );
        if (!matches.length) {
          return text(
            `No encontré un rollo activo que matchee "${a.filamento}". Rollos activos:\n` +
              active.map((f) => `• ${f.brand} ${f.material} ${f.color}`).join('\n'),
          );
        }
        // El más viejo primero (FIFO, igual que el descuento de stock)
        const target = matches.sort((x, y) =>
          x.purchasedAt.localeCompare(y.purchasedAt),
        )[0];
        await this.stock.finishFilament(userId, target.id);
        return text(
          `Listo: ${target.brand} ${target.material} ${target.color} (comprado ${target.purchasedAt}) marcado como terminado y fuera del stock.`,
        );
      },
    );

    add(
      'piezas_3d',
      {
        title: 'Stock de piezas impresas y qué se puede armar',
        description:
          'Por producto (Carrot, Tetr_s, Katamino, soporte): cuántas unidades se pueden armar con las piezas impresas, qué falta para la próxima, y el stock de cada pieza por color.',
        inputSchema: {
          producto: z.string().optional().describe('Filtrar por nombre de producto'),
        },
      },
      async (a) => {
        const sum: any = await this.parts.getSummary(userId);
        let products = sum.products as any[];
        if (a.producto) {
          const q = a.producto.toLowerCase();
          products = products.filter((p) => p.productName.toLowerCase().includes(q));
        }
        if (!products.length) return text('No hay productos con receta de piezas cargada.');
        const blocks = products.map((p) => {
          const stockLines = (p.parts as any[])
            .map((part) => {
              const byColor = (sum.stock as any[])
                .filter((s) => s.partId === part.id && s.qty !== 0)
                .map((s) => `${s.color} ${s.qty}`);
              return byColor.length ? `    · ${part.name}: ${byColor.join(', ')}` : null;
            })
            .filter(Boolean);
          return (
            `🧩 ${p.productName}: podés armar ${p.buildable}` +
            (p.missing.length ? `\n    para la próxima falta: ${p.missing.join(' · ')}` : '') +
            (stockLines.length ? `\n${stockLines.join('\n')}` : '\n    (sin piezas en stock)')
          );
        });
        return text(blocks.join('\n\n'));
      },
    );

    add(
      'cargar_piezas_3d',
      {
        title: 'Cargar piezas impresas (o ajustar el stock de piezas)',
        description:
          'Suma piezas al stock. Con impresion_id: "lo que salió de esta impresión" — el color sale solo del filamento que descontó (en una placa multicolor usá porCadaColor, ej 4 puntas + 1 cara por cada color); recordar_placa=true hace que la próxima vez que se imprima esa placa se carguen solas. Sin impresion_id: ajuste manual con color obligatorio (cantidad negativa para restar). Las piezas se nombran como en piezas_3d.',
        inputSchema: {
          impresion_id: z.string().optional().describe('Impresión de la que salieron (sale de impresiones_3d)'),
          piezas: z
            .array(
              z.object({
                pieza: z.string().describe('Nombre de la pieza (ej "punta", "cara del dado", "ladrillo 3")'),
                cantidad: z.number().describe('Cuántas (negativo = restar, solo en ajuste manual)'),
                color: z.string().optional().describe('Color de la paleta, o combinación "rojo+blanco" (soporte River). Con impresion_id es opcional.'),
                porCadaColor: z.boolean().optional().describe('La cantidad es por CADA color que usó la impresión'),
                combinado: z.boolean().optional().describe('Una pieza con TODOS los colores de la impresión (ej soporte River rojo+blanco)'),
              }),
            )
            .describe('Piezas a sumar'),
          producto: z.string().optional().describe('Producto, si el nombre de la pieza se repite (ej "dado")'),
          recordar_placa: z.boolean().optional().describe('Guardar esta placa para que el sync la cargue sola la próxima vez'),
          nota: z.string().optional(),
        },
      },
      async (a) => {
        const sum: any = await this.parts.getSummary(userId);
        const all = (sum.products as any[]).flatMap((p) =>
          (p.parts as any[]).map((part) => ({ ...part, productName: p.productName })),
        );
        const resolved: any[] = [];
        for (const pz of a.piezas ?? []) {
          const r = resolvePart(all, pz.pieza, a.producto);
          if (r.error) return text(r.error);
          resolved.push({ ...pz, partId: r.part!.id, partName: r.part!.name });
        }
        if (a.impresion_id) {
          const res: any = await this.parts.setJobOutputs(
            userId,
            a.impresion_id,
            resolved.map((p) => ({
              partId: p.partId,
              qty: p.cantidad,
              color: p.color,
              perColorLine: p.porCadaColor === true,
              combo: p.combinado === true,
            })),
            { remember: a.recordar_placa === true },
          );
          const names = new Map(resolved.map((p) => [p.partId, p.partName]));
          return text(
            `Cargado de la impresión: ${(res.added as any[]).map((m) => `${m.qty} ${names.get(m.partId)} ${m.color}`).join(' + ')}.` +
              (a.recordar_placa ? ' 📌 Placa recordada: la próxima se carga sola.' : ''),
          );
        }
        if (resolved.some((p) => !p.color)) {
          return text('Sin impresion_id necesito el color de cada pieza.');
        }
        await this.parts.addMoves(
          userId,
          resolved.map((p) => ({ partId: p.partId, color: p.color, qty: p.cantidad, reason: 'ajuste' as const, notes: a.nota })),
        );
        return text(
          `Stock ajustado: ${resolved.map((p) => `${p.cantidad > 0 ? '+' : ''}${p.cantidad} ${p.partName} ${p.color}`).join(', ')}.`,
        );
      },
    );

    add(
      'pedidos_3d',
      {
        title: 'Pedidos de los revendedores',
        description:
          'Lista los pedidos que llegaron desde el catálogo público y permite avanzarles el estado (pedido → confirmado → imprimiendo → listo → entregado; al entregar se crean las ventas a liquidar). También muestra avisos de pago pendientes.',
        inputSchema: {
          estado: z
            .enum(['pedido', 'confirmado', 'imprimiendo', 'listo', 'entregado', 'cancelado'])
            .optional()
            .describe('Si se pasa junto con pedido_id, actualiza ese pedido a este estado.'),
          pedido_id: z.string().optional().describe('Pedido a actualizar'),
          color_juego: z
            .string()
            .optional()
            .describe('Al entregar: color de las piezas que van juego (ej "blanco" = estructura del Tetr_s blanca). Sin esto elige el color con más juegos completos.'),
        },
      },
      async (a) => {
        if (a.pedido_id && a.estado) {
          const updated: any = await this.orders.updateStatus(
            userId,
            a.pedido_id,
            a.estado,
            { anyGroupColor: a.color_juego ? canonicalColor(a.color_juego) ?? a.color_juego : undefined },
          );
          const parts = updated.parts as
            | { consumed: { product: string; units: number }[]; shortfall: string[] }
            | undefined;
          return text(
            `Pedido actualizado a "${updated.status}"` +
              (a.estado === 'entregado'
                ? ' — se crearon las ventas a liquidar.'
                : '.') +
              (parts?.consumed.length
                ? `\n🧩 Piezas descontadas: ${parts.consumed.map((c) => `${c.units}x ${c.product}`).join(', ')}.`
                : '') +
              (parts?.shortfall.length
                ? `\n⚠️ No alcanzaron las piezas: ${parts.shortfall.join(' · ')}`
                : ''),
          );
        }
        const [orders, notices] = await Promise.all([
          this.orders.getOrders(userId),
          this.orders.getNotices(userId),
        ]);
        if (!orders.length && !notices.length) {
          return text('No hay pedidos ni avisos de pago.');
        }
        const lines = (orders as any[]).slice(0, 15).map((o) => {
          const items = (o.items ?? [])
            .map((i: any) => `${i.qty}x ${i.product?.name ?? '?'}`)
            .join(', ');
          const total = (o.items ?? []).reduce(
            (acc: number, i: any) => acc + i.qty * i.unitPrice,
            0,
          );
          return `• [${o.status}] ${items} — ${ars(total)} (${o.customerName}, id ${o.id})`;
        });
        for (const n of notices as any[]) {
          lines.push(
            `💬 Aviso de pago${n.amount ? ` ${ars(n.amount)}` : ''}: "${n.message ?? ''}" (confirmalo desde /negocio)`,
          );
        }
        return text(`📦 Pedidos:\n${lines.join('\n')}`);
      },
    );

    add(
      'sync_bambu',
      {
        title: 'Sincronizar impresiones desde Bambu Cloud',
        description:
          'Trae las últimas impresiones de la cuenta de Bambu Cloud (P1S y A1 Mini) y descuenta el filamento usado del stock (también corre solo cada 30 min).',
        inputSchema: {},
      },
      async () => {
        const res = await this.bambu.sync(userId);
        if (!res.created) {
          return text('Sin impresiones nuevas desde el último sync.');
        }
        const lines = (res.results ?? []).map(
          (r: any) => `• ${r.title} — ${Math.round(r.grams ?? 0)}g`,
        );
        return text(
          `Sincronizadas ${res.created} impresiones:\n${lines.join('\n')}` +
            (res.unmatchedGrams > 0
              ? `\n⚠️ ${Math.round(res.unmatchedGrams)}g sin rollo que matchee — asignales color hex a los rollos en /negocio → Filamentos.`
              : ''),
        );
      },
    );
  }

}
