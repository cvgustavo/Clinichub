// ============================================================
// Feegow public API — HTTP client puro (sem Supabase, sem cache).
//
// Todas as chamadas saem do backend; o token vem de FEEGOW_TOKEN
// (por deploy) e NUNCA é exposto ao cliente do navegador.
//
// REGRA DE NEGÓCIO (imutável): este client NÃO possui operações de
// exclusão — nunca chame endpoints que apagam pacientes, agenda ou
// qualquer registro do Feegow. Cancelamento usa o endpoint próprio
// da Feegow (reversível, vira status) e remarcação também. Há um
// teste que garante que nenhum método destrutivo é adicionado.
//
// Fatos verificados contra a API real (license 1001495):
//   - auth: header `x-access-token`; 401 = token vencido/revogado
//   - /patient/search responde 200 + { success:false, content:
//     "Paciente não encontrado" } quando não acha → tratamos como
//     "não encontrado", não como erro.
//   - validações de query retornam 422 com objeto campo→[erros].
//   - datas dd-mm-YYYY; `valor` de agendamento em CENTAVOS;
//     plano=1 (convênio) ⇒ valor deve ser 0.
//   - POST /appoints/new-appoint retorna 409 quando o horário foi
//     ocupado ou o paciente não existe.
// ============================================================

import type {
  FeegowAppointment,
  FeegowChannel,
  FeegowLocal,
  FeegowMotive,
  FeegowPatientSearchResult,
  FeegowPatientSummary,
  FeegowProcedure,
  FeegowProfessional,
  FeegowRawSchedule,
  FeegowResponse,
  FeegowSpecialty,
  FeegowStatus,
  FeegowUnit,
} from './types';

const DEFAULT_BASE_URL = 'https://api.feegow.com/v1/api';

/** A API respondeu com erro (HTTP ou `success:false`). */
export class FeegowApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code = 'feegow_error') {
    super(message);
    this.name = 'FeegowApiError';
    this.status = status;
    this.code = code;
  }
}

/** FEEGOW_TOKEN ausente — a integração está desligada neste deploy. */
export class FeegowNotConfiguredError extends Error {
  constructor() {
    super('FEEGOW_TOKEN is not set');
    this.name = 'FeegowNotConfiguredError';
  }
}

/** Erros de negócio tipados para o service/MCP mapearem limpo. */
export class FeegowPatientNotFoundError extends Error {
  constructor() {
    super('Paciente não encontrado no Feegow');
    this.name = 'FeegowPatientNotFoundError';
  }
}

/** 409 do new-appoint: horário ocupado ou paciente inválido. */
export class FeegowSlotUnavailableError extends Error {
  readonly status: 409;

  constructor(message = 'Horário indisponível') {
    super(message);
    this.name = 'FeegowSlotUnavailableError';
    this.status = 409;
  }
}

export function getFeegowBaseUrl(): string {
  return (process.env.FEEGOW_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function getFeegowToken(): string {
  const token = process.env.FEEGOW_TOKEN;
  if (!token) throw new FeegowNotConfiguredError();
  return token;
}

/**
 * `exp` do JWT em ms desde epoch, ou null se não der para decodificar.
 * Útil para o /health avisar que o token está perto de vencer.
 */
export function feegowTokenExpiresAt(): number | null {
  try {
    const token = process.env.FEEGOW_TOKEN;
    if (!token) return null;
    const payload = token.split('.')[1];
    if (!payload) return null;
    const claims = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8')
    ) as { exp?: number };
    return typeof claims.exp === 'number' ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Data ISO → dd-mm-YYYY (formato aceito pela API). */
export function toFeegowDate(iso: string | Date): string {
  const d = typeof iso === 'string' ? new Date(`${iso}T00:00:00`) : iso;
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${iso}`);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}-${mm}-${d.getFullYear()}`;
}

/** dd-mm-YYYY (ou ISO) → yyyy-mm-dd. Aceita os dois formatos. */
export function fromFeegowDate(value: string): string {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(value.trim());
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
  if (iso) return value.trim();
  throw new Error(`Invalid Feegow date: ${value}`);
}

/** Mantém só dígitos — celular/CPF vão limpos para a API. */
export function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

function describePayload(payload: unknown, rawText: string): string {
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.message === 'string') return obj.message;
    // 422 de validação: { campo: [erros...] }
    const first = Object.entries(obj).find(([, v]) => Array.isArray(v));
    if (first && Array.isArray(first[1]) && typeof first[1][0] === 'string') {
      return `${first[0]}: ${(first[1] as string[]).join('; ')}`;
    }
    if (typeof obj.content === 'string') return obj.content;
  }
  return rawText.slice(0, 300);
}

/**
 * Faz a requisição e devolve o envelope completo — NÃO interpreta
 * `success:false`: cada chamada decide (ex.: patient/search trata
 * "não encontrado" como resposta normal).
 */
async function feegowRequest<T>(
  path: string,
  options: RequestOptions = {}
): Promise<FeegowResponse<T>> {
  const token = getFeegowToken();
  const url = new URL(`${getFeegowBaseUrl()}${path}`);
  if (options.query) {
    for (const [key, value] of Object.entries(options.query)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: options.method ?? 'GET',
      headers: {
        'x-access-token': token,
        Accept: 'application/json',
        ...(options.body !== undefined
          ? { 'Content-Type': 'application/json' }
          : {}),
      },
      body:
        options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    const cause = err as Error;
    throw new FeegowApiError(
      0,
      `Could not reach Feegow (${cause.name === 'TimeoutError' ? 'timeout' : 'network'}): ${cause.message}`,
      'feegow_network_error'
    );
  }

  const text = await res.text();
  let payload: unknown = undefined;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      // corpo não-JSON (ex.: página de erro de proxy)
    }
  }

  if (!res.ok) {
    const code =
      res.status === 409
        ? 'feegow_conflict'
        : res.status === 401
          ? 'feegow_token_expired'
          : 'feegow_error';
    throw new FeegowApiError(res.status, describePayload(payload, text), code);
  }

  if (payload && typeof payload === 'object' && 'success' in payload) {
    return payload as FeegowResponse<T>;
  }
  // Alguns endpoints devolvem o array direto (defensivo).
  return { success: true, content: payload as T };
}

/** Lança FeegowApiError se o envelope veio com success:false. */
function assertSuccess<T>(res: FeegowResponse<T>): T {
  if (res.success) return res.content;
  const msg =
    typeof res.content === 'string'
      ? res.content
      : JSON.stringify(res.content).slice(0, 300);
  throw new FeegowApiError(200, msg || 'Feegow API reported failure');
}

export const feegowClient = {
  tokenExpiresAt: feegowTokenExpiresAt,

  // --- Pacientes ------------------------------------------------

  /**
   * GET /patient/search — exige paciente_id OU paciente_cpf OU
   * paciente_passaporte. Devolve null quando a Feegow responde
   * "não encontrado" (success:false), erro nos demais casos.
   */
  async searchPatient(params: {
    paciente_id?: number;
    paciente_cpf?: string;
    paciente_passaporte?: string;
  }): Promise<FeegowPatientSearchResult | null> {
    const res = await feegowRequest<FeegowPatientSearchResult>(
      '/patient/search',
      {
        query: {
          paciente_id: params.paciente_id,
          paciente_cpf: params.paciente_cpf,
          paciente_passaporte: params.paciente_passaporte,
        },
      }
    );
    if (!res.success) return null;
    return res.content;
  },

  /**
   * GET /patient/list — filtra por telefone ou CPF exatos.
   * `nome` é ignorado pela Feegow (devolve a primeira página da clínica).
   */
  async listPatients(params: {
    telefone?: string
    cpf?: string
    limit?: number
    offset?: number
  }): Promise<FeegowPatientSummary[]> {
    const res = await feegowRequest<FeegowPatientSummary[]>('/patient/list', {
      query: {
        telefone: params.telefone,
        cpf: params.cpf,
        limit: params.limit ?? 5,
        offset: params.offset ?? 0,
      },
    })
    if (!res.success || !Array.isArray(res.content)) return []
    return res.content
  },

  /** POST /patient/edit — atualiza cadastro existente. */
  async editPatient(body: {
    paciente_id: number
    nome_completo?: string
    cpf?: string
    data_nascimento?: string
    celular?: string
    cep?: string
    endereco?: string
    numero?: string
    bairro?: string
    cidade?: string
    estado?: string
  }): Promise<string> {
    const res = await feegowRequest<string>('/patient/edit', { method: 'POST', body })
    return assertSuccess(res)
  },

  /**
   * POST /financial/pay-booking — registra o pagamento do agendamento.
   * `amount` em reais (a doc usa 150 e "150.00", não centavos).
   */
  async payBooking(params: {
    bookingId: number
    amount: string
    paymentMethod: number
    paymentDate: string
    associationId?: number
    accountId?: number
  }): Promise<{ paymentId?: number }> {
    const query = new URLSearchParams({
      bookingId: String(params.bookingId),
      amount: params.amount,
      associationId: String(params.associationId ?? 0),
      accountId: String(params.accountId ?? 0),
      paymentMethod: String(params.paymentMethod),
      paymentDate: params.paymentDate,
    })
    const res = await feegowRequest<{ paymentId?: number }>(
      `/financial/pay-booking?${query.toString()}`,
      { method: 'POST' },
    )
    return assertSuccess(res)
  },

  /** POST /patient/create — retorna { paciente_id }. */
  async createPatient(body: {
    nome_completo: string;
    cpf?: string;
    sem_cpf?: boolean;
    data_nascimento?: string; // yyyy-mm-dd
    genero?: 'M' | 'F';
    celular?: string;
    email?: string;
    [key: string]: unknown;
  }): Promise<{ paciente_id: number; [key: string]: unknown }> {
    const res = await feegowRequest<{ paciente_id: number }>(
      '/patient/create',
      { method: 'POST', body }
    );
    return assertSuccess(res);
  },

  // --- Agenda ---------------------------------------------------

  /**
   * GET /appoints/available-schedule — horários livres por
   * procedimento (tipo=P) ou especialidade (tipo=E).
   * data_start/data_end em dd-mm-YYYY (único formato aceito).
   */
  async availableSchedule(params: {
    tipo: 'P' | 'E';
    procedimento_id?: number;
    especialidade_id?: number;
    data_start: string;
    data_end: string;
    profissional_id?: number;
    unidade_id?: number;
    convenio_id?: number;
  }): Promise<FeegowRawSchedule> {
    const res = await feegowRequest<FeegowRawSchedule>(
      '/appoints/available-schedule',
      {
        query: {
          tipo: params.tipo,
          procedimento_id: params.procedimento_id,
          especialidade_id: params.especialidade_id,
          data_start: params.data_start,
          data_end: params.data_end,
          profissional_id: params.profissional_id,
          unidade_id: params.unidade_id,
          convenio_id: params.convenio_id,
        },
      }
    );
    return assertSuccess(res);
  },

  /**
   * POST /appoints/new-appoint — cria agendamento.
   * valor em CENTAVOS; plano=1 ⇒ valor=0. 409 = horário ocupado /
   * paciente não encontrado (mapeado a FeegowSlotUnavailableError).
   */
  async createAppointment(body: {
    local_id: number;
    paciente_id: number;
    profissional_id: number;
    especialidade_id: number;
    procedimento_id: number;
    data: string; // dd-mm-YYYY
    horario: string; // HH:MM:SS
    valor: number;
    plano: 0 | 1;
    convenio_id?: number;
    convenio_plano_id?: number;
    canal_id?: number;
    tabela_id?: number;
    notas?: string;
    celular?: string;
    telefone?: string;
    email?: string;
    [key: string]: unknown;
  }): Promise<{
    agendamento_id: number;
    link?: string;
    [key: string]: unknown;
  }> {
    try {
      const res = await feegowRequest<{
        agendamento_id: number;
        link?: string;
      }>('/appoints/new-appoint', { method: 'POST', body });
      return assertSuccess(res);
    } catch (err) {
      if (err instanceof FeegowApiError && err.status === 409) {
        throw new FeegowSlotUnavailableError(err.message);
      }
      throw err;
    }
  },

  /** GET /appoints/search — lista agendamentos por filtros. */
  async searchAppointments(params: {
    agendamento_id?: number;
    data_start?: string;
    data_end?: string;
    paciente_id?: number;
    profissional_id?: number;
    unidade_id?: number;
    local_id?: number;
    especialidade_id?: number;
    procedimento_id?: number;
    status_id?: string;
    list_procedures?: 0 | 1;
    /** Paginação usada quando list_procedures=1 (páginas de 50). */
    start?: number;
    offset?: number;
  }): Promise<FeegowAppointment[]> {
    const res = await feegowRequest<FeegowAppointment[]>('/appoints/search', {
      query: { ...params, list_procedures: params.list_procedures ?? 1 },
    });
    return assertSuccess(res);
  },

  /** POST /appoints/statusUpdate — params capitalizados (doc oficial). */
  async updateStatus(body: {
    AgendamentoID: number;
    StatusID: string | number;
    Obs?: string;
  }): Promise<{ msg?: string; [key: string]: unknown }> {
    const res = await feegowRequest<{ msg?: string }>(
      '/appoints/statusUpdate',
      { method: 'POST', body }
    );
    return assertSuccess(res);
  },

  /** POST /appoints/cancel-appoint. */
  async cancelAppointment(body: {
    agendamento_id: number;
    motivo_id: number;
    obs?: string;
  }): Promise<string> {
    const res = await feegowRequest<string>('/appoints/cancel-appoint', {
      method: 'POST',
      body,
    });
    return assertSuccess(res);
  },

  /** POST /appoints/reschedule. */
  async reschedule(body: {
    agendamento_id: number;
    motivo_id: number;
    data: string; // dd-mm-YYYY
    horario: string; // HH:MM:SS
    obs?: string;
  }): Promise<string> {
    const res = await feegowRequest<string>('/appoints/reschedule', {
      method: 'POST',
      body,
    });
    return assertSuccess(res);
  },

  // --- Catálogos -------------------------------------------------

  /** GET /professional/list — especialidades já vêm embutidas. */
  async listProfessionals(params?: {
    ativo?: 0 | 1;
    unidade_id?: number;
    especialidade_id?: number;
  }): Promise<FeegowProfessional[]> {
    const res = await feegowRequest<FeegowProfessional[]>(
      '/professional/list',
      { query: { ...params } }
    );
    return assertSuccess(res);
  },

  /** GET /specialties/list. */
  async listSpecialties(): Promise<FeegowSpecialty[]> {
    const res = await feegowRequest<FeegowSpecialty[]>('/specialties/list');
    return assertSuccess(res);
  },

  /** GET /procedures/list — valor em centavos. */
  async listProcedures(params?: {
    unidade_id?: number;
    paciente_id?: number;
    tipo_procedimento?: number;
    especialidade_id?: number;
    profissional_id?: number;
    tabela_id?: number;
  }): Promise<FeegowProcedure[]> {
    const res = await feegowRequest<FeegowProcedure[]>('/procedures/list', {
      query: { ...params },
    });
    return assertSuccess(res);
  },

  /** GET /appoints/status. */
  async listStatuses(): Promise<FeegowStatus[]> {
    const res = await feegowRequest<FeegowStatus[]>('/appoints/status');
    return assertSuccess(res);
  },

  /** GET /appoints/motives. */
  async listMotives(): Promise<FeegowMotive[]> {
    const res = await feegowRequest<FeegowMotive[]>('/appoints/motives');
    return assertSuccess(res);
  },

  /** GET /appoints/list-channel — WhatsApp = 10. */
  async listChannels(): Promise<FeegowChannel[]> {
    const res = await feegowRequest<FeegowChannel[]>('/appoints/list-channel');
    return assertSuccess(res);
  },

  /** GET /company/list-unity — { matriz, filiais }. */
  async listUnits(): Promise<{ matriz: FeegowUnit[]; filiais: FeegowUnit[] }> {
    const res = await feegowRequest<{
      matriz: FeegowUnit[];
      filiais: FeegowUnit[];
    }>('/company/list-unity');
    return assertSuccess(res);
  },

  /** GET /company/list-local. */
  async listLocals(): Promise<FeegowLocal[]> {
    const res = await feegowRequest<FeegowLocal[]>('/company/list-local');
    return assertSuccess(res);
  },
};

export type FeegowClient = typeof feegowClient;
