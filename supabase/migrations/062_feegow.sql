-- ============================================================
-- 062_feegow.sql
--
-- Feegow integration (agenda + pacientes da clínica) — cache e
-- mapeamento locais, escopados por conta, no mesmo modelo de
-- tenancy do resto do WACRM.
--
-- A API Feegow é síncrona e sem webhooks; estas tabelas existem
-- para (1) reduzir latência/uso do token, (2) guardar o mapeamento
-- contato WACRM ↔ paciente Feegow e (3) logar localmente os
-- agendamentos criados/sincronizados. Toda escrita de serviço passa
-- pela service role; as policies abaixo protegem leituras futuras
-- do dashboard e dão o padrão consistente com as demais tabelas.
-- ============================================================

-- 1. Configuração por conta --------------------------------
-- O token Feegow é por deploy (FEEGOW_TOKEN). Dados por conta —
-- unidade, local físico, canal de origem, tabela/convenio — ficam
-- aqui. Sem linha: local_id=0, unidade_id=0, canal_id=10 (WhatsApp).
CREATE TABLE IF NOT EXISTS feegow_config (
  account_id UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  -- local físico do agendamento (company/list-local). 0 = principal.
  local_id BIGINT NOT NULL DEFAULT 0,
  -- unidade (company/list-unity). 0 = matriz/unidade principal.
  unidade_id BIGINT NOT NULL DEFAULT 0,
  -- canal de origem (appoints/list-channel). 10 = WhatsApp.
  canal_id BIGINT NOT NULL DEFAULT 10,
  tabela_id BIGINT,
  convenio_id BIGINT,
  convenio_plano_id BIGINT,
  -- Preenchido quando a API Feegow responde 401 (token vencido/
  -- revogado); limpo no próximo sucesso. Alimenta o alerta da UI.
  token_error_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE feegow_config ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS feegow_config_select ON feegow_config;
DROP POLICY IF EXISTS feegow_config_insert ON feegow_config;
DROP POLICY IF EXISTS feegow_config_update ON feegow_config;
DROP POLICY IF EXISTS feegow_config_delete ON feegow_config;
CREATE POLICY feegow_config_select ON feegow_config FOR SELECT
  USING (is_account_member(account_id));
CREATE POLICY feegow_config_insert ON feegow_config FOR INSERT
  WITH CHECK (is_account_member(account_id, 'agent'));
CREATE POLICY feegow_config_update ON feegow_config FOR UPDATE
  USING (is_account_member(account_id, 'agent'));
CREATE POLICY feegow_config_delete ON feegow_config FOR DELETE
  USING (is_account_member(account_id, 'agent'));

DROP TRIGGER IF EXISTS set_updated_at ON feegow_config;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON feegow_config
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- 2. Mapeamento contato ↔ paciente --------------------------
-- CPF é dado sensível: só gravar quando o fluxo realmente
-- precisar (busca/deduplicação). phone em E.164.
CREATE TABLE IF NOT EXISTS feegow_patients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  phone TEXT,
  cpf TEXT,
  paciente_id BIGINT NOT NULL,
  nome_completo TEXT,
  data_nascimento DATE,
  genero TEXT CHECK (genero IN ('M', 'F')),
  email TEXT,
  raw_data JSONB,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Unicidade por conta: um paciente_id só mapeia uma vez; phone/cpf
-- únicos quando presentes (índices parciais — NULLs não colidem).
CREATE UNIQUE INDEX IF NOT EXISTS feegow_patients_account_paciente
  ON feegow_patients(account_id, paciente_id);
CREATE UNIQUE INDEX IF NOT EXISTS feegow_patients_account_phone
  ON feegow_patients(account_id, phone) WHERE phone IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS feegow_patients_account_cpf
  ON feegow_patients(account_id, cpf) WHERE cpf IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_feegow_patients_contact
  ON feegow_patients(contact_id);

ALTER TABLE feegow_patients ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS feegow_patients_select ON feegow_patients;
DROP POLICY IF EXISTS feegow_patients_insert ON feegow_patients;
DROP POLICY IF EXISTS feegow_patients_update ON feegow_patients;
DROP POLICY IF EXISTS feegow_patients_delete ON feegow_patients;
CREATE POLICY feegow_patients_select ON feegow_patients FOR SELECT
  USING (is_account_member(account_id));
CREATE POLICY feegow_patients_insert ON feegow_patients FOR INSERT
  WITH CHECK (is_account_member(account_id, 'agent'));
CREATE POLICY feegow_patients_update ON feegow_patients FOR UPDATE
  USING (is_account_member(account_id, 'agent'));
CREATE POLICY feegow_patients_delete ON feegow_patients FOR DELETE
  USING (is_account_member(account_id, 'agent'));

DROP TRIGGER IF EXISTS set_updated_at ON feegow_patients;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON feegow_patients
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- 3. Cache genérico de catálogos -----------------------------
-- professionals | specialties | procedures | statuses | motives |
-- channels | units | locals. `cache_key` diferencia filtros
-- (ex.: procedures?especialidade_id=95) dentro do mesmo kind.
CREATE TABLE IF NOT EXISTS feegow_catalog_cache (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  cache_key TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  cached_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (account_id, kind, cache_key)
);

CREATE INDEX IF NOT EXISTS idx_feegow_catalog_expires
  ON feegow_catalog_cache(expires_at);

ALTER TABLE feegow_catalog_cache ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS feegow_catalog_select ON feegow_catalog_cache;
CREATE POLICY feegow_catalog_select ON feegow_catalog_cache FOR SELECT
  USING (is_account_member(account_id));

-- 4. Cache de horários disponíveis ---------------------------
-- Uma linha por (profissional, local, data) dentro de uma busca.
-- TTL curto (15 min): a disponibilidade muda a cada agendamento.
CREATE TABLE IF NOT EXISTS feegow_slots_cache (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  profissional_id BIGINT NOT NULL,
  procedimento_id BIGINT,
  especialidade_id BIGINT,
  local_id BIGINT NOT NULL DEFAULT 0,
  unidade_id BIGINT,
  data DATE NOT NULL,
  horarios JSONB NOT NULL,
  -- chave estável da busca (evita UNIQUE com colunas nullable)
  cache_key TEXT NOT NULL,
  cached_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (account_id, cache_key)
);

CREATE INDEX IF NOT EXISTS idx_feegow_slots_prof_data
  ON feegow_slots_cache(account_id, profissional_id, data);
CREATE INDEX IF NOT EXISTS idx_feegow_slots_expires
  ON feegow_slots_cache(expires_at);

ALTER TABLE feegow_slots_cache ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS feegow_slots_select ON feegow_slots_cache;
CREATE POLICY feegow_slots_select ON feegow_slots_cache FOR SELECT
  USING (is_account_member(account_id));

-- 5. Log local de agendamentos -------------------------------
-- Agendamentos criados pelo WACRM e os sincronizados da Feegow.
CREATE TABLE IF NOT EXISTS feegow_appointments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  paciente_id BIGINT,
  agendamento_id BIGINT,
  profissional_id BIGINT,
  procedimento_id BIGINT,
  especialidade_id BIGINT,
  data DATE,
  horario TEXT,
  status_id BIGINT,
  status TEXT,
  canal TEXT NOT NULL DEFAULT 'whatsapp_wacrm',
  raw_response JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS feegow_appointments_account_agendamento
  ON feegow_appointments(account_id, agendamento_id)
  WHERE agendamento_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_feegow_appointments_paciente
  ON feegow_appointments(account_id, paciente_id);
CREATE INDEX IF NOT EXISTS idx_feegow_appointments_data
  ON feegow_appointments(account_id, data);

ALTER TABLE feegow_appointments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS feegow_appointments_select ON feegow_appointments;
DROP POLICY IF EXISTS feegow_appointments_insert ON feegow_appointments;
DROP POLICY IF EXISTS feegow_appointments_update ON feegow_appointments;
DROP POLICY IF EXISTS feegow_appointments_delete ON feegow_appointments;
CREATE POLICY feegow_appointments_select ON feegow_appointments FOR SELECT
  USING (is_account_member(account_id));
CREATE POLICY feegow_appointments_insert ON feegow_appointments FOR INSERT
  WITH CHECK (is_account_member(account_id, 'agent'));
CREATE POLICY feegow_appointments_update ON feegow_appointments FOR UPDATE
  USING (is_account_member(account_id, 'agent'));
CREATE POLICY feegow_appointments_delete ON feegow_appointments FOR DELETE
  USING (is_account_member(account_id, 'agent'));

DROP TRIGGER IF EXISTS set_updated_at ON feegow_appointments;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON feegow_appointments
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
