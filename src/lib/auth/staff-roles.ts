// ============================================================
// Staff role helpers — pure, unit-testable, no I/O.
//
// Mirrors the `staff_role_enum` Postgres type from migration
// 061_staff_roles.sql. This is the *clinical* axis of the
// membership model, deliberately separate from `roles.ts`:
//
//   - `AccountRole` (roles.ts) governs the CRM — inbox, messages,
//     automations, system settings.
//   - `StaffRole` (this file) governs clinical resources — patient
//     card, medical records, billing, operational configuration.
//
// Golden rule (mirrors the SQL guards from migration 061):
//   An administrative role NEVER grants access to medical
//   records. Only the clinical staff roles (practitioner,
//   assistant) do — via `isClinicalStaff`, the single door every
//   medical-record guard must call. Never gate a clinical resource
//   on `accountRole` alone.
// ============================================================

import type { AccountRole } from "./roles";

export type StaffRole =
  | "receptionist"
  | "practitioner"
  | "assistant"
  | "billing"
  | "manager";

/** Ordered list of every valid clinical profile. */
export const STAFF_ROLES: readonly StaffRole[] = [
  "receptionist",
  "practitioner",
  "assistant",
  "billing",
  "manager",
] as const;

/** Type-narrow an unknown value into a valid `StaffRole`. */
export function isStaffRole(value: unknown): value is StaffRole {
  return (
    typeof value === "string" &&
    (STAFF_ROLES as readonly string[]).includes(value)
  );
}

/**
 * True iff the profile is a clinician — the ONLY door to medical
 * records (anamneses, evolutions, procedures, prescriptions,
 * clinical fields of the patient card). Recepcionistas, gerentes,
 * faturistas, and plain CRM admins/owners all return false here;
 * an owner who is also a physician carries `practitioner` in
 * addition to `owner` and passes.
 */
export function isClinicalStaff(
  staffRole: StaffRole | null | undefined,
): boolean {
  return staffRole === "practitioner" || staffRole === "assistant";
}

/**
 * True iff the member may see financial data (payments, billing).
 * Billing/manager staff profiles, or system administrators.
 * Mirrors the SQL `can_view_billing(account_id)` guard.
 */
export function canViewBilling(
  accountRole: AccountRole,
  staffRole: StaffRole | null | undefined,
): boolean {
  return (
    staffRole === "billing" ||
    staffRole === "manager" ||
    accountRole === "owner" ||
    accountRole === "admin"
  );
}

/**
 * True iff the member may manage operational configuration
 * (appointment types, pricing, schedule grids). Manager staff
 * profile, or system administrators. Mirrors the SQL
 * `can_manage_operations(account_id)` guard.
 */
export function canManageOperations(
  accountRole: AccountRole,
  staffRole: StaffRole | null | undefined,
): boolean {
  return staffRole === "manager" || accountRole === "owner" || accountRole === "admin";
}
