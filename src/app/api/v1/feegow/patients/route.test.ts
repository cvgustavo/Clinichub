import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ensurePatient: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    supabase: {},
    accountId: 'account-1',
  })),
}));

vi.mock('@/lib/feegow/service', () => ({
  ensurePatient: mocks.ensurePatient,
}));

import { POST } from './route';

beforeEach(() => {
  vi.clearAllMocks();
});

function jsonRequest(body: unknown): Request {
  return new Request('https://x.test/api/v1/feegow/patients', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/v1/feegow/patients', () => {
  it('rejects a CPF that is not 11 digits', async () => {
    const res = await POST(
      jsonRequest({ phone: '+5511999999999', cpf: '123' })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('bad_request');
    expect(mocks.ensurePatient).not.toHaveBeenCalled();
  });

  it('rejects a phone that is too short', async () => {
    const res = await POST(jsonRequest({ phone: '12345' }));
    expect(res.status).toBe(400);
  });

  it('strips phone/cpf formatting and returns 201 on creation', async () => {
    mocks.ensurePatient.mockResolvedValue({ paciente_id: 6655, created: true });
    const res = await POST(
      jsonRequest({
        phone: '+55 (11) 97458-4321',
        cpf: '123.456.789-00',
        nome: 'Maria da Silva',
        data_nascimento: '2000-10-02',
        genero: 'F',
      })
    );
    expect(res.status).toBe(201);
    expect(mocks.ensurePatient).toHaveBeenCalledWith(
      {},
      'account-1',
      expect.objectContaining({
        phone: '5511974584321',
        cpf: '12345678900',
        nome: 'Maria da Silva',
        genero: 'F',
      })
    );
    const body = await res.json();
    expect(body.data.paciente_id).toBe(6655);
  });

  it('returns 200 when the patient already existed', async () => {
    mocks.ensurePatient.mockResolvedValue({
      paciente_id: 6655,
      created: false,
    });
    const res = await POST(jsonRequest({ phone: '+5511999999999' }));
    expect(res.status).toBe(200);
  });
});
