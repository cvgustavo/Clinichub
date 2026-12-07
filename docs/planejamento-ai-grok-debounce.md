# Planejamento: Grok via API + Debounce anti-picotada + Serialização

> **Status:** IMPLEMENTADO (código local). Deploy pendente descrito em
> `DEPLOY-PENDENTE.md` (seção "Fase AI — Grok via API + debounce").
> **Pré-requisito:** o deploy só acontece **depois** que a Fase 0 RBAC e
> a integração Feegow estiverem concluídas e o arquivo for apagado.
> Não misturar as migrations.

## 1. Contexto e decisões registradas

- **Agente:** Grok via API da xAI (`https://api.x.ai/v1`, OpenAI-compatible),
  dentro do AI Assistant nativo do WACRM — **não** o Grok Bot via webhook
  (latência 10–30 s vs 1–4 s de chamada direta).
- **Debounce:** janela deslizante de **3000 ms** (env `AI_REPLY_DEBOUNCE_MS`;
  não setado = 3000; `0` = sem debounce, comportamento antigo).
- **Latência:** fast-path inline no `after()` do webhook (~4–7 s no caminho
  comum) + pinger de crontab a cada 1 min como rede de segurança/durabilidade.
- **Ativação do Grok via API:** somente junto com o deploy do debounce (não
  antes, para evitar dupla resposta em picotadas no intervalo).
- **Segredo do cron:** reusar `AUTOMATION_CRON_SECRET` (uma linha a mais no
  crontab da VM, mesmo padrão do checklist existente).

## 2. Arquitetura

Fila no banco + claim atômico + janela deslizante — espelha o padrão já usado
pelas automações (`automation_pending_executions` + `/api/automations/cron`).

| Mecanismo | Implementação | Precedente |
|---|---|---|
| Debounce (janela deslizante) | UPSERT empurra `run_at = now() + 3s` por conversa | Wait steps de automações |
| Serialização | `UPDATE ... SET status='processing' WHERE id=? AND status='pending' AND run_at <= now()` | `claimPendingExecution` (`src/lib/automations/engine.ts`) |
| Abort por mensagem mais nova | Manter `hasNewerInbound` entre claim e send | `src/lib/ai/auto-reply.ts` |

### Fluxo

```
Mensagem chega no webhook (after())
  ├─ gates de enfileiramento (config off, agente designado,
  │   ai_autoreply_disabled, cap atingido, automações ativas) → drop
  ├─ typing indicator imediato (showTypingIndicator, já existe)
  ├─ UPSERT ai_reply_queue: run_at = now()+3s, inbound_message_id = wamid
  └─ fast-path inline: aguarda até run_at (~3s) e tenta claim
        ├─ claim OK  → gera e envia (contexto já inclui toda a rajada)
        └─ claim falha (mensagem mais nova empurrou run_at) → sai em silêncio

Pinger /api/ai-reply/cron (crontab 1/min):
  drena rows due (pending + run_at <= now) → claim → re-checa gates
  (agente designado durante a janela? drop) → hasNewerInbound → gera → envia
  → delete row. Rows 'processing' travadas > 2 min → requeue.
```

### Casos resolvidos

- 3 mensagens em < 3 s → 1 resposta com contexto das 3
- 2 mensagens com intervalo > 3 s → 2 respostas (intenções separadas)
- Mensagem duplicada → 1 resposta
- Agente designado durante a janela → 0 respostas (drop no claim)
- Processo morre entre enqueue e run_at → pinger responde em até ~1 min
- Cap/rate limit → intactos (checks movidos para o momento do claim)

## 3. Mudanças realizadas

- `supabase/migrations/063_ai_reply_queue.sql` — tabela `ai_reply_queue`
  (unique parcial por conversa pendente), RPCs `upsert_ai_reply_row` e
  `claim_ai_reply_row` (claim atômico com guarda por conversa), e o
  `redeem_invitation` regravado com o data-check da tabela nova.
- `src/lib/ai/reply-queue.ts` — `enqueueAiReply` (gates + typing +
  upsert + fast-path inline com retries limitados), `runQueuedReply`
  (pipeline de geração com re-gates, handoff, `hasNewerInbound`,
  `claim_ai_reply_slot` e cleanup), `drainDueAiReplies` +
  `requeueStalledAiReplies` (pinger).
- `src/app/api/ai-reply/cron/route.ts` — pinger (mesmo
  `AUTOMATION_CRON_SECRET` / `x-cron-secret` das automações).
- `src/app/api/whatsapp/webhook/route.ts` — coleta dos fast-paths no
  `processWebhook` (fora do loop de mensagens) e envio para
  `enqueueAiReply`.
- `src/lib/ai/defaults.ts` — `aiReplyDebounceMs()` (env
  `AI_REPLY_DEBOUNCE_MS`, default 3000, 0 desliga).
- Removidos `auto-reply.ts` / `auto-reply.test.ts`; cobertura portada e
  ampliada em `src/lib/ai/reply-queue.test.ts`.
- `.env.local.example` — `AI_REPLY_DEBOUNCE_MS`.
- `docs/ai-auto-reply.md` — comportamento, env, cron e diagnóstico.

O gate do AGENTS.md foi cumprido: a doc do Next em
`node_modules/next/dist/docs/01-app/03-api-reference/04-functions/after.md`
confirma `after()` em self-hosted (Node/Docker) com `maxDuration` de rota —
o fast-path aguarda a janela de ~3 s dentro do orçamento de 60 s da rota
do webhook.

## 4. Configuração do Grok via API (UI, zero código — junto com o deploy)

1. `console.x.ai` → criar API key (⚠️ a assinatura Superheavy Legacy do Grok
   Bot provavelmente não cobre a API; é pay-per-token separado — confirmar
   billing antes)
2. WACRM → Settings → AI Assistant:
   - Provider: **OpenAI-compatible**
   - Base URL: `https://api.x.ai/v1`
   - Model: `grok-4.7` (ou o modelo mais rápido listado na console)
   - API key: a da xAI
   - Auto-reply ON, cap 4–6 por conversa, agente de handoff
   - System prompt: reusar a estrutura de `02-estrutura-agente.md` (sugestão
     do Grok — identidade, tom, fluxo, guardrails; aprovada na auditoria)
   - Knowledge base: horários, valores, preparo de exames
3. Piloto: desligar flows/automações de mensagem na conta (o stand-down
   existente já cobre `new_message_received`/`keyword_match`, mas piloto
   mais limpo sem eles)

## 5. Deploy (depois do `DEPLOY-PENDENTE.md` ser encerrado)

Ordem crítica (migrations antes do código — regra do projeto):

1. `supabase db push` com a 063 (verificar com `--dry-run` antes)
2. Código na VM: `git pull` + rebuild
3. Env na VM: `AI_REPLY_DEBOUNCE_MS=3000`
4. Crontab: +1 linha (`/api/ai-reply/cron`, mesmo `x-cron-secret`)
5. Configurar o Grok via API na UI (seção 4)
6. Testes de aceite

## 6. Critérios de aceite

1. 3 mensagens em < 3 s → exatamente 1 resposta cobrindo as 3
2. Mesma mensagem 2× → 1 resposta
3. 2 conversas em paralelo → respondem independentes, sem travar; mesma
   conversa nunca tem 2 gerações simultâneas
4. Agente designado durante a janela → 0 respostas
5. App morto entre enqueue e run_at → pinger responde ≤ ~1 min
6. Latência média ≤ ~7 s após a última mensagem (typing imediato)

## 7. Fora de escopo (backlog)

- Headers customizados por endpoint de webhook (evolução do caminho
  Grok Bot, plano B)
- Caminho Grok Bot via webhook completo (Fase 1 do plano anterior) — manter
  documentado como alternativa caso a API da xAI se inviabilize
