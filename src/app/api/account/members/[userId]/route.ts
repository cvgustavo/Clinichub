// ============================================================
// /api/account/members/[userId]
//
//   PATCH  — change a member's role and/or clinical profile.
//            Admin+.
//   DELETE — remove a member.          Admin+.
//
// Role changes delegate to `set_member_role` (migration 018);
// clinical profile changes delegate to `set_member_staff_role`
// (migration 061). The RPCs do the *real* authorisation work —
// caller must be admin+ (owner for self service), target must be
// in caller's account. The TS layer here only forwards the call
// and maps Postgres SQLSTATEs back to HTTP statuses.
// ============================================================

import { NextResponse } from "next/server";
import type { PostgrestError } from "@supabase/supabase-js";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { isAccountRole } from "@/lib/auth/roles";
import { isStaffRole } from "@/lib/auth/staff-roles";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";
import { getT } from "@/lib/i18n/translate";

const t = getT("Api");

// Map known SQLSTATEs from the RPCs (see migrations 018/061) onto
// HTTP statuses. The `error.code` field is the SQLSTATE; the
// `message` is the human-readable RAISE message we put in the
// migration.
function rpcErrorToResponse(err: PostgrestError): NextResponse {
  if (err.code === "42501") {
    return NextResponse.json({ error: err.message }, { status: 403 });
  }
  if (err.code === "22023") {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
  console.error("[members route] unexpected RPC error:", err);
  return NextResponse.json(
    { error: t('account.members.updateFailed') },
    { status: 500 },
  );
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  try {
    const ctx = await requireRole("admin");

    const limit = checkRateLimit(
      `admin:memberUpdate:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { userId } = await params;

    const body = (await request.json().catch(() => null)) as
      | {
          role?: unknown;
          staffRole?: unknown;
          assistsProfessionalId?: unknown;
        }
      | null;

    const role = body?.role;
    const hasStaffRole = body?.staffRole !== undefined;
    const staffRole = body?.staffRole ?? null;

    // --- CRM role change (set_member_role) ---------------------
    if (role !== undefined) {
      if (!isAccountRole(role)) {
        return NextResponse.json(
          { error: t('account.members.roleInvalid') },
          { status: 400 },
        );
      }

      // The RPC blocks promotion to / demotion from owner, but
      // surface the friendlier 400 before crossing the wire too.
      if (role === "owner") {
        return NextResponse.json(
          {
            error:
              t('account.members.useTransferOwnership'),
          },
          { status: 400 },
        );
      }

      const { error } = await ctx.supabase.rpc("set_member_role", {
        p_user_id: userId,
        p_new_role: role,
      });

      if (error) return rpcErrorToResponse(error);
    }

    // --- Clinical profile change (set_member_staff_role) --------
    if (hasStaffRole) {
      if (staffRole !== null && !isStaffRole(staffRole)) {
        return NextResponse.json(
          { error: t('account.members.staffRoleInvalid') },
          { status: 400 },
        );
      }

      let assistsProfessionalId: string | null = null;
      if (body?.assistsProfessionalId !== undefined) {
        assistsProfessionalId =
          typeof body.assistsProfessionalId === "string"
            ? body.assistsProfessionalId
            : null;
      }

      const { error } = await ctx.supabase.rpc("set_member_staff_role", {
        p_user_id: userId,
        p_staff_role: staffRole,
        p_assists_professional_id: assistsProfessionalId,
      });

      if (error) return rpcErrorToResponse(error);
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  try {
    const ctx = await requireRole("admin");

    const limit = checkRateLimit(
      `admin:memberRemove:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { userId } = await params;

    const { data, error } = await ctx.supabase.rpc("remove_account_member", {
      p_user_id: userId,
    });

    if (error) return rpcErrorToResponse(error);

    return NextResponse.json({ ok: true, newPersonalAccountId: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}
