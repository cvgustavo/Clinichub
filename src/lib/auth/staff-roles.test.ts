import { describe, expect, it } from "vitest";

import {
  canManageOperations,
  canViewBilling,
  isClinicalStaff,
  isStaffRole,
  STAFF_ROLES,
} from "./staff-roles";

describe("isStaffRole", () => {
  it("accepts every value in STAFF_ROLES", () => {
    for (const role of STAFF_ROLES) {
      expect(isStaffRole(role)).toBe(true);
    }
  });

  it("rejects unknown strings and non-strings", () => {
    expect(isStaffRole("Practitioner")).toBe(false);
    expect(isStaffRole("doctor")).toBe(false);
    expect(isStaffRole("")).toBe(false);
    expect(isStaffRole(null)).toBe(false);
    expect(isStaffRole(undefined)).toBe(false);
    expect(isStaffRole(42)).toBe(false);
  });
});

describe("isClinicalStaff — the single door to medical records", () => {
  it.each(["practitioner", "assistant"] as const)(
    "accepts %s",
    (role) => {
      expect(isClinicalStaff(role)).toBe(true);
    },
  );

  it.each(["receptionist", "billing", "manager", null, undefined] as const)(
    "rejects %s",
    (role) => {
      expect(isClinicalStaff(role)).toBe(false);
    },
  );
});

describe("canViewBilling", () => {
  it("grants billing and manager staff profiles", () => {
    expect(canViewBilling("agent", "billing")).toBe(true);
    expect(canViewBilling("agent", "manager")).toBe(true);
  });

  it("grants system administrators", () => {
    expect(canViewBilling("owner", null)).toBe(true);
    expect(canViewBilling("admin", null)).toBe(true);
  });

  it("denies clinicians and receptionists with no admin role", () => {
    expect(canViewBilling("agent", "practitioner")).toBe(false);
    expect(canViewBilling("agent", "assistant")).toBe(false);
    expect(canViewBilling("agent", "receptionist")).toBe(false);
    expect(canViewBilling("viewer", null)).toBe(false);
  });
});

describe("canManageOperations", () => {
  it("grants manager staff profile", () => {
    expect(canManageOperations("agent", "manager")).toBe(true);
  });

  it("grants system administrators", () => {
    expect(canManageOperations("owner", null)).toBe(true);
    expect(canManageOperations("admin", null)).toBe(true);
  });

  it("denies everyone else", () => {
    expect(canManageOperations("agent", "receptionist")).toBe(false);
    expect(canManageOperations("agent", "practitioner")).toBe(false);
    expect(canManageOperations("agent", "billing")).toBe(false);
    expect(canManageOperations("viewer", null)).toBe(false);
  });
});
