// ============================================================
// Feegow service — lógica de negócio + cache Supabase.
//
// Esta é a camada que o MCP e as rotas /api/v1/feegow usam. Ela
// esconde a API Feegow atrás de operações de alto nível; quando o
// Feegow for substituído por agenda própria, reimplemente apenas
// este arquivo mantendo as assinaturas.
//
// Tenancy: toda operação recebe accountId e toda consulta/escrita
// no cache é filtrada por ela (mesma disciplina das rotas /api/v1).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  FeegowApiError,
  FeegowNotConfiguredError,
  FeegowPatientNotFoundError,
  FeegowSlotUnavailableError,
  digitsOnly,
  feegowClient,
  fromFeegowDate,
  toFeegowDate,
} from './client';
import { brPhoneVariants, phoneMiddle4 } from './phone';
import { nameScore, phonesSimilar, pickNameMatch, type NameCandidate } from './patient-match';
import type { FeegowAppointment, FeegowSlotRow } from './types';

/** Catálogos servidos por /api/v1/feegow/catalog/[kind]. */
export const FEEGOW_CATALOG_KINDS = [
  'professionals',
  'specialties',
  'procedures',
  'statuses',
  'motives',
  'channels',
  'units',
  'locals',
] as const;

export type FeegowCatalogKind = (typeof FEEGOW_CATALOG_KINDS)[number];

const CATALOG_TTL_MS: Record<FeegowCatalogKind, number> = {
  professionals: 24 * 60 * 60 * 1000,
  specialties: 24 * 60 * 60 * 1000,
  procedures: 24 * 60 * 60 * 1000,
  statuses: 24 * 60 * 60 * 1000,
  motives: 24 * 60 * 60 * 1000,
  channels: 24 * 60 * 60 * 1000,
  units: 24 * 60 * 60 * 1000,
  locals: 24 * 60 * 60 * 1000,
};

/** TTL do cache de horários: a agenda muda a cada agendamento. */
export const SLOTS_TTL_MS = 15 * 60 * 1000;

/** Configuração por conta (feegow_config), com defaults. */
export interface FeegowConfig {
  enabled: boolean;
  localId: number;
  unidadeId: number;
  canalId: number;
  tabelaId: number | null;
  convenioId: number | null;
  convenioPlanoId: number | null;
}

export const DEFAULT_FEEGOW_CONFIG: FeegowConfig = {
  enabled: true,
  localId: 0,
  unidadeId: 0,
  canalId: 10, // WhatsApp
  tabelaId: null,
  convenioId: null,
  convenioPlanoId: null,
};

interface ConfigRow {
  enabled: boolean;
  local_id: number;
  unidade_id: number;
  canal_id: number;
  tabela_id: number | null;
  convenio_id: number | null;
  convenio_plano_id: number | null;
}

export async function getFeegowConfig(
  db: SupabaseClient,
  accountId: string
): Promise<FeegowConfig> {
  const { data, error } = await db
    .from('feegow_config')
    .select(
      'enabled, local_id, unidade_id, canal_id, tabela_id, convenio_id, convenio_plano_id'
    )
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) {
    console.error('[feegow] config load error:', error);
    return DEFAULT_FEEGOW_CONFIG;
  }
  if (!data) return DEFAULT_FEEGOW_CONFIG;
  const row = data as ConfigRow;
  return {
    enabled: row.enabled,
    localId: row.local_id,
    unidadeId: row.unidade_id,
    canalId: row.canal_id,
    tabelaId: row.tabela_id,
    convenioId: row.convenio_id,
    convenioPlanoId: row.convenio_plano_id,
  };
}

function requireToken(): void {
  if (!process.env.FEEGOW_TOKEN) throw new FeegowNotConfiguredError();
}

// ------------------------------------------------------------
// Saúde do token (alerta na UI)
// ------------------------------------------------------------

/** Marca feegow_config.token_error_at — a UI mostra um aviso. */
async function recordTokenError(
  db: SupabaseClient,
  accountId: string
): Promise<void> {
  try {
    await db
      .from('feegow_config')
      .upsert(
        { account_id: accountId, token_error_at: new Date().toISOString() },
        { onConflict: 'account_id' }
      );
  } catch (err) {
    console.warn(
      '[feegow] failed to record token error:',
      (err as Error).message
    );
  }
}

/** Limpa a marca de erro após qualquer chamada bem-sucedida. */
async function clearTokenError(
  db: SupabaseClient,
  accountId: string
): Promise<void> {
  try {
    await db
      .from('feegow_config')
      .update({ token_error_at: null })
      .eq('account_id', accountId);
  } catch (err) {
    console.warn(
      '[feegow] failed to clear token error:',
      (err as Error).message
    );
  }
}

/**
 * Envolve chamadas ao client Feegow: sucesso limpa a marca de token
 * vencido; 401 (token vencido/revogado) marca a conta para o alerta
 * da UI. As escritas no cache são melhor-esforço — nunca derrubam a
 * operação principal.
 */
async function withTokenHealth<T>(
  db: SupabaseClient,
  accountId: string,
  fn: () => Promise<T>
): Promise<T> {
  try {
    const result = await fn();
    await clearTokenError(db, accountId);
    return result;
  } catch (err) {
    if (err instanceof FeegowApiError && err.code === 'feegow_token_expired') {
      await recordTokenError(db, accountId);
    }
    throw err;
  }
}

// ------------------------------------------------------------
// Pacientes
// ------------------------------------------------------------

export interface EnsurePatientInput {
  /** Telefone E.164 (ou dígitos) — chave do mapeamento local. */
  phone?: string;
  contactId?: string;
  nome?: string;
  cpf?: string;
  dataNascimento?: string; // yyyy-mm-dd
  genero?: 'M' | 'F';
  email?: string;
}

export interface EnsurePatientResult {
  paciente_id: number;
  created: boolean;
  nome?: string;
  /** O telefone do WhatsApp não é o da ficha. */
  phoneDiffers?: boolean;
}

export type PatientLookup =
  | { status: 'found'; pacienteId: number; nome?: string; phoneDiffers: boolean }
  | { status: 'ambiguous'; names: string[] }
  | { status: 'missing' };

/**
 * Garante que o paciente existe na Feegow e no cache local.
 * Ordem: cache → busca por CPF na Feegow → criação (exige nome).
 */
export async function ensurePatient(
  db: SupabaseClient,
  accountId: string,
  input: EnsurePatientInput
): Promise<EnsurePatientResult> {
  requireToken();
  const phone = input.phone ? digitsOnly(input.phone) : undefined;
  const cpf = input.cpf ? digitsOnly(input.cpf) : undefined;

  // 1. CPF primeiro. O telefone do WhatsApp (sem o nono dígito) não pode
  //    ganhar de uma ficha que já tem o documento.
  if (cpf) {
    const { data: byCpf } = await db
      .from('feegow_patients')
      .select('paciente_id, nome_completo, cpf, data_nascimento')
      .eq('account_id', accountId)
      .eq('cpf', cpf)
      .limit(1);
    const cachedCpf = byCpf?.[0];
    if (cachedCpf) {
      await linkPatientToContact(db, accountId, cachedCpf.paciente_id as number, input.contactId);
      return {
        paciente_id: cachedCpf.paciente_id as number,
        created: false,
        nome: (cachedCpf.nome_completo as string) || undefined,
      };
    }
  }

  // 2. Cache local por telefone, aceitando 55 e o nono dígito.
  if (phone) {
    const { data: byPhone } = await db
      .from('feegow_patients')
      .select('paciente_id, nome_completo, cpf, data_nascimento')
      .eq('account_id', accountId)
      .in('phone', brPhoneVariants(phone))
      .limit(8);
    const cached = pickBestPatient(byPhone ?? []);
    if (cached) {
      await linkPatientToContact(db, accountId, cached.paciente_id as number, input.contactId);
      return {
        paciente_id: cached.paciente_id as number,
        created: false,
        nome: (cached.nome_completo as string) || undefined,
      };
    }
  }

  // 3. Busca na Feegow por CPF (dedupe antes de criar).
  if (cpf) {
    try {
      const found = await withTokenHealth(db, accountId, () =>
        feegowClient.searchPatient({ paciente_cpf: cpf })
      );
      if (found?.id) {
        // O search devolve nascimento em dd-mm-YYYY; o cache guarda ISO.
        let nascimentoIso: string | undefined;
        if (found.nascimento) {
          try {
            nascimentoIso = fromFeegowDate(found.nascimento);
          } catch {
            nascimentoIso = undefined;
          }
        }
        const feegowPhone = digitsOnly(
          found.celulares?.find((value) => value && digitsOnly(value).length >= 10) ??
            found.telefones?.find((value) => value && digitsOnly(value).length >= 10) ??
            ''
        );
        await upsertPatientCache(db, accountId, {
          phone: feegowPhone || undefined,
          contactId: input.contactId,
          paciente_id: found.id,
          nome_completo: found.nome,
          cpf,
          data_nascimento: nascimentoIso,
          genero: input.genero,
          email: input.email ?? found.email?.find(Boolean) ?? undefined,
          raw_data: found,
        });
        await linkPatientToContact(db, accountId, found.id, input.contactId);
        return {
          paciente_id: found.id,
          created: false,
          nome: found.nome,
        };
      }
    } catch (err) {
      if (!(err instanceof FeegowApiError)) throw err;
      console.warn('[feegow] search patient failed:', err.message);
    }
  }

  const lookedUp = await lookupPatient(db, accountId, input);
  if (lookedUp.status === 'found') {
    await linkPatientToContact(db, accountId, lookedUp.pacienteId, input.contactId);
    return {
      paciente_id: lookedUp.pacienteId,
      created: false,
      nome: lookedUp.nome,
      phoneDiffers: lookedUp.phoneDiffers,
    };
  }
  if (lookedUp.status === 'ambiguous') {
    throw new Error(`Mais de uma ficha parecida no Feegow: ${lookedUp.names.join(', ')}`);
  }

  // 4. Cria (exige nome).
  if (!input.nome) {
    throw new FeegowPatientNotFoundError();
  }
  const nome = input.nome;

  const created = await withTokenHealth(db, accountId, () =>
    feegowClient.createPatient({
      nome_completo: nome,
      ...(cpf ? { cpf } : { sem_cpf: true }),
      ...(input.dataNascimento
        ? { data_nascimento: input.dataNascimento }
        : {}),
      ...(input.genero ? { genero: input.genero } : {}),
      ...(phone ? { celular: phone } : {}),
      ...(input.email ? { email: input.email } : {}),
    })
  );

  await upsertPatientCache(db, accountId, {
    phone,
    contactId: input.contactId,
    paciente_id: created.paciente_id,
    nome_completo: input.nome,
    cpf,
    data_nascimento: input.dataNascimento,
    genero: input.genero,
    email: input.email,
    raw_data: created,
  });

  return { paciente_id: created.paciente_id, created: true, nome };
}

function pickBestPatient<T extends { cpf?: string | null; nome_completo?: string | null; data_nascimento?: string | null }>(
  rows: T[]
): T | undefined {
  return [...rows].sort((a, b) => patientChartScore(b) - patientChartScore(a))[0];
}

function patientChartScore(row: {
  cpf?: string | null;
  nome_completo?: string | null;
  data_nascimento?: string | null;
}): number {
  const words = (row.nome_completo ?? '').trim().split(/\s+/).filter(Boolean).length;
  return (row.cpf ? 4 : 0) + (row.data_nascimento ? 2 : 0) + (words >= 3 ? 1 : 0);
}

/** A ficha completa fica ligada ao WhatsApp; a duplicata incompleta solta. */
/**
 * Procura uma ficha já existente antes de criar outra.
 * Telefone: a API só aceita o número inteiro (4 dígitos no meio voltam
 * vazio). Tentamos as variantes e, se falhar, os 4 dígitos do meio nas
 * fichas já sincronizadas. O nome escolhe a ficha entre esses resultados
 * e a API confirma o paciente_id. Quatro dígitos sozinhos não bastam.
 */
export async function lookupPatient(
  db: SupabaseClient,
  accountId: string,
  input: EnsurePatientInput
): Promise<PatientLookup> {
  const phone = input.phone ? digitsOnly(input.phone) : undefined;
  const nome = input.nome?.trim();

  if (phone) {
    const hits = await listByPhoneVariants(phone);
    const unique = dedupeCandidates(hits);
    if (!nome && unique.length === 1) {
      return { status: 'found', pacienteId: unique[0].pacienteId, nome: unique[0].nome, phoneDiffers: false };
    }
    if (!nome && unique.length > 1) {
      return { status: 'ambiguous', names: unique.map((row) => row.nome) };
    }
    if (nome && unique.length > 0) {
      const picked = pickNameMatch(nome, unique, phone);
      if (picked === 'ambiguous') return { status: 'ambiguous', names: unique.map((row) => row.nome) };
      if (picked) return { status: 'found', ...picked };
    }
  }

  if (phone && nome) {
    const byFragment = await lookupByMiddleDigits(db, accountId, phone, nome);
    if (byFragment.status !== 'missing') return byFragment;
  }

  if (!nome) return { status: 'missing' };
  const tokens = nome
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length >= 4)
    .slice(0, 2);
  if (tokens.length === 0) return { status: 'missing' };
  const filter = tokens.map((token) => `nome_completo.ilike.*${token.replace(/[%*,.()]/g, '')}*`).join(',');
  const { data } = await db
    .from('feegow_patients')
    .select('paciente_id, nome_completo, phone')
    .eq('account_id', accountId)
    .or(filter)
    .limit(8);
  const candidates: NameCandidate[] = (data ?? []).map((row) => ({
    pacienteId: row.paciente_id as number,
    nome: (row.nome_completo as string) || '',
    phone: row.phone as string | null,
  }));
  const picked = pickNameMatch(nome, candidates, phone);
  if (picked === 'ambiguous') return { status: 'ambiguous', names: candidates.map((row) => row.nome) };
  if (!picked) return { status: 'missing' };

  try {
    const live = await feegowClient.searchPatient({ paciente_id: picked.pacienteId });
    if (live && nameScore(nome, live.nome) < 0.67) return { status: 'missing' };
    const livePhone = [live?.celulares, live?.telefones]
      .flat()
      .find((value) => value && digitsOnly(value).length >= 8);
    return {
      status: 'found',
      pacienteId: picked.pacienteId,
      nome: live?.nome || picked.nome,
      phoneDiffers: Boolean(phone && livePhone && !phonesSimilar(phone, livePhone)),
    };
  } catch (err) {
    console.warn('[feegow] name confirm failed:', err);
    return { status: 'found', ...picked };
  }
}

async function lookupByMiddleDigits(
  db: SupabaseClient,
  accountId: string,
  phone: string,
  nome: string
): Promise<PatientLookup> {
  const middle = phoneMiddle4(phone);
  if (!middle) return { status: 'missing' };
  const { data } = await db
    .from('feegow_patients')
    .select('paciente_id, nome_completo, phone')
    .eq('account_id', accountId)
    .ilike('phone', `%${middle}%`)
    .limit(20);
  const candidates: NameCandidate[] = (data ?? []).map((row) => ({
    pacienteId: row.paciente_id as number,
    nome: (row.nome_completo as string) || '',
    phone: row.phone as string | null,
  }));
  if (candidates.length === 0) return { status: 'missing' };
  const picked = pickNameMatch(nome, candidates, phone);
  if (picked === 'ambiguous') {
    return { status: 'ambiguous', names: candidates.map((row) => row.nome).filter(Boolean).slice(0, 4) };
  }
  if (!picked) return { status: 'missing' };
  return confirmChart(nome, phone, picked);
}

async function confirmChart(
  nome: string,
  phone: string | undefined,
  picked: { pacienteId: number; nome: string; phoneDiffers: boolean }
): Promise<PatientLookup> {
  try {
    const live = await feegowClient.searchPatient({ paciente_id: picked.pacienteId });
    if (live && nameScore(nome, live.nome) < 0.67) return { status: 'missing' };
    const livePhone = [live?.celulares, live?.telefones]
      .flat()
      .find((value) => value && digitsOnly(value).length >= 8);
    return {
      status: 'found',
      pacienteId: picked.pacienteId,
      nome: live?.nome || picked.nome,
      phoneDiffers: Boolean(phone && livePhone && !phonesSimilar(phone, livePhone)),
    };
  } catch (err) {
    console.warn('[feegow] chart confirm failed:', err);
    return { status: 'found', ...picked };
  }
}

async function listByPhoneVariants(phone: string): Promise<NameCandidate[]> {
  const variants = brPhoneVariants(phone).slice(0, 6);
  const lists = await Promise.all(
    variants.map(async (telefone) => {
      try {
        return await feegowClient.listPatients({ telefone, limit: 3 });
      } catch (err) {
        console.warn('[feegow] patient list by phone failed:', err);
        return [];
      }
    })
  );
  return lists.flat().map((row) => ({
    pacienteId: row.patient_id,
    nome: row.nome,
    phone: row.celular,
  }));
}

function dedupeCandidates(rows: NameCandidate[]): NameCandidate[] {
  const seen = new Map<number, NameCandidate>();
  for (const row of rows) {
    if (!seen.has(row.pacienteId)) seen.set(row.pacienteId, row);
  }
  return [...seen.values()];
}

async function linkPatientToContact(
  db: SupabaseClient,
  accountId: string,
  pacienteId: number,
  contactId?: string
): Promise<void> {
  if (!contactId) return;
  await db
    .from('feegow_patients')
    .update({ contact_id: null })
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .neq('paciente_id', pacienteId);
  await db
    .from('feegow_patients')
    .update({ contact_id: contactId })
    .eq('account_id', accountId)
    .eq('paciente_id', pacienteId);
}

async function upsertPatientCache(
  db: SupabaseClient,
  accountId: string,
  row: {
    phone?: string;
    contactId?: string;
    paciente_id: number;
    nome_completo?: string;
    cpf?: string;
    data_nascimento?: string;
    genero?: 'M' | 'F';
    email?: string;
    raw_data?: unknown;
  }
): Promise<void> {
  const { error } = await db.from('feegow_patients').upsert(
    {
      account_id: accountId,
      ...(row.contactId ? { contact_id: row.contactId } : {}),
      ...(row.phone ? { phone: row.phone } : {}),
      ...(row.cpf ? { cpf: row.cpf } : {}),
      paciente_id: row.paciente_id,
      nome_completo: row.nome_completo ?? null,
      data_nascimento: row.data_nascimento ?? null,
      genero: row.genero ?? null,
      email: row.email ?? null,
      raw_data: row.raw_data ?? null,
      last_synced_at: new Date().toISOString(),
    },
    { onConflict: 'account_id,paciente_id' }
  );
  if (error) {
    console.error('[feegow] patient cache upsert error:', error.message);
  }
}

// ------------------------------------------------------------
// Disponibilidade
// ------------------------------------------------------------

export interface GetSlotsInput {
  procedimento_id?: number;
  especialidade_id?: number;
  profissional_id?: number;
  unidade_id?: number;
  convenio_id?: number;
  /** dd-mm-YYYY */
  data_start: string;
  /** dd-mm-YYYY */
  data_end: string;
}

export interface GetSlotsResult {
  slots: FeegowSlotRow[];
  from_cache: boolean;
}

function buildSlotsCacheKey(input: GetSlotsInput): string {
  const {
    procedimento_id,
    especialidade_id,
    profissional_id,
    unidade_id,
    convenio_id,
  } = input;
  return [
    'slots',
    input.data_start,
    input.data_end,
    `p${procedimento_id ?? ''}`,
    `e${especialidade_id ?? ''}`,
    `pr${profissional_id ?? ''}`,
    `u${unidade_id ?? ''}`,
    `c${convenio_id ?? ''}`,
  ].join(':');
}

/**
 * Normaliza o content aninhado da Feegow
 * { prof: { local: { data: [horários] } } } em linhas planas.
 */
export function normalizeSchedule(
  raw: Record<string, unknown>
): FeegowSlotRow[] {
  const rows: FeegowSlotRow[] = [];
  for (const [profId, value] of Object.entries(raw)) {
    const prof = value as
      { local_id?: Record<string, Record<string, string[]>> } | undefined;
    if (!prof?.local_id) continue;
    const profissional_id = Number(profId);
    for (const [localId, dates] of Object.entries(prof.local_id)) {
      if (!dates || typeof dates !== 'object') continue;
      for (const [date, times] of Object.entries(dates)) {
        if (!Array.isArray(times)) continue;
        let iso: string;
        try {
          iso = fromFeegowDate(date);
        } catch {
          continue;
        }
        rows.push({
          profissional_id,
          local_id: Number(localId),
          data: iso,
          horarios: times.filter((t) => typeof t === 'string').sort(),
        });
      }
    }
  }
  return rows;
}

/**
 * Horários disponíveis, com cache curto em feegow_slots_cache.
 * O cache é melhor esforço: se a leitura/escrita falhar, a resposta
 * da API segue normal (nunca deixa a conversa cair por causa do cache).
 */
export async function getAvailableSlots(
  db: SupabaseClient,
  accountId: string,
  input: GetSlotsInput
): Promise<GetSlotsResult> {
  requireToken();
  if (!input.procedimento_id && !input.especialidade_id) {
    throw new Error('procedimento_id ou especialidade_id é obrigatório');
  }

  const cacheKey = buildSlotsCacheKey(input);
  const now = new Date().toISOString();

  try {
    const { data: cached } = await db
      .from('feegow_slots_cache')
      .select('horarios, profissional_id, local_id, data')
      .eq('account_id', accountId)
      .eq('cache_key', cacheKey)
      .gt('expires_at', now)
      .order('data', { ascending: true });
    if (cached && cached.length > 0) {
      return {
        from_cache: true,
        slots: (
          cached as unknown as Array<{
            horarios: string[];
            profissional_id: number;
            local_id: number;
            data: string;
          }>
        ).map((r) => ({
          profissional_id: r.profissional_id,
          local_id: r.local_id,
          data: r.data,
          horarios: r.horarios,
        })),
      };
    }
  } catch (err) {
    console.warn('[feegow] slots cache read failed:', (err as Error).message);
  }

  const raw = await withTokenHealth(db, accountId, () =>
    feegowClient.availableSchedule({
      tipo: input.procedimento_id ? 'P' : 'E',
      procedimento_id: input.procedimento_id,
      especialidade_id: input.especialidade_id,
      data_start: input.data_start,
      data_end: input.data_end,
      profissional_id: input.profissional_id,
      unidade_id: input.unidade_id,
      convenio_id: input.convenio_id,
    })
  );

  const slots = normalizeSchedule(raw as unknown as Record<string, unknown>);

  // Cache por linha (profissional + local + data).
  try {
    const expiresAt = new Date(Date.now() + SLOTS_TTL_MS).toISOString();
    const rows = slots.map((s) => ({
      account_id: accountId,
      cache_key: `${cacheKey}:${s.profissional_id}:${s.local_id}:${s.data}`,
      profissional_id: s.profissional_id,
      procedimento_id: input.procedimento_id ?? null,
      especialidade_id: input.especialidade_id ?? null,
      local_id: s.local_id,
      unidade_id: input.unidade_id ?? null,
      data: s.data,
      horarios: s.horarios,
      expires_at: expiresAt,
    }));
    if (rows.length > 0) {
      const { error } = await db
        .from('feegow_slots_cache')
        .upsert(rows, { onConflict: 'account_id,cache_key' });
      if (error) {
        console.warn('[feegow] slots cache write failed:', error.message);
      }
    }
  } catch (err) {
    console.warn('[feegow] slots cache write failed:', (err as Error).message);
  }

  return { slots, from_cache: false };
}

// ------------------------------------------------------------
// Agendamentos
// ------------------------------------------------------------

export interface CreateAppointmentInput {
  paciente_id: number;
  profissional_id: number;
  especialidade_id: number;
  procedimento_id: number;
  /** dd-mm-YYYY */
  data: string;
  /** HH:MM:SS */
  horario: string;
  /** Valor em CENTAVOS (obrigatório na Feegow). */
  valor: number;
  /** 0 = particular, 1 = convênio (valor deve ser 0). */
  plano?: 0 | 1;
  local_id?: number;
  convenio_id?: number;
  convenio_plano_id?: number;
  tabela_id?: number;
  notas?: string;
  celular?: string;
  email?: string;
  contactId?: string;
}

function appointmentLogRow(
  accountId: string,
  input: CreateAppointmentInput,
  agendamentoId: number,
  raw: unknown
) {
  return {
    account_id: accountId,
    contact_id: input.contactId ?? null,
    paciente_id: input.paciente_id,
    agendamento_id: agendamentoId,
    profissional_id: input.profissional_id,
    procedimento_id: input.procedimento_id,
    especialidade_id: input.especialidade_id,
    data: fromFeegowDate(input.data), // ISO para a coluna DATE
    horario: input.horario,
    status: 'criado',
    canal: 'whatsapp_wacrm',
    raw_response: raw ?? null,
  };
}

/**
 * Cria o agendamento na Feegow e loga localmente. O 409 da API
 * (horário ocupado / paciente inválido) vira FeegowSlotUnavailableError.
 *
 * REGRAS DE NEGÓCIO (imutáveis):
 *   - Nada de agendamentos retroativos (a própria API também recusa).
 *   - Nada de encaixes: o horário pedido PRECISA existir na grade de
 *     horários que a Feegow devolve para aquele profissional/local/data.
 *     Slots de 60 min continuam de 60 min — nunca inventamos horários.
 */
export async function createAppointment(
  db: SupabaseClient,
  accountId: string,
  input: CreateAppointmentInput
): Promise<{ agendamento_id: number; link?: string }> {
  requireToken();
  const config = await getFeegowConfig(db, accountId);
  if (!config.enabled) {
    throw new Error('Integração Feegow desativada para esta conta');
  }

  // Sem agendamentos no passado (falha rápida, antes de tocar a API).
  const slotDateIso = fromFeegowDate(input.data);
  if (slotDateIso < new Date().toISOString().slice(0, 10)) {
    throw new FeegowSlotUnavailableError(
      'Agendamentos retroativos não são permitidos'
    );
  }

  // Grade: o horário tem que vir da lista da Feegow para este
  // profissional + local + data. Busca fresca (cache de 15 min) no
  // exato slot — a API continua sendo a última palavra (409).
  const bookingLocalId = input.local_id ?? config.localId;
  const grid = await getAvailableSlots(db, accountId, {
    procedimento_id: input.procedimento_id,
    especialidade_id: input.especialidade_id,
    profissional_id: input.profissional_id,
    ...(config.convenioId ? { convenio_id: config.convenioId } : {}),
    data_start: input.data,
    data_end: input.data,
  });
  const onGrid = grid.slots.some(
    (s) =>
      s.profissional_id === input.profissional_id &&
      s.data === slotDateIso &&
      s.local_id === bookingLocalId &&
      s.horarios.includes(input.horario)
  );
  if (!onGrid) {
    throw new FeegowSlotUnavailableError(
      'Horário fora da grade do Feegow — use exatamente um horário retornado pela busca de disponibilidade'
    );
  }

  const plano = input.plano ?? 0;
  const body = {
    local_id: input.local_id ?? config.localId,
    paciente_id: input.paciente_id,
    profissional_id: input.profissional_id,
    especialidade_id: input.especialidade_id,
    procedimento_id: input.procedimento_id,
    data: input.data,
    horario: input.horario,
    valor: plano === 1 ? 0 : input.valor,
    plano,
    canal_id: config.canalId,
    ...(plano === 1 && config.convenioId
      ? { convenio_id: config.convenioId }
      : {}),
    ...(plano === 1 && config.convenioPlanoId
      ? { convenio_plano_id: config.convenioPlanoId }
      : {}),
    ...(config.tabelaId ? { tabela_id: config.tabelaId } : {}),
    ...(input.notas ? { notas: input.notas } : {}),
    ...(input.celular ? { celular: digitsOnly(input.celular) } : {}),
    ...(input.email ? { email: input.email } : {}),
  };

  const result = await withTokenHealth(db, accountId, () =>
    feegowClient.createAppointment(body)
  );

  try {
    const { error } = await db
      .from('feegow_appointments')
      .insert(
        appointmentLogRow(accountId, input, result.agendamento_id, result)
      );
    if (error) {
      console.warn('[feegow] appointment log insert failed:', error.message);
    }
  } catch (err) {
    console.warn(
      '[feegow] appointment log insert failed:',
      (err as Error).message
    );
  }

  return result;
}

export interface SearchAppointmentsInput {
  paciente_id?: number;
  profissional_id?: number;
  agendamento_id?: number;
  /** dd-mm-YYYY */
  data_start?: string;
  /** dd-mm-YYYY */
  data_end?: string;
  status_id?: string;
  start?: number;
  offset?: number;
}

/** Busca na Feegow e espelha no log local (upsert por agendamento_id). */
export async function searchAppointments(
  db: SupabaseClient,
  accountId: string,
  input: SearchAppointmentsInput
): Promise<FeegowAppointment[]> {
  requireToken();
  const results = await withTokenHealth(db, accountId, () =>
    feegowClient.searchAppointments({
      agendamento_id: input.agendamento_id,
      data_start: input.data_start,
      data_end: input.data_end,
      paciente_id: input.paciente_id,
      profissional_id: input.profissional_id,
      status_id: input.status_id,
      list_procedures: 1,
      start: input.start,
      offset: input.offset,
    })
  );

  try {
    const rows = results
      .filter((a) => typeof a.agendamento_id === 'number')
      .map((a) => {
        let data: string | null = null;
        try {
          data = fromFeegowDate(a.data);
        } catch {
          data = null;
        }
        return {
          account_id: accountId,
          paciente_id: a.paciente_id ?? null,
          agendamento_id: a.agendamento_id,
          profissional_id: a.profissional_id ?? null,
          procedimento_id: a.procedimento_id ?? null,
          especialidade_id: a.especialidade_id ?? null,
          data,
          horario: a.horario ?? null,
          status_id: a.status_id ?? null,
          canal: 'whatsapp_wacrm',
          raw_response: a,
        };
      });
    if (rows.length > 0) {
      const { error } = await db
        .from('feegow_appointments')
        .upsert(rows, { onConflict: 'account_id,agendamento_id' });
      if (error) {
        console.warn('[feegow] appointments sync failed:', error.message);
      }
    }
  } catch (err) {
    console.warn('[feegow] appointments sync failed:', (err as Error).message);
  }

  return results;
}

/** Cancela na Feegow e marca o log local. */
export async function cancelAppointment(
  db: SupabaseClient,
  accountId: string,
  input: { agendamento_id: number; motivo_id: number; obs?: string }
): Promise<string> {
  requireToken();
  const message = await withTokenHealth(db, accountId, () =>
    feegowClient.cancelAppointment({
      agendamento_id: input.agendamento_id,
      motivo_id: input.motivo_id,
      ...(input.obs ? { obs: input.obs } : {}),
    })
  );
  try {
    await db
      .from('feegow_appointments')
      .update({ status: 'cancelado' })
      .eq('account_id', accountId)
      .eq('agendamento_id', input.agendamento_id);
  } catch (err) {
    console.warn('[feegow] cancel log update failed:', (err as Error).message);
  }
  return message;
}

/** Remarca na Feegow e atualiza o log local. */
export async function rescheduleAppointment(
  db: SupabaseClient,
  accountId: string,
  input: {
    agendamento_id: number;
    motivo_id: number;
    data: string; // dd-mm-YYYY
    horario: string; // HH:MM:SS
    obs?: string;
  }
): Promise<string> {
  requireToken();
  const message = await withTokenHealth(db, accountId, () =>
    feegowClient.reschedule({
      agendamento_id: input.agendamento_id,
      motivo_id: input.motivo_id,
      data: input.data,
      horario: input.horario,
      ...(input.obs ? { obs: input.obs } : {}),
    })
  );
  try {
    await db
      .from('feegow_appointments')
      .update({
        data: fromFeegowDate(input.data),
        horario: input.horario,
        status: 'remarcado',
      })
      .eq('account_id', accountId)
      .eq('agendamento_id', input.agendamento_id);
  } catch (err) {
    console.warn(
      '[feegow] reschedule log update failed:',
      (err as Error).message
    );
  }
  return message;
}

// ------------------------------------------------------------
// Catálogos (cache genérico)
// ------------------------------------------------------------

export interface CatalogParams {
  ativo?: 0 | 1;
  unidade_id?: number;
  especialidade_id?: number;
  profissional_id?: number;
  paciente_id?: number;
  tipo_procedimento?: number;
  tabela_id?: number;
}

function catalogCacheKey(params: CatalogParams): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
  return parts.join('&');
}

export async function getCatalog(
  db: SupabaseClient,
  accountId: string,
  kind: FeegowCatalogKind,
  params: CatalogParams = {}
): Promise<{ data: unknown; from_cache: boolean }> {
  requireToken();
  const cacheKey = catalogCacheKey(params);
  const now = new Date().toISOString();

  try {
    const { data: cached } = await db
      .from('feegow_catalog_cache')
      .select('data')
      .eq('account_id', accountId)
      .eq('kind', kind)
      .eq('cache_key', cacheKey)
      .gt('expires_at', now)
      .maybeSingle();
    if (cached) {
      return { data: cached.data, from_cache: true };
    }
  } catch (err) {
    console.warn('[feegow] catalog cache read failed:', (err as Error).message);
  }

  const data = await withTokenHealth(db, accountId, async () => {
    switch (kind) {
      case 'professionals':
        return feegowClient.listProfessionals({
          ...(params.ativo !== undefined ? { ativo: params.ativo } : {}),
          ...(params.unidade_id !== undefined
            ? { unidade_id: params.unidade_id }
            : {}),
          ...(params.especialidade_id !== undefined
            ? { especialidade_id: params.especialidade_id }
            : {}),
        });
      case 'specialties':
        return feegowClient.listSpecialties();
      case 'procedures':
        return feegowClient.listProcedures({
          ...(params.unidade_id !== undefined
            ? { unidade_id: params.unidade_id }
            : {}),
          ...(params.paciente_id !== undefined
            ? { paciente_id: params.paciente_id }
            : {}),
          ...(params.tipo_procedimento !== undefined
            ? { tipo_procedimento: params.tipo_procedimento }
            : {}),
          ...(params.especialidade_id !== undefined
            ? { especialidade_id: params.especialidade_id }
            : {}),
          ...(params.profissional_id !== undefined
            ? { profissional_id: params.profissional_id }
            : {}),
          ...(params.tabela_id !== undefined
            ? { tabela_id: params.tabela_id }
            : {}),
        });
      case 'statuses':
        return feegowClient.listStatuses();
      case 'motives':
        return feegowClient.listMotives();
      case 'channels':
        return feegowClient.listChannels();
      case 'units':
        return feegowClient.listUnits();
      case 'locals':
        return feegowClient.listLocals();
      default:
        throw new Error(`Unknown catalog kind: ${kind}`);
    }
  });

  try {
    const { error } = await db.from('feegow_catalog_cache').upsert(
      {
        account_id: accountId,
        kind,
        cache_key: cacheKey,
        data,
        expires_at: new Date(Date.now() + CATALOG_TTL_MS[kind]).toISOString(),
      },
      { onConflict: 'account_id,kind,cache_key' }
    );
    if (error) {
      console.warn('[feegow] catalog cache write failed:', error.message);
    }
  } catch (err) {
    console.warn(
      '[feegow] catalog cache write failed:',
      (err as Error).message
    );
  }

  return { data, from_cache: false };
}

// ------------------------------------------------------------
// Health
// ------------------------------------------------------------

export async function feegowHealth(
  db: SupabaseClient,
  accountId: string
): Promise<{
  token_configured: boolean;
  token_expires_at: string | null;
  config: FeegowConfig;
}> {
  const config = await getFeegowConfig(db, accountId);
  const expiresAt = feegowClient.tokenExpiresAt();
  return {
    token_configured: Boolean(process.env.FEEGOW_TOKEN),
    token_expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
    config,
  };
}

/** Helpers de formato re-exportados para rotas/validação. */
export { toFeegowDate };
