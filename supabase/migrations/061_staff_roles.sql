-- ============================================================
-- 061_staff_roles.sql — Clinical staff roles (Clinichub Fase 0)
--
-- Adds a second, clinical axis to the membership model. The
-- existing `account_role` (owner/admin/agent/viewer) keeps
-- governing the CRM; the new `staff_role` governs clinical
-- resources (patient card, medical records, billing, operations).
--
-- Golden rule enforced here and mirrored in TS guards:
--   An administrative role NEVER grants access to medical
--   records. Only the clinical staff roles (practitioner,
--   assistant) do — via is_clinical_member(), the single
--   door future tables will hang their RLS on.
--
-- What this migration does
--   1. Creates `staff_role_enum` and adds `staff_role` +
--      `assists_professional_id` to `profiles`.
--   2. Creates the SECURITY DEFINER guard functions:
--        is_clinical_member(account_id)
--        can_view_billing(account_id)
--        can_manage_operations(account_id)
--   3. Creates `audit_logs` — write-only for definer functions,
--      readable by admin+. Clinical reads will be logged through
--      RPCs (open_clinical_record arrives with the medical
--      records module).
--   4. Extends `enforce_profile_privilege_columns` so clients
--      cannot self-assign staff_role (same pattern as
--      account_role).
--   5. Adds the supervised RPC `set_member_staff_role` (admin+;
--      owner may change their own), with audit logging.
--   6. Carries staff_role through invitations (peek/redeem) and
--      resets it when a member is removed.
--   7. Backfills existing owners as practitioners — Clinichub
--      fork policy: the owner is also a clinician.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

-- ============================================================
-- TYPES
-- ============================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'staff_role_enum') THEN
    CREATE TYPE staff_role_enum AS ENUM
      ('receptionist', 'practitioner', 'assistant', 'billing', 'manager');
  END IF;
END $$;

-- ============================================================
-- PROFILES EXTENSION
--
-- staff_role lives on profiles for the same reason account_role
-- does: one account per user, so one row already loaded by the
-- auth hook answers every clinical gate.
--
-- assists_professional_id links an assistant to the practitioner
-- they assist. NULL means "all patients of the account".
-- ============================================================
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS staff_role staff_role_enum,
  ADD COLUMN IF NOT EXISTS assists_professional_id UUID
    REFERENCES profiles(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_profiles_account_staff_role
  ON profiles(account_id, staff_role);

-- ============================================================
-- GUARD FUNCTIONS
--
-- SECURITY DEFINER like is_account_member, so policy bodies can
-- read `profiles` without recursive RLS evaluation. All three
-- take the target account_id and evaluate the CALLING user
-- (auth.uid()) — the same contract as is_account_member.
-- ============================================================

-- True iff the caller is a clinician (practitioner / assistant)
-- in the target account. The ONLY door to medical records.
CREATE OR REPLACE FUNCTION public.is_clinical_member(
  target_account_id UUID
) RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM profiles p
    WHERE p.user_id = auth.uid()
      AND p.account_id = target_account_id
      AND p.staff_role IN ('practitioner', 'assistant')
  );
$$;

ALTER FUNCTION public.is_clinical_member(UUID) OWNER TO postgres;
GRANT EXECUTE ON FUNCTION public.is_clinical_member(UUID) TO authenticated, service_role;

-- True iff the caller may see financial data: billing/manager
-- staff roles, or system administrators (owner/admin).
CREATE OR REPLACE FUNCTION public.can_view_billing(
  target_account_id UUID
) RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM profiles p
    WHERE p.user_id = auth.uid()
      AND p.account_id = target_account_id
      AND (
        p.staff_role IN ('billing', 'manager')
        OR p.account_role IN ('owner', 'admin')
      )
  );
$$;

ALTER FUNCTION public.can_view_billing(UUID) OWNER TO postgres;
GRANT EXECUTE ON FUNCTION public.can_view_billing(UUID) TO authenticated, service_role;

-- True iff the caller may manage operational configuration
-- (appointment types, pricing, schedule grids): manager staff
-- role, or system administrators.
CREATE OR REPLACE FUNCTION public.can_manage_operations(
  target_account_id UUID
) RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM profiles p
    WHERE p.user_id = auth.uid()
      AND p.account_id = target_account_id
      AND (
        p.staff_role = 'manager'
        OR p.account_role IN ('owner', 'admin')
      )
  );
$$;

ALTER FUNCTION public.can_manage_operations(UUID) OWNER TO postgres;
GRANT EXECUTE ON FUNCTION public.can_manage_operations(UUID) TO authenticated, service_role;

-- ============================================================
-- AUDIT LOGS
--
-- Append-only trail for sensitive actions. Inserts happen only
-- from SECURITY DEFINER functions (service role bypasses RLS as
-- usual); there is intentionally no client INSERT/UPDATE/DELETE
-- policy. Reads are admin+ only.
-- ============================================================
CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  actor_user_id UUID NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_account_created
  ON audit_logs(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_entity
  ON audit_logs(entity_type, entity_id);

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS audit_logs_select ON audit_logs;
CREATE POLICY audit_logs_select ON audit_logs FOR SELECT
  USING (is_account_member(account_id, 'admin'));

-- ============================================================
-- PROFILE WRITE PROTECTION
--
-- Extends 055's trigger: staff_role and assists_professional_id
-- join account_role/account_id as columns that cannot be changed
-- directly by clients — only through the RPC below, which runs
-- as its definer and passes the current_user guard.
-- ============================================================
CREATE OR REPLACE FUNCTION public.enforce_profile_privilege_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION
      'profiles are created by the signup trigger; they cannot be inserted directly'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.account_role IS DISTINCT FROM OLD.account_role
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
  THEN
    RAISE EXCEPTION
      'account_role and account_id cannot be changed directly; use the account member/invitation RPCs'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.staff_role IS DISTINCT FROM OLD.staff_role
     OR NEW.assists_professional_id IS DISTINCT FROM OLD.assists_professional_id
  THEN
    RAISE EXCEPTION
      'staff_role and assists_professional_id cannot be changed directly; use set_member_staff_role'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_profile_privilege_columns() OWNER TO postgres;

DROP TRIGGER IF EXISTS enforce_profile_privilege_columns ON public.profiles;
CREATE TRIGGER enforce_profile_privilege_columns
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.enforce_profile_privilege_columns();

-- ============================================================
-- set_member_staff_role(p_user_id, p_staff_role, p_assists…)
--
-- Admin+ changes another member's clinical profile within the
-- caller's account. The account OWNER may change their own
-- (the owner is also a clinician in Clinichub); nobody else may
-- self-grant — an admin self-promoting to practitioner would
-- break the golden rule, so it is refused.
--
-- An assistant may be linked to a practitioner (assists) in the
-- same account; any other staff_role clears the link.
--
-- Error contract (SQLSTATE):
--   42501 — forbidden
--   22023 — bad input / 400
-- ============================================================
CREATE OR REPLACE FUNCTION public.set_member_staff_role(
  p_user_id UUID,
  p_staff_role staff_role_enum,
  p_assists_professional_id UUID DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_account_id UUID;
  v_caller_role account_role_enum;
  v_target_account_id UUID;
  v_effective_assists UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT account_id, account_role
  INTO v_caller_account_id, v_caller_role
  FROM profiles
  WHERE user_id = auth.uid();

  IF v_caller_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no account' USING ERRCODE = '42501';
  END IF;

  IF v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'This action requires the admin role or higher'
      USING ERRCODE = '42501';
  END IF;

  -- Self-service is owner-only: the owner sets their own clinical
  -- profile; an admin may not grant themselves clinical access.
  IF p_user_id = auth.uid() AND v_caller_role <> 'owner' THEN
    RAISE EXCEPTION 'Only the account owner can change their own clinical profile'
      USING ERRCODE = '42501';
  END IF;

  SELECT account_id
  INTO v_target_account_id
  FROM profiles
  WHERE user_id = p_user_id;

  IF v_target_account_id IS NULL THEN
    RAISE EXCEPTION 'Target user not found' USING ERRCODE = '22023';
  END IF;

  IF v_target_account_id <> v_caller_account_id THEN
    RAISE EXCEPTION 'Target user is not a member of your account'
      USING ERRCODE = '42501';
  END IF;

  -- Validate the assistant → practitioner link.
  v_effective_assists := p_assists_professional_id;
  IF p_assists_professional_id IS NOT NULL THEN
    IF p_staff_role IS DISTINCT FROM 'assistant' THEN
      RAISE EXCEPTION 'Only assistants can be linked to a professional'
        USING ERRCODE = '22023';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.user_id = p_assists_professional_id
        AND p.account_id = v_caller_account_id
        AND p.staff_role = 'practitioner'
    ) THEN
      RAISE EXCEPTION 'Assisted professional must be a practitioner in your account'
        USING ERRCODE = '22023';
    END IF;
  ELSIF p_staff_role IS DISTINCT FROM 'assistant' THEN
    -- Any non-assistant profile carries no assist link.
    v_effective_assists := NULL;
  END IF;

  UPDATE profiles
  SET staff_role = p_staff_role,
      assists_professional_id = v_effective_assists
  WHERE user_id = p_user_id;

  INSERT INTO audit_logs (
    account_id, actor_user_id, action, entity_type, entity_id, metadata
  ) VALUES (
    v_caller_account_id,
    auth.uid(),
    'staff_role.changed',
    'profile',
    p_user_id,
    jsonb_build_object(
      'staff_role', p_staff_role::text,
      'assists_professional_id', v_effective_assists
    )
  );
END;
$$;

ALTER FUNCTION public.set_member_staff_role(UUID, staff_role_enum, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.set_member_staff_role(UUID, staff_role_enum, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_member_staff_role(UUID, staff_role_enum, UUID) TO authenticated;

-- ============================================================
-- INVITATIONS CARRY THE CLINICAL PROFILE
-- ============================================================
ALTER TABLE account_invitations
  ADD COLUMN IF NOT EXISTS staff_role staff_role_enum;

-- peek_invitation: surface the offered clinical profile on the
-- /join/<token> page (body mirrors 019 plus staff_role).
CREATE OR REPLACE FUNCTION public.peek_invitation(
  p_token_hash TEXT
) RETURNS JSON
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inv account_invitations%ROWTYPE;
  v_account_name TEXT;
BEGIN
  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF v_inv.accepted_at IS NOT NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'used');
  END IF;

  IF v_inv.expires_at <= NOW() THEN
    RETURN json_build_object('ok', false, 'reason', 'expired');
  END IF;

  SELECT name INTO v_account_name
  FROM accounts
  WHERE id = v_inv.account_id;

  RETURN json_build_object(
    'ok', true,
    'account_name', v_account_name,
    'role', v_inv.role,
    'staff_role', v_inv.staff_role,
    'expires_at', v_inv.expires_at
  );
END;
$$;

ALTER FUNCTION public.peek_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.peek_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.peek_invitation(TEXT) TO anon, authenticated;

-- redeem_invitation: stamp the invited clinical profile on join.
-- Body mirrors the LATEST version (migration 047) plus the
-- staff_role stamping and the audit_logs data check.
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM audit_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM feegow_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM feegow_patients WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM feegow_catalog_cache WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM feegow_slots_cache WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM feegow_appointments WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role,
      staff_role = v_inv.staff_role,
      assists_professional_id = NULL
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;

-- remove_account_member: a member who leaves (or is removed)
-- starts a fresh personal account WITHOUT their old clinical
-- profile — the staff_role never leaks to another account.
-- (Body mirrors 055 plus staff_role / assists reset.)
CREATE OR REPLACE FUNCTION public.remove_account_member(
  p_user_id UUID
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_account_id UUID;
  v_caller_role account_role_enum;
  v_target_account_id UUID;
  v_target_role account_role_enum;
  v_target_name TEXT;
  v_target_email TEXT;
  v_new_account_id UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM profiles
  WHERE user_id IN (auth.uid(), p_user_id)
  ORDER BY user_id
  FOR UPDATE;

  SELECT account_id, account_role
  INTO v_caller_account_id, v_caller_role
  FROM profiles
  WHERE user_id = auth.uid();

  IF v_caller_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no account' USING ERRCODE = '42501';
  END IF;

  IF v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'This action requires the admin role or higher'
      USING ERRCODE = '42501';
  END IF;

  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Cannot remove yourself; transfer ownership or leave the account instead'
      USING ERRCODE = '22023';
  END IF;

  SELECT account_id, account_role, full_name, email
  INTO v_target_account_id, v_target_role, v_target_name, v_target_email
  FROM profiles
  WHERE user_id = p_user_id;

  IF v_target_account_id IS NULL THEN
    RAISE EXCEPTION 'Target user not found' USING ERRCODE = '22023';
  END IF;

  IF v_target_account_id <> v_caller_account_id THEN
    RAISE EXCEPTION 'Target user is not a member of your account'
      USING ERRCODE = '42501';
  END IF;

  IF v_target_role = 'owner' THEN
    RAISE EXCEPTION 'Cannot remove the account owner; transfer ownership first'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO accounts (name, owner_user_id)
  VALUES (
    COALESCE(NULLIF(v_target_name, ''), v_target_email, 'My account'),
    p_user_id
  )
  RETURNING id INTO v_new_account_id;

  UPDATE profiles
  SET account_id = v_new_account_id,
      account_role = 'owner',
      staff_role = NULL,
      assists_professional_id = NULL
  WHERE user_id = p_user_id;

  UPDATE conversations
  SET assigned_agent_id = NULL
  WHERE account_id = v_target_account_id
    AND assigned_agent_id = p_user_id;

  RETURN v_new_account_id;
END;
$$;

ALTER FUNCTION public.remove_account_member(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.remove_account_member(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.remove_account_member(UUID) TO authenticated;

-- ============================================================
-- BACKFILL — Clinichub fork policy: the account owner is also a
-- clinician. Existing owners start with the practitioner profile;
-- they can demote themselves later via set_member_staff_role.
-- ============================================================
UPDATE profiles
SET staff_role = 'practitioner'
WHERE account_role = 'owner'
  AND staff_role IS NULL;
