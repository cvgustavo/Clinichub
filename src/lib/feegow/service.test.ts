import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  availableSchedule: vi.fn(),
  createAppointment: vi.fn(),
  searchPatient: vi.fn(),
}));

vi.mock('./client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./client')>();
  return {
    ...actual,
    feegowClient: {
      ...actual.feegowClient,
      searchPatient: mocks.searchPatient,
      availableSchedule: mocks.availableSchedule,
      createAppointment: mocks.createAppointment,
    },
  };
});

import { FeegowApiError, FeegowSlotUnavailableError } from './client';
import {
  createAppointment,
  getAvailableSlots,
  normalizeSchedule,
} from './service';

beforeEach(() => {
  vi.clearAllMocks();
  process.env.FEEGOW_TOKEN = 'test-token';
});

interface DbCall {
  op: 'insert' | 'upsert' | 'update';
  row?: Record<string, unknown>;
}

/** Builder supabase-js fake mínimo: toda cadeia é awaitable. */
function fakeDb(cached: unknown[] | null, onWrite?: (call: DbCall) => void) {
  const writes: Record<string, unknown> = {};
  writes.insert = (row: unknown) => {
    onWrite?.({ op: 'insert', row: row as Record<string, unknown> });
    return { error: null };
  };
  writes.upsert = (row: unknown) => {
    onWrite?.({ op: 'upsert', row: row as Record<string, unknown> });
    return { error: null };
  };
  writes.update = (row: unknown) => {
    onWrite?.({ op: 'update', row: row as Record<string, unknown> });
    return writes;
  };
  const builder: Record<string, unknown> = {
    ...writes,
    select: () => builder,
    eq: () => builder,
    gt: () => builder,
    order: () => builder,
    maybeSingle: async () => ({
      data: cached ? cached[0] : null,
      error: null,
    }),
    then: async (resolve: (v: { data: unknown; error: null }) => void) =>
      resolve({ data: cached, error: null }),
  };
  return { from: () => builder };
}

describe('normalizeSchedule', () => {
  it('flattens the nested Feegow payload into rows', () => {
    const raw = {
      '1': {
        local_id: {
          '0': { '2018-08-10': ['09:00:00', '08:00:00'] },
          '15': { '2018-08-11': ['10:00:00'] },
        },
        age_restriction: null,
      },
      '39': {
        local_id: {
          '0': { '2018-08-17': ['21:00:00'] },
        },
      },
    };

    const rows = normalizeSchedule(raw);
    expect(rows).toHaveLength(3);
    const first = rows.find((r) => r.profissional_id === 1 && r.local_id === 0);
    expect(first).toMatchObject({
      data: '2018-08-10',
      horarios: ['08:00:00', '09:00:00'],
    });
  });

  it('handles dd-mm-YYYY date keys defensively', () => {
    const rows = normalizeSchedule({
      '7': { local_id: { '0': { '10-08-2026': ['08:00:00'] } } },
    });
    expect(rows[0]?.data).toBe('2026-08-10');
  });

  it('ignores entries without local_id', () => {
    expect(normalizeSchedule({ '1': { age_restriction: null } })).toEqual([]);
  });
});

describe('getAvailableSlots', () => {
  it('returns cached rows without calling the API', async () => {
    const db = fakeDb([
      {
        profissional_id: 1,
        local_id: 0,
        data: '2026-12-10',
        horarios: ['08:00:00'],
      },
    ]);
    const result = await getAvailableSlots(db as never, 'account-1', {
      procedimento_id: 3,
      data_start: '10-12-2026',
      data_end: '12-12-2026',
    });
    expect(result.from_cache).toBe(true);
    expect(result.slots).toHaveLength(1);
    expect(mocks.availableSchedule).not.toHaveBeenCalled();
  });

  it('requires procedimento_id or especialidade_id', async () => {
    await expect(
      getAvailableSlots(fakeDb(null) as never, 'account-1', {
        data_start: '10-12-2026',
        data_end: '12-12-2026',
      })
    ).rejects.toThrow(/procedimento_id ou especialidade_id/);
  });

  it('fetches, normalizes, and caches when empty', async () => {
    mocks.availableSchedule.mockResolvedValue({
      '2': { local_id: { '0': { '2026-12-10': ['15:00:00'] } } },
    });
    const inserted: unknown[] = [];
    const db = fakeDb(null, (row) => inserted.push(row));
    const result = await getAvailableSlots(db as never, 'account-1', {
      procedimento_id: 3,
      data_start: '10-12-2026',
      data_end: '12-12-2026',
    });
    expect(result.from_cache).toBe(false);
    expect(result.slots).toEqual([
      {
        profissional_id: 2,
        local_id: 0,
        data: '2026-12-10',
        horarios: ['15:00:00'],
      },
    ]);
    expect(mocks.availableSchedule).toHaveBeenCalledWith(
      expect.objectContaining({ tipo: 'P', procedimento_id: 3 })
    );
    expect(inserted.length).toBeGreaterThan(0);
  });
});

describe('createAppointment', () => {
  /** Data futura real (o guard anti-retroativo usa "hoje"). */
  function futureDate(daysAhead: number): { iso: string; ddmm: string } {
    const d = new Date();
    d.setDate(d.getDate() + daysAhead);
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return {
      iso: `${d.getFullYear()}-${mm}-${dd}`,
      ddmm: `${dd}-${mm}-${d.getFullYear()}`,
    };
  }

  const slot = futureDate(90);
  const base = {
    paciente_id: 5,
    profissional_id: 10,
    especialidade_id: 95,
    procedimento_id: 5,
    data: slot.ddmm,
    horario: '15:00:00',
    valor: 35000,
  };

  /** Grade da Feegow para o profissional 10 na data do teste. */
  const grid = {
    '10': { local_id: { '0': { [slot.iso]: ['15:00:00', '15:30:00'] } } },
  };

  it('propagates the 409 slot-unavailable error untouched', async () => {
    mocks.availableSchedule.mockResolvedValue(grid);
    mocks.createAppointment.mockRejectedValue(
      new FeegowSlotUnavailableError('Horário ocupado')
    );
    await expect(
      createAppointment(fakeDb(null) as never, 'account-1', base)
    ).rejects.toThrow(FeegowSlotUnavailableError);
  });

  it('zeroes valor when plano=1 (convênio)', async () => {
    mocks.availableSchedule.mockResolvedValue(grid);
    mocks.createAppointment.mockResolvedValue({ agendamento_id: 43 });
    const writes: DbCall[] = [];
    await createAppointment(
      fakeDb(null, (call) => writes.push(call)) as never,
      'account-1',
      { ...base, plano: 1 }
    );
    expect(mocks.createAppointment).toHaveBeenCalledWith(
      expect.objectContaining({ valor: 0, plano: 1 })
    );
    const log = writes.find(
      (w) => w.op === 'insert' && w.row?.agendamento_id === 43
    );
    // Log local grava a data em ISO, não dd-mm-YYYY.
    expect(log?.row).toMatchObject({ data: slot.iso });
  });

  it('logs the created appointment with ISO date', async () => {
    mocks.availableSchedule.mockResolvedValue(grid);
    mocks.createAppointment.mockResolvedValue({ agendamento_id: 43 });
    const writes: DbCall[] = [];
    await createAppointment(
      fakeDb(null, (call) => writes.push(call)) as never,
      'account-1',
      base
    );
    const log = writes.find(
      (w) => w.op === 'insert' && w.row?.agendamento_id === 43
    );
    expect(log?.row).toMatchObject({
      agendamento_id: 43,
      data: slot.iso,
      horario: '15:00:00',
      canal: 'whatsapp_wacrm',
    });
  });

  it('rejects horarios outside the Feegow grid without calling new-appoint', async () => {
    mocks.availableSchedule.mockResolvedValue(grid);
    await expect(
      createAppointment(fakeDb(null) as never, 'account-1', {
        ...base,
        horario: '15:15:00', // fora da grade de 30 min
      })
    ).rejects.toThrow(FeegowSlotUnavailableError);
    expect(mocks.createAppointment).not.toHaveBeenCalled();
  });

  it('rejects a slot from another professional on the grid', async () => {
    mocks.availableSchedule.mockResolvedValue({
      '99': { local_id: { '0': { [slot.iso]: ['15:00:00'] } } },
    });
    await expect(
      createAppointment(fakeDb(null) as never, 'account-1', base)
    ).rejects.toThrow(FeegowSlotUnavailableError);
    expect(mocks.createAppointment).not.toHaveBeenCalled();
  });

  it('rejects retroactive bookings before touching the API', async () => {
    const past = new Date();
    past.setDate(past.getDate() - 1);
    const dd = String(past.getDate()).padStart(2, '0');
    const mm = String(past.getMonth() + 1).padStart(2, '0');
    await expect(
      createAppointment(fakeDb(null) as never, 'account-1', {
        ...base,
        data: `${dd}-${mm}-${past.getFullYear()}`,
      })
    ).rejects.toThrow(FeegowSlotUnavailableError);
    expect(mocks.availableSchedule).not.toHaveBeenCalled();
    expect(mocks.createAppointment).not.toHaveBeenCalled();
  });

  it('records token errors (401) on feegow_config and clears on success', async () => {
    mocks.availableSchedule
      .mockRejectedValueOnce(
        new FeegowApiError(401, 'Token expirado', 'feegow_token_expired')
      )
      .mockResolvedValueOnce(grid);

    const writes: DbCall[] = [];
    const db = fakeDb(null, (call) => writes.push(call)) as never;

    // 1. Falha de token num getAvailableSlots: marca token_error_at.
    await expect(
      getAvailableSlots(db, 'account-1', {
        procedimento_id: 3,
        data_start: '08-08-2026',
        data_end: '08-08-2026',
      })
    ).rejects.toThrow(FeegowApiError);
    expect(
      writes.some(
        (w) =>
          w.op === 'upsert' &&
          (w.row as Record<string, unknown> | undefined)?.token_error_at !==
            undefined
      )
    ).toBe(true);

    // 2. Sucesso seguinte: limpa a marca.
    await getAvailableSlots(db, 'account-1', {
      procedimento_id: 3,
      data_start: '08-08-2026',
      data_end: '08-08-2026',
    });
    expect(
      writes.some(
        (w) =>
          w.op === 'update' &&
          (w.row as Record<string, unknown> | undefined)?.token_error_at ===
            null
      )
    ).toBe(true);
  });
});
