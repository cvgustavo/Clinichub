# Handoff — Fase 0: Perfis de Acesso (RBAC clínico) — 05/12/2026

> Documento para outras sessões e para o dono do projeto.
> O que foi feito, o que NÃO foi testado, e a lista exata de pendências do usuário (teste → Supabase → produção).

---

## 1. Contexto para quem abre o projeto de fora

- O Clinichub é um fork do **wacrm** (CRM de WhatsApp: Next.js 16 + Supabase + WhatsApp Cloud API), hospedado em VM DigitalOcean + Supabase, já conectado ao WhatsApp.
- Decisão estratégica do dono (registrada em `docs/planejamento-clinica.md`): o Clinichub **substitui o Feegow/Doctoralia por completo**; a API do Feegow é apenas **ponte de transição** (plano será feito via Grok e registrado em `docs/ponte-feegow.md`).
- Nesta sessão foi implementada a **Fase 0 — Perfis de acesso** (pré-requisito de ficha/prontuário). Planejamento detalhado: `docs/fase-0-perfis-de-acesso.md`.

### Os perfis (confirmados pelo dono)

| Perfil (`staff_role`) | Vê ficha cadastral | Vê prontuário | Vê financeiro |
|---|---|---|---|
| `receptionist` (Atendente) | sim | **não** | não |
| `practitioner` (Profissional) | sim | **sim** | não |
| `assistant` (Assistente) | sim | **sim** | não |
| `billing` (Faturista) | sim | **não** | sim |
| `manager` (Gerente) | sim | **não** | sim |
| `owner`/`admin` sem perfil clínico | sim | **não** | sim |

**Regra de ouro:** papel administrativo (`owner`/`admin`) **nunca** concede prontuário — só perfil clínico (`practitioner`/`assistant`) concede, via guard `is_clinical_member()`. O dono é também médico: recebe `owner` + `practitioner` (backfill automático na migration).

---

## 2. O que foi implementado nesta sessão

### Arquivos criados
| Arquivo | Conteúdo |
|---|---|
| `supabase/migrations/061_staff_roles.sql` | enum `staff_role_enum`; colunas `profiles.staff_role` + `assists_professional_id`; guards SQL `is_clinical_member` / `can_view_billing` / `can_manage_operations`; tabela `audit_logs`; trigger estendida (bloqueia auto-atribuição); RPC `set_member_staff_role`; convites carregando perfil; remoção de membro zera perfil; **backfill owner → practitioner** |
| `src/lib/auth/staff-roles.ts` | tipos + predicados TS (porta única clínica) |
| `src/lib/auth/staff-roles.test.ts` | testes unitários da matriz |
| `docs/planejamento-clinica.md` | plano mestre revalidado (substituição do Feegow, fases) |
| `docs/fase-0-perfis-de-acesso.md` | plano + decisões confirmadas + entregáveis |

### Arquivos alterados
- `src/lib/auth/account.ts` — `AccountContext.staffRole`
- `src/types/index.ts` — `AccountMember.staffRole/assistsProfessionalId`, `AccountInvitation.staff_role`
- `src/app/api/account/members/route.ts` — GET retorna perfil clínico
- `src/app/api/account/members/[userId]/route.ts` — PATCH aceita `staffRole` + `assistsProfessionalId`
- `src/app/api/account/invitations/route.ts` — POST/GET com `staffRole`
- `src/components/settings/invite-member-dialog.tsx` — seletor "Perfil na clínica"
- `src/components/settings/members-tab.tsx` — badge, edição de perfil e vínculo assistente→profissional
- `messages/{en,pt,es,ko}.json` — chaves `Settings.staffRoles` etc. (pt-BR completo)
- `supabase/ci/verify-schema.sql` — asserts da migration 061

### Estado de validação — IMPORTANTE
- ⚠️ **Nada foi executado.** Este ambiente não tem Node/npm/Docker. `typecheck`, `test` e `lint` **não rodaram** — pode haver erro de tipo a corrigir.
- ⚠️ A migration **não foi aplicada** em nenhum Supabase.
- ✅ Revisão estática feita: padrões seguidos (idempotência, definer + grants, trigger `current_user`, testes de integridade de membership compatíveis).

---

## 3. PENDÊNCIAS DO USUÁRIO — passo a passo

### A. Ambiente de teste (sua máquina com Node ≥ 22.12)

```bash
npm install
npm run typecheck   # corrija/mande os erros de tipo se houver
npm test            # roda staff-roles.test.ts + suite existente
npm run lint
```

**Teste da migration em Supabase local** (opcional, recomendado):
```bash
supabase start            # Postgres local
supabase db reset --local # replay de TODAS as migrations 001–061 + verify
```

**Teste manual da UI** (dev):
```bash
npm run dev
```
1. Login como owner → confirme que aparece como **Profissional** na aba Membros (backfill).
2. Convide 1 membro com perfil **Atendente**, 1 **Profissional**, 1 **Assistente** (vincule ao profissional), 1 **Faturista**, 1 **Gerente**.
3. Aceite os convites (contas de teste) e confira na aba Membros: badges, edição de perfil, vínculo assistente.
4. Tente alterar perfil de um admin em si mesmo → deve falhar (só owner altera a si).
5. Altere perfil de alguém → confira linha em `audit_logs` (`select * from audit_logs order by created_at desc limit 10;`).

### B. Supabase (faça primeiro no de teste, depois no de produção)

1. **Produção: tirar backup antes de qualquer coisa** (Dashboard → Database → Backups).
2. Aplicar migrations:
   ```bash
   supabase link --project-ref <ref>   # do projeto
   supabase db push
   ```
3. Conferir que aplicou (SQL Editor):
   ```sql
   select account_role, staff_role, assists_professional_id from profiles;
   -- dono deve aparecer com staff_role = 'practitioner'

   select typname from pg_type where typname = 'staff_role_enum';
   select to_regclass('public.audit_logs');  -- deve retornar audit_logs, não NULL
   select has_function_privilege('anon','public.is_clinical_member(uuid)','EXECUTE'); -- deve ser false
   ```
4. Se o backfill não rodar no `db push` (nunca deve falhar, mas confira), rodar manualmente:
   ```sql
   update profiles set staff_role = 'practitioner'
   where account_role = 'owner' and staff_role is null;
   ```

### C. Publicação (VM DigitalOcean)

> ⚠️ **ORDEM CRÍTICA:** aplicar a migration no Supabase (passo B) **antes** de publicar o código. O código novo faz `select staff_role` em `getCurrentAccount` (usado por toda rota protegida); sem a coluna no banco, o app inteiro responde 403 (inbox/WhatsApp param). Migration primeiro, deploy depois.

1. Local: commit + push (`git add -A && git commit && git push origin main`) — o CI roda lint/typecheck/test/build + replay de migrations automaticamente.
2. Deploy do código (o mesmo fluxo que vocês usam):
   - Docker: `ssh vm && cd /caminho && git pull origin main && docker compose --env-file .env.local up --build -d` → `docker compose logs -f app`
   - ou Node direto: `git pull && npm ci && npm run build && restart do serviço (pm2/systemd)`
3. Env vars: manter `NEXT_PUBLIC_APP_LOCALE=pt` no `.env.local` da VM (i18n é build-time — o rebuild acima já aplica).
4. **Cron** (se ainda não existe): na VM, `crontab -e` com chamadas a cada 1 min com `x-cron-secret`:
   ```
   * * * * * curl -sf -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/automations/cron >/dev/null
   * * * * * curl -sf -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/flows/cron >/dev/null
   ```
   Conferir: `crontab -l`; segredo precisa existir em `AUTOMATION_CRON_SECRET` no `.env.local` da VM; testar com `curl -i` (sem segredo → 401/503).
5. Smoke test em produção: login → aba Membros (dono com chip "Profissional"), convite de teste, mensagem de teste no WhatsApp.

### D. Critérios de aceite (checklist final)

- [ ] Atendente abre a ficha; **não vê** prontuário (nem botão, nem rota 403).
- [ ] Profissional: prontuário total; **não** é administrador.
- [ ] Assistente: prontuário; vínculo com profissional funciona.
- [ ] Gerente: agenda/operação/financeiro, **sem** prontuário.
- [ ] Faturista: financeiro, **sem** prontuário.
- [ ] Owner/admin sem perfil clínico não abre prontuário.
- [ ] Mudança de perfil gera linha em `audit_logs`.

> Nota: hoje não existe tela de prontuário (nasce na Fase 4) — o que se valida agora é que o **perfil** fica gravado e visível corretamente, e que a regra de ouro está codificada nas 3 camadas (SQL, trigger, TS).

### E. Se algo falhar (rollback)

- A migration é idempotente (`IF NOT EXISTS`/`CREATE OR REPLACE`); rodar de novo não duplica nada.
- Para reverter a 061 manualmente (sem apagar arquivo): zerar os perfis e dropar os objetos:
  ```sql
  update profiles set staff_role = null, assists_professional_id = null;
  drop trigger if exists enforce_profile_privilege_columns on profiles;
  -- re-aplicar a versão 055 da trigger (copiar de 055_authz_membership_holes.sql)
  drop function if exists set_member_staff_role(uuid, staff_role_enum, uuid);
  drop table if exists audit_logs;
  alter table account_invitations drop column if exists staff_role;
  -- e via supabase migration repair, marcar a 061 como revertida
  ```
- **Não remover** `staff_role_enum` nem as colunas sem antes zerar dados dependentes.

---

## 4. Pendências de planejamento (não código)

- [ ] Plano de integração Feegow por API (será gerado via Grok) → registrar em `docs/ponte-feegow.md` e encaixar como fase-ponte.
- [ ] Fase 2 — Agenda própria (migrations 062+, pode começar em paralelo com a ponte).
- [ ] Quando o prontuário nascer (Fase 4): leitura via RPC `open_clinical_record` (loga acesso em `audit_logs` — infraestrutura já pronta).
- [ ] Testes da Fase 0 rodando verdes no CI (o CI do repo roda lint/typecheck/test/build automaticamente no push — acompanhar em `.github/workflows/ci.yml`).
