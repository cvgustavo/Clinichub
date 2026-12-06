// ============================================================
// GET /api/feegow/status — status do token Feegow (sessão do dashboard)
//
// Alimenta o alerta de token vencido na UI. Decodifica o `exp` do
// JWT localmente (sem tocar a API Feegow) e lê a marca `token_error_at`
// que o service grava quando a API responde 401 (token vencido ou
// revogado em runtime).
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { feegowTokenExpiresAt } from '@/lib/feegow/client';

const EXPIRING_SOON_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias

export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount();

    const { data, error } = await supabase
      .from('feegow_config')
      .select('token_error_at')
      .eq('account_id', accountId)
      .maybeSingle();

    if (error) {
      console.error('[feegow/status] config fetch error:', error);
      return NextResponse.json(
        { error: 'Failed to read Feegow status' },
        { status: 500 }
      );
    }

    const expiresAt = feegowTokenExpiresAt();
    const now = Date.now();

    return NextResponse.json({
      token_configured: Boolean(process.env.FEEGOW_TOKEN),
      token_expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
      token_expired: expiresAt !== null && expiresAt <= now,
      token_expiring_soon:
        expiresAt !== null && expiresAt <= now + EXPIRING_SOON_WINDOW_MS,
      token_error: Boolean(data?.token_error_at),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
