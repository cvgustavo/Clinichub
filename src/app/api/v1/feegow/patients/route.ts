// ============================================================
// POST /api/v1/feegow/patients — garante paciente (scope: feegow:write)
//
// Body:
//   phone?             — E.164 ou dígitos (chave do mapeamento local)
//   contact_id?        — UUID do contato WACRM para linkar
//   nome?              — obrigatório quando o paciente não existe
//   cpf?               — 11 dígitos (usado para dedupe antes de criar)
//   data_nascimento?   — yyyy-mm-dd
//   genero?            — M | F
//   email?
//
// 201 quando criou, 200 quando já existia.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { ensurePatient } from '@/lib/feegow/service';
import {
  digitsOnly,
  isIsoDate,
  toFeegowErrorResponse,
} from '@/lib/feegow/http';

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'feegow:write');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const phoneRaw = typeof body.phone === 'string' ? body.phone.trim() : '';
    const phone = phoneRaw ? digitsOnly(phoneRaw) : undefined;
    if (phone && (phone.length < 10 || phone.length > 15)) {
      return fail('bad_request', "'phone' must have 10–15 digits", 400);
    }

    const cpfRaw = typeof body.cpf === 'string' ? body.cpf.trim() : '';
    const cpf = cpfRaw ? digitsOnly(cpfRaw) : undefined;
    if (cpf && cpf.length !== 11) {
      return fail('bad_request', "'cpf' must have 11 digits", 400);
    }

    const dataNascimento =
      typeof body.data_nascimento === 'string'
        ? body.data_nascimento
        : undefined;
    if (dataNascimento && !isIsoDate(dataNascimento)) {
      return fail('bad_request', "'data_nascimento' must be yyyy-mm-dd", 400);
    }

    const genero = body.genero;
    if (genero !== undefined && genero !== 'M' && genero !== 'F') {
      return fail('bad_request', "'genero' must be 'M' or 'F'", 400);
    }

    const result = await ensurePatient(ctx.supabase, ctx.accountId, {
      phone,
      contactId:
        typeof body.contact_id === 'string' ? body.contact_id : undefined,
      nome: typeof body.nome === 'string' ? body.nome.trim() : undefined,
      cpf,
      dataNascimento,
      genero: genero as 'M' | 'F' | undefined,
      email: typeof body.email === 'string' ? body.email : undefined,
    });

    return ok(result, result.created ? 201 : 200);
  } catch (err) {
    return toFeegowErrorResponse(err) ?? toApiErrorResponse(err);
  }
}
