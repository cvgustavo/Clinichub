import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAvailableSlots: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    supabase: {},
    accountId: 'account-1',
  })),
}));

vi.mock('@/lib/feegow/service', () => ({
  getAvailableSlots: mocks.getAvailableSlots,
}));

import { GET } from './route';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAvailableSlots.mockResolvedValue({ slots: [], from_cache: false });
});

describe('GET /api/v1/feegow/slots', () => {
  it('rejects a missing data_start with 400', async () => {
    const res = await GET(
      new Request(
        'https://x.test/api/v1/feegow/slots?procedimento_id=3&data_end=12-12-2026'
      )
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('bad_request');
    expect(mocks.getAvailableSlots).not.toHaveBeenCalled();
  });

  it('rejects malformed dd-mm-YYYY dates with 400', async () => {
    const res = await GET(
      new Request(
        'https://x.test/api/v1/feegow/slots?procedimento_id=3&data_start=2026-12-10&data_end=12-12-2026'
      )
    );
    expect(res.status).toBe(400);
  });

  it('requires procedimento_id or especialidade_id', async () => {
    const res = await GET(
      new Request(
        'https://x.test/api/v1/feegow/slots?data_start=10-12-2026&data_end=12-12-2026'
      )
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toMatch(/procedimento_id|especialidade_id/);
  });

  it('parses numeric filters and returns the slots', async () => {
    mocks.getAvailableSlots.mockResolvedValue({
      slots: [
        {
          profissional_id: 1,
          local_id: 0,
          data: '2026-12-10',
          horarios: ['08:00:00'],
        },
      ],
      from_cache: false,
    });
    const res = await GET(
      new Request(
        'https://x.test/api/v1/feegow/slots?procedimento_id=3&profissional_id=10&unidade_id=0&data_start=10-12-2026&data_end=12-12-2026'
      )
    );
    expect(res.status).toBe(200);
    expect(mocks.getAvailableSlots).toHaveBeenCalledWith(
      {},
      'account-1',
      expect.objectContaining({
        procedimento_id: 3,
        profissional_id: 10,
        unidade_id: 0,
        data_start: '10-12-2026',
        data_end: '12-12-2026',
      })
    );
    const body = await res.json();
    expect(body.data.slots).toHaveLength(1);
  });
});
