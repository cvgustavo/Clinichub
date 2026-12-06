// ============================================================
// GET /api/v1/feegow/health — status da integração (scope: feegow:read)
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { feegowHealth } from '@/lib/feegow/service';
import { toFeegowErrorResponse } from '@/lib/feegow/http';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'feegow:read');
    const health = await feegowHealth(ctx.supabase, ctx.accountId);
    return ok(health);
  } catch (err) {
    return toFeegowErrorResponse(err) ?? toApiErrorResponse(err);
  }
}
