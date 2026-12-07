-- ============================================================
-- 063_ai_reply_queue.sql — debounced AI auto-reply queue
--
-- Debounce queue for the AI auto-reply bot. Every inbound message
-- that passes the bot's eligibility gates upserts one pending row per
-- conversation, pushing `run_at` forward by the debounce window
-- (`AI_REPLY_DEBOUNCE_MS`, default 3000 ms) — so a burst of
-- rapid-fire messages (the classic "typed in parts" pattern) collapses
-- into a single generation that sees the whole burst as context.
--
-- A row is claimed (status pending → processing) by exactly one
-- worker — the inline fast-path in the inbound webhook's `after()`
-- block, or the /api/ai-reply/cron pinger — which serializes replies
-- per conversation (never two concurrent generations for one thread,
-- so the customer never gets two near-identical replies).
--
-- Service-role only — no user policy exposed, same as
-- automation_pending_executions (006).
--
-- Idempotent — safe to run multiple times.
-- ============================================================

CREATE TABLE IF NOT EXISTS ai_reply_queue (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id            uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id       uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  contact_id            uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  config_owner_user_id  uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- Latest inbound wamid that (re)scheduled this row; the generation
  -- aborts if an even newer customer message exists at send time.
  inbound_message_id    text NOT NULL,
  status                text NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'processing')),
  -- The debounce boundary. Slides forward on every upsert for the
  -- same conversation; a worker may only claim a row once it's due.
  run_at                timestamptz NOT NULL,
  claimed_at            timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- One pending row per conversation: the debounce upsert target. A new
-- row can still be inserted while one is 'processing' — that's how a
-- message arriving mid-generation queues its own reply.
CREATE UNIQUE INDEX IF NOT EXISTS ai_reply_queue_one_pending_per_conversation
  ON ai_reply_queue (conversation_id) WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_ai_reply_queue_due
  ON ai_reply_queue (run_at) WHERE status = 'pending';

-- Stalled-processing recovery (the pinger requeues rows stuck in
-- 'processing' past the threshold).
CREATE INDEX IF NOT EXISTS idx_ai_reply_queue_stalled
  ON ai_reply_queue (claimed_at) WHERE status = 'processing';

ALTER TABLE ai_reply_queue ENABLE ROW LEVEL SECURITY;
-- No SELECT/INSERT/UPDATE/DELETE policy for authenticated users — all
-- access is server-side via the service-role key.

-- ============================================================
-- Upsert one pending row per conversation (debounce slide).
--
-- The partial unique index above can't be addressed through PostgREST
-- upserts (its ON CONFLICT inference doesn't support predicates), so
-- the enqueue path calls this function. `run_at` only ever moves
-- forward (`GREATEST`) and `inbound_message_id` only advances when
-- `run_at` does — an out-of-order concurrent enqueue must not rewind
-- either field, or a stale wamid would make the generation abort
-- against a newer message it already has in context.
-- ============================================================
CREATE OR REPLACE FUNCTION public.upsert_ai_reply_row(
  p_account_id           uuid,
  p_conversation_id      uuid,
  p_contact_id           uuid,
  p_config_owner_user_id uuid,
  p_inbound_message_id   text,
  p_run_at               timestamptz
)
RETURNS uuid AS $$
  INSERT INTO ai_reply_queue (
    account_id, conversation_id, contact_id, config_owner_user_id,
    inbound_message_id, run_at
  )
  VALUES (
    p_account_id, p_conversation_id, p_contact_id, p_config_owner_user_id,
    p_inbound_message_id, p_run_at
  )
  ON CONFLICT (conversation_id) WHERE status = 'pending'
  DO UPDATE SET
    inbound_message_id = CASE
      WHEN EXCLUDED.run_at > ai_reply_queue.run_at THEN EXCLUDED.inbound_message_id
      ELSE ai_reply_queue.inbound_message_id
    END,
    run_at = GREATEST(ai_reply_queue.run_at, EXCLUDED.run_at),
    updated_at = now()
  RETURNING id;
$$ LANGUAGE sql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.upsert_ai_reply_row(uuid, uuid, uuid, uuid, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_ai_reply_row(uuid, uuid, uuid, uuid, text, timestamptz)
  TO service_role;

-- ============================================================
-- Atomic claim: pending → processing, only when the row is due and no
-- other row of the same conversation is already processing. Returns
-- true when this call won the row — the per-conversation "never two
-- concurrent generations" guarantee lives here.
-- ============================================================
CREATE OR REPLACE FUNCTION public.claim_ai_reply_row(
  p_row_id uuid,
  p_now    timestamptz
)
RETURNS boolean AS $$
  WITH claimed AS (
    UPDATE ai_reply_queue q
    SET status = 'processing', claimed_at = p_now, updated_at = now()
    WHERE q.id = p_row_id
      AND q.status = 'pending'
      AND q.run_at <= p_now
      AND NOT EXISTS (
        SELECT 1 FROM ai_reply_queue q2
        WHERE q2.conversation_id = q.conversation_id
          AND q2.status = 'processing'
          AND q2.id <> q.id
      )
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM claimed);
$$ LANGUAGE sql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.claim_ai_reply_row(uuid, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ai_reply_row(uuid, timestamptz)
  TO service_role;

-- ============================================================
-- redeem_invitation: the account-deletion guard must know about the
-- new table. Body mirrors the LATEST version (migration 061) plus the
-- ai_reply_queue data check — kept whole here so this migration stays
-- the newest definition the guard test (`redeem-invitation-migration
-- .test.ts`) reads.
-- ============================================================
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
    UNION ALL SELECT 1 FROM ai_reply_queue WHERE account_id = v_old_account_id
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
