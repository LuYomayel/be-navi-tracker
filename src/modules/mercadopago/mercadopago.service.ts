import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../config/prisma.service';
import { ExpenseCategorizerService } from '../expenses/expense-categorizer.service';
import {
  getLocalDateString,
  toLocalDateString,
} from '../../common/utils/date.utils';

/**
 * Sync de gastos desde el reporte "Todas las transacciones" de Mercado Pago.
 *
 * Flujo: crear reporte por API → esperar generación → descargar CSV →
 * clasificar filas → crear gastos (source 'mercadopago') con dedup doble:
 * por id de transacción de MP (externalId) y heurística contra cargas manuales.
 *
 * Requiere MP_ACCESS_TOKEN (credencial de producción de la cuenta REAL) en el
 * .env. Sin token el módulo queda deshabilitado (el cron no hace nada).
 */

const MP_API = 'https://api.mercadopago.com/v1/account/settlement_report';
const MP_BASE = 'https://api.mercadopago.com';

export type MpRow = Record<string, string>;

export interface MpMovement {
  kind: 'gasto' | 'ingreso' | 'tarjeta' | 'skip';
  reason?: string;
  date: string; // YYYY-MM-DD (ART)
  amount: number; // siempre positivo
  description: string;
  sourceId: string;
  /** Nombre real de quien pagó (columna PAYER_NAME). En los gastos es uno mismo. */
  payerName?: string;
}

/**
 * Lo que agrega la API de pagos (/v1/payments/:id) a una fila del reporte:
 * el reporte no trae la contraparte, la API sí (solo su apodo de MP, no el
 * nombre real; verificado 2026-12-11 con 173 filas reales).
 */
export interface MpPaymentInfo {
  operationType: string | null; // money_transfer · regular_payment · recurring_payment · account_fund
  paymentTypeId?: string | null; // account_money · credit_card · debit_card · bank_transfer
  description: string | null;
  counterpartyName: string | null; // apodo de MP del destinatario (gasto) o del pagador (ingreso)
  selfTransfer: boolean; // plata que entra desde una cuenta propia
}

export interface MpSyncSummary {
  from: string;
  to: string;
  dryRun: boolean;
  imported: number;
  skipped: number;
  ingresosDetectados: { date: string; amount: number; description: string }[];
  detalles: {
    accion: 'importado' | 'salteado';
    motivo?: string;
    date: string;
    amount: number;
    description: string;
  }[];
}

/** Parsea el CSV del reporte (separador ';', primera fila = headers). */
export function parseSettlementCsv(csv: string): MpRow[] {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = lines[0].split(';').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const values = line.split(';');
    const row: MpRow = {};
    headers.forEach((h, i) => {
      row[h] = (values[i] ?? '').trim();
    });
    return row;
  });
}

function parseAmount(raw: string | undefined): number {
  if (!raw) return 0;
  const n = parseFloat(raw.replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

// Retiros a cuenta bancaria propia: no son gastos, es mover tu propia plata
const SELF_TYPES = new Set(['WITHDRAWAL', 'WITHDRAWAL_CANCEL']);

// Transferencias a cuentas bancarias (CBU): el reporte NO trae la contraparte,
// así que no se puede distinguir "me mandé plata a mi banco" de "le pagué a
// alguien por CBU". Verificado 2026-08-06 con datos reales: el dry-run habría
// importado $1.16M de transferencias propias. Se saltean y se reportan para
// carga manual de las que sí sean gastos.
const BANK_TRANSFER_TYPES = new Set(['PAYOUT', 'PAYOUTS']);

/** Clasifica una fila del reporte en gasto / ingreso / skip (con motivo). */
export function classifyRow(row: MpRow): MpMovement {
  const net =
    parseAmount(row.SETTLEMENT_NET_AMOUNT) ||
    parseAmount(row.TRANSACTION_AMOUNT);
  const date = row.TRANSACTION_DATE
    ? toLocalDateString(new Date(row.TRANSACTION_DATE))
    : getLocalDateString();
  const description =
    [row.DESCRIPTION, row.TRANSACTION_TYPE, row.PAYMENT_METHOD]
      .filter(Boolean)
      .slice(0, 1)
      .join('') || 'Movimiento MP';
  const base = {
    date,
    amount: Math.abs(net),
    description: `${description} (MP)`,
    sourceId: row.SOURCE_ID || '',
    payerName: row.PAYER_NAME || undefined,
  };

  if (SELF_TYPES.has(row.TRANSACTION_TYPE)) {
    return {
      ...base,
      kind: 'skip',
      reason: 'retiro/transferencia a cuenta propia',
    };
  }
  if (BANK_TRANSFER_TYPES.has(row.TRANSACTION_TYPE) && net < 0) {
    return {
      ...base,
      kind: 'skip',
      reason:
        'transferencia a cuenta bancaria (CBU) — puede ser tuya; si es un gasto real cargalo a mano',
    };
  }
  // Consumos con tarjeta de CRÉDITO: la plata sale recién al pagar el resumen
  // → deuda del próximo resumen (tarjeta-pendiente), no gasto del mes
  if (
    net < 0 &&
    (row.PAYMENT_METHOD_TYPE === 'credit_card' ||
      row.PAYMENT_METHOD_TYPE === 'prepaid_card')
  ) {
    return { ...base, kind: 'tarjeta' };
  }
  if (net < 0) return { ...base, kind: 'gasto' };
  if (net > 0) return { ...base, kind: 'ingreso' };
  return { ...base, kind: 'skip', reason: 'monto cero' };
}

// Descripciones de MP que no dicen nada (transferencias, DEBIN)
const USELESS_DESCRIPTIONS = new Set(['varios', 'bank transfer', 'pago debin']);

/**
 * Descripción legible con la contraparte: "Transferencia a X (MP)",
 * "Dlo*pedidosya compra · X (MP)", "Transferencia de Ramon Robledo (MP)".
 * Sin info de la API (rendimientos, PAYOUTS a CBU) queda la del reporte.
 */
export function describeMovement(
  m: MpMovement,
  info: MpPaymentInfo | null,
): string {
  if (!info) return m.description;
  const raw = info.description?.trim() || '';
  const desc = raw && !USELESS_DESCRIPTIONS.has(raw.toLowerCase()) ? raw : null;
  const outgoing = m.kind !== 'ingreso';

  if (!outgoing && info.selfTransfer)
    return 'Transferencia desde tu cuenta (MP)';
  const who = outgoing
    ? info.counterpartyName
    : m.payerName || info.counterpartyName;

  if (info.operationType === 'money_transfer') {
    if (!who) return m.description;
    return outgoing
      ? `Transferencia a ${who} (MP)`
      : `Transferencia de ${who} (MP)`;
  }
  if (desc && who) return `${desc} · ${who} (MP)`;
  if (desc) return `${desc} (MP)`;
  if (who) return outgoing ? `Pago a ${who} (MP)` : `Cobro de ${who} (MP)`;
  return m.description;
}

/** Suma días a una fecha YYYY-MM-DD (aritmética en UTC, sin corrimientos de TZ). */
function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Rango [from, to) que le falta importar al cron. Arranca donde terminó la
 * última corrida real exitosa (así se recuperan los días perdidos por caídas
 * del server o timeouts de MP), con tope de `maxDays` hacia atrás.
 * null = hoy ya está sincronizado.
 */
export function nextSyncRange(
  today: string,
  lastSuccessTo: string | null,
  maxDays = 14,
): { from: string; to: string } | null {
  const floor = addDays(today, -maxDays);
  let from = lastSuccessTo ?? addDays(today, -1);
  if (from < floor) from = floor;
  if (from >= today) return null;
  return { from, to: today };
}

@Injectable()
export class MercadoPagoService {
  private readonly logger = new Logger(MercadoPagoService.name);

  constructor(
    private prisma: PrismaService,
    private categorizer: ExpenseCategorizerService,
  ) {}

  isEnabled(): boolean {
    return !!process.env.MP_ACCESS_TOKEN;
  }

  private headers() {
    return {
      Authorization: `Bearer ${process.env.MP_ACCESS_TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json',
    };
  }

  private sleep(ms: number) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** Día ART (YYYY-MM-DD) → instante UTC en que arranca ese día (ART = UTC-3). */
  private artDayToUtc(day: string): string {
    return `${day}T03:00:00Z`;
  }

  /**
   * Sync de un rango de días ART [from, to): crea el reporte en MP, espera la
   * generación, descarga el CSV e importa los gastos nuevos.
   */
  async sync(opts: {
    from?: string;
    to?: string;
    dryRun?: boolean;
    pollIntervalMs?: number;
    maxPolls?: number;
  }): Promise<MpSyncSummary> {
    if (!this.isEnabled()) {
      throw new BadRequestException(
        'Falta MP_ACCESS_TOKEN en el .env — el sync de Mercado Pago está deshabilitado',
      );
    }
    const user = await this.resolveUser();
    const to = opts.to || getLocalDateString();
    const from = opts.from || to;
    const dryRun = !!opts.dryRun;
    // MP tarda hasta ~6 min en generar el reporte (medido 2026-12-10/11 a las
    // 07:20): con 5 min de espera el cron se rendía justo antes. Tope: 20 min.
    const pollIntervalMs = opts.pollIntervalMs ?? 15_000;
    const maxPolls = opts.maxPolls ?? 80;

    const summary: MpSyncSummary = {
      from,
      to,
      dryRun,
      imported: 0,
      skipped: 0,
      ingresosDetectados: [],
      detalles: [],
    };

    try {
      const csv = await this.fetchReportCsv(from, to, pollIntervalMs, maxPolls);
      const movements = parseSettlementCsv(csv).map(classifyRow);

      const nicknames = new Map<string, Promise<string | null>>();

      for (const m of movements) {
        if (m.kind === 'skip') {
          summary.skipped++;
          summary.detalles.push({
            accion: 'salteado',
            motivo: m.reason,
            date: m.date,
            amount: m.amount,
            description: m.description,
          });
          continue;
        }

        if (m.kind === 'ingreso') {
          const info = await this.fetchPaymentInfo(m, nicknames);
          summary.ingresosDetectados.push({
            date: m.date,
            amount: m.amount,
            description: describeMovement(m, info),
          });
          continue;
        }

        // gasto / tarjeta: dedup ANTES de consultar la API (no gastar llamadas)
        const externalId = `mp:${m.sourceId}`;
        const already = await this.prisma.expense.findFirst({
          where: { userId: user.id, externalId },
        });
        if (already) {
          summary.skipped++;
          summary.detalles.push({
            accion: 'salteado',
            motivo: 'ya importado (externalId)',
            date: m.date,
            amount: m.amount,
            description: m.description,
          });
          continue;
        }

        const info = await this.fetchPaymentInfo(m, nicknames);
        const description = describeMovement(m, info);
        // El tipo de pago real sale de la API: el reporte puede no traer
        // PAYMENT_METHOD_TYPE (la config de la cuenta tiene 8 columnas)
        const isCard =
          m.kind === 'tarjeta' ||
          info?.paymentTypeId === 'credit_card' ||
          info?.paymentTypeId === 'prepaid_card';

        if (isCard) {
          if (!dryRun) {
            const sug = await this.categorizer
              .categorize(user.id, description)
              .catch(() => null);
            await this.prisma.expense.create({
              data: {
                userId: user.id,
                date: m.date,
                amount: m.amount,
                description,
                categoryId: sug?.categoryId || null,
                source: 'tarjeta-pendiente',
                externalId,
              },
            });
          }
          summary.detalles.push({
            accion: 'importado',
            motivo: 'consumo de tarjeta → próximo resumen (no gasto del mes)',
            date: m.date,
            amount: m.amount,
            description,
          });
          continue;
        }

        // Heurística anti-duplicado con cargas manuales: mismo día + monto
        const manualDup = await this.prisma.expense.findFirst({
          where: {
            userId: user.id,
            date: m.date,
            amount: m.amount,
            externalId: null,
          },
        });
        if (manualDup) {
          summary.skipped++;
          summary.detalles.push({
            accion: 'salteado',
            motivo: `posible duplicado manual ("${manualDup.description}")`,
            date: m.date,
            amount: m.amount,
            description,
          });
          continue;
        }

        // Categorización completa: reglas → historial → IA con umbral
        const sug = await this.categorizer
          .categorize(user.id, description)
          .catch(() => null);

        if (!dryRun) {
          await this.prisma.expense.create({
            data: {
              userId: user.id,
              date: m.date,
              amount: m.amount,
              description,
              categoryId: sug?.categoryId || null,
              source: 'mercadopago',
              externalId,
            },
          });
        }
        summary.imported++;
        summary.detalles.push({
          accion: 'importado',
          date: m.date,
          amount: m.amount,
          description,
        });
      }

      await this.logRun(user.id, summary, null);
      return summary;
    } catch (error) {
      await this.logRun(user.id, summary, (error as Error).message).catch(
        () => undefined,
      );
      throw error;
    }
  }

  /**
   * Busca el pago en /v1/payments/:id para saber quién recibió (o mandó) la
   * plata y con qué medio. Nunca rompe el sync: ante cualquier error → null.
   * Los PAYOUTS a CBU y los rendimientos dan 404 (no son pagos).
   */
  async fetchPaymentInfo(
    m: MpMovement,
    nicknames: Map<string, Promise<string | null>>,
  ): Promise<MpPaymentInfo | null> {
    if (!m.sourceId) return null;
    try {
      const res = await fetch(`${MP_BASE}/v1/payments/${m.sourceId}`, {
        headers: this.headers(),
      });
      if (!res.ok) return null;
      const p = (await res.json()) as any;
      const outgoing = m.kind !== 'ingreso';
      const collectorId = p.collector?.id ?? p.collector_id ?? null;
      const payerId = p.payer?.id ?? null;
      const selfTransfer =
        !outgoing &&
        payerId != null &&
        collectorId != null &&
        String(payerId) === String(collectorId);
      const counterpartyId = outgoing ? collectorId : payerId;
      // En los ingresos el reporte ya trae el nombre real: no hace falta el apodo
      const needsNickname =
        counterpartyId != null && !selfTransfer && (outgoing || !m.payerName);
      const counterpartyName = needsNickname
        ? await this.lookupNickname(String(counterpartyId), nicknames)
        : null;
      return {
        operationType: p.operation_type ?? null,
        paymentTypeId: p.payment_type_id ?? null,
        description: p.description ?? null,
        counterpartyName,
        selfTransfer,
      };
    } catch {
      return null;
    }
  }

  /** Apodo público de un usuario de MP (/users/:id), cacheado por sync. */
  private lookupNickname(
    id: string,
    cache: Map<string, Promise<string | null>>,
  ): Promise<string | null> {
    if (!cache.has(id)) {
      cache.set(
        id,
        fetch(`${MP_BASE}/users/${id}`, { headers: this.headers() })
          .then(async (r) =>
            r.ok ? ((await r.json()) as any).nickname || null : null,
          )
          .catch(() => null),
      );
    }
    return cache.get(id)!;
  }

  /**
   * Si la cuenta no tiene configuración de reportes (404), crea una con las
   * columnas que enriquecen el import (neto, descripción, pagador). Si ya
   * existe una config, NO se toca.
   */
  private async ensureConfig(): Promise<void> {
    const res = await fetch(`${MP_API}/config`, { headers: this.headers() });
    if (res.status !== 404) return;
    const columns = [
      'EXTERNAL_REFERENCE',
      'SOURCE_ID',
      'PAYMENT_METHOD_TYPE',
      'PAYMENT_METHOD',
      'TRANSACTION_TYPE',
      'TRANSACTION_AMOUNT',
      'TRANSACTION_CURRENCY',
      'TRANSACTION_DATE',
      'FEE_AMOUNT',
      'SETTLEMENT_NET_AMOUNT',
      'SETTLEMENT_DATE',
      'REAL_AMOUNT',
      'DESCRIPTION',
      'PAYER_NAME',
      'INSTALLMENTS',
    ].map((key) => ({ key }));
    const create = await fetch(`${MP_API}/config`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        file_name_prefix: 'navitracker',
        include_withdraw: true,
        // frequency es REQUERIDO por la API aunque no se active el schedule
        // (verificado 2026-08-06: sin config creada, crear reportes da 404)
        frequency: { hour: 6, type: 'daily', value: 0 },
        columns,
      }),
    });
    if (!create.ok) {
      this.logger.warn(
        `No se pudo crear la config de reportes MP (${create.status}) — sigo con las columnas default`,
      );
    }
  }

  /** Crea el reporte en MP y espera a que esté generado; devuelve el CSV. */
  private async fetchReportCsv(
    from: string,
    to: string,
    pollIntervalMs: number,
    maxPolls: number,
  ): Promise<string> {
    await this.ensureConfig();
    const createRes = await fetch(MP_API, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        begin_date: this.artDayToUtc(from),
        end_date: this.artDayToUtc(to),
      }),
    });
    if (createRes.status === 203) {
      throw new BadRequestException(
        'MP no pudo crear el reporte (203): reintentá en unos minutos',
      );
    }
    if (!createRes.ok) {
      throw new BadRequestException(
        `MP devolvió ${createRes.status} al crear el reporte: ${await createRes
          .text?.()
          .catch(() => '')}`,
      );
    }
    const created = (await createRes.json()) as { id: number };

    for (let i = 0; i < maxPolls; i++) {
      const listRes = await fetch(`${MP_API}/list`, {
        headers: this.headers(),
      });
      if (listRes.ok) {
        const list = (await listRes.json()) as {
          id: number;
          file_name?: string;
        }[];
        const entry = list.find((r) => r.id === created.id && r.file_name);
        if (entry?.file_name) {
          const fileRes = await fetch(`${MP_API}/${entry.file_name}`, {
            headers: this.headers(),
          });
          if (!fileRes.ok) {
            throw new BadRequestException(
              `MP devolvió ${fileRes.status} al descargar ${entry.file_name}`,
            );
          }
          return fileRes.text();
        }
      }
      await this.sleep(pollIntervalMs);
    }
    throw new BadRequestException(
      `Timeout esperando la generación del reporte de MP (${maxPolls} intentos)`,
    );
  }

  private async resolveUser(): Promise<{ id: string }> {
    const email = process.env.MP_SYNC_USER_EMAIL;
    const user = await this.prisma.user.findFirst({
      where: email ? { email } : undefined,
      orderBy: { createdAt: 'asc' },
    });
    if (!user) {
      throw new BadRequestException(
        email
          ? `No existe el usuario ${email} (MP_SYNC_USER_EMAIL)`
          : 'No hay usuarios en la base',
      );
    }
    return user;
  }

  private async logRun(
    userId: string,
    summary: MpSyncSummary,
    error: string | null,
  ) {
    await this.prisma.mpSyncLog.create({
      data: {
        userId,
        fromDate: summary.from,
        toDate: summary.to,
        dryRun: summary.dryRun,
        imported: summary.imported,
        skipped: summary.skipped,
        error,
        details: {
          ingresosDetectados: summary.ingresosDetectados,
          detalles: summary.detalles.slice(0, 100),
        } as any,
      },
    });
  }

  async getStatus(userId: string) {
    const logs = await this.prisma.mpSyncLog.findMany({
      where: { userId },
      orderBy: { runAt: 'desc' },
      take: 10,
    });
    return { enabled: this.isEnabled(), lastRuns: logs };
  }

  /**
   * Cron 07:20 ART con reintentos a las 10:20 y 16:20: importa todo lo que
   * falta desde la última corrida real exitosa. Si ya anduvo hoy, no hace nada.
   */
  @Cron('20 7,10,16 * * *', { timeZone: 'America/Argentina/Buenos_Aires' })
  async dailySyncCron() {
    if (!this.isEnabled()) return;
    try {
      const user = await this.resolveUser();
      const last = await this.prisma.mpSyncLog.findFirst({
        where: { userId: user.id, dryRun: false, error: null },
        orderBy: { runAt: 'desc' },
        select: { toDate: true },
      });
      const range = nextSyncRange(getLocalDateString(), last?.toDate ?? null);
      if (!range) return;
      const s = await this.sync(range);
      this.logger.log(
        `MP sync diario (${range.from} → ${range.to}): ${s.imported} gastos importados, ${s.skipped} salteados`,
      );
    } catch (error) {
      this.logger.error('Error en el sync diario de Mercado Pago:', error);
    }
  }
}
