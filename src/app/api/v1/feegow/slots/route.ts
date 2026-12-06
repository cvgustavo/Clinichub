// ============================================================
// GET /api/v1/feegow/slots — horários disponíveis (scope: feegow:read)
//
// Query (obrigatórios: data_start, data_end + um de procedimento_id
// / especialidade_id; datas dd-mm-YYYY):
//   procedimento_id | especialidade_id | profissional_id |
//   unidade_id | convenio_id | data_start | data_end
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { getAvailableSlots } from '@/lib/feegow/service';
import { isDdMmYyyy, numParam, toFeegowErrorResponse } from '@/lib/feegow/http';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'feegow:read');
    const url = new URL(request.url);
    const q = url.searchParams;

    const dataStart = q.get('data_start');
    const dataEnd = q.get('data_end');
    if (!dataStart || !isDdMmYyyy(dataStart)) {
      return fail('bad_request', "'data_start' is required (dd-mm-YYYY)", 400);
    }
    if (!dataEnd || !isDdMmYyyy(dataEnd)) {
      return fail('bad_request', "'data_end' is required (dd-mm-YYYY)", 400);
    }

    const procedimentoId = numParam(q.get('procedimento_id'));
    const especialidadeId = numParam(q.get('especialidade_id'));
    if (procedimentoId === null && especialidadeId === null) {
      return fail(
        'bad_request',
        "One of 'procedimento_id' or 'especialidade_id' is required",
        400
      );
    }

    const result = await getAvailableSlots(ctx.supabase, ctx.accountId, {
      procedimento_id: procedimentoId ?? undefined,
      especialidade_id: especialidadeId ?? undefined,
      profissional_id: numParam(q.get('profissional_id')) ?? undefined,
      unidade_id: numParam(q.get('unidade_id')) ?? undefined,
      convenio_id: numParam(q.get('convenio_id')) ?? undefined,
      data_start: dataStart,
      data_end: dataEnd,
    });
    return ok(result);
  } catch (err) {
    return toFeegowErrorResponse(err) ?? toApiErrorResponse(err);
  }
}
