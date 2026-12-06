// ============================================================
// Feegow routes — helpers de validação e mapeamento de erro.
//
// As rotas /api/v1/feegow falam o envelope padrão da API v1:
//   sucesso → { data }
//   falha   → { error: { code, message } }
// ============================================================

import { NextResponse } from 'next/server';

import { fail } from '@/lib/api/v1/respond';
import {
  FeegowApiError,
  FeegowNotConfiguredError,
  FeegowPatientNotFoundError,
  FeegowSlotUnavailableError,
} from '@/lib/feegow/client';

/** Parâmetro de query numérico (null quando ausente/inválido). */
export function numParam(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && Number.isInteger(n) ? n : null;
}

/** dd-mm-YYYY estrito (formato que a API Feegow aceita). */
export function isDdMmYyyy(value: string): boolean {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(value.trim());
  if (!m) return false;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/** HH:MM:SS no formato 24h. */
export function isHhMmSs(value: string): boolean {
  const m = /^(\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return false;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const s = Number(m[3]);
  return h >= 0 && h <= 23 && min >= 0 && min <= 59 && s >= 0 && s <= 59;
}

/** yyyy-mm-dd estrito (para data_nascimento). */
export function isIsoDate(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) && !Number.isNaN(Date.parse(value))
  );
}

/** Só dígitos. */
export function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

/**
 * Mapeia erros do service para o envelope da API v1. Devolve `null`
 * para erros que NÃO são do domínio Feegow (ex.: ApiError de auth /
 * rate-limit), que o chamador repassa a `toApiErrorResponse`.
 */
export function toFeegowErrorResponse(err: unknown): NextResponse | null {
  if (err instanceof FeegowNotConfiguredError) {
    return fail('unavailable', 'Feegow integration is not configured', 503);
  }
  if (err instanceof FeegowPatientNotFoundError) {
    return fail(
      'not_found',
      'Patient not found in Feegow — provide a name to create one',
      404
    );
  }
  if (err instanceof FeegowSlotUnavailableError) {
    return fail('conflict', err.message, 409);
  }
  if (err instanceof FeegowApiError) {
    if (err.code === 'feegow_token_expired') {
      return fail(
        'feegow_token_expired',
        `Feegow token expired or revoked: ${err.message}`,
        502
      );
    }
    if (err.status === 0) {
      return fail('unavailable', `Feegow is unreachable: ${err.message}`, 503);
    }
    return fail(
      err.code === 'feegow_conflict' ? 'conflict' : 'feegow_error',
      err.message,
      err.status >= 400 && err.status < 600 ? err.status : 502
    );
  }
  return null;
}
