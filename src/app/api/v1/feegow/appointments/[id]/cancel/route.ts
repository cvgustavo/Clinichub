// ============================================================
// POST /api/v1/feegow/appointments/[id]/cancel (scope: feegow:write)
//
// Body: { motivo_id: number, obs?: string }
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { cancelAppointment } from '@/lib/feegow/service';
import { numParam, toFeegowErrorResponse } from '@/lib/feegow/http';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const apiCtx = await requireApiKey(request, 'feegow:write');
    const { id } = await params;

    const agendamentoId = numParam(id);
    if (agendamentoId === null) {
      return fail('bad_request', "'id' must be a numeric agendamento_id", 400);
    }

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }
    const motivoId =
      typeof body.motivo_id === 'number' && Number.isInteger(body.motivo_id)
        ? body.motivo_id
        : undefined;
    if (motivoId === undefined) {
      return fail(
        'bad_request',
        "'motivo_id' is required (see catalog motives)",
        400
      );
    }

    const message = await cancelAppointment(apiCtx.supabase, apiCtx.accountId, {
      agendamento_id: agendamentoId,
      motivo_id: motivoId,
      obs: typeof body.obs === 'string' ? body.obs : undefined,
    });
    return ok({ agendamento_id: agendamentoId, message });
  } catch (err) {
    return toFeegowErrorResponse(err) ?? toApiErrorResponse(err);
  }
}
