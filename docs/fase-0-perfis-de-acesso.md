# Fase 0 — Perfis de Acesso (RBAC clínico)

> Status: **Implementada (aguardando validação local + deploy).** Decisões confirmadas pelo dono em 05/12/2026. Código entregue: migration `061_staff_roles.sql`, guards SQL/TS, rotas de membros/convites, UI e i18n (pt-BR incluso). Falta rodar `npm install && npm run typecheck && npm test` no ambiente com Node e aplicar a migration no Supabase.
> **Checklist do dono (teste → Supabase → produção): [`docs/handoff-2026-12-05-fase-0-rbac.md`](./handoff-2026-12-05-fase-0-rbac.md).**
> Pré-requisito de: Ficha do Paciente (Fase 3), Prontuário (Fase 4), Pagamentos (Fase 6). Sem esta fase, dados de saúde não podem nascer com segurança.
> Base: modelo de membros atual do wacrm (`account_role`: owner/admin/agent/viewer, migrations 017–020, guards em `src/lib/auth/roles.ts`).

---

## 1. Objetivo e princípios

Separar **quem enxerga o quê** antes de existir qualquer dado de saúde no sistema.

Perfis pedidos pelo dono:

| Perfil | Quem é | Acesso ao prontuário |
|---|---|---|
| **Atendente** | recepção/atendimento | Não. Vê a ficha cadastral. |
| **Profissional** | médico / profissional executante | Total (ler + escrever). Não é administrador. |
| **Assistente de profissional** | auxiliar de um profissional | Sim (ler + escrever). |
| **Gerente** | administração operacional (atributo especial) | Não. Acesso a muita coisa operacional. |
| **Faturista** | financeiro/cobrança (atributo especial) | Não. Acesso a faturamento. |

### Regra de ouro

> **Papel administrativo nunca concede prontuário. Só perfil clínico concede.**
> Ser `owner`/`admin` (dono/administrador do sistema) não abre o prontuário. O dono, se for médico, recebe **dois papéis**: `account_role = owner` + perfil `practitioner`. São eixos separados e permanecem separados em todo o código.

Corolários:
- "Administração" é atributo combinável: alguém pode ser **atendente + faturista**, **profissional + gerente**, etc.
- Prontuário só por **perfil clínico** (profissional, assistente). Nem owner, nem admin, nem gerente, nem faturista, nem atendente.
- Auditoria registra **leituras** do prontuário, não só escritas.

---

## 2. O que existe hoje e o que muda

### Hoje (wacrm)
- `profiles.account_role` — enum `owner | admin | agent | viewer` (migration 017). Um único eixo: privilégio sobre o CRM.
- Função SQL `is_account_member(account_id, min_role)` (SECURITY DEFINER) — espinha dorsal do RLS.
- Predicados TS em `src/lib/auth/roles.ts`: `canManageMembers`, `canEditSettings`, `canSendMessages`, `canViewOnly`, `canDeleteAccount`, `canTransferOwnership`.
- Convites: `account_invitations` + RPCs (`019_invitation_rpcs`), UI `components/settings/members-tab.tsx` e `invite-member-dialog.tsx`.
- Limitação real: **qualquer `agent` da conta lê todos os contatos.** Para dados de saúde isso é insuficiente.

### Proposta: dois eixos, sem quebrar nada
1. **Eixo sistêmico (intocado):** `account_role` continua governando o CRM — inbox, mensagens, automações, configurações de sistema. Nenhuma política existente muda de dono.
2. **Eixo clínico-operacional (novo):** `staff_role` em `profiles`, governando os recursos de saúde (ficha sensível, prontuário, financeiro da clínica, agenda própria quando nascer).

Todo perfil clínico pressupõe operar o CRM: o convite define `account_role ≥ agent` por padrão junto com o `staff_role`.

---

## 3. Matriz de permissões (v1)

| Recurso | Atendente | Profissional | Assistente | Gerente | Faturista | Owner/Admin (sistêmico) |
|---|---|---|---|---|---|---|
| Inbox: ler/responder conversas | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Contatos (agenda telefônica do CRM) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| **Ficha cadastral** (nome, nascimento, CPF, contato, convênio) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| **Campos clínicos da ficha** (alergias, medicamentos em uso) | ✗ | ✓ | ✓ | ✗ | ✗ | ✗ (só se perfil clínico) |
| **Prontuário** (anamnese, evolução, CID, procedimentos, exames) | ✗ | ✓ ler+escrever | ✓ ler+escrever | ✗ | ✗ | ✗ (só se perfil clínico) |
| Agenda própria (quando nascer): ver/editar | ✓ | ✓ | ✓ | ✓ | ver apenas | ✓ |
| Financeiro: pagamentos, cobranças, conciliação | ✗ | ✗ | ✗ | ✓ | ✓ | ✓ |
| Relatórios operacionais | básico | básico | básico | ✓ | só financeiro | ✓ |
| Configuração operacional (tipos de consulta, preços, grade de agenda) | ✗ | ✗ | ✗ | ✓ | ✗ | ✓ |
| Configuração do sistema (WhatsApp, templates, IA, API keys) | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ (como hoje) |
| Membros: convidar/alterar papéis | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ (como hoje) |

Decisões com default proposto (confirmar na seção 7):
- Profissional/assistente veem prontuário de **todos os pacientes da conta** (clínica pequena). Escopo por profissional fica para v2.
- Faturista vê a agenda (para conferir faltas/cobranças), não edita.
- Gerente não convida membros nem mexe em configuração do sistema (WhatsApp/IA). Isso continua `admin+`.

---

## 4. Modelagem de dados (rascunho da migration `061_staff_roles.sql`)

```sql
-- 1. Perfis operacionais da clínica (eixo clínico-operacional)
CREATE TYPE staff_role_enum AS ENUM
  ('receptionist', 'practitioner', 'assistant', 'billing', 'manager');

ALTER TABLE profiles
  ADD COLUMN staff_role staff_role_enum,      -- NULL = membro só do CRM
  ADD COLUMN assists_professional_id uuid     -- assistente → profissional assistido (opcional)
    REFERENCES profiles(id);

-- 2. Guards (espelham o padrão is_account_member: SECURITY DEFINER, leem profiles)
CREATE FUNCTION is_clinical_member(account_id uuid) RETURNS boolean
  -- staff_role IN ('practitioner','assistant') para o usuário atual na conta
CREATE FUNCTION can_view_billing(account_id uuid) RETURNS boolean
  -- staff_role IN ('billing','manager') OU account_role IN ('owner','admin')
CREATE FUNCTION can_manage_operations(account_id uuid) RETURNS boolean
  -- staff_role = 'manager' OU account_role IN ('owner','admin')

-- 3. Trilha de auditoria (nasce já na Fase 0)
CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  actor_user_id uuid NOT NULL,          -- quem fez
  action text NOT NULL,                 -- ex.: 'clinical.read', 'profile.write', 'staff_role.changed'
  entity_type text NOT NULL,            -- ex.: 'contact', 'clinical_note', 'profile'
  entity_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
-- RLS: leitura admin+; escrita apenas via função definer (nunca direto do cliente)

-- 4. RPC de leitura com log (padrão do projeto: RPCs definer)
CREATE FUNCTION open_clinical_record(p_contact_id uuid)
  RETURNS SETOF clinical_note_view  -- view criada quando o prontuário nascer (Fase 4)
  -- SECURITY DEFINER; exige is_clinical_member(); INSERE em audit_logs antes de retornar
```

Notas:
- Nenhuma tabela de saúde é criada nesta fase — só os papéis, os guards e a auditoria. O prontuário (Fase 4) já nasce com a porta fechada.
- `audit_logs` começa registrando `staff_role.changed` (mudanças de perfil) já na Fase 0.
- Padrão de leitura auditada: prontuário **não** será lido por `SELECT` direto sob RLS; será lido pela RPC `open_clinical_record`, que grava o acesso. Escritas também logam. É o mesmo estilo SECURITY DEFINER usado hoje em `filter_contacts_by_tags` e afins.

---

## 5. Camada de código

### TypeScript (`src/lib/auth/`)
- `staff-roles.ts` novo, espelhando `roles.ts`: `STAFF_ROLES`, `isStaffRole`, predicados `isClinicalStaff`, `canViewBilling`, `canManageOperations`, `canViewClinicalFields`.
- `roles.ts` permanece a fonte única do eixo sistêmico. **Nenhum predicado novo consulta prontuário via `account_role`.**

### Rotas
- `PATCH /api/account/members/[userId]` — alterar `staff_role` / `assists_professional_id`. Guard: `canManageMembers` (admin+). Loga em `audit_logs`.
- Convite estendido: `account_invitations` ganha `staff_role` (ou tabela auxiliar), para o convidado já chegar com o perfil certo.
- `GET /api/account/members` — passa a retornar `staff_role` para a UI.

### UI
- `invite-member-dialog.tsx`: campo "Perfil na clínica" (Atendente / Profissional / Assistente / Faturista / Gerente) +, para assistente, seletor do profissional assistido.
- `members-tab.tsx`: coluna de perfil com badge colorido; dono do perfil clínico visível na listagem.
- i18n: novas chaves em `messages/pt.json` (perfis, tooltips de "sem acesso ao prontuário").

### Testes
- Unitários: predicados e validação de `staff_role`.
- Rotas: matriz de acesso — cada perfil × cada endpoint protegido (403/200 esperados).
- CI: migration replay + `supabase/ci/verify-schema.sql` ganha asserts dos guards e do enum.

---

## 6. Entregáveis e critérios de aceite

Entregáveis (implementados em 05/12/2026):
1. ✅ Migration `061_staff_roles.sql` — enum `staff_role_enum`, colunas `staff_role`/`assists_professional_id`, guards SQL (`is_clinical_member`, `can_view_billing`, `can_manage_operations`), `audit_logs`, RPC `set_member_staff_role`, convites carregando perfil clínico, backfill owner → practitioner.
2. ✅ Guards TS (`src/lib/auth/staff-roles.ts` + testes) e `AccountContext.staffRole`.
3. ✅ Rotas: `GET/PATCH /api/account/members/*` e `GET/POST /api/account/invitations` com perfil clínico.
4. ✅ UI: convite com perfil clínico; lista de membros com badge, seletor de perfil e vínculo assistente→profissional; convites pendentes mostram o perfil.
5. ✅ Auditoria: toda mudança de perfil grava `audit_logs` (ação `staff_role.changed`).
6. ⬜ Validação local (`typecheck`/`test`) e aplicação da migration no Supabase da clínica.

Critérios de aceite (espelham o pedido do dono):
- [ ] **Atendente**: abre a ficha cadastral; **não vê** prontuário (nem botão, nem rota — 403).
- [ ] **Profissional**: acesso total ao prontuário; **não** é administrador (não vê configurações de sistema).
- [ ] **Assistente**: acessa o prontuário (vinculação opcional ao profissional).
- [ ] **Gerente**: acesso a muita coisa operacional (agenda, preços, relatórios, financeiro), **sem** prontuário.
- [ ] **Faturista**: acesso a financeiro/faturamento, **sem** prontuário.
- [ ] **Owner/Admin** sem perfil clínico: continua administrando o sistema e **não** abre o prontuário.
- [ ] Toda leitura de prontuário (quando nascer) registra linha em `audit_logs`.

---

## 7. Decisões (confirmadas pelo dono em 05/12/2026)

1. Profissional vê prontuário de **todos** os pacientes da conta. ✅ (v2: escopo por profissional)
2. Assistente **vinculado opcionalmente** a um profissional; vazio = todos. ✅
3. Faturista **vê a agenda, não edita**. ✅
4. Gerente **edita configuração operacional** (tipos de consulta, preços, grade). ✅
5. O dono é também profissional: recebe `owner` + `practitioner`. ✅
6. É possível ser membro só do CRM (`staff_role` nulo). ✅

## 8. Fora de escopo da Fase 0

- Tabelas de saúde (ficha estruturada, prontuário) — Fases 3 e 4. Aqui só nascem os portões.
- Escopo por profissional (paciente X profissional) — v2.
- Permissões do agente de IA (o bot não tem `profiles`; ele agirá com a identidade de uma "conta de serviço" nas fases 1/5 — decisão própria, não desta fase).
