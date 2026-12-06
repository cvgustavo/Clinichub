// ============================================================
// POST /api/v1/feegow/appointments/[id]/reschedule (scope: feegow:write)
//
// Body: { motivo_id: number, data: dd-mm-YYYY, horario: HH:MM:SS,
//         obs?: string }
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { rescheduleAppointment } from '@/lib/feegow/service';
import {
  isDdMmYyyy,
  isHhMmSs,
  numParam,
  toFeegowErrorResponse,
} from '@/lib/feegow/http';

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

    const data = typeof body.data === 'string' ? body.data : '';
    const horario = typeof body.horario === 'string' ? body.horario : '';
    if (!isDdMmYyyy(data)) {
      return fail('bad_request', "'data' must be dd-mm-YYYY", 400);
    }
    if (!isHhMmSs(horario)) {
      return fail('bad_request', "'horario' must be HH:MM:SS (24h)", 400);
    }

    const message = await rescheduleAppointment(
      apiCtx.supabase,
      apiCtx.accountId,
      {
        agendamento_id: agendamentoId,
        motivo_id: motivoId,
        data,
        horario,
        obs: typeof body.obs === 'string' ? body.obs : undefined,
      }
    );
    return ok({ agendamento_id: agendamentoId, message });
  } catch (err) {
    return toFeegowErrorResponse(err) ?? toApiErrorResponse(err);
  }
}
