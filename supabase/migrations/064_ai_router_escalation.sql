-- ============================================================
-- 064_ai_router_escalation.sql — router de agentes + escalonamento
--
-- Novas colunas de `ai_configs` para a Fase 1/2/5 do router de
-- agentes (ver docs/planejamento-router-agentes.md):
--
--   - system_prompt_paciente_antigo — persona injetada quando o contato
--     é identificado como paciente antigo (lookup feegow_patients por
--     telefone). Vazio = usa o system_prompt padrão.
--   - handoff_courtesy_message — mensagem fixa (sem LLM) enviada ao
--     paciente antes de pausar o bot na escalação.
--   - escalation_notify_phones — números internos (dígitos, separados
--     por vírgula) que recebem a notificação de escalação no próprio
--     WhatsApp.
--
-- Sem tabelas novas — o guarda de exclusão de conta
-- (redeem_invitation) já cobre `ai_configs`.
--
-- Idempotente — seguro rodar múltiplas vezes.
-- ============================================================

ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS system_prompt_paciente_antigo TEXT;

ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS handoff_courtesy_message TEXT;

ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS escalation_notify_phones TEXT;
