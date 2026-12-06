// ============================================================
// Feegow public API — shared types.
//
// Shapes verified against the live API (license 1001495) and the
// public docs at docs.feegow.com. Dates on the wire are dd-mm-YYYY
// strings; times are HH:MM:SS. Prices (`valor`) are in CENTAVOS.
// ============================================================

/** Envelope padrão de resposta da API Feegow. */
export interface FeegowResponse<T> {
  success: boolean;
  content: T;
  total?: number;
}

/** GET /professional/list */
export interface FeegowProfessional {
  profissional_id: number;
  nome: string;
  tratamento?: string;
  ativo?: boolean;
  conselho?: string;
  documento_conselho?: string;
  uf_conselho?: string;
  sexo?: string;
  email?: string;
  age_restriction?: {
    idade_minima: number | null;
    idade_maxima: number | null;
  };
  especialidades?: Array<{
    especialidade_id: number;
    nome_especialidade: string;
  }>;
  [key: string]: unknown;
}

/** GET /specialties/list */
export interface FeegowSpecialty {
  especialidade_id: number;
  nome: string;
  consulta_id?: number | null;
  consulta_online_id?: number | null;
  exibir_agendamento_online?: number;
  codigo_tiss?: string;
  [key: string]: unknown;
}

/** GET /procedures/list */
export interface FeegowProcedure {
  procedimento_id: number;
  nome: string;
  tipo_procedimento?: number;
  /** Valor em centavos. */
  valor?: number;
  permite_agendamento_online?: boolean;
  telemedicina?: boolean;
  tempo?: string;
  preparo?: string;
  especialidade_id?: number | null;
  grupo_procedimento?: number;
  tableId?: number;
  [key: string]: unknown;
}

/** GET /patient/list */
export interface FeegowPatientSummary {
  patient_id: number;
  nome: string;
  nome_social?: string;
  nascimento?: string;
  email?: string;
  celular?: string;
  sexo_id?: number;
  passaporte?: string | null;
  [key: string]: unknown;
}

/** GET /patient/search — quando encontrado. */
export interface FeegowPatientSearchResult {
  /** Campo de id na resposta do search (equivale a paciente_id). */
  id: number;
  nome: string;
  nome_social?: string;
  /** dd-mm-YYYY (diferente do /patient/list, que usa ISO!). */
  nascimento?: string;
  sexo?: string | null;
  documento?: string;
  telefones?: Array<string | null>;
  celulares?: Array<string | null>;
  email?: Array<string | null>;
  documentos?: {
    cpf?: string;
    sem_cpf?: boolean;
    rg?: string;
    passaporte?: string | null;
  };
  convenios?: Array<{ convenio_id: number; plano_id: number }>;
  [key: string]: unknown;
}

/** GET /appoints/status */
export interface FeegowStatus {
  id: number;
  status: string;
}

/** GET /appoints/motives */
export interface FeegowMotive {
  id: number;
  motivo: string;
}

/** GET /appoints/list-channel */
export interface FeegowChannel {
  id: number;
  canal: string;
}

/** GET /company/list-unity */
export interface FeegowUnit {
  unidade_id: number;
  nome_fantasia?: string;
  cnpj?: string;
  endereco?: string;
  [key: string]: unknown;
}

/** GET /company/list-local */
export interface FeegowLocal {
  id: number;
  local: string;
  unidade_id: number;
}

/** GET /appoints/search */
export interface FeegowAppointment {
  agendamento_id: number;
  data: string; // dd-mm-YYYY
  horario: string; // HH:MM:SS
  paciente_id: number;
  procedimento_id?: number;
  profissional_id?: number;
  especialidade_id?: number;
  status_id?: number;
  local_id?: number;
  unidade_id?: number;
  convenio_id?: number | null;
  plano_id?: number;
  canal_id?: number;
  notas?: string;
  agendado_em?: string;
  valor_total_agendamento?: string;
  [key: string]: unknown;
}

/**
 * Resposta de /appoints/available-schedule: dicionário
 * profissional_id → { local_id: { data: [horários] }, age_restriction }.
 */
export type FeegowRawSchedule = Record<
  string,
  {
    local_id: Record<string, Record<string, string[]>>;
    age_restriction?: unknown;
  }
>;

/** Linha normalizada de disponibilidade (saída do service). */
export interface FeegowSlotRow {
  profissional_id: number;
  local_id: number;
  /** ISO yyyy-mm-dd */
  data: string;
  horarios: string[];
}
