/**
 * Helpers puros para las tools MCP de objetivos: encontrar por nombre, traducir
 * argumentos (español) al contrato de GoalService y dar formato de texto.
 * Sin Prisma ni servicios, para testearlos sin levantar el server MCP.
 */
import { daysBetween } from '../goal/goal-progress';

export const PLAZO_MAP = {
  corto: 'short',
  mediano: 'medium',
  largo: 'long',
  vida: 'life',
} as const;

export const MEDIDA_MAP = {
  hecho: 'boolean',
  numero: 'number',
  pasos: 'checklist',
  constancia: 'habit',
  peso: 'weight',
  plata: 'money',
} as const;

export const ESTADO_MAP = {
  activo: 'active',
  pausado: 'paused',
  logrado: 'achieved',
  archivado: 'archived',
} as const;

const PLAZO_LABEL: Record<string, string> = {
  short: 'corto plazo',
  medium: 'mediano plazo',
  long: 'largo plazo',
  life: 'de vida',
};
const PACE_LABEL: Record<string, string> = {
  achieved: 'logrado',
  ahead: 'adelantado',
  on_track: 'en ritmo',
  behind: 'atrasado',
  overdue: 'vencido',
};
const STATUS_TAG: Record<string, string> = {
  paused: ' (pausado)',
  achieved: ' ✓ logrado',
  archived: ' (archivado)',
};
const SESSION_LABEL: Record<string, string> = {
  planned: 'agendada',
  done: 'fui',
  missed: 'no fui',
};

const normalize = (s: string) =>
  (s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim();

const num = (n: number) => String(Math.round(n * 10) / 10);

// ── Buscar por nombre ───────────────────────────────────────────

export interface FlatGoal {
  goal: any;
  path: string;
}

/** Todos los objetivos y metas del arbol, con su camino ("Estudiar › Física"). */
export function flattenGoals(tree: any[], prefix = ''): FlatGoal[] {
  return tree.flatMap((goal) => {
    const path = prefix ? `${prefix} › ${goal.name}` : goal.name;
    return [{ goal, path }, ...flattenGoals(goal.children ?? [], path)];
  });
}

const options = (lines: string[]) =>
  lines.slice(0, 10).map((l) => `\n• ${l}`).join('') +
  (lines.length > 10 ? `\n(y ${lines.length - 10} más)` : '');

/**
 * Un objetivo o meta por id, nombre exacto o parte del nombre. Si hay mas de
 * uno NO adivina: devuelve el error con los candidatos y sus ids.
 */
export function resolveGoal(
  tree: any[],
  query: string,
  opts: { exact?: boolean } = {},
): { goal: any; path: string } | { error: string } {
  const all = flattenGoals(tree);
  const byId = all.find((x) => x.goal.id === String(query ?? '').trim());
  if (byId) return byId;

  const q = normalize(query);
  if (!q) return { error: 'Decime el nombre del objetivo.' };
  const exact = all.filter((x) => normalize(x.goal.name) === q);
  const partial = all.filter((x) => normalize(x.goal.name).includes(q));

  if (opts.exact && !exact.length) {
    return {
      error:
        `Necesito el nombre exacto (o el id) del objetivo.` +
        (partial.length
          ? ` Parecidos:${options(partial.map((x) => `${x.path} (id ${x.goal.id})`))}`
          : ` No encontré "${query}".`),
    };
  }

  let hits = exact.length ? exact : partial;
  if (hits.length > 1) {
    const alive = hits.filter((x) => x.goal.status !== 'archived');
    if (alive.length) hits = alive;
  }
  if (hits.length === 1) return hits[0];
  if (hits.length === 0)
    return {
      error: `No encontré un objetivo "${query}". Usá list_objetivos para ver los que hay.`,
    };
  return {
    error: `Hay ${hits.length} objetivos que coinciden con "${query}". Repetí con el id:${options(
      hits.map((x) => `${x.path} (id ${x.goal.id})`),
    )}`,
  };
}

/** Lo mismo para cualquier lista (habitos, tareas, proyectos, descarga). */
export function matchByName<T extends { id: string }>(
  items: T[],
  query: string,
  label: (x: T) => string,
): { item: T } | { error: string } {
  const byId = items.find((x) => x.id === String(query ?? '').trim());
  if (byId) return { item: byId };
  const q = normalize(query);
  if (!q) return { error: 'Falta decir cuál.' };
  const exact = items.filter((x) => normalize(label(x)) === q);
  const hits = exact.length
    ? exact
    : items.filter((x) => normalize(label(x)).includes(q));
  if (hits.length === 1) return { item: hits[0] };
  if (hits.length === 0) return { error: `No encontré "${query}".` };
  return {
    error: `Hay ${hits.length} que coinciden con "${query}". Repetí con el id:${options(
      hits.map((x) => `${label(x)} (id ${x.id})`),
    )}`,
  };
}

// ── Argumentos → GoalService ────────────────────────────────────

/** Plazo que le corresponde a una fecha limite (mismos cortes que la app). */
export function suggestHorizon(today: string, targetDate: string): string {
  const days = daysBetween(today, targetDate);
  if (days <= 92) return 'short';
  if (days <= 366) return 'medium';
  if (days <= 2010) return 'long';
  return 'life';
}

export interface GoalMcpArgs {
  nombre?: string;
  plazo?: keyof typeof PLAZO_MAP;
  area?: string;
  medida?: keyof typeof MEDIDA_MAP;
  unidad?: string;
  valor_inicial?: number;
  meta?: number;
  fecha_inicio?: string;
  fecha_limite?: string;
  quitar_fecha?: boolean;
  emoji?: string;
  por_que?: string;
  descripcion?: string;
  en_calendario?: boolean;
  contar_sesiones?: boolean;
  estado?: keyof typeof ESTADO_MAP;
  orden?: number;
  clave_externa?: string;
}

/**
 * Solo los campos que se pasaron. `existing` es el objetivo actual al editar:
 * define a donde va `meta` cuando no se cambia la medida.
 */
export function buildGoalDataFromMcpArgs(
  a: GoalMcpArgs,
  existing?: any,
): { data: Record<string, any> } | { error: string } {
  const data: Record<string, any> = {};
  const metric: string | undefined = a.medida
    ? MEDIDA_MAP[a.medida]
    : existing?.metricType;
  const usesValue = metric === 'number' || metric === 'weight';

  if (a.nombre !== undefined) data.name = a.nombre;
  if (a.plazo) data.horizon = PLAZO_MAP[a.plazo];
  if (a.area !== undefined) data.area = a.area;
  if (a.medida) data.metricType = metric;
  if (a.unidad !== undefined) data.unit = a.unidad;
  else if (a.medida === 'peso') data.unit = 'kg';

  if (a.valor_inicial !== undefined) {
    if (!usesValue)
      return {
        error:
          'valor_inicial solo va con medida "numero" o "peso" (en un fondo, lo ya ahorrado se carga con valor_actual al crearlo o con log_contribucion).',
      };
    data.startValue = a.valor_inicial;
  }
  if (a.meta !== undefined) {
    if (metric === 'money') data.targetUsd = a.meta;
    else if (usesValue) data.targetValue = a.meta;
    else
      return {
        error:
          'Un valor de meta solo va con medida "numero", "peso" o "plata". Decime cómo se mide.',
      };
  }
  if (a.medida) {
    const target =
      metric === 'money'
        ? (data.targetUsd ?? existing?.targetUsd ?? 0) > 0
        : !usesValue || (data.targetValue ?? existing?.targetValue) != null;
    if (!target)
      return { error: `Con medida "${a.medida}" falta la meta (el valor al que querés llegar).` };
  }

  if (a.fecha_inicio !== undefined) data.startDate = a.fecha_inicio;
  if (a.quitar_fecha) data.targetDate = null;
  else if (a.fecha_limite !== undefined) data.targetDate = a.fecha_limite;
  if (a.emoji !== undefined) data.emoji = a.emoji;
  if (a.por_que !== undefined) data.why = a.por_que;
  if (a.descripcion !== undefined) data.description = a.descripcion;
  if (a.en_calendario !== undefined) data.calendarSync = a.en_calendario;
  if (a.contar_sesiones !== undefined) {
    if (a.contar_sesiones && metric !== 'number')
      return { error: 'contar_sesiones solo va en un objetivo con medida "numero".' };
    data.sessionsCount = a.contar_sesiones;
  }
  if (a.estado) data.status = ESTADO_MAP[a.estado];
  if (a.orden !== undefined) data.order = a.orden;
  if (a.clave_externa !== undefined) data.externalKey = a.clave_externa;
  return { data };
}

// ── Formato ─────────────────────────────────────────────────────

/** El avance en las unidades del objetivo. */
function metricText(g: any): string {
  const unit = g.unit ? ` ${g.unit}` : '';
  switch (g.metricType) {
    case 'money':
      return `USD ${Math.round(g.currentUsd)} de ${Math.round(g.targetUsd)}`;
    case 'number':
      return g.targetValue == null
        ? ''
        : `${num(g.currentValue ?? g.startValue ?? 0)} de ${num(g.targetValue)}${unit}`;
    case 'weight':
      if (g.targetValue == null) return '';
      return g.currentValue == null
        ? `meta ${num(g.targetValue)} kg, sin registros de peso`
        : `${num(g.currentValue)} kg → ${num(g.targetValue)} kg`;
    case 'checklist': {
      const total = g.counts.children + g.counts.tasks;
      return total === 0
        ? 'sin metas ni tareas todavía'
        : `${g.counts.childrenDone + g.counts.tasksDone} de ${total} pasos`;
    }
    case 'habit':
      return g.adherence == null
        ? 'sin hábitos con datos todavía'
        : `constancia ${num(g.adherence)}% (30 días)`;
    default:
      return g.status === 'achieved' ? '' : 'pendiente';
  }
}

/** Una linea: nombre, avance, ritmo y fecha limite. */
export function formatGoalLine(g: any): string {
  const parts: string[] = [];
  if (g.metricType !== 'boolean') parts.push(`${num(g.percent ?? 0)}%`);
  const metric = metricText(g);
  if (metric) parts.push(metric);
  const pace = g.status === 'active' ? PACE_LABEL[g.pace?.status] : null;
  if (pace) parts.push(pace);
  if (g.targetDate) {
    const d = g.pace?.daysRemaining;
    const left =
      d == null || g.status !== 'active'
        ? ''
        : d >= 0
          ? ` (faltan ${d} días)`
          : ` (hace ${-d} días)`;
    parts.push(`fecha límite ${g.targetDate}${left}`);
  }
  parts.push(PLAZO_LABEL[g.horizon] ?? g.horizon);
  if (g.area) parts.push(g.area);
  return `${g.emoji ? g.emoji + ' ' : ''}${g.name}${STATUS_TAG[g.status] ?? ''} — ${parts.join(' · ')}`;
}

/** Arbol de objetivos con sus metas anidadas. */
export function formatGoalTree(tree: any[], includeArchived = false, depth = 0): string {
  return tree
    .filter((g) => includeArchived || g.status !== 'archived')
    .map((g) => {
      const line = `${'   '.repeat(depth)}${depth ? '· ' : ''}${formatGoalLine(g)}`;
      const kids = formatGoalTree(g.children ?? [], includeArchived, depth + 1);
      return kids ? `${line}\n${kids}` : line;
    })
    .join('\n');
}

export function formatSession(s: any): string {
  return `${s.date} ${s.time} ${s.title}${s.durationMin ? ` (${s.durationMin} min)` : ''}${
    s.location ? ` en ${s.location}` : ''
  } — ${SESSION_LABEL[s.status] ?? s.status}${s.note ? `: ${s.note}` : ''} (id ${s.id})`;
}

const MAX_ROWS = 15;

/** Un objetivo entero, con los ids de registros y sesiones para poder editarlos. */
export function formatGoalDetail(d: any): string {
  const lines: string[] = [];
  const section = (title: string, rows: string[], hidden = 0) => {
    if (!rows.length) return;
    lines.push('', `${title}:`, ...rows.map((r) => `  ${r}`));
    if (hidden > 0) lines.push(`  (y ${hidden} más)`);
  };

  if (d.ancestors?.length)
    lines.push(`${d.ancestors.map((a: any) => a.name).join(' › ')} ›`);
  lines.push(`${formatGoalLine(d)} (id ${d.id})`);
  if (d.why) lines.push(`Para qué: ${d.why}`);
  if (d.description) lines.push(d.description);
  if (d.sessionsCount) lines.push('El avance cuenta las sesiones marcadas "fui".');
  if (d.externalKey) lines.push(`Clave externa: ${d.externalKey}`);

  const kids = (d.children ?? []) as any[];
  if (kids.length) lines.push('', 'Metas:', formatGoalTree(kids, true, 1));
  section('Hábitos', (d.habits ?? []).map((h: any) =>
    `${h.name}${h.adherence == null ? '' : ` — ${num(h.adherence)}% en 30 días`}`));
  section('Tareas', (d.tasks ?? []).map((t: any) =>
    `${t.completed ? '✓' : '○'} ${t.title}${t.dueDate ? ` (${t.dueDate})` : ''}`));
  section('Proyectos', (d.projects ?? []).map((p: any) =>
    `${p.name} — ${p.tasksDone}/${p.tasksTotal} tareas`));

  // Sesiones: lo proximo y lo mas reciente importan mas que el historial viejo.
  const sessions = (d.sessions ?? []) as any[];
  if (sessions.length) {
    const planned = sessions.filter((s) => s.status === 'planned');
    const marked = sessions.filter((s) => s.status !== 'planned').reverse();
    const at = d.attendance;
    const resumen =
      at?.percent != null ? ` (asistencia ${at.percent}%: fui a ${at.done}, falté a ${at.missed})` : '';
    section(`Sesiones agendadas${resumen}`, planned.slice(0, MAX_ROWS).map(formatSession), planned.length - MAX_ROWS);
    section(
      planned.length ? 'Sesiones ya marcadas' : `Sesiones ya marcadas${resumen}`,
      marked.slice(0, MAX_ROWS).map(formatSession),
      marked.length - MAX_ROWS,
    );
  }

  const checkins = (d.checkins ?? []) as any[];
  section('Registros de avance', checkins.slice(0, MAX_ROWS).map((c) =>
    `${c.date}: ${num(c.value)}${d.unit ? ' ' + d.unit : ''}${c.note ? ` — ${c.note}` : ''} (id ${c.id})`),
    checkins.length - MAX_ROWS);
  const contributions = (d.contributions ?? []) as any[];
  section('Aportes', contributions.slice(0, MAX_ROWS).map((c) =>
    `${c.date}: USD ${num(c.amountUsd)}${c.description ? ` — ${c.description}` : ''}`),
    contributions.length - MAX_ROWS);
  return lines.join('\n');
}

/** Una linea de la vista de fechas. */
export function formatTimelineItem(i: any): string {
  const parent = i.rootName && i.rootName !== i.title ? ` [${i.rootName}]` : '';
  const tail = [
    i.percent == null ? null : `${num(i.percent)}%`,
    PACE_LABEL[i.paceStatus] ?? null,
  ].filter(Boolean);
  const kind = i.kind === 'task' ? '○ ' : i.kind === 'meta' ? '· ' : '🎯 ';
  return `${i.date} ${kind}${i.title}${parent}${tail.length ? ` — ${tail.join(', ')}` : ''}`;
}
