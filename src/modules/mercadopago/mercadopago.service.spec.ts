import { Test, TestingModule } from '@nestjs/testing';
import {
  MercadoPagoService,
  parseSettlementCsv,
  classifyRow,
  nextSyncRange,
  describeMovement,
} from './mercadopago.service';
import { ExpenseCategorizerService } from '../expenses/expense-categorizer.service';
import { PrismaService } from '../../config/prisma.service';

const HEADER =
  'EXTERNAL_REFERENCE;SOURCE_ID;USER_ID;PAYMENT_METHOD_TYPE;PAYMENT_METHOD;SITE;TRANSACTION_TYPE;TRANSACTION_AMOUNT;TRANSACTION_CURRENCY;TRANSACTION_DATE;FEE_AMOUNT;SETTLEMENT_NET_AMOUNT;SETTLEMENT_CURRENCY;SETTLEMENT_DATE;DESCRIPTION';

const row = (over: Partial<Record<string, string>> = {}) => {
  const base: Record<string, string> = {
    EXTERNAL_REFERENCE: '',
    SOURCE_ID: '111',
    USER_ID: '999',
    PAYMENT_METHOD_TYPE: 'available_money',
    PAYMENT_METHOD: 'account_money',
    SITE: 'MLA',
    TRANSACTION_TYPE: 'SETTLEMENT',
    TRANSACTION_AMOUNT: '-15000.00',
    TRANSACTION_CURRENCY: 'ARS',
    TRANSACTION_DATE: '2026-08-04T21:00:00.000-04:00',
    FEE_AMOUNT: '0.00',
    SETTLEMENT_NET_AMOUNT: '-15000.00',
    SETTLEMENT_CURRENCY: 'ARS',
    SETTLEMENT_DATE: '2026-08-04T21:00:00.000-04:00',
    DESCRIPTION: 'transfer',
  };
  return { ...base, ...over };
};

const toCsvLine = (r: Record<string, string>) =>
  HEADER.split(';')
    .map((k) => r[k] ?? '')
    .join(';');

describe('parseSettlementCsv', () => {
  it('should parse a semicolon-separated report into keyed rows', () => {
    const csv = [
      HEADER,
      toCsvLine(row()),
      toCsvLine(row({ SOURCE_ID: '222' })),
    ].join('\n');

    const rows = parseSettlementCsv(csv);

    expect(rows).toHaveLength(2);
    expect(rows[0].SOURCE_ID).toBe('111');
    expect(rows[1].SOURCE_ID).toBe('222');
    expect(rows[0].TRANSACTION_TYPE).toBe('SETTLEMENT');
  });

  it('should skip empty lines', () => {
    const csv = [HEADER, toCsvLine(row()), '', '  '].join('\n');
    expect(parseSettlementCsv(csv)).toHaveLength(1);
  });
});

describe('classifyRow', () => {
  it('should classify a negative net amount as gasto with ART date', () => {
    // 21:00 -04:00 = 22:00 ART del mismo día
    const m = classifyRow(row());
    expect(m.kind).toBe('gasto');
    expect(m.amount).toBe(15000);
    expect(m.date).toBe('2026-08-04');
    expect(m.sourceId).toBe('111');
  });

  it('should classify a positive net amount as ingreso (no se autocrea)', () => {
    const m = classifyRow(
      row({
        TRANSACTION_AMOUNT: '25000.00',
        SETTLEMENT_NET_AMOUNT: '25000.00',
      }),
    );
    expect(m.kind).toBe('ingreso');
    expect(m.amount).toBe(25000);
  });

  it('should skip withdrawals (retiro a cuenta bancaria propia)', () => {
    const m = classifyRow(
      row({
        TRANSACTION_TYPE: 'WITHDRAWAL',
        SETTLEMENT_NET_AMOUNT: '-1100000.00',
      }),
    );
    expect(m.kind).toBe('skip');
    expect(m.reason).toContain('cuenta propia');
  });

  it('should skip negative PAYOUTS (transferencia a CBU, puede ser cuenta propia)', () => {
    const m = classifyRow(
      row({
        TRANSACTION_TYPE: 'PAYOUTS',
        SETTLEMENT_NET_AMOUNT: '-1100000.00',
      }),
    );
    expect(m.kind).toBe('skip');
    expect(m.reason).toContain('CBU');
    // Un PAYOUT positivo (cancelación devuelta) no es gasto: cae como ingreso
    expect(
      classifyRow(
        row({ TRANSACTION_TYPE: 'PAYOUTS', SETTLEMENT_NET_AMOUNT: '500.00' }),
      ).kind,
    ).toBe('ingreso');
  });

  it('should classify credit-card rows as tarjeta (deuda del proximo resumen, no gasto del mes)', () => {
    const m = classifyRow(
      row({
        PAYMENT_METHOD_TYPE: 'credit_card',
        PAYMENT_METHOD: 'visa',
        SETTLEMENT_NET_AMOUNT: '-43678.00',
      }),
    );
    expect(m.kind).toBe('tarjeta');
    expect(m.amount).toBe(43678);
  });

  it('should skip zero-amount rows and fall back to TRANSACTION_AMOUNT', () => {
    expect(
      classifyRow(
        row({ SETTLEMENT_NET_AMOUNT: '0.00', TRANSACTION_AMOUNT: '0.00' }),
      ).kind,
    ).toBe('skip');
    const m = classifyRow(
      row({ SETTLEMENT_NET_AMOUNT: '', TRANSACTION_AMOUNT: '-500.50' }),
    );
    expect(m.kind).toBe('gasto');
    expect(m.amount).toBe(500.5);
  });
});

describe('describeMovement', () => {
  const gasto = classifyRow(row({ SOURCE_ID: 'x' }));
  const ingreso = classifyRow(
    row({
      SOURCE_ID: 'y',
      TRANSACTION_AMOUNT: '32300.00',
      SETTLEMENT_NET_AMOUNT: '32300.00',
      PAYER_NAME: 'Ramon Robledo',
    }),
  );

  it('should name the recipient of an outgoing transfer (MP no da el nombre real: usa el apodo)', () => {
    expect(
      describeMovement(gasto, {
        operationType: 'money_transfer',
        description: 'Varios',
        counterpartyName: 'LEANDROYOMAYEL',
        selfTransfer: false,
      }),
    ).toBe('Transferencia a LEANDROYOMAYEL (MP)');
  });

  it('should use the merchant description of a payment and add who charged it', () => {
    expect(
      describeMovement(gasto, {
        operationType: 'regular_payment',
        description: 'Dlo*pedidosya compra',
        counterpartyName: 'DLOCALPEDIDOSYA',
        selfTransfer: false,
      }),
    ).toBe('Dlo*pedidosya compra · DLOCALPEDIDOSYA (MP)');
  });

  it('should fall back to the nickname when the payment has no useful description', () => {
    expect(
      describeMovement(gasto, {
        operationType: 'regular_payment',
        description: null,
        counterpartyName: 'AUSOLSA',
        selfTransfer: false,
      }),
    ).toBe('Pago a AUSOLSA (MP)');
  });

  it('should name who sent an incoming transfer, preferring the real name from the report', () => {
    expect(
      describeMovement(ingreso, {
        operationType: 'money_transfer',
        description: 'Varios',
        counterpartyName: 'RORA161195',
        selfTransfer: false,
      }),
    ).toBe('Transferencia de Ramon Robledo (MP)');
  });

  it('should flag money that comes from your own bank account', () => {
    expect(
      describeMovement(ingreso, {
        operationType: 'account_fund',
        description: 'Bank Transfer',
        counterpartyName: null,
        selfTransfer: true,
      }),
    ).toBe('Transferencia desde tu cuenta (MP)');
  });

  it('should keep the original description when MP has no info (rendimientos, CBU)', () => {
    expect(describeMovement(gasto, null)).toBe(gasto.description);
  });
});

describe('nextSyncRange', () => {
  it('should sync only yesterday when the last success ended yesterday-night (normal day)', () => {
    expect(nextSyncRange('2026-12-11', '2026-12-10')).toEqual({
      from: '2026-12-10',
      to: '2026-12-11',
    });
  });

  it('should catch up every day since the last successful sync (caida del server / timeouts)', () => {
    expect(nextSyncRange('2026-12-11', '2026-12-03')).toEqual({
      from: '2026-12-03',
      to: '2026-12-11',
    });
  });

  it('should return null when today was already synced (reintento del dia que ya anduvo)', () => {
    expect(nextSyncRange('2026-12-11', '2026-12-11')).toBeNull();
  });

  it('should default to yesterday when there was never a successful sync', () => {
    expect(nextSyncRange('2026-12-01', null)).toEqual({
      from: '2026-11-30',
      to: '2026-12-01',
    });
  });

  it('should cap the catch-up window (maxDays) across month boundaries', () => {
    expect(nextSyncRange('2026-12-05', '2026-10-01', 14)).toEqual({
      from: '2026-11-21',
      to: '2026-12-05',
    });
  });
});

describe('MercadoPagoService.sync', () => {
  let service: MercadoPagoService;
  let prisma: PrismaService;
  const userId = 'user-1';

  const csv = [
    HEADER,
    // gasto nuevo
    toCsvLine(row({ SOURCE_ID: 'mp-1', DESCRIPTION: 'Ausa peaje' })),
    // ya importado (dedup por externalId)
    toCsvLine(row({ SOURCE_ID: 'mp-2' })),
    // retiro propio (skip)
    toCsvLine(row({ SOURCE_ID: 'mp-3', TRANSACTION_TYPE: 'WITHDRAWAL' })),
    // ingreso (solo se reporta)
    toCsvLine(
      row({
        SOURCE_ID: 'mp-4',
        TRANSACTION_AMOUNT: '25000.00',
        SETTLEMENT_NET_AMOUNT: '25000.00',
        DESCRIPTION: 'venta suscripcion',
      }),
    ),
  ].join('\n');

  beforeEach(async () => {
    process.env.MP_ACCESS_TOKEN = 'TEST-TOKEN';
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MercadoPagoService,
        {
          provide: ExpenseCategorizerService,
          useValue: {
            categorize: jest
              .fn()
              .mockImplementation((_u: string, desc: string) =>
                desc.includes('Ausa')
                  ? Promise.resolve({
                      categoryId: 'cat-tr',
                      categoryName: 'Transporte',
                      source: 'reglas',
                      confidence: 0.95,
                    })
                  : Promise.resolve(null),
              ),
          },
        },
        {
          provide: PrismaService,
          useValue: {
            user: { findFirst: jest.fn().mockResolvedValue({ id: userId }) },
            expense: {
              findFirst: jest.fn().mockResolvedValue(null),
              create: jest
                .fn()
                .mockImplementation(({ data }) =>
                  Promise.resolve({ id: 'new', ...data }),
                ),
            },
            expenseCategory: {
              findMany: jest
                .fn()
                .mockResolvedValue([{ id: 'cat-tr', name: 'Transporte' }]),
            },
            mpSyncLog: {
              create: jest.fn().mockResolvedValue({}),
              findMany: jest.fn().mockResolvedValue([]),
            },
          },
        },
      ],
    }).compile();

    service = module.get(MercadoPagoService);
    prisma = module.get(PrismaService);

    global.fetch = jest.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/config'))
        return { status: 200, ok: true, json: async () => ({}) } as any;
      if (u.endsWith('/settlement_report') && init?.method === 'POST')
        return { status: 202, ok: true, json: async () => ({ id: 42 }) } as any;
      if (u.endsWith('/list'))
        return {
          status: 200,
          ok: true,
          json: async () => [{ id: 42, file_name: 'rep.csv' }],
        } as any;
      if (u.endsWith('/rep.csv'))
        return { status: 200, ok: true, text: async () => csv } as any;
      throw new Error('unexpected url ' + u);
    }) as any;
  });

  afterEach(() => {
    delete process.env.MP_ACCESS_TOKEN;
    jest.restoreAllMocks();
  });

  it('should import gastos, dedup, skip withdrawals and report ingresos', async () => {
    // mp-2 ya existe (dedup por externalId)
    (prisma.expense.findFirst as jest.Mock).mockImplementation(({ where }) =>
      where.externalId === 'mp:mp-2'
        ? Promise.resolve({ id: 'existing' })
        : Promise.resolve(null),
    );

    const s = await service.sync({
      from: '2026-08-04',
      to: '2026-08-05',
      pollIntervalMs: 1,
    });

    expect(s.imported).toBe(1);
    expect(prisma.expense.create).toHaveBeenCalledTimes(1);
    expect(prisma.expense.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId,
        amount: 15000,
        source: 'mercadopago',
        externalId: 'mp:mp-1',
        categoryId: 'cat-tr', // "Ausa peaje" → Transporte
      }),
    });
    expect(s.skipped).toBe(2); // dup + withdrawal
    expect(s.ingresosDetectados).toHaveLength(1);
    expect(prisma.mpSyncLog.create).toHaveBeenCalled();
  });

  it('should not write anything in dry-run mode', async () => {
    (prisma.expense.findFirst as jest.Mock).mockImplementation(({ where }) =>
      where.externalId === 'mp:mp-2'
        ? Promise.resolve({ id: 'existing' })
        : Promise.resolve(null),
    );

    const s = await service.sync({
      from: '2026-08-04',
      to: '2026-08-05',
      dryRun: true,
      pollIntervalMs: 1,
    });

    expect(s.imported).toBe(1); // lo que HUBIERA importado
    expect(prisma.expense.create).not.toHaveBeenCalled();
    expect(s.dryRun).toBe(true);
  });

  it('should skip gastos that look like manual duplicates (same date+amount)', async () => {
    (prisma.expense.findFirst as jest.Mock).mockImplementation(({ where }) =>
      where.externalId
        ? Promise.resolve(null)
        : Promise.resolve({ id: 'manual-dup', description: 'cargado a mano' }),
    );

    const s = await service.sync({
      from: '2026-08-04',
      to: '2026-08-05',
      pollIntervalMs: 1,
    });

    expect(s.imported).toBe(0);
    expect(prisma.expense.create).not.toHaveBeenCalled();
    expect(
      (s.detalles as any[]).some((d) => d.motivo?.includes('duplicado manual')),
    ).toBe(true);
  });

  it('should create the report config when the account has none (404)', async () => {
    const calls: string[] = [];
    (global.fetch as jest.Mock).mockImplementation(
      async (url: any, init?: any) => {
        const u = String(url);
        calls.push(`${init?.method || 'GET'} ${u}`);
        if (u.endsWith('/config') && (!init || init.method !== 'POST'))
          return { status: 404, ok: false, json: async () => ({}) } as any;
        if (u.endsWith('/config') && init?.method === 'POST')
          return { status: 201, ok: true, json: async () => ({}) } as any;
        if (u.endsWith('/settlement_report') && init?.method === 'POST')
          return {
            status: 202,
            ok: true,
            json: async () => ({ id: 42 }),
          } as any;
        if (u.endsWith('/list'))
          return {
            status: 200,
            ok: true,
            json: async () => [{ id: 42, file_name: 'rep.csv' }],
          } as any;
        if (u.endsWith('/rep.csv'))
          return { status: 200, ok: true, text: async () => csv } as any;
        throw new Error('unexpected url ' + u);
      },
    );

    await service.sync({
      from: '2026-08-04',
      to: '2026-08-05',
      pollIntervalMs: 1,
    });

    const configPost = calls.find(
      (c) => c.startsWith('POST') && c.endsWith('/config'),
    );
    expect(configPost).toBeDefined();
    // frequency es requerido por la API: sin él la config da 400
    const postCall = (global.fetch as jest.Mock).mock.calls.find(
      ([u, init]: any[]) =>
        String(u).endsWith('/config') && init?.method === 'POST',
    );
    expect(JSON.parse(postCall[1].body).frequency).toBeDefined();
  });

  it('should keep polling while MP generates the report instead of giving up early', async () => {
    // MP tarda ~6 min a las 07:20: las primeras consultas al /list no traen file_name
    let listCalls = 0;
    (global.fetch as jest.Mock).mockImplementation(
      async (url: any, init?: any) => {
        const u = String(url);
        if (u.endsWith('/config'))
          return { status: 200, ok: true, json: async () => ({}) } as any;
        if (u.endsWith('/settlement_report') && init?.method === 'POST')
          return {
            status: 202,
            ok: true,
            json: async () => ({ id: 42 }),
          } as any;
        if (u.endsWith('/list')) {
          listCalls++;
          return {
            status: 200,
            ok: true,
            json: async () =>
              listCalls < 40
                ? [{ id: 42 }]
                : [{ id: 42, file_name: 'rep.csv' }],
          } as any;
        }
        if (u.endsWith('/rep.csv'))
          return { status: 200, ok: true, text: async () => csv } as any;
        throw new Error('unexpected url ' + u);
      },
    );
    jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);

    const s = await service.sync({ from: '2026-08-04', to: '2026-08-05' });

    expect(listCalls).toBe(40);
    expect(s.imported).toBe(2); // mp-1 y mp-2 (ninguno importado antes)
  });

  describe('enriquecimiento con la API de pagos', () => {
    const paymentsCsv = [
      HEADER + ';PAYER_NAME',
      toCsvLine(row({ SOURCE_ID: 'p-1', DESCRIPTION: '' })) + ';Gtriplel',
      toCsvLine(
        row({
          SOURCE_ID: 'p-2',
          DESCRIPTION: '',
          SETTLEMENT_NET_AMOUNT: '-500.00',
          TRANSACTION_AMOUNT: '-500.00',
        }),
      ) + ';',
      toCsvLine(
        row({
          SOURCE_ID: 'p-3',
          DESCRIPTION: '',
          SETTLEMENT_NET_AMOUNT: '32300.00',
          TRANSACTION_AMOUNT: '32300.00',
        }),
      ) + ';Ramon Robledo',
    ].join('\n');

    const payments: Record<string, any> = {
      'p-1': {
        id: 1,
        operation_type: 'money_transfer',
        payment_type_id: 'account_money',
        description: 'Varios',
        collector: { id: 206738385 },
      },
      'p-2': {
        id: 2,
        operation_type: 'money_transfer',
        payment_type_id: 'account_money',
        description: 'Varios',
        collector: { id: 206738385 }, // mismo destinatario: /users se consulta 1 vez
      },
      'p-3': {
        id: 3,
        operation_type: 'money_transfer',
        payment_type_id: 'account_money',
        description: 'Varios',
        collector_id: 217458955,
        payer: { id: '176974941' },
      },
    };

    let calls: string[];
    const mockMp = (overrides: Record<string, any> = {}) => {
      calls = [];
      (global.fetch as jest.Mock).mockImplementation(
        async (url: any, init?: any) => {
          const u = String(url);
          calls.push(u);
          if (u.endsWith('/config'))
            return { status: 200, ok: true, json: async () => ({}) } as any;
          if (u.endsWith('/settlement_report') && init?.method === 'POST')
            return {
              status: 202,
              ok: true,
              json: async () => ({ id: 42 }),
            } as any;
          if (u.endsWith('/list'))
            return {
              status: 200,
              ok: true,
              json: async () => [{ id: 42, file_name: 'rep.csv' }],
            } as any;
          if (u.endsWith('/rep.csv'))
            return {
              status: 200,
              ok: true,
              text: async () => paymentsCsv,
            } as any;
          const pm = u.match(/\/v1\/payments\/(.+)$/);
          if (pm) {
            const p = { ...payments, ...overrides }[pm[1]];
            return p
              ? ({ status: 200, ok: true, json: async () => p } as any)
              : ({ status: 404, ok: false, json: async () => ({}) } as any);
          }
          const um = u.match(/\/users\/(\d+)$/);
          if (um)
            return {
              status: 200,
              ok: true,
              json: async () => ({
                id: Number(um[1]),
                nickname: `NICK${um[1]}`,
              }),
            } as any;
          throw new Error('unexpected url ' + u);
        },
      );
    };

    it('should save who got the money in the expense description and categorize with it', async () => {
      mockMp();
      const s = await service.sync({
        from: '2026-08-04',
        to: '2026-08-05',
        pollIntervalMs: 1,
      });

      expect(prisma.expense.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          externalId: 'mp:p-1',
          description: 'Transferencia a NICK206738385 (MP)',
        }),
      });
      expect((service as any).categorizer.categorize).toHaveBeenCalledWith(
        userId,
        'Transferencia a NICK206738385 (MP)',
      );
      expect(s.ingresosDetectados[0].description).toBe(
        'Transferencia de Ramon Robledo (MP)',
      );
      // mismo destinatario en p-1 y p-2: un solo lookup de usuario
      expect(calls.filter((c) => c.includes('/users/206738385'))).toHaveLength(
        1,
      );
    });

    it('should not hit the payments API for rows already imported', async () => {
      mockMp();
      (prisma.expense.findFirst as jest.Mock).mockImplementation(({ where }) =>
        where.externalId === 'mp:p-1'
          ? Promise.resolve({ id: 'existing' })
          : Promise.resolve(null),
      );

      await service.sync({
        from: '2026-08-04',
        to: '2026-08-05',
        pollIntervalMs: 1,
      });

      expect(calls.some((c) => c.endsWith('/v1/payments/p-1'))).toBe(false);
    });

    it('should send credit-card payments to the next card statement (dato de la API de pagos)', async () => {
      mockMp({
        'p-2': {
          id: 2,
          operation_type: 'regular_payment',
          payment_type_id: 'credit_card',
          description: 'Netflix',
          collector: { id: 999 },
        },
      });

      await service.sync({
        from: '2026-08-04',
        to: '2026-08-05',
        pollIntervalMs: 1,
      });

      expect(prisma.expense.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          externalId: 'mp:p-2',
          source: 'tarjeta-pendiente',
          description: 'Netflix · NICK999 (MP)',
        }),
      });
    });

    it('should still import with the plain description when the payments API fails', async () => {
      mockMp();
      const impl = (global.fetch as jest.Mock).getMockImplementation()!;
      (global.fetch as jest.Mock).mockImplementation(
        async (url: any, init?: any) => {
          if (String(url).includes('/v1/payments/'))
            throw new Error('network down');
          return impl(url, init);
        },
      );

      const s = await service.sync({
        from: '2026-08-04',
        to: '2026-08-05',
        pollIntervalMs: 1,
      });

      expect(s.imported).toBe(2);
      expect(prisma.expense.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          externalId: 'mp:p-1',
          source: 'mercadopago',
        }),
      });
    });
  });

  describe('dailySyncCron', () => {
    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-11T10:20:00Z')); // 07:20 ART
    });
    afterEach(() => jest.useRealTimers());

    it('should catch up from the last successful real sync, ignoring dry-runs and errors', async () => {
      (prisma.mpSyncLog as any).findFirst = jest
        .fn()
        .mockResolvedValue({ toDate: '2026-12-03' });
      const syncSpy = jest
        .spyOn(service, 'sync')
        .mockResolvedValue({ imported: 0, skipped: 0 } as any);

      await service.dailySyncCron();

      expect((prisma.mpSyncLog as any).findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId, dryRun: false, error: null },
          orderBy: { runAt: 'desc' },
        }),
      );
      expect(syncSpy).toHaveBeenCalledWith(
        expect.objectContaining({ from: '2026-12-03', to: '2026-12-11' }),
      );
    });

    it('should not run again once today already synced OK (los reintentos del dia no duplican)', async () => {
      (prisma.mpSyncLog as any).findFirst = jest
        .fn()
        .mockResolvedValue({ toDate: '2026-12-11' });
      const syncSpy = jest.spyOn(service, 'sync');

      await service.dailySyncCron();

      expect(syncSpy).not.toHaveBeenCalled();
    });
  });

  it('should fail gracefully when MP_ACCESS_TOKEN is missing', async () => {
    delete process.env.MP_ACCESS_TOKEN;
    await expect(
      service.sync({ from: '2026-08-04', to: '2026-08-05' }),
    ).rejects.toThrow(/MP_ACCESS_TOKEN/);
  });
});
