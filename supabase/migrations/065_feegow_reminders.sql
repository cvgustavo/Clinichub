-- ============================================================
-- 065_feegow_reminders.sql — flags de lembrete/NPS nos agendamentos
--
-- Controlam os envios únicos dos crons da Fase 4
-- (`/api/feegow-reminders/cron`): confirmação de consulta 1 dia antes
-- e pesquisa NPS após o horário da consulta. O upsert do serviço Feegow
-- (searchAppointments) não toca estas colunas, então uma nova varredura
-- não apaga o histórico de envio.
--
-- Idempotente — seguro rodar múltiplas vezes.
-- ============================================================

ALTER TABLE feegow_appointments
  ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ;

ALTER TABLE feegow_appointments
  ADD COLUMN IF NOT EXISTS nps_sent_at TIMESTAMPTZ;
