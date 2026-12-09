# ⚠️ DEPLOY PENDENTE — Fase 0 (perfis de acesso) + Integração Feegow + Fase AI (Grok + debounce)

> **Atualização 09/12/2026:** migration **066** já aplicada no Supabase.
> Código novo no GitHub: `04d2680` (retry do Grok, aviso de instabilidade, `!ban`, `!reabordar`).
> **Ainda falta na VM:** `git pull` + `npm run build` + `pm2 restart wacrm`, e conferir o cron
> de `/api/ai-reply/cron` (sem ele o retry de 1 min / 5 min / 20 min / 1 h / 3 h não roda).
> **Também falta:** `FEEGOW_TOKEN` no `.env.local` da VM e os smoke tests (seções 4, 5 e 6).
> Não apagar este arquivo.
>
> **Este arquivo existe para lembrar o deploy PENDENTE (3 frentes: Fase 0 RBAC + Integração Feegow + Fase AI).**
> Ele é referenciado no `AGENTS.md`, então toda sessão do OpenCode o vê.
> **Só sai daqui quando TODOS os itens abaixo forem concluídos — e deve ser apagado manualmente**
> (`git rm DEPLOY-PENDENTE.md`, removendo também o bloco `clinichub-deploy` no `AGENTS.md`).
>
> Detalhes e contexto:
> - Fase 0 (RBAC): [`docs/handoff-2026-12-05-fase-0-rbac.md`](./docs/handoff-2026-12-05-fase-0-rbac.md)
> - Feegow: [`docs/public-api.md`](./docs/public-api.md) (seção "Feegow integration") e [`docs/mcp.md`](./docs/mcp.md)
> - Fase AI (Grok via API + debounce): [`docs/planejamento-ai-grok-debounce.md`](./docs/planejamento-ai-grok-debounce.md) e [`docs/ai-auto-reply.md`](./docs/ai-auto-reply.md)

## 🚨 ORDEM CRÍTICA

**Todas as migrations já foram aplicadas em produção** (`kjnpcrgfvwqyfpxmxioi`):
061–065 em 07/12/2026 e **066 (retry da fila de IA) em 09/12/2026**. Nada mais a aplicar
no banco. O próximo passo é só código na VM (`git pull` do `04d2680`) e o cron.

**`FEEGOW_TOKEN` no `.env.local` da VM antes (ou junto) do rebuild** — sem ele, toda rota
`/api/v1/feegow` responde `503 unavailable` e o alerta de token não tem o que mostrar.

Se o deploy foi feito fora de ordem: aplicar a migration e/ou ajustar o env imediatamente e
reiniciar o app.

---

## Checklist do deploy

### 0. Código (local) — ✅ validado nesta sessão (Fase 0 + Feegow + Fase AI)

- [x] `npm run typecheck` sem erros
- [x] `npm test` verde — **1812/1812** (Fase AI completa: fila de debounce, router de
  agentes, console do staff com modo de teste, escalonamento e crons)
- [x] `npm run lint` — 0 erros (40 warnings pré-existentes, fora do escopo deste deploy)
- [x] `npm run build` (produção) passou
- [x] Commits no `origin/main` (Fase 0 + Feegow + Fase AI em `206bca4`)
- [ ] CI verde no GitHub Actions (lint → typecheck → test → build + replay das migrations) —
  conferir em Actions

### 1. Supabase produção — ✅ FEITO (todas as migrations aplicadas)

- [x] Migrations **061 + 062** aplicadas (Fase 0 + Feegow)
- [x] Backfill `staff_role = 'practitioner'` para o dono conferido
- [x] Migrations **063 + 064 + 065** aplicadas em 07/12/2026 (`supabase db push` concluído)
- [x] Migration **066** aplicada em 09/12/2026 (`attempt_count` e `last_error` em `ai_reply_queue`)
- [ ] (Opcional, 1 min) Conferir no SQL Editor:
  ```sql
  select to_regclass('public.ai_reply_queue');
  select column_name from information_schema.columns where table_name = 'ai_configs'
    and column_name in ('system_prompt_paciente_antigo','handoff_courtesy_message','escalation_notify_phones');
  select column_name from information_schema.columns where table_name = 'feegow_appointments'
    and column_name in ('reminder_sent_at','nps_sent_at');
  ```

### 2. VM DigitalOcean (rebuild — Fase 0 + Feegow)

- [x] SSH → `/home/biomednutrologia-crm/htdocs/crm.biomednutrologia.com.br` (usuário `biomednutrologia-crm`, PM2, sem Docker)
- [x] `git pull` de 07/12 — ficou em `206bca4`
- [ ] **`git pull` de 09/12 — falta.** A VM ainda não tem `04d2680`. O `git pull` direto falhou com
  `dubious ownership`. Rodar como o usuário do site:
  ```bash
  sudo -u biomednutrologia-crm -H git config --global --add safe.directory /home/biomednutrologia-crm/htdocs/crm.biomednutrologia.com.br
  sudo -u biomednutrologia-crm -H git -C /home/biomednutrologia-crm/htdocs/crm.biomednutrologia.com.br pull
  sudo -u biomednutrologia-crm -H bash -lc 'cd /home/biomednutrologia-crm/htdocs/crm.biomednutrologia.com.br && npm run build && pm2 restart wacrm'
  ```
  Conferir: `git rev-parse --short HEAD` → `04d2680`
- [ ] Env na VM — conferir que TODOS existem no `.env.local` da VM:
  ```bash
  grep -E "NEXT_PUBLIC_APP_LOCALE|FEEGOW_TOKEN|AUTOMATION_CRON_SECRET" .env.local
  ```
  - [x] `NEXT_PUBLIC_APP_LOCALE=pt` (i18n é build-time — o rebuild de 07/12 já aplica as novas chaves)
  - [ ] **`FEEGOW_TOKEN=` com o JWT do Feegow** — AUSENTE na VM e no `.env.local` deste Windows. Copiar do Mac, colar na VM e `pm2 restart wacrm` (não precisa rebuild; é runtime). Sem ele, `/api/v1/feegow` autenticado responde 503.
  - ⚠️ O token Feegow **vence em 2027-03-06** — anotar para rotacionar (o alerta da UI avisa 30 dias antes)
- [x] Rebuild em 07/12/2026: `npm run build` + `pm2 restart wacrm` (package-lock não mudou desde 17/11, `npm ci` dispensado). App em `http://127.0.0.1:3000` responde 307; público `https://crm.biomednutrologia.com.br` responde 307.

### 3. Cron na VM (Fase 0 + Feegow)

- [x] Segredo criado em 07/12/2026 no `.env.local` da VM (`AUTOMATION_CRON_SECRET`; não estava definido — o endpoint respondia 503)
- [x] `crontab -l` do usuário `biomednutrologia-crm` tem as linhas (domínio `https://crm.biomednutrologia.com.br`, fuso `America/Fortaleza`), incluindo as 3 da Fase AI (seção 6)
- [x] Teste em 07/12/2026: com segredo → `200` (`{"processed":0,"expired":0,"requeued":0}`); sem segredo → `401`

### 4. Smoke test em produção — Fase 0 (RBAC)

- [ ] Login → Configurações → Membros → dono com chip **Profissional** (backfill)
- [ ] Convidar 1 membro de teste como **Atendente** → aceitar → badge correto
- [ ] Mensagem de teste no WhatsApp → inbox recebe e responde (prova que `getCurrentAccount` está OK)
- [ ] Mudar um perfil na aba Membros → linha nova em `select * from audit_logs order by created_at desc limit 5;`
- [ ] Critérios de aceite da matriz (ver `docs/handoff-2026-12-05-fase-0-rbac.md`, seção D)

### 5. Smoke test em produção — Feegow

- [ ] Criar a API key no dashboard (Settings → API keys → New): nome livre (ex.: `Feegow Agent`), scopes **`feegow:read` + `feegow:write`** (uma chave serve para os dois)
- [ ] Health (deve voltar `token_expires_at` ≈ 2027-03-06):
  ```bash
  curl -H "Authorization: Bearer wacrm_live_..." https://SEU_DOMINIO/api/v1/feegow/health
  ```
- [ ] Catálogo (dados reais da clínica):
  ```bash
  curl -H "Authorization: Bearer wacrm_live_..." https://SEU_DOMINIO/api/v1/feegow/catalog/professionals
  curl -H "Authorization: Bearer wacrm_live_..." https://SEU_DOMINIO/api/v1/feegow/catalog/procedures
  ```
- [ ] Slots da CONSULTA ONLINE (proc 3) para os próximos dias:
  ```bash
  curl -H "Authorization: Bearer wacrm_live_..." \
    "https://SEU_DOMINIO/api/v1/feegow/slots?procedimento_id=3&data_start=DD-MM-YYYY&data_end=DD-MM-YYYY"
  ```
- [ ] **Alerta de token na UI**: abrir o dashboard → rodar no SQL Editor
  `update feegow_config set token_error_at = now();` → recarregar → banner vermelho aparece no topo.
  Limpar depois: `update feegow_config set token_error_at = null;`
- [ ] (Opcional, só se quiser marcar de verdade na agenda — cria um agendamento REAL na clínica)
  Booking ponta a ponta via API: `POST /api/v1/feegow/patients` (ensure) → `POST /api/v1/feegow/appointments`
  com um horário retirado da resposta do passo de slots. Horários fora da grade são recusados com 409.
- [ ] (Opcional) MCP server: `cd mcp-server && npm install && npm run build` e rodar com
  `WACRM_ENABLE_FEEGOW=true` se for usar um cliente MCP externo (o agente dentro do WACRM ainda não usa MCP — é a Fase 2)

### 6. Fase AI — Grok via API + debounce (depois da Fase 0 e do Feegow)

**Somente após os itens 2–5 acima estarem verdes.**

- [x] **Migrations 063 + 064 + 065 aplicadas** em produção (07/12/2026 — `supabase db push`
  concluído; verificação opcional na seção 1)
- [x] **Código na VM (07/12):** `206bca4` no ar
- [ ] **Código na VM (09/12):** pull + build + `pm2 restart wacrm` do `04d2680` (comandos na seção 2).
  Sem isso não existem `!ban`, `!reabordar`, retry do Grok nem aviso de instabilidade.
- [ ] **Cron do retry:** a linha de `/api/ai-reply/cron` já foi instalada em 07/12, mas só passa a
  reenviar o Grok depois do restart com o código novo. Depois do `pm2 restart`, testar de novo:
  ```bash
  curl -i -H "x-cron-secret: SEU_SEGREDO" https://crm.biomednutrologia.com.br/api/ai-reply/cron
  ```
  Esperado: `200` com `processed` e `requeued`. 401/503 = segredo errado ou ausente.
- [x] **Env na VM:** `AI_REPLY_DEBOUNCE_MS=3000`
- [x] **Crontab:** +3 linhas instaladas (mesmo segredo). Testes locais em 07/12/2026: `/api/ai-reply/cron` → `{"processed":0,"requeued":0}`; `/api/feegow-reminders/cron` → `{"confirmed_sent":0,"nps_sent":0}`; `/api/ai-analyst/cron` → `{"reports_sent":0}`. Sem segredo, `/api/ai-reply/cron` público responde 401.
  ```
  * * * * * curl -sf -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/ai-reply/cron >/dev/null
  0 9,13,17 * * * curl -sf -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/feegow-reminders/cron >/dev/null
  0 8,20 * * * curl -sf -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/ai-analyst/cron >/dev/null
  ```
  Testes: cada `curl -i -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/...` → 200 (401/503 = segredo errado/ausente). O feegow-reminders responde `{"confirmed_sent":N,"nps_sent":N}`; o ai-analyst `{"reports_sent":N}`.
- [ ] **Grok via API na UI:**
  - ✅ API key da xAI **já criada** no `console.x.ai` e guardada no `.env.local` local
    (variável `XAI_API_KEY` — o app não lê essa variável; ela é só o cofre para colar aqui)
  - Settings → AI Assistant → Provider **OpenAI-compatible** → Base URL `https://api.x.ai/v1` → Model `grok-4.7` (ou o modelo atual da console) → colar a key do `XAI_API_KEY` local
  - Auto-reply ON, cap 4–6 por conversa, agente de handoff
  - **Contexto do negócio:** recepcionista (identidade, tom, guardrails — estrutura do `02-estrutura-agente.md`)
  - **Prompt do paciente antigo:** persona de remarcações/medicações/acompanhamento (estrutura do `03-prompt-recepcionista-paciente-antigo.md`)
  - **Mensagem de cortesia ao escalar:** ex.: "Vou encaminhar seu atendimento para nossa equipe, que vai te responder por aqui."
  - **Números internos de escalação:** `85997314567, medico:85999522563`
    (o prefixo `medico:` marca quem recebe o alerta clínico sem pausar o bot)
  - Knowledge base: horários, valores (validados), preparo, aplicações (merge dos arquivos 04/05 do Grok)
- [ ] **Console do staff (tags na UI):**
  - Georgia (`85997314567`) e Dr. Gustavo (`85999522563`) mandam uma mensagem para o número da clínica → localizar os contatos na aba Contatos e aplicar a tag **`staff`** em cada um (o bot só responde comandos para contatos com essa tag; contato sem a tag seria respondido pelo IA)
  - Testar `!comandos` no WhatsApp de um staff → deve responder a lista
- [ ] **Smoke test — anti-picotada:** mandar 3 mensagens em < 3 s → exatamente **1** resposta cobrindo as 3
- [ ] **Smoke test — anti-repetição:** mandar a mesma mensagem 2× em 1 s → **1** resposta
- [ ] **Smoke test — rota paciente antigo:** número que existe no Feegow (cache `feegow_patients`) → resposta no tom de paciente antigo + tag `paciente_antigo` no contato
- [ ] **Smoke test — modo de teste do staff:** `!teste_paciente_novo` → staff conversa como paciente novo; `!teste_paciente_antigo` → como paciente antigo; `!finalizar_teste` → volta ao console e apaga a transcrição
- [ ] **Smoke test — escalonamento:** provocar handoff (ex.: "quero falar com uma pessoa") → paciente recebe a cortesia, contato ganha tag `escalado_humano`, Georgia/Gustavo recebem a notificação no WhatsApp
- [ ] **Smoke test — `!retirar_ban <numero>`:** após o escalonamento, staff manda o comando → bot volta a responder o cliente na próxima mensagem (não chama o Grok na hora)
- [ ] **Smoke test — `!ban <numero>`:** staff tira o cliente do atendimento do IA; a próxima mensagem dele não recebe resposta automática
- [ ] **Smoke test — `!reabordar 558585104750`:** reenvia a última mensagem do João Breno ao Grok agora (conversa que ficou sem resposta em 08/12)
- [ ] **Smoke test — retry:** se o Grok falhar, Georgia recebe aviso de instabilidade no WhatsApp e a fila tenta de novo (1 min, 5 min, 20 min, 1 h, 3 h). Sem o cron, essas esperas não disparam.
- [ ] **Smoke test — `!relatorio_atendimento` e `!agenda_da_semana`** (o 2º precisa do `FEEGOW_TOKEN` válido na VM)
- [ ] **Smoke test — crons Fase 4:** rodar manualmente `/api/feegow-reminders/cron` com consultas marcadas para amanhã (confirmação sai, `reminder_sent_at` preenchido, sem duplicar ao rodar de novo) e `/api/ai-analyst/cron` (relatório do Grok chega nos números internos)
- [ ] **Smoke test — `conversation.closed`:** registrar um webhook de teste com o evento e fechar uma conversa (step `close_conversation` em uma automação) → payload chega
- [ ] **Smoke test — handoff:** designar um agente humano durante a janela de debounce → **0** respostas do bot
- [ ] **Latência:** resposta ≤ ~7 s após a última mensagem (typing imediato)
- [ ] **Pinger de segurança:** com o app no ar, checar `select * from ai_reply_queue;` após alguns atendimentos (esperado: vazio — linhas são apagadas ao concluir)

### 7. Encerramento (apagar este arquivo)

- [ ] `git rm DEPLOY-PENDENTE.md`
- [ ] Remover o bloco `<!-- BEGIN:clinichub-deploy --> … <!-- END:clinichub-deploy -->` do `AGENTS.md`
- [ ] Commit: `git commit -m "chore: deploy concluído (Fase 0 + Feegow + Fase AI)" && git push`
- [ ] Marcar as três frentes como concluídas nos docs (`handoff-2026-12-05-fase-0-rbac.md`, `planejamento-ai-grok-debounce.md` e este checklist)

---

## Se algo falhar (rollback)

- Migrations são idempotentes (`IF NOT EXISTS`/`CREATE OR REPLACE`); rodar de novo não duplica.
- Reverter a 061 manualmente: ver seção E de `docs/handoff-2026-12-05-fase-0-rbac.md`.
- Reverter a 062: dropar as 5 tabelas `feegow_*` + `supabase migration repair` marcando a 062 como revertida (nenhuma outra migration depende delas).
- Reverter a 063: dropar `ai_reply_queue` e as funções `upsert_ai_reply_row` /
  `claim_ai_reply_row` + `supabase migration repair` marcando a 063 como revertida.
  O app continua funcionando com a 063 revertida? **Não** — o código novo chama
  `upsert_ai_reply_row` em todo inbound: ou aplica a 063, ou reverte o código
  (deploy anterior) junto. Alternativa de emergência sem reverter nada: deixar o
  auto-reply desligado em Settings → AI Assistant até aplicar a 063.
- Erros de token Feegow: código `feegow_token_expired` na API v1; o banner da UI e o `token_error_at` são limpos automaticamente no próximo sucesso.
- AI nunca responde após o deploy: ver log (`[ai reply queue] upsert failed` = 063
  não aplicada; `[ai auto-reply]` = gates/generation) e `docs/ai-auto-reply.md`.
