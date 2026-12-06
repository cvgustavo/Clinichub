# ⚠️ DEPLOY PENDENTE — Fase 0 (perfis de acesso) + Integração Feegow

> **Este arquivo existe para lembrar o deploy PENDENTE (2 frentes: Fase 0 RBAC + Integração Feegow).**
> Ele é referenciado no `AGENTS.md`, então toda sessão do OpenCode o vê.
> **Só sai daqui quando TODOS os itens abaixo forem concluídos — e deve ser apagado manualmente**
> (`git rm DEPLOY-PENDENTE.md`, removendo também o bloco `clinichub-deploy` no `AGENTS.md`).
>
> Detalhes e contexto:
> - Fase 0 (RBAC): [`docs/handoff-2026-12-05-fase-0-rbac.md`](./docs/handoff-2026-12-05-fase-0-rbac.md)
> - Feegow: [`docs/public-api.md`](./docs/public-api.md) (seção "Feegow integration") e [`docs/mcp.md`](./docs/mcp.md)

## 🚨 ORDEM CRÍTICA

**Migrations no Supabase ANTES do código na VM.**

- **061 (staff roles):** o código novo faz `select staff_role` em `getCurrentAccount` (toda rota protegida passa por ele). Se o app subir sem a coluna no banco, **todas as rotas da equipe dão 403** (inbox/WhatsApp param).
- **062 (feegow):** o código novo lê `feegow_config` no alerta de token (toda página do dashboard) e nas rotas `/api/v1/feegow/*`. Sem as tabelas, essas rotas respondem 500/503.
- O mesmo `supabase db push` aplica as duas, em ordem de arquivo (061 → 062).

**`FEEGOW_TOKEN` no `.env.local` da VM antes (ou junto) do rebuild** — sem ele, toda rota `/api/v1/feegow` responde `503 unavailable` e o alerta de token não tem o que mostrar.

Se o deploy foi feito fora de ordem: aplicar a migration e/ou ajustar o env imediatamente e reiniciar o app.

---

## Checklist do deploy

### 0. Código (local) — ✅ já validado nesta sessão (commit `5c505df`, pushed)

- [x] `npm run typecheck` sem erros
- [x] `npm test` verde — **1775/1775** (o `currency.test.ts` foi corrigido para ser locale-agnóstico; roda verde em pt-BR também)
- [x] `npm run lint` — 0 erros (40 warnings pré-existentes, fora do escopo deste deploy)
- [x] `npm run build` (produção) passou
- [x] Commits no `origin/main` (`feat(clinica): Fase 0...` + `fase 0 - deploy-pendente`)
- [ ] CI verde no GitHub Actions (lint → typecheck → test → build + replay das migrations) — conferir em Actions

### 1. Supabase produção (ANTES do rebuild da VM)

- [ ] **Backup criado**: Dashboard → Database → Backups → Create backup
- [ ] Aplicar as migrations 061 + 062 (o repo local já está linkado ao projeto `kjnpcrgfvwqyfpxmxioi`):
  ```bash
  supabase db push --remote
  # (se nunca linkou nesta máquina: supabase link --project-ref kjnpcrgfvwqyfpxmxioi primeiro)
  # conferir o que vai subir antes: supabase db push --remote --dry-run
  ```
- [ ] Verificação da **061** (SQL Editor):
  ```sql
  select account_role, staff_role from profiles;  -- dono deve ter 'practitioner'
  select to_regclass('public.audit_logs');         -- retorna audit_logs (não NULL)
  select has_function_privilege('anon','public.is_clinical_member(uuid)','EXECUTE'); -- false
  ```
- [ ] Verificação da **062** (SQL Editor):
  ```sql
  select to_regclass('public.feegow_config');        -- não NULL
  select to_regclass('public.feegow_patients');      -- não NULL
  select to_regclass('public.feegow_slots_cache');   -- não NULL
  select to_regclass('public.feegow_appointments');  -- não NULL
  select to_regclass('public.feegow_catalog_cache'); -- não NULL
  ```
- [ ] Se o backfill da 061 não rodar (não deve, mas confira):
  ```sql
  update profiles set staff_role = 'practitioner'
  where account_role = 'owner' and staff_role is null;
  ```

### 2. VM DigitalOcean (rebuild)

- [ ] `ssh usuario@ip-da-vm` → `cd /caminho/do/clinichub`
- [ ] `git pull origin main`
- [ ] Env na VM — conferir que TODOS existem no `.env.local` da VM:
  ```bash
  grep -E "NEXT_PUBLIC_APP_LOCALE|FEEGOW_TOKEN|AUTOMATION_CRON_SECRET" .env.local
  ```
  - `NEXT_PUBLIC_APP_LOCALE=pt` (i18n é build-time — o rebuild já aplica as novas chaves `FeegowToken`)
  - **`FEEGOW_TOKEN=` com o JWT do Feegow** (o mesmo que está no `.env.local` local; sem ele = 503)
  - ⚠️ O token Feegow **vence em 2027-03-06** — anotar para rotacionar (o alerta da UI avisa 30 dias antes)
- [ ] Rebuild (Docker):
  ```bash
  docker compose --env-file .env.local up --build -d
  docker compose logs -f app     # conferir subida sem erro; Ctrl+C para sair
  curl -sf http://localhost:3000 | head -c 200
  ```
  (sem Docker: `npm ci && npm run build && pm2 restart <app>`)
- [ ] App respondendo 200

### 3. Cron na VM

- [ ] Segredo existe: `grep AUTOMATION_CRON_SECRET .env.local`
- [ ] `crontab -l` contém as duas linhas (a cada 1 min, com o segredo REAL e o domínio REAL):
  ```
  * * * * * curl -sf -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/automations/cron >/dev/null
  * * * * * curl -sf -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/flows/cron >/dev/null
  ```
- [ ] Teste: `curl -i -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/automations/cron` → `200/202` (401/503 = segredo errado/ausente)

### 4. Smoke test em produção — Fase 0 (RBAC)

- [ ] Login → Configurações → Membros → dono com chip **Profissional** (backfill)
- [ ] Convidar 1 membro de teste como **Atendente** → aceitar → badge correto
- [ ] Mensagem de teste no WhatsApp → inbox recebe e responde (prova que `getCurrentAccount` está OK)
- [ ] Mudar um perfil na aba Membros → linha nova em `select * from audit_logs order by created_at desc limit 5;`
- [ ] Critérios de aceite da matriz (ver `docs/handoff-2026-12-05-fase-0-rbac.md`, seção D)

### 5. Smoke test em produção — Feegow

- [ ] Criar a API key no dashboard (Settings → API keys → New): nome livre (ex.: `Feegow Agent`), scopes **`feegow:read` + `feegow:write`** (uma chave só serve para os dois)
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

### 6. Encerramento (apagar este arquivo)

- [ ] `git rm DEPLOY-PENDENTE.md`
- [ ] Remover o bloco `<!-- BEGIN:clinichub-deploy --> … <!-- END:clinichub-deploy -->` do `AGENTS.md`
- [ ] Commit: `git commit -m "chore: deploy concluído (Fase 0 + integração Feegow)" && git push`
- [ ] Marcar as duas frentes como concluídas nos docs (`handoff-2026-12-05-fase-0-rbac.md` e este checklist)

---

## Se algo falhar (rollback)

- Migrations são idempotentes (`IF NOT EXISTS`/`CREATE OR REPLACE`); rodar de novo não duplica.
- Reverter a 061 manualmente: ver seção E de `docs/handoff-2026-12-05-fase-0-rbac.md`.
- Reverter a 062: dropar as 5 tabelas `feegow_*` + `supabase migration repair` marcando a 062 como revertida (nenhuma outra migration depende delas).
- Erros de token Feegow: código `feegow_token_expired` na API v1; o banner da UI e o `token_error_at` são limpos automaticamente no próximo sucesso.
