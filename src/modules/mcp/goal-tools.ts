import { z } from 'zod';
import { getLocalDateString } from '../../common/utils/date.utils';
import { GoalService, LinkType } from '../goal/goal.service';
import { GoalSessionService } from '../goal/goal-session.service';
import { GoalCalendarService } from '../goal/goal-calendar.service';
import { BrainDumpService } from '../goal/brain-dump.service';
import { GOAL_AREAS, addDays } from '../goal/goal-progress';
import {
  ESTADO_MAP,
  MEDIDA_MAP,
  PLAZO_MAP,
  buildGoalDataFromMcpArgs,
  flattenGoals,
  formatGoalDetail,
  formatGoalLine,
  formatGoalTree,
  formatSession,
  formatTimelineItem,
  matchByName,
  resolveGoal,
  suggestHorizon,
} from './goal-mcp-utils';

/**
 * Tools MCP de Objetivos (misma cobertura que la pantalla /objetivo): arbol de
 * objetivos y metas, avances, vinculos, sesiones, fechas y descarga.
 * Los nombres se resuelven sin adivinar: si hay mas de un match, se piden los ids.
 */
export interface GoalToolsDeps {
  goals: GoalService;
  sessions: GoalSessionService;
  dump: BrainDumpService;
  calendar: GoalCalendarService;
}

type AddTool = (
  name: string,
  config: {
    title?: string;
    description: string;
    inputSchema?: Record<string, z.ZodTypeAny>;
  },
  handler: (args: any) => Promise<any>,
) => void;

const text = (message: string) => ({
  content: [{ type: 'text' as const, text: message }],
});

const keys = <T extends object>(o: T) =>
  Object.keys(o) as [string, ...string[]];

const DIAS = ['lun', 'mar', 'mie', 'jue', 'vie', 'sab', 'dom'] as const; // 0 = lunes
const SESION_ESTADO: Record<string, string> = {
  fui: 'done',
  no_fui: 'missed',
  agendada: 'planned',
};
const DESCARGA_ESTADO: Record<string, string> = {
  pendiente: 'inbox',
  si: 'yes',
  mas_adelante: 'later',
  no: 'no',
};
const TIPO_VINCULO: Record<string, LinkType> = {
  habito: 'habit',
  tarea: 'task',
  proyecto: 'project',
};

/** Id del fondo (objetivo en plata) para imputarle un aporte puntual. */
export async function resolveFund(
  goals: GoalService,
  userId: string,
  objetivo: string,
): Promise<{ id: string } | { error: string }> {
  const r = resolveGoal(
    await goals.getTree(userId, { includeArchived: true }),
    objetivo,
  );
  if ('error' in r) return r;
  // Un aporte a un objetivo sin monto lo daria por logrado al instante.
  if (r.goal.metricType !== 'money')
    return { error: `"${r.goal.name}" no es un fondo en plata: no lleva aportes.` };
  return { id: r.goal.id };
}

export function registerGoalTools(
  add: AddTool,
  userId: string,
  { goals, sessions, dump, calendar }: GoalToolsDeps,
) {
  const find = async (query: string, opts?: { exact?: boolean }) =>
    resolveGoal(await goals.getTree(userId, { includeArchived: true }), query, opts);

  const objetivoArg = z
    .string()
    .describe('Nombre (o parte, o id) del objetivo o meta');

  // Campos comunes de crear y editar.
  const fields = {
    plazo: z
      .enum(keys(PLAZO_MAP))
      .optional()
      .describe('corto (hasta 3 meses), mediano (3 a 12), largo (1 a 5 años), vida'),
    area: z.enum(GOAL_AREAS).optional(),
    medida: z
      .enum(keys(MEDIDA_MAP))
      .optional()
      .describe(
        'Cómo se mide: hecho (se cumple o no) · numero (valor a mano: kilos, materias) · pasos (avanza al cumplir sus metas y tareas) · constancia (% de sus hábitos vinculados en 30 días) · peso (toma los registros de peso) · plata (fondo en USD con aportes)',
      ),
    meta: z
      .number()
      .optional()
      .describe('Valor a alcanzar. Obligatorio con medida numero, peso o plata (USD)'),
    valor_inicial: z
      .number()
      .optional()
      .describe('De dónde arranca (numero o peso). Con peso, por defecto el último registrado'),
    unidad: z.string().optional().describe('Ej: "kg", "materias", "entrevistas"'),
    fecha_inicio: z.string().optional().describe('YYYY-MM-DD'),
    fecha_limite: z.string().optional().describe('YYYY-MM-DD. Va al calendario'),
    emoji: z.string().optional(),
    por_que: z.string().optional().describe('Para qué lo quiere'),
    descripcion: z.string().optional(),
    en_calendario: z
      .boolean()
      .optional()
      .describe('false para que la fecha límite no aparezca en el calendario'),
    contar_sesiones: z
      .boolean()
      .optional()
      .describe('Solo medida numero: el valor sube solo con cada sesión marcada "fui"'),
    clave_externa: z
      .string()
      .optional()
      .describe('Clave para que una app externa reporte el avance (ej "node-bases")'),
  };

  // ── Objetivos y metas ─────────────────────────────────────────

  add(
    'list_objetivos',
    {
      title: 'Listar objetivos',
      description:
        'Lista TODOS los objetivos del usuario (salud, carrera, estudio, plata...) con sus metas adentro, avance, ritmo contra la fecha límite y plazo. Para un objetivo entero con hábitos, tareas, sesiones e historial usá ver_objetivo.',
      inputSchema: {
        plazo: z.enum(keys(PLAZO_MAP)).optional().describe('Solo los que tienen algo en ese plazo'),
        area: z.enum(GOAL_AREAS).optional(),
        incluir_archivados: z.boolean().optional(),
      },
    },
    async (a) => {
      let tree = (await goals.getTree(userId, {
        includeArchived: !!a.incluir_archivados,
      })) as any[];
      if (a.plazo) {
        const h = (PLAZO_MAP as any)[a.plazo];
        tree = tree.filter((g) => (g.horizons ?? [g.horizon]).includes(h));
      }
      if (a.area) {
        tree = tree.filter((g) => flattenGoals([g]).some((x) => x.goal.area === a.area));
      }
      if (!tree.length)
        return text(
          a.plazo || a.area
            ? 'No hay objetivos con ese filtro.'
            : 'No hay objetivos todavía. Se crean con crear_objetivo.',
        );
      return text(
        `Objetivos (${tree.length}):\n${formatGoalTree(tree, !!a.incluir_archivados)}`,
      );
    },
  );

  add(
    'ver_objetivo',
    {
      title: 'Ver un objetivo completo',
      description:
        'Muestra un objetivo o meta entero: avance, para qué, sus metas, hábitos, tareas y proyectos vinculados, sesiones con asistencia, registros de avance y aportes (con los ids que piden las tools de editar y borrar).',
      inputSchema: { objetivo: objetivoArg },
    },
    async (a) => {
      const r = await find(a.objetivo);
      if ('error' in r) return text(r.error);
      const [detail, ses] = await Promise.all([
        goals.getDetail(r.goal.id, userId),
        sessions.list(r.goal.id, userId),
      ]);
      return text(formatGoalDetail({ ...detail, ...ses }));
    },
  );

  add(
    'crear_objetivo',
    {
      title: 'Crear un objetivo o una meta',
      description:
        'Crea un objetivo de cualquier tipo, o una meta adentro de otro objetivo (dentro_de). Para partir un objetivo grande, creá primero el objetivo y después una meta por cada paso, cada una con su fecha y su forma de medirse.',
      inputSchema: {
        nombre: z.string().describe('Qué quiere lograr (ej: "Terminar ingeniería")'),
        dentro_de: z
          .string()
          .optional()
          .describe('Objetivo padre (nombre, parte o id): lo crea como meta de ese objetivo'),
        ...fields,
        valor_actual: z
          .number()
          .optional()
          .describe('Cuánto lleva hoy: medida numero, o USD ya ahorrados con medida plata'),
        desde_descarga: z
          .string()
          .optional()
          .describe('Texto (o id) del ítem de la descarga del que nace: queda vinculado y clasificado como "sí"'),
      },
    },
    async (a) => {
      const medida = a.medida ?? 'hecho';
      const built = buildGoalDataFromMcpArgs({ ...a, medida });
      if ('error' in built) return text(built.error);
      const data: any = built.data;

      if (a.valor_actual !== undefined) {
        if (medida === 'plata') data.currentUsd = a.valor_actual;
        else if (medida === 'numero') data.currentValue = a.valor_actual;
        else return text('valor_actual solo va con medida "numero" o "plata".');
      }

      let parentPath = '';
      if (a.dentro_de) {
        const p = await find(a.dentro_de);
        if ('error' in p) return text(p.error);
        data.parentId = p.goal.id;
        parentPath = p.path;
      }
      if (!data.horizon) {
        data.horizon = a.fecha_limite
          ? suggestHorizon(getLocalDateString(), a.fecha_limite)
          : data.parentId
            ? 'medium'
            : 'long';
      }
      // Antes de crear: que el item exista, para no dejar un objetivo a medio vincular.
      let dumpItem: any = null;
      if (a.desde_descarga) {
        const d = matchByName(
          (await dump.list(userId)) as any[],
          a.desde_descarga,
          (x) => x.content,
        );
        if ('error' in d) return text(`Descarga: ${d.error}`);
        dumpItem = d.item;
      }

      const g = await goals.create(data, userId);
      if (dumpItem) await dump.update(dumpItem.id, userId, { goalId: g.id });
      return text(
        `${parentPath ? `Meta creada en "${parentPath}"` : 'Objetivo creado'}: "${g.name}"` +
          (g.targetDate ? ` (fecha límite ${g.targetDate})` : '') +
          `. id ${g.id}.` +
          (dumpItem ? ' Quedó vinculado al ítem de la descarga.' : '') +
          (medida === 'plata'
            ? ' Ojo: al ser el fondo activo más nuevo, los aportes y el negocio 3D que no aclaren objetivo van a imputarse acá.'
            : ''),
      );
    },
  );

  add(
    'editar_objetivo',
    {
      title: 'Editar, mover, pausar o marcar logrado un objetivo',
      description:
        'Cambia un objetivo o meta. Solo toca los campos que pases. Sirve para marcarlo logrado, pausarlo o archivarlo (estado), cambiar la fecha, la meta o la medida, y moverlo adentro de otro objetivo. El valor actual no se edita acá: usá registrar_avance_objetivo (numero) o log_contribucion (plata).',
      inputSchema: {
        objetivo: objetivoArg,
        nuevo_nombre: z.string().optional(),
        estado: z
          .enum(keys(ESTADO_MAP))
          .optional()
          .describe('logrado = cumplido; activo = reabrir; archivado = esconder sin borrar'),
        ...fields,
        quitar_fecha: z.boolean().optional().describe('true para dejarlo sin fecha límite'),
        mover_a: z.string().optional().describe('Nuevo objetivo padre (nombre, parte o id)'),
        a_primer_nivel: z
          .boolean()
          .optional()
          .describe('true para sacarlo de su padre y que sea un objetivo propio'),
        orden: z.number().int().optional().describe('Posición en la lista (menor = más arriba)'),
      },
    },
    async (a) => {
      const tree = await goals.getTree(userId, { includeArchived: true });
      const r = resolveGoal(tree, a.objetivo);
      if ('error' in r) return text(r.error);
      const { objetivo: _o, nuevo_nombre, mover_a, a_primer_nivel, ...rest } = a;
      const built = buildGoalDataFromMcpArgs({ ...rest, nombre: nuevo_nombre }, r.goal);
      if ('error' in built) return text(built.error);
      const data: any = built.data;

      if (a_primer_nivel) data.parentId = null;
      else if (mover_a) {
        const p = resolveGoal(tree, mover_a);
        if ('error' in p) return text(p.error);
        data.parentId = p.goal.id;
      }
      if (!Object.keys(data).length)
        return text(`No indicaste ningún cambio para "${r.goal.name}". Quedó igual.`);

      await goals.update(r.goal.id, data, userId);
      // Igual que PUT /goals/:id: estos dos cambios mueven el valor actual.
      if (data.sessionsCount !== undefined || data.startValue !== undefined)
        await sessions.recount(r.goal.id, userId);
      return text(
        `Actualizado: ${formatGoalLine(await goals.getDetail(r.goal.id, userId))}`,
      );
    },
  );

  add(
    'borrar_objetivo',
    {
      title: 'Borrar un objetivo o una meta',
      description:
        'Elimina un objetivo CON todas sus metas, registros y sesiones. Es definitivo. Los hábitos, tareas y proyectos vinculados no se borran: quedan sueltos. Si tiene aportes de plata no deja: hay que archivarlo. Si solo terminó o ya no va, mejor editar_objetivo con estado "logrado" o "archivado".',
      inputSchema: {
        objetivo: z.string().describe('Nombre EXACTO (o id) del objetivo o meta'),
        confirmar: z
          .boolean()
          .optional()
          .describe('true para borrar también las metas que tiene adentro'),
      },
    },
    async (a) => {
      const r = await find(a.objetivo, { exact: true });
      if ('error' in r) return text(r.error);
      const inside = flattenGoals(r.goal.children ?? []);
      if (inside.length && !a.confirmar) {
        return text(
          `"${r.goal.name}" tiene ${inside.length} metas adentro que se borran con él: ${inside
            .map((x) => x.path)
            .join('; ')}. Si el usuario está de acuerdo, repetí con confirmar=true.`,
        );
      }
      const res = await goals.remove(r.goal.id, userId);
      return text(
        `Objetivo "${r.goal.name}" eliminado${res.count > 1 ? ` con sus ${res.count - 1} metas` : ''}.`,
      );
    },
  );

  // ── Avances ───────────────────────────────────────────────────

  add(
    'registrar_avance_objetivo',
    {
      title: 'Registrar avance de un objetivo numérico',
      description:
        'Guarda el valor al que llegó hoy (o en otra fecha) en un objetivo con medida "numero" (ej: dominada lastrada, 20 kg). Es el valor TOTAL, no lo que sumó. Al llegar a la meta se marca logrado solo.',
      inputSchema: {
        objetivo: objetivoArg,
        valor: z.number().describe('Valor alcanzado (total, no la diferencia)'),
        nota: z.string().optional(),
        fecha: z.string().optional().describe('YYYY-MM-DD. Por defecto hoy'),
      },
    },
    async (a) => {
      const r = await find(a.objetivo);
      if ('error' in r) return text(r.error);
      const g = r.goal;
      const how: Record<string, string> = {
        money: 'es un fondo: usá log_contribucion con el parámetro objetivo',
        weight: 'toma el peso registrado: usá log_peso',
        habit: 'se mide por constancia: marcá sus hábitos con set_habito',
        checklist: 'avanza al completar sus metas (editar_objetivo, estado logrado) y tareas (completar_tarea)',
        boolean: 'se cumple o no: usá editar_objetivo con estado logrado',
      };
      if (how[g.metricType]) return text(`"${g.name}" ${how[g.metricType]}.`);
      if (g.sessionsCount)
        return text(
          `"${g.name}" cuenta sesiones: marcalas con editar_sesion_objetivo (estado "fui"), el valor sube solo.`,
        );
      const res = await goals.logCheckin(
        g.id,
        { value: a.valor, note: a.nota, date: a.fecha },
        userId,
      );
      const u = g.unit ? ` ${g.unit}` : '';
      return text(
        `Avance registrado en "${res.goal.name}": va ${res.goal.currentValue} de ${res.goal.targetValue}${u}.` +
          (res.goal.status === 'achieved' ? ' 🎉 Meta alcanzada!' : '') +
          ` id ${res.checkin.id}.`,
      );
    },
  );

  add(
    'borrar_avance_objetivo',
    {
      title: 'Borrar un registro de avance',
      description:
        'Borra un registro de avance mal cargado. El valor actual vuelve al registro anterior. El id sale de ver_objetivo.',
      inputSchema: { registro_id: z.string().describe('Id del registro (ver_objetivo)') },
    },
    async (a) => {
      const { goal } = await goals.removeCheckin(a.registro_id, userId);
      return text(
        `Registro borrado. "${goal.name}" queda en ${goal.currentValue ?? 'sin valor'}.`,
      );
    },
  );

  // ── Vinculos ──────────────────────────────────────────────────

  add(
    'vincular_a_objetivo',
    {
      title: 'Vincular un hábito, tarea o proyecto a un objetivo',
      description:
        'Cuelga de un objetivo (o meta) un hábito, una tarea pendiente o un proyecto que ya existe, o lo desvincula. Cada uno puede estar en un solo objetivo: vincularlo a otro lo mueve. Para crearlos primero: crear_habito, crear_tarea, crear_proyecto.',
      inputSchema: {
        tipo: z.enum(['habito', 'tarea', 'proyecto']),
        nombre: z.string().describe('Nombre (o parte, o id) del hábito, tarea o proyecto'),
        objetivo: z.string().optional().describe('Objetivo o meta (nombre, parte o id)'),
        desvincular: z.boolean().optional().describe('true para dejarlo suelto'),
      },
    },
    async (a) => {
      if (!a.objetivo && !a.desvincular)
        return text('Decime a qué objetivo vincularlo, o pasá desvincular=true.');
      const all = await goals.getLinkables(userId);
      const list: { id: string; name: string }[] =
        a.tipo === 'habito'
          ? all.habits
          : a.tipo === 'proyecto'
            ? all.projects
            : all.tasks.map((t: any) => ({ id: t.id, name: t.title }));
      const m = matchByName(list, a.nombre, (x) => x.name);
      if ('error' in m) return text(m.error);

      let target: any = null;
      if (!a.desvincular) {
        const r = await find(a.objetivo);
        if ('error' in r) return text(r.error);
        target = r;
      }
      await goals.setLink(userId, TIPO_VINCULO[a.tipo], m.item.id, target?.goal.id ?? null);
      return text(
        target
          ? `"${m.item.name}" quedó vinculado a "${target.path}".`
          : `"${m.item.name}" quedó sin objetivo.`,
      );
    },
  );

  // ── Sesiones ──────────────────────────────────────────────────

  /** Una sesion por id, o por objetivo + fecha (+ hora si hay varias ese dia). */
  const findSession = async (a: any, fecha: string) => {
    if (a.sesion_id) return { id: a.sesion_id as string };
    if (!a.objetivo) return { error: 'Decime la sesión (sesion_id) o el objetivo y la fecha.' };
    const r = await find(a.objetivo);
    if ('error' in r) return r;
    const { sessions: all } = await sessions.list(r.goal.id, userId);
    const hits = all.filter((s) => s.date === fecha && (!a.hora || s.time === a.hora));
    if (hits.length === 1) return { id: hits[0].id };
    return {
      error: hits.length
        ? `Hay ${hits.length} sesiones ese día. Repetí con sesion_id:\n${hits.map(formatSession).join('\n')}`
        : `"${r.goal.name}" no tiene una sesión el ${fecha}${a.hora ? ` a las ${a.hora}` : ''}. Usá ver_objetivo para ver las que hay.`,
    };
  };

  const sessionRef = {
    objetivo: z.string().optional().describe('Objetivo de la sesión (si no tenés el id)'),
    hora: z.string().optional().describe('Hora actual HH:MM, si hay más de una ese día'),
    sesion_id: z.string().optional().describe('Id de la sesión (ver_objetivo)'),
  };

  add(
    'agendar_sesiones_objetivo',
    {
      title: 'Agendar sesiones de un objetivo',
      description:
        'Agenda turnos con día y hora para un objetivo (kinesiología, clase, entrenamiento). Una sola sesión, o una serie con dias + semanas (máximo 60 por vez). Cada una aparece en el calendario y en Google Calendar si está conectado.',
      inputSchema: {
        objetivo: objetivoArg,
        titulo: z.string().describe('Ej: "Kinesiología"'),
        fecha: z.string().describe('YYYY-MM-DD de la sesión, o desde cuándo arranca la serie'),
        hora: z.string().describe('HH:MM, hora Argentina'),
        duracion_min: z.number().optional().describe('Minutos. Por defecto 60'),
        lugar: z.string().optional(),
        dias: z.array(z.enum(DIAS)).optional().describe('Serie: qué días se repite'),
        semanas: z.number().int().optional().describe('Serie: durante cuántas semanas'),
      },
    },
    async (a) => {
      if (a.semanas > 1 && !a.dias?.length)
        return text('Para una serie decime también qué días se repite (dias).');
      const r = await find(a.objetivo);
      if ('error' in r) return text(r.error);
      const created = await sessions.create(
        r.goal.id,
        {
          title: a.titulo,
          date: a.fecha,
          time: a.hora,
          durationMin: a.duracion_min,
          location: a.lugar,
          weekdays: (a.dias ?? []).map((d: any) => DIAS.indexOf(d)),
          weeks: a.semanas,
        },
        userId,
      );
      const last = created[created.length - 1];
      return text(
        created.length === 1
          ? `Sesión agendada en "${r.goal.name}": ${formatSession(last)}.`
          : `${created.length} sesiones agendadas en "${r.goal.name}": "${a.titulo}" a las ${a.hora}, del ${created[0].date} al ${last.date}.`,
      );
    },
  );

  add(
    'editar_sesion_objetivo',
    {
      title: 'Marcar fui / no fui, o mover una sesión',
      description:
        'Marca si fue o no a una sesión de un objetivo, la mueve de día u hora, o le cambia título, lugar, duración o nota. Se identifica por sesion_id, o por objetivo + fecha (por defecto la de hoy).',
      inputSchema: {
        ...sessionRef,
        fecha: z.string().optional().describe('Fecha actual de la sesión YYYY-MM-DD. Por defecto hoy'),
        estado: z
          .enum(['fui', 'no_fui', 'agendada'])
          .optional()
          .describe('agendada = desmarcarla'),
        nueva_fecha: z.string().optional().describe('YYYY-MM-DD'),
        nueva_hora: z.string().optional().describe('HH:MM'),
        titulo: z.string().optional(),
        duracion_min: z.number().optional(),
        lugar: z.string().optional(),
        nota: z.string().optional().describe('Ej: "dolió menos al bajar"'),
      },
    },
    async (a) => {
      const data: any = {};
      if (a.estado) data.status = SESION_ESTADO[a.estado];
      if (a.nueva_fecha !== undefined) data.date = a.nueva_fecha;
      if (a.nueva_hora !== undefined) data.time = a.nueva_hora;
      if (a.titulo !== undefined) data.title = a.titulo;
      if (a.duracion_min !== undefined) data.durationMin = a.duracion_min;
      if (a.lugar !== undefined) data.location = a.lugar;
      if (a.nota !== undefined) data.note = a.nota;
      if (!Object.keys(data).length)
        return text('No indicaste ningún cambio para la sesión. Quedó igual.');

      const s = await findSession(a, a.fecha || getLocalDateString());
      if ('error' in s) return text(s.error);
      return text(
        `Sesión actualizada: ${formatSession(await sessions.update(s.id, data, userId))}.`,
      );
    },
  );

  add(
    'borrar_sesion_objetivo',
    {
      title: 'Borrar una sesión',
      description:
        'Elimina una sesión de un objetivo y su evento del calendario. Si solo faltó, usá editar_sesion_objetivo con estado "no_fui". Se identifica por sesion_id, o por objetivo + fecha.',
      inputSchema: {
        ...sessionRef,
        fecha: z.string().optional().describe('Fecha de la sesión YYYY-MM-DD'),
      },
    },
    async (a) => {
      if (!a.sesion_id && !a.fecha)
        return text('Para borrar decime cuál: sesion_id, o el objetivo y la fecha.');
      const s = await findSession(a, a.fecha);
      if ('error' in s) return text(s.error);
      await sessions.remove(s.id, userId);
      return text('Sesión borrada, también del calendario.');
    },
  );

  // ── Fechas y calendario ───────────────────────────────────────

  add(
    'fechas_objetivos',
    {
      title: 'Fechas límite de los objetivos',
      description:
        'Todo lo que tiene fecha, en orden: fechas límite de objetivos y metas activos, y tareas pendientes vinculadas, con su avance y ritmo. Incluye lo vencido.',
      inputSchema: {
        proximos_dias: z.number().int().optional().describe('Solo hasta dentro de N días'),
      },
    },
    async (a) => {
      let items = (await goals.getTimeline(userId)) as any[];
      if (a.proximos_dias != null) {
        const until = addDays(getLocalDateString(), a.proximos_dias);
        items = items.filter((i) => i.date <= until);
      }
      if (!items.length) return text('No hay fechas límite en ese rango.');
      return text(
        `Fechas (hoy es ${getLocalDateString()}):\n${items.map(formatTimelineItem).join('\n')}`,
      );
    },
  );

  add(
    'resync_calendario_objetivos',
    {
      title: 'Re-subir las fechas de objetivos al calendario',
      description:
        'Vuelve a subir al calendario (y a Google si está conectado) las fechas límite de los objetivos. Solo hace falta si se conectó Google después de cargarlos o si falta alguna.',
    },
    async () => {
      const { synced } = await calendar.resyncAll(userId);
      return text(`Calendario al día: ${synced} objetivos con fecha límite.`);
    },
  );

  // ── Descarga ──────────────────────────────────────────────────

  const findDump = async (query: string) =>
    matchByName((await dump.list(userId)) as any[], query, (x) => x.content);
  const dumpLabel = (status: string) =>
    Object.keys(DESCARGA_ESTADO)
      .find((k) => DESCARGA_ESTADO[k] === status)
      ?.replace('_', ' ') ?? status;

  add(
    'list_descarga',
    {
      title: 'Ver la descarga',
      description:
        'Lista la descarga: todo lo que el usuario quiere, escrito sin filtro, con su clasificación (pendiente de decidir, sí, más adelante, no).',
      inputSchema: {
        estado: z.enum(keys(DESCARGA_ESTADO)).optional().describe('Solo los de ese estado'),
      },
    },
    async (a) => {
      let items = (await dump.list(userId)) as any[];
      if (a.estado) items = items.filter((i) => i.status === DESCARGA_ESTADO[a.estado]);
      if (!items.length) return text('La descarga está vacía.');
      return text(
        `Descarga (${items.length}):\n${items
          .map(
            (i) =>
              `• [${dumpLabel(i.status)}] ${i.content}${i.goal ? ` → ${i.goal.name}` : ''} (id ${i.id})`,
          )
          .join('\n')}`,
      );
    },
  );

  add(
    'agregar_descarga',
    {
      title: 'Agregar a la descarga',
      description:
        'Guarda en la descarga cosas que el usuario quiere hacer o lograr, para decidir después. Un ítem por línea.',
      inputSchema: { texto: z.string().describe('Un ítem por línea') },
    },
    async (a) => {
      const created = await dump.add(userId, a.texto);
      return text(
        `${created.length} en la descarga: ${created.map((i: any) => i.content).join('; ')}.`,
      );
    },
  );

  add(
    'editar_descarga',
    {
      title: 'Clasificar o corregir un ítem de la descarga',
      description:
        'Clasifica un ítem (si, mas_adelante, no, pendiente), le corrige el texto o lo vincula a un objetivo que ya existe. Para convertirlo en un objetivo nuevo: crear_objetivo con desde_descarga.',
      inputSchema: {
        item: z.string().describe('Texto (o parte, o id) del ítem'),
        estado: z.enum(keys(DESCARGA_ESTADO)).optional(),
        nuevo_texto: z.string().optional(),
        objetivo: z.string().optional().describe('Objetivo existente al que corresponde'),
      },
    },
    async (a) => {
      const d = await findDump(a.item);
      if ('error' in d) return text(d.error);
      const data: any = {};
      if (a.estado) data.status = DESCARGA_ESTADO[a.estado];
      if (a.nuevo_texto !== undefined) data.content = a.nuevo_texto;
      if (a.objetivo) {
        const r = await find(a.objetivo);
        if ('error' in r) return text(r.error);
        data.goalId = r.goal.id;
      }
      if (!Object.keys(data).length)
        return text('No indicaste ningún cambio para el ítem. Quedó igual.');
      const u: any = await dump.update(d.item.id, userId, data);
      return text(
        `Descarga actualizada: [${dumpLabel(u.status)}] ${u.content}${u.goal ? ` → ${u.goal.name}` : ''}.`,
      );
    },
  );

  add(
    'borrar_descarga',
    {
      title: 'Borrar un ítem de la descarga',
      description:
        'Elimina un ítem de la descarga. Si decidió que no, mejor editar_descarga con estado "no": queda guardado como decisión tomada.',
      inputSchema: { item: z.string().describe('Texto (o parte, o id) del ítem') },
    },
    async (a) => {
      const d = await findDump(a.item);
      if ('error' in d) return text(d.error);
      await dump.remove(d.item.id, userId);
      return text(`Borrado de la descarga: "${d.item.content}".`);
    },
  );
}
