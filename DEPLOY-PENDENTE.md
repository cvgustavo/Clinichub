# ⚠️ DEPLOY PENDENTE — Fase 0 (Perfis de Acesso)

> **Este arquivo existe para lembrar o deploy da Fase 0.**
> Ele é referenciado no `AGENTS.md`, então toda sessão do OpenCode o vê.
> **Só sai daqui quando TODOS os itens abaixo forem concluídos — e deve ser apagado manualmente** (`git rm DEPLOY-PENDENTE.md`, removendo também a referência no `AGENTS.md`).
> Detalhes e contexto: [`docs/handoff-2026-12-05-fase-0-rbac.md`](./docs/handoff-2026-12-05-fase-0-rbac.md).

## 🚨 ORDEM CRÍTICA

**Migration no Supabase ANTES do código na VM.**
O código novo faz `select staff_role` em `getCurrentAccount` (toda rota protegida passa por ele). Se o app subir sem a coluna no banco, **todas as rotas da equipe dão 403** (inbox/WhatsApp param). Se o deploy foi feito fora de ordem: aplicar a migration imediatamente e reiniciar o app.

---

## Checklist do deploy

### 0. Código (local)
- [ ] `npm run typecheck` sem erros
- [ ] `npm test` verde (as 3 falhas de `currency.test.ts` são locale pt-BR da máquina local — passam no CI; **não** corrigi-las aqui)
- [ ] Commit + push:
  ```bash
  git add -A
  git commit -m "feat(clinica): Fase 0 — perfis de acesso (RBAC clínico)"
  git push origin main
  ```
- [ ] CI verde no GitHub Actions (lint → typecheck → test → build + replay das migrations)

### 1. Supabase produção (ANTES do rebuild)
- [ ] Backup criado: Dashboard → Database → Backups → Create backup
- [ ] Aplicar a migration:
  ```bash
  supabase link --project-ref <ref-producao>
  supabase db push
  ```
- [ ] Verificação (SQL Editor):
  ```sql
  select account_role, staff_role from profiles;  -- dono deve ter 'practitioner'
  select to_regclass('public.audit_logs');         -- retorna audit_logs (não NULL)
  select has_function_privilege('anon','public.is_clinical_member(uuid)','EXECUTE'); -- false
  ```

### 2. VM DigitalOcean (rebuild)
- [ ] `ssh usuario@ip-da-vm` → `cd /caminho/do/clinichub`
- [ ] `git pull origin main`
- [ ] `grep NEXT_PUBLIC_APP_LOCALE .env.local` → deve mostrar `pt`
- [ ] Rebuild (Docker):
  ```bash
  docker compose --env-file .env.local up --build -d
  docker compose logs -f app     # conferir subida sem erro; Ctrl+C para sair
  curl -sf http://localhost:3000 | head -c 200
  ```
  (sem Docker: `npm ci && npm run build && pm2 restart <app>`)
- [ ] App respondendo 200

### 3. Cron na VM
- [ ] Segredo existe: `grep AUTOMATION_CRON_SECRET /caminho/do/clinichub/.env.local`
- [ ] `crontab -l` contém as duas linhas (a cada 1 min, com o segredo REAL no lugar de `SEU_SEGREDO` e o domínio REAL):
  ```
  * * * * * curl -sf -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/automations/cron >/dev/null
  * * * * * curl -sf -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/flows/cron >/dev/null
  ```
  (criar com `crontab -e`, ou via `(crontab -l 2>/dev/null; echo '...'; echo '...') | crontab -`)
- [ ] Teste manual: `curl -i -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/automations/cron` → `200/202` (401/503 = segredo errado ou ausente)

### 4. Smoke test em produção
- [ ] Login → Configurações → Membros → dono com chip **Profissional** (backfill da migration)
- [ ] Convidar 1 membro de teste como **Atendente** → aceitar → badge correto na aba Membros
- [ ] Mensagem de teste no WhatsApp → inbox recebe e responde (prova que `getCurrentAccount` está OK)
- [ ] Mudar um perfil na aba Membros → linha nova em `select * from audit_logs order by created_at desc limit 5;`

### 5. Encerramento (apagar este arquivo)
- [ ] `git rm DEPLOY-PENDENTE.md`
- [ ] Remover o bloco `<!-- BEGIN:clinichub-deploy --> … <!-- END:clinichub-deploy -->` do `AGENTS.md`
- [ ] Commit: `git commit -m "chore: deploy da Fase 0 concluído" && git push`
- [ ] Marcar Fase 0 como concluída no `docs/handoff-2026-12-05-fase-0-rbac.md`
