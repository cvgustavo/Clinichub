// ============================================================
// GET  /api/v1/feegow/appointments — lista agendamentos (feegow:read)
// POST /api/v1/feegow/appointments — cria agendamento (feegow:write)
//
// GET query: paciente_id, profissional_id, agendamento_id,
//            data_start, data_end (dd-mm-YYYY), status_id
//
// POST body: paciente_id, profissional_id, especialidade_id,
//            procedimento_id, data (dd-mm-YYYY), horario (HH:MM:SS),
//            valor (CENTAVOS — obrigatório), plano (0|1),
//            local_id?, convenio_id?, convenio_plano_id?, tabela_id?,
//            notas?, celular?, email?, contact_id?
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { createAppointment, searchAppointments } from '@/lib/feegow/service';
import {
  digitsOnly,
  isDdMmYyyy,
  isHhMmSs,
  numParam,
  toFeegowErrorResponse,
} from '@/lib/feegow/http';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'feegow:read');
    const url = new URL(request.url);
    const q = url.searchParams;

    const dataStart = q.get('data_start');
    const dataEnd = q.get('data_end');
    if (dataStart && !isDdMmYyyy(dataStart)) {
      return fail('bad_request', "'data_start' must be dd-mm-YYYY", 400);
    }
    if (dataEnd && !isDdMmYyyy(dataEnd)) {
      return fail('bad_request', "'data_end' must be dd-mm-YYYY", 400);
    }

    const results = await searchAppointments(ctx.supabase, ctx.accountId, {
      paciente_id: numParam(q.get('paciente_id')) ?? undefined,
      profissional_id: numParam(q.get('profissional_id')) ?? undefined,
      agendamento_id: numParam(q.get('agendamento_id')) ?? undefined,
      data_start: dataStart ?? undefined,
      data_end: dataEnd ?? undefined,
      status_id: q.get('status_id') ?? undefined,
    });
    return ok(results);
  } catch (err) {
    return toFeegowErrorResponse(err) ?? toApiErrorResponse(err);
  }
}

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

    const reqNumber = (key: string): number | undefined => {
      const v = body[key];
      return typeof v === 'number' && Number.isInteger(v) ? v : undefined;
    };

    const pacienteId = reqNumber('paciente_id');
    const profissionalId = reqNumber('profissional_id');
    const especialidadeId = reqNumber('especialidade_id');
    const procedimentoId = reqNumber('procedimento_id');
    const data = typeof body.data === 'string' ? body.data : '';
    const horario = typeof body.horario === 'string' ? body.horario : '';
    const valor = reqNumber('valor');
    const plano = body.plano === undefined ? 0 : body.plano;

    if (pacienteId === undefined || profissionalId === undefined) {
      return fail(
        'bad_request',
        "'paciente_id' and 'profissional_id' are required",
        400
      );
    }
    if (especialidadeId === undefined || procedimentoId === undefined) {
      return fail(
        'bad_request',
        "'especialidade_id' and 'procedimento_id' are required",
        400
      );
    }
    if (!isDdMmYyyy(data)) {
      return fail('bad_request', "'data' must be dd-mm-YYYY", 400);
    }
    if (!isHhMmSs(horario)) {
      return fail('bad_request', "'horario' must be HH:MM:SS (24h)", 400);
    }
    if (valor === undefined) {
      return fail(
        'bad_request',
        "'valor' is required (in centavos — e.g. 35000 = R$ 350,00)",
        400
      );
    }
    if (plano !== 0 && plano !== 1) {
      return fail(
        'bad_request',
        "'plano' must be 0 (particular) or 1 (convênio)",
        400
      );
    }

    const result = await createAppointment(ctx.supabase, ctx.accountId, {
      paciente_id: pacienteId,
      profissional_id: profissionalId,
      especialidade_id: especialidadeId,
      procedimento_id: procedimentoId,
      data,
      horario,
      valor,
      plano,
      local_id: reqNumber('local_id'),
      convenio_id: reqNumber('convenio_id'),
      convenio_plano_id: reqNumber('convenio_plano_id'),
      tabela_id: reqNumber('tabela_id'),
      notas: typeof body.notas === 'string' ? body.notas : undefined,
      celular:
        typeof body.celular === 'string' ? digitsOnly(body.celular) : undefined,
      email: typeof body.email === 'string' ? body.email : undefined,
      contactId:
        typeof body.contact_id === 'string' ? body.contact_id : undefined,
    });

    return ok(result, 201);
  } catch (err) {
    return toFeegowErrorResponse(err) ?? toApiErrorResponse(err);
  }
}
