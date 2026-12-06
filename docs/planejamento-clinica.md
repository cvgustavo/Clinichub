# Plano de Evolução — Clinichub (Gestão de Clínica + Agente de WhatsApp)

> Status: **Revalidado e reorientado em 05/12/2026.**
> Decisão do dono: o Clinichub **não é uma integração do Feegow** — o objetivo final é **substituí-lo**. A API do Feegow entra como **ponte de transição** (a clínica não para de atender enquanto os módulos próprios nascem).
> A **Fase 0 do projeto passa a ser os perfis de acesso** (RBAC clínico) — ver `docs/fase-0-perfis-de-acesso.md`.
> Base analisada: fork do wacrm v0.8.0 (commit `6dbeb5b`, branch `main`), Next.js 16.3.8 + Supabase + WhatsApp Cloud API.
> Data: 05/12/2026.

---

## 1. Objetivo

Transformar a base atual (CRM de WhatsApp) em um **sistema de gestão clínica** que:

1. **Atenda pacientes no WhatsApp automaticamente** com um agente de IA (Grok/xAI), com a mesma qualidade de um atendente humano — e com handoff limpo para a equipe quando necessário.
2. **Substituir o Feegow/Doctoralia por completo** — esta é a meta final do Clinichub, não a integração. Os módulos a substituir, na ordem: Agenda, Ficha do Paciente, Anotações Médicas (prontuário), Sala de Espera, Confirmação de consultas, Prescrição, Solicitação de exames e Anotações de procedimentos.
3. **Cobre consultas** via gateway de pagamento integrado (Pagar.me, linha digital da Stone — o mesmo grupo que a equipe já usa no balcão).

Estratégia em duas trilhas paralelas:
- **Trilha ponte (transição)**: a API do Feegow alimenta o agente de WhatsApp enquanto os módulos próprios não existem. A clínica não interrompe o atendimento. Plano de integração será detalhado em documento próprio (em elaboração via Grok).
- **Trilha construção (substituição)**: módulos próprios no Clinichub, começando pelos perfis de acesso (Fase 0), depois Agenda, Ficha e Prontuário. Cada módulo próprio que entra em produção elimina um pedaço do Feegow.

Escopo da primeira onda (validado com o cliente): **Agente respondendo no WhatsApp → Agenda → Ficha do Paciente → Anotações Médicas → (depois) Stone**.

---

## 2. Inventário — o que já existe e pode ser reaproveitado

| Recurso existente | Detalhes (arquivos/tabelas) | Reaproveitamento direto |
|---|---|---|
| **Inbox compartilhado** | `src/components/inbox/*`, `src/lib/inbox/*` | Continua sendo o console humano do atendimento |
| **WhatsApp Cloud API completo** | Webhook `src/app/api/whatsapp/webhook/route.ts` (HMAC, idempotência por wamid, multi-WABA), envio `src/lib/whatsapp/send-message.ts` (texto, mídia, templates, botões, listas) | Canal já funcionando; nada a reconstruir |
| **Contatos + tags + campos customizados** | `contacts`, `tags`, `custom_fields`, `contact_custom_values`, `contact_notes` | Base da "Ficha do Paciente" (precisa evoluir, ver lacunas) |
| **Automações no-code** | `automations`, `automation_steps`, fila `automation_pending_executions`; engine `src/lib/automations/engine.ts` (triggers: nova mensagem, keyword, horário; ações: enviar msg, wait, wait_for_reply 24h, condition, set_tag, webhook) | Base de confirmações/lembretes de consulta |
| **Flows (chatbot com estado)** | `flows`, `flow_nodes`, `flow_runs`; engine `src/lib/flows/engine.ts` | Roteiros guiados (ex.: triagem, "quer agendar?") |
| **Templates Meta aprovados** | `message_templates` + envio com variáveis | Lembretes/confirmações fora da janela de 24h |
| **AI reply assistant + auto-reply bot** | `ai_configs` (provider, model, key AES-GCM), `src/lib/ai/*`; providers: `openai`, `anthropic`, `openai_compatible` (base_url livre); RAG híbrido (pgvector + FTS); cap por conversa (`claim_ai_reply_slot`), handoff com `[[HANDOFF]]` + `handoff_agent_id`, badge "AI", toggle humano (Take over/Resume) | **É aqui que o Grok entra** — e onde o agente ganha "ferramentas" |
| **Public API v1 + API keys com scopes** | `/api/v1/*` (`src/lib/api/v1/*`), `api_keys` (SHA-256, scopes, rate limit) | Integrações externas (Stone, futuros ERPs) |
| **MCP server** | `mcp-server/*` (tools read/write/broadcast) | Operar o CRM a partir de assistentes |
| **Outbound webhooks** | `webhook_endpoints`, assinatura HMAC, SSRF-guard | Receber callbacks de pagamento / integrações |
| **Multi-tenant + RLS + criptografia** | `accounts`, hierarquia owner/admin/agent/viewer (`is_account_member`), AES-256-GCM para todo segredo | Herdado por todos os módulos novos |
| **i18n pt-BR completo** | `messages/pt.json` (2987 linhas) | Interface em português pronta |
| **Cron** | `GET /api/automations/cron`, `GET /api/flows/cron` com `x-cron-secret` | Precisa de crontab na VM do DigitalOcean |
| **Testes + CI robustos** | Vitest colocalizado, CI com lint/typecheck/test/build + replay de migrations | Padrão a seguir em toda feature nova |

**Conclusão do inventário**: a base já resolve 100% do canal WhatsApp (webhook, envio, templates, inbox, equipe, automações) e ~40% da "ficha do paciente" (contato + tags + campos custom + notas). **Nada de clínica existe** (agenda, prontuário, pagamentos, prescrição): são módulos novos a construir sobre os padrões do projeto.

---

## 3. Lacunas (deficiências) por requisito

### 3.1 Agente de IA respondendo no WhatsApp
**Existe:** auto-reply bot funcional (provider BYO-key, RAG, cap 3 respostas/conversa, handoff).
**Falta:**
- **Provider xAI/Grok** — hoje só `openai`/`anthropic`/`openai_compatible`. A xAI API é compatível com o formato OpenAI (`https://api.x.ai/v1`), então há dois caminhos: usar o provider `openai_compatible` existente (rápido) ou criar provider dedicado `xai` (melhor suporte a modelos/tool-calling no futuro). **Importante: a assinatura SuperGrok Heavy NÃO inclui API** — a xAI API é cobrança separada por token (console.x.ai, com créditos promocionais iniciais).
- **Ferramentas (tool/function calling)** — o bot hoje só *escreve texto* e faz handoff; não consegue **consultar a agenda, agendar, ler a ficha ou gerar cobrança**. Isso é a maior lacuna para "trabalhar como um funcionário humano".
- **Memória operacional** — contexto limitado às últimas 20 mensagens; um agente clínico precisa de estado (etapa do atendimento, dados coletados) — hoje coberto parcialmente por `flows`.
- **Política de segurança clínica** — guardrails específicos: nunca dar conselho médico, sempre handoff para casos de urgência, coleta mínima de dados de saúde no chat.

### 3.2 Agenda
**Existe:** nada (só `scheduled_at` de broadcasts como padrão de agendamento).
**Falta (tudo):** tabelas (`appointments`, `professionals`, `appointment_types`, disponibilidade/slots), UI de calendário (semanal/diário, visão por profissional), CRUD com regras (conflito de horário, duração por tipo, bloqueios), API para o agente e para `/api/v1`, lembretes e confirmações vinculados.

### 3.3 Ficha do Paciente
**Existe:** contato + tags + `custom_fields`/`contact_custom_values` + notas.
**Falta:**
- **Dados estruturados e tipados** — hoje `contact_custom_values.value` é TEXT sem tipo/validação. Uma ficha clínica precisa de colunas tipadas: data de nascimento, sexo, CPF, convênio, alergias, medicamentos em uso, contato de emergência etc.
- **LGPD para dados sensíveis de saúde** (art. 11): consentimento, minimização, **auditoria de acesso**, retenção e exclusão. Hoje qualquer `agent` da conta lê todos os contatos — para saúde, prontuário deve exigir papel e trilha de auditoria.
- **Histórico clínico separado do "contato comercial"** — o CRM tem contatos comerciais; a ficha clínica merece tabela própria (`patient_profiles` 1:1 com contact) para não misturar regras de acesso.

### 3.4 Anotações médicas / Prontuário
**Existe:** `contact_notes` (texto livre, sem estrutura) — insuficiente.
**Falta:** evoluções com **autoria, data, vínculo a atendimento (appointment)**; estrutura de prontuário (queixa, HDA, diagnóstico/CID, conduta); anexos de exames; **auditoria imutável** (CFM Res. 1.821/2007 recomenda NGS2/SBIS — ver riscos); separação de papéis (recepção não lê prontuário).

### 3.5 Sala de espera
**Existe:** nada. **Falta:** visão de chegadas/check-in do dia (derivada da agenda), status por paciente (aguardando/em consulta/liberado), aviso ao paciente via WhatsApp quando chamado.

### 3.6 Confirmação de consultas e agendamentos
**Existe:** blocos prontos — templates Meta, automação `time_based`, `wait`, `wait_for_reply` (24h), `send_buttons`. **Falta:** orquestração específica de appointment (lembrete 24h/1h antes, confirmação Sim/Não/Reagendar, marcação de no-show, reabertura de slot) e templates aprovados pelo Meta para esse fluxo.

### 3.7 Prescrição médica
**Existe:** nada. **Falta:** documento estruturado (medicamento, dose, posologia), exportação PDF, assinatura digital (ICP-Brasil conforme exigências do CFM), vínculo ao prontuário. **Segunda onda** — decisão de assinatura digital precisa de validação jurídica/CFM.

### 3.8 Solicitação de exames
**Existe:** nada (mídia cobre anexos). **Falta:** pedido estruturado (exame, indicação clínica), exportação/impressão, eventual integração com laboratórios (Mevo hoje é do Feegow; alternativa: PDF + API do laboratório). **Segunda onda.**

### 3.9 Anotações de procedimentos
**Existe:** nada. **Falta:** subconjunto do prontuário — tipo de nota "procedimento" com campos próprios (procedimento, materiais, complicações, pós-operatório). Reusa o módulo de anotações (3.4). **Segunda onda.**

### 3.10 Gateway de pagamento (Stone)
**Existe:** `deals.value/currency` (só valor, sem gateway). **Falta (tudo):** integração com a **API unificada Stone** (devcenter.stone.com.br — o Pagar.me é hoje a linha digital da Stone: Pix com QR dinâmico/TxID + webhook de confirmação, cartão, boleto, link de pagamento), tabela `payments`, geração de cobrança via WhatsApp (Pix), webhook de confirmação, conciliação, reembolso. Credenciais dependem do contrato Stone da clínica.

### 3.11 Lacunas transversais
- **Cron na VM DigitalOcean** — automações/lembretes dependem de cron externo batendo em `/api/automations/cron` e `/api/flows/cron`; verificar se já está configurado no deploy atual.
- **Política de saúde da Meta** — mensagens de saúde exigem cuidado com templates e com o que o bot pode dizer (ver riscos).
- **Papéis clínicos** — o modelo atual owner/admin/agent/viewer não distingue recepção × médico; será necessário refinar permissões para dados de saúde.

---

## 4. Decisões de arquitetura propostas

1. **Estender a base, não reescrever.** Novos módulos seguem os padrões existentes: migrations idempotentes (`061_…`+), RLS por conta com revalidação service-role, rotas em `src/app/api/*`, componentes em `src/components/*`, i18n via `messages/pt.json`, testes colocalizados.
2. **Tenancy**: tudo em `account_id` — cada clínica (conta) tem suas tabelas de agenda/pacientes/pagamentos isoladas por RLS, herdando o modelo multiusuário atual.
3. **Grok via xAI API** (corrigido na revalidação):
   - **Caminho A (teste, não "zero código")**: o provider `openai_compatible` posta em `{base_url}/chat/completions` e lê só `choices[0].message.content` como string (`src/lib/ai/providers/openai-compatible.ts`). A xAI ainda aceita esse endpoint legado em `https://api.x.ai/v1`, modelo atual documentado `grok-4.7` — **não** `grok-4-fast`. A própria doc da xAI marca Chat Completions como deprecated em favor da Responses API, e recomenda timeout longo para modelo de raciocínio; o default deste projeto é `AI_REQUEST_TIMEOUT_MS` de 30s. Serve para um teste de atendimento, não como integração definitiva.
   - **Caminho B (quando o agente precisar agir)**: provider dedicado, de preferência na Responses API, com tools. O gerador atual não envia `tools` nem lê `tool_calls`.
   - Custo é por token no console.x.ai. SuperGrok Heavy não libera essa chave.
   - "Grok Bot no WhatsApp" **não entra no plano**: não há página oficial da xAI confirmando um conector utilizável pela clínica, e ele não teria acesso à agenda/Feegow.
4. **Agente = bot atual + ferramentas + políticas**:
   - Camada de **tools server-side** com validação (nunca executar ações vindas do modelo sem checagem): `get_availability`, `book_appointment`, `get_patient_card`, `request_payment`, `confirm_appointment`.
   - **Orquestração híbrida**: LLM (Grok) decide e fala com o paciente; automations/flows cuidam de lembretes e confirmações (determinístico); humano assume via handoff existente.
   - Guardrails: sem conselho médico; urgências → handoff imediato; dados de saúde mínimos no chat.
5. **Saúde em tabelas próprias, não em custom_fields**: `patient_profiles`, `clinical_notes`, `appointments` etc. com colunas tipadas, RLS mais restrita e trilha de auditoria (`audit_logs`). A ficha é vinculada ao `contacts.id` existente.
6. **Pagamento online ≠ maquininha Stone.** A equipe no balcão não entrega credencial de API. O que se acopla, se a clínica contratar o produto digital, é o SDK `@pagarme/pagarme-nodejs-sdk` (org `pagarme` no GitHub; Pagar.me é a linha online da Stone Co.). Chaves no mesmo padrão AES-256-GCM. Não tratar "API unificada Stone" como algo que já está contratado.
7. **Prescrição não se constrói.** Acoplar Memed ou Mevo (widget + ICP-Brasil). O Feegow já usa Mevo. PDF caseiro não substitui receita válida.

---

## 5. Modelagem de dados proposta (rascunho)

Novas migrations (numeração 061+), todas com `account_id` + RLS + auditoria:

```
professionals
  id, account_id, user_id? (FK profiles, nullable), name, specialty,
  color, active, working_hours JSONB, created_at

appointment_types
  id, account_id, name, duration_minutes, price NUMERIC(12,2),
  color, active, created_at

appointments
  id, account_id, contact_id (FK contacts), professional_id (FK professionals),
  appointment_type_id, status
    ('scheduled','confirmed','checked_in','in_progress','completed',
     'cancelled','no_show'),
  starts_at, ends_at, notes, cancellation_reason,
  confirmation_status ('pending','confirmed','declined','unreachable'),
  confirmation_sent_at, confirmed_at, reminder_sent_24h, reminder_sent_1h,
  created_by, created_at, updated_at
  -- UNIQUE parcial para evitar conflito de slot por profissional

appointment_blocks
  id, account_id, professional_id, starts_at, ends_at, reason, created_by
  -- férias/folga/bloqueio na grade

patient_profiles
  id, account_id, contact_id (FK contacts, UNIQUE),
  birth_date, sex, cpf (criptografado? ver LGPD), health_plan, plan_number,
  allergies TEXT[], medications TEXT[], emergency_contact_name/phone,
  created_at, updated_at
  -- acesso restrito: papel "clinical" (ver 5.x)

clinical_notes
  id, account_id, contact_id, appointment_id? (FK appointments),
  author_user_id (FK profiles), note_type
    ('anamnese','evolucao','procedimento','atestado','prescricao','exame','outro'),
  content JSONB (campos estruturados por tipo) + free_text,
  created_at, updated_at  -- append-only na prática; versões para edições

waiting_room_entries
  id, account_id, appointment_id (UNIQUE), status
    ('waiting','called','in_consultation','released','no_show'),
  checked_in_at, called_at, released_at, created_at

payments
  id, account_id, contact_id, appointment_id?,
  gateway ('stone'), method ('pix','card','boleto'),
  amount NUMERIC(12,2), currency, status
    ('pending','paid','failed','expired','refunded'),
  external_id (txid/charge), qr_code_payload, expires_at,
  webhook_raw JSONB, paid_at, created_at, updated_at

payment_configs
  id, account_id, provider ('stone'), api_key (AES-GCM),
  environment ('sandbox','production'), webhook_secret (AES-GCM),
  is_active, created_at, updated_at

audit_logs
  id, account_id, user_id, action, entity_type, entity_id,
  metadata JSONB, created_at
  -- acessos e alterações em dados sensíveis (patient_profiles, clinical_notes)
```

Pontos de design a decidir na fase de implementação: CPF criptografado vs. hash pesquisável; se `professionals` referencia `profiles` (equipe com login) ou é cadastro independente; histórico de versões de `clinical_notes`.

---

## 6. Plano de execução em fases

### Fase 0 — Perfis de acesso (RBAC clínico) · ~1–2 semanas · *implementada*
**Objetivo:** separar o que cada pessoa enxerga antes de qualquer dado de saúde existir no sistema. Sem isso, ficha e prontuário não podem nascer com segurança.
Plano completo em [`docs/fase-0-perfis-de-acesso.md`](./fase-0-perfis-de-acesso.md). Resumo:
- [x] Perfis: **Atendente** (ficha, sem prontuário) · **Profissional** (prontuário total) · **Assistente de profissional** (prontuário) · **Gerente** (muita coisa, sem prontuário) · **Faturista** (financeiro, sem prontuário).
- [x] Regra de ouro: **papel administrativo nunca concede prontuário** — só perfil clínico concede.
- [x] Migration 061 (perfis + guards SQL/TS + `audit_logs` + RPC + convites), UI de convite/membros com perfil clínico, i18n pt-BR.
- [ ] Rodar `typecheck`/`test` local e aplicar a migration no Supabase (validar no ambiente de produção).
- **Aceite:** convidar 5 membros com perfis diferentes e verificar que o prontuário (mesmo vazio) só aparece para profissional e assistente.

### Ponte de transição — Integração Feegow por API · plano em documento próprio
**Objetivo:** o agente de WhatsApp opera a agenda real da clínica (Feegow) enquanto a Agenda própria não existe. Plano detalhado será elaborado via Grok e registrado em `docs/ponte-feegow.md`.
- [ ] Token `x-access-token` (Configurações → API no Feegow).
- [ ] Tools espelho: buscar paciente, horários livres, criar/remarcar/cancelar agendamento.
- [ ] Regra de migração: cada tool da ponte morre quando o módulo próprio equivalente entra em produção.

### Fase 1 — Agente Grok no ar (atendimento básico) · ~1 semana
**Objetivo:** o WhatsApp começa a responder sozinho com qualidade, sem construir módulo novo.
- [ ] Criar chave na xAI API (console.x.ai) e validar modelo da console (ex.: `grok-4.7`).
- [ ] Configurar `ai_configs` via `openai_compatible` + `base_url` xAI (teste) ou provider dedicado.
- [ ] Carregar knowledge base da clínica (serviços, preços, horários, endereço, políticas).
- [ ] Prompt de sistema de atendimento em pt-BR + instruções de handoff.
- [ ] Política conservadora: `auto_reply_max_per_conversation` baixo (ex.: 3), `handoff_agent_id` configurado, bot desligado quando a conversa está atribuída a humano.
- [ ] Treinar equipe no fluxo "Take over / Resume AI" e no badge "AI".
- **Aceite:** paciente pergunta por WhatsApp → bot responde com base na KB → caso complexo cai para a equipe com resumo.

### Fase 2 — Módulo Agenda · ~2–3 semanas
**Objetivo:** agenda clínica própria no painel — o primeiro módulo que substitui um pedaço do Feegow.
- [ ] Migrations 062+ (professionals, appointment_types, appointments, appointment_blocks) + RLS por perfil + testes.
- [ ] UI de calendário (semana/dia, visão por profissional, drag-and-drop com @dnd-kit já presente no projeto).
- [ ] CRUD de consultas com regras de conflito e validação de slot.
- [ ] Visão de status (confirmada/cancelada/falta) e cores por tipo.
- [ ] API interna (`/api/appointments`) + exposição futura na public API v1 (`appointments:read/write`).
- [ ] Importação da agenda do Feegow (via API) para não recomeçar do zero.
- **Aceite:** recepção agenda/remarca consulta no painel sem conflitos; agenda persiste e respeita tenancy e perfis.

### Fase 3 — Ficha do Paciente · ~2 semanas
**Objetivo:** ficha clínica estruturada, com acesso por perfil e trilha de auditoria.
- [ ] Migrations (`patient_profiles`) + campos tipados + validação.
- [ ] UI de ficha na página de contato (extensão do `contact-sidebar`/página própria).
- [ ] Acesso por perfil: atendente/profissional/assistente/gerente/faturista veem a ficha cadastral; campos clínicos sensíveis (alergias etc.) só profissional/assistente.
- [ ] `audit_logs` registrando leituras e escritas.
- [ ] Importação de pacientes do Feegow (dedup por telefone, já suportado).
- [ ] Checklist LGPD: consentimento, minimização, retenção, exclusão.
- **Aceite:** a ficha abre para os perfis certos; prontuário continua invisível para quem não é clínico.

### Fase 4 — Anotações Médicas (Prontuário) · ~2–3 semanas
**Objetivo:** evoluções e anotações clínicas ligadas a paciente e consulta — núcleo da substituição do prontuário do Feegow.
- [ ] Migrations (`clinical_notes` + versões) + tipos de nota (anamnese, evolução, procedimento).
- [ ] RLS clínica: só profissional/assistente leem e escrevem; auditoria imutável.
- [ ] UI de prontuário por paciente: linha do tempo, editor por tipo, vínculo com a consulta da agenda.
- [ ] Anexos (reusar Storage) e auditoria de edições.
- [ ] Exportação/impressão; export do prontuário do Feegow (validação de cobertura da API).
- **Aceite:** médico registra evolução da consulta vinculada ao paciente; histórico íntegro e auditável; atendente não abre o prontuário.

### Fase 5 — Agente operacional + Confirmações automáticas · ~3–4 semanas
**Objetivo:** o agente passa a *executar* (agendar, confirmar, consultar) sobre a agenda própria e a clínica reduz no-shows.
- [ ] Provider xAI com tool calling + camada de tools validadas server-side:
  - `check_availability` (agenda), `book_appointment`, `cancel_appointment`
  - `get_patient_card` (dados não sensíveis), `record_intake_question`
  - `request_payment` (fase 6, stub antes)
- [ ] Fluxos de confirmação: lembrete 24h/1h (template Meta + automação `time_based`), botões Confirmar/Reagendar, `wait_for_reply`, marcação automática de status e no-show.
- [ ] Handoff com resumo estruturado do que o agente já coletou (`ai_handoff_summary` evoluído).
- [ ] Monitoramento: taxa de handoff, respostas por dia, custo por token (dashboard).
- **Aceite:** paciente agenda e confirma consulta 100% pelo WhatsApp; equipe só intervém em exceções. As tools da ponte Feegow são desligadas.

### Fase 6 — Pagamentos Pagar.me (Stone) · ~2 semanas
**Objetivo:** cobrar consulta/procedimento pelo WhatsApp com Pix. Depende de contrato do produto digital (não da maquininha).
- [ ] Migrations (`payment_configs`, `payments`) + SDK `@pagarme/pagarme-nodejs-sdk` (sandbox primeiro).
- [ ] Geração de cobrança Pix (QR dinâmico/TxID) → link no chat.
- [ ] Webhook de confirmação (HMAC) → atualiza `payments`, notifica equipe e paciente.
- [ ] Conciliação simples (lista de pagamentos por status/data) + reembolso. Acesso: gerente/faturista/owner (nunca perfil clínico por ser clínico).
- [ ] Gatilho: cobrança automática ao confirmar consulta de tipo pago (opcional por tipo).
- **Aceite:** cobrança gerada no painel e pelo agente; pagamento confirmado em tempo real; faturista acompanha sem enxergar prontuário.

### Fase 7 (segunda onda) — Sala de espera, Prescrição, Exames, Procedimentos · estimar após Fase 4
- [ ] Sala de espera: check-in, fila do dia, chamada via WhatsApp.
- [ ] Prescrição: integrar Memed ou Mevo (ICP-Brasil) — não gerar PDF próprio.
- [ ] Exames: pedido estruturado + PDF + integração com laboratório (avaliar).
- [ ] Procedimentos: tipo de nota específico + campos próprios (reusa Fase 4).

### Marcos transversais
- **Cron na VM DigitalOcean**: crontab chamando `/api/automations/cron` e `/api/flows/cron` a cada minuto com `x-cron-secret` (verificar hoje, crítico para lembretes).
- **Templates Meta**: submeter e aprovar templates de lembrete/confirmação (categoria utility) desde a Fase 2.
- **Backup/monitoramento**: backups Supabase já ativos? alertas de webhook/pagamento.

---

## 7. Riscos e mitigações

| Risco | Impacto | Mitigação |
|---|---|---|
| **LGPD (dados de saúde, art. 11)** | Legal/reputacional | Consentimento explícito, minimização, `audit_logs`, papéis clínicos, criptografia em repouso, fluxo de exclusão; revisão com assessoria jurídica antes da Fase 2 |
| **CFM — prontuário eletrônico e assinatura digital** | Legal | Seguir requisitos de segurança (NGS2/SBIS) como meta; prescrição só na segunda onda, com validação regulatória antes |
| **Política da Meta para saúde no WhatsApp** | Suspensão do número | Bot **nunca** dá aconselhamento médico; dados de saúde não trafegam no chat (só no painel); templates de lembrete na categoria correta; revisar Business Policy |
| **SuperGrok Heavy não inclui API** | Expectativa de custo | xAI API é pay-per-token (barato no volume de chat); monitorar `ai_usage_log` e cap de respostas; créditos promocionais para começar |
| **Alucinação do agente em ações críticas (agendar/cobrar)** | Erro operacional | Tools validam server-side (nunca confiar no texto do modelo); confirmação explícita do paciente antes de gravar; handoff em qualquer ambiguidade |
| **Mudanças de API da Stone/Meta** | Quebra | Integrações isoladas em módulos (`lib/payments/stone`, `lib/whatsapp`) com testes; acompanhar changelog do Stone Dev Center |
| **No-show continua alto** | Receita | Lembretes 24h/1h + confirmação com botões + reabertura de slot automática (Fase 4) |
| **Dependência de cron externo** | Lembretes não saem | Configurar crontab na VM + healthcheck; documentar no deploy |
| **Migração de dados do Feegow** | Retrabalho | Verificar export via API do Feegow; mapear pacientes → contacts (dedup por telefone, já suportado) antes de desligar o Feegow |

---

## 8. Perguntas em aberto (para validar antes/durante a Fase 1)

1. **Grok**: confirma usar a xAI API (chave no console.x.ai, cobrança por token, separada do SuperGrok)? Ou quer testar primeiro com os créditos promocionais? Alternativa: manter OpenAI/Anthropic no início e Grok só na Fase 4?
2. **Clínica**: quantos profissionais/agendas? Tipos e durações de consulta? Preços por tipo?
3. **WhatsApp**: o número conectado é o oficial da clínica? Quem é o `handoff_agent_id` de plantão (quem recebe as conversas que o bot não resolve)?
4. **Cron**: o deploy atual na VM do DigitalOcean já tem crontab chamando os endpoints de cron? (crítico para automações)
5. **Stone**: a clínica tem acesso ao Stone Dev Center (API unificada/Pagar.me) ou só maquininha (Ton)? Qual o fluxo de cobrança hoje — cobra no balcão, antecipado por Pix?
6. **Prescrição/exames**: precisa de assinatura digital? Algum laboratório específico para integração?
7. **Feegow**: a API pública existe (`docs.feegow.com`, token em Configurações → API). A pergunta que falta é outra: em qual tela o Feegow falha? Enquanto isso não estiver claro, não construir agenda/prontuário próprios.
8. **LGPD**: a clínica tem DPO/advocacia para revisar o tratamento de dados de saúde? Há termo de consentimento pronto?

---

## 10. Revalidação — o que se sustenta, o que estava errado, o que acoplar

Conferido de novo contra o código e contra documentação externa em 05/12/2026.

### O que o documento acertou

- Não há agenda, prontuário, sala de espera nem pagamento no repositório. Busca por esses domínios só encontra este arquivo.
- O bot de auto-reply existe: providers `openai` / `anthropic` / `openai_compatible`, cap padrão 3 (máximo 20) em `supabase/migrations/029_ai_reply.sql`, handoff por `[[HANDOFF]]`, sem tool calling em `src/lib/ai`.
- Cron existe em `src/app/api/automations/cron/route.ts` e `src/app/api/flows/cron/route.ts`. Se a VM não chama esses endpoints, lembrete não sai.
- `custom_fields.field_type` existe no schema, mas a UI grava só `text` (`custom-fields-manager.tsx`). Na prática a ficha genérica não serve de prontuário.
- SuperGrok Heavy e a xAI API são cobranças separadas. A chave nasce em console.x.ai.

### O que estava exagerado ou errado

| Afirmação original | Correção |
|---|---|
| "100% do canal WhatsApp" | Texto, mídia, template, botão e lista estão prontos. Não há WhatsApp Flows nem pagamento nativo da Meta. Suficiente para atender; não é o produto inteiro da Meta. |
| "Grok com zero mudança de código, modelo `grok-4-fast`" | Chat Completions da xAI está marcado como deprecated. O endpoint legado `https://api.x.ai/v1/chat/completions` ainda responde e o formato bate com o provider atual, desde que o modelo seja um da console (doc cita `grok-4.7`). Timeout de 30s pode estourar em modelo de raciocínio. Não há tools. |
| "Grok Bot anunciou conector de WhatsApp em dez/2026" | Não confirmado em página oficial da xAI. Fora do plano. |
| "API unificada Stone = o que a equipe já usa" | Maquininha/app Stone não é a API do Pagar.me. Pix no balcão não vira cobrança gerada pelo agente. |
| "Construir prescrição com PDF + ICP-Brasil" | Receita válida no Brasil se faz com Memed ou Mevo, não com gerador próprio. |
| "NGS2/SBIS como requisito da primeira onda" | Resolução CFM 1.821/2007 é a base correta. Certificação SBIS é voluntária. NGS2 importa para eliminar o papel com validade de documento eletrônico. Não bloqueia um agente de WhatsApp nem uma agenda. Guarda mínima de 20 anos: Lei 13.787/2018. |
| Feegow só como sistema a substituir | Omissão principal. A API já cobre o que o agente precisa para agir. |

### Projetos famosos no GitHub — veredito

Nenhum EMR famoso deve ser fundido neste repositório. Stack, licença e modelo clínico não cabem num CRM Next.js/Supabase de uma clínica.

| Projeto | Por que é famoso | Acoplar? |
|---|---|---|
| [OpenEMR](https://github.com/openemr/openemr) | EMR open source mais usado (~5,6k stars) | Não. PHP/MySQL, GPL, prontuário/faturamento no modelo americano. Vira um segundo sistema, não um módulo. |
| OpenMRS, GNU Health, HospitalRun | EMR/hospital | Não. Java, Python/Tryton ou projeto parado. Sem WhatsApp, sem convênio brasileiro. |
| [Cal.com](https://github.com/calcom/cal.com) / cal.diy | Agenda open source, dezenas de milhares de stars, Next.js | Só por API, e só se a dor for página pública de marcação + Google Calendar. Não é agenda de clínica (sem procedimento, convênio, sala de espera, falta). Licença AGPL: não copiar código para este repo MIT. Self-host é um segundo deploy na VM. |
| Evolution API | Muito usado no Brasil para WhatsApp | Não. Protocolo não oficial. A clínica já está na Cloud API. Risco de banimento do número. |
| Chatwoot, Typebot | Inbox e chatbot famosos | Não. O wacrm já tem inbox, flows e automações. |
| `@pagarme/pagarme-nodejs-sdk` | SDK oficial, org `pagarme` | Sim, como biblioteca, quando houver contrato do produto online. Não substitui a maquininha. |
| `memed-react`, servidores MCP da Memed | Wrapper da prescrição mais usada no Brasil | Sim, na onda de receita. É widget comercial com chave de parceiro, não um prontuário para fork. |
| Wrappers MCP do Feegow (ex. `mdia-feegow-mcp`) | Cliente fino da API | Não embutir o servidor. Vale como referência dos endpoints, não como dependência. |

### O que realmente vale acoplar

1. **API do Feegow** (`https://docs.feegow.com`, header `x-access-token`). Endpoints já públicos e suficientes para o agente trabalhar como a recepção, sem reescrever a clínica:
   - `GET /patient/search` e `POST /patient/create`
   - `GET /appoints/available-schedule`
   - `POST /appoints/new-appoint`, `POST /appoints/reschedule`, cancelamento
   - `GET /appoints/search`
   - profissionais, procedimentos, convênios
   Prontuário clínico fica no Feegow. A API não deve ser tratada como fonte para o agente dar opinião médica.
2. **xAI API**, só para a fala do agente. Dados de saúde no prompt são transferência internacional (LGPD art. 33). Mandar ao modelo o mínimo: nome, horário, procedimento. Não mandar evolução, CID nem receita.
3. **Memed ou Mevo**, quando a receita entrar no escopo. Não antes.
4. **Pagar.me**, só depois de confirmar que a clínica quer cobrança no chat e tem o produto digital, não apenas a maquininha.

### Plano revisado

Decisão do dono (05/12/2026): **substituir o Feegow**, não integrar para sempre. A API do Feegow é ponte, não destino. O plano em fases da seção 6 é o caminho de substituição — ele é o primeiro passo, começando pelos perfis de acesso.

1. **Fase 0 (agora):** perfis de acesso — atendente, profissional, assistente, gerente, faturista. Regra de ouro: papel administrativo não abre prontuário; só perfil clínico abre. Ver `docs/fase-0-perfis-de-acesso.md`.
2. **Em paralelo (ponte):** plano de integração da API do Feegow via Grok — tools `buscar_paciente`, `horarios_livres`, `agendar`, `cancelar` — para o agente operar a agenda real enquanto a própria não nasce. Cada tool da ponte morre quando o módulo próprio equivalente entra em produção.
3. **Fases 2–4 (substituição):** Agenda → Ficha → Prontuário próprios, com importação do Feegow e acesso por perfil. Nessa ordem, o Feegow vai sendo desligado módulo a módulo.
4. Pagamento online (Pagar.me) e receita digital (Memed/Mevo) ficam fora até as perguntas 5 e 6 da seção 8 terem resposta.

## 9. Referências

- Relatório de análise do codebase (subagente, 05/12/2026) — base deste documento.
- xAI API: console.x.ai (API compatível com OpenAI, cobrança separada do SuperGrok).
- Stone Dev Center: devcenter.stone.com.br (API unificada; Pagar.me = linha digital da Stone; Pix QR dinâmico + webhooks).
- Feegow Clinic API: https://docs.feegow.com (`/patient/search`, `/appoints/available-schedule`, `/appoints/new-appoint`).
- xAI: https://docs.x.ai/developers/model-capabilities/legacy/chat-completions — Chat Completions deprecated; base `https://api.x.ai/v1`; modelo documentado `grok-4.7`.
- Pagar.me Node SDK: https://github.com/pagarme/pagarme-nodejs-sdk — produto online da Stone Co., distinto da maquininha.
- Regulação: LGPD art. 11 e art. 33 (transferência internacional, relevante para prompt enviado à xAI); CFM 1.821/2007 (prontuário; SBIS/NGS2 voluntário para eliminar papel); Lei 13.787/2018 (guarda mínima de 20 anos); Meta Business Messaging Policy.
- Docs do próprio projeto: `docs/public-api.md`, `docs/mcp.md`, `docs/docker.md`, `docs/multi-waba.md`.
