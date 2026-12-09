-- ============================================================
-- 066_ai_reply_retry.sql — retry da resposta automática
--
-- Quando a chamada ao provedor (Grok) falha por erro transitório, a
-- linha da fila não é apagada: volta para `pending` com `run_at` no
-- futuro. O pinger `/api/ai-reply/cron` tenta de novo. `attempt_count`
-- limita as tentativas para um erro permanente não ficar em loop.
--
-- Idempotente.
-- ============================================================

ALTER TABLE ai_reply_queue
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0;

ALTER TABLE ai_reply_queue
  ADD COLUMN IF NOT EXISTS last_error text;
