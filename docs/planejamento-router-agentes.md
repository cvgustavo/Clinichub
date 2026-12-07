# Planejamento: Router de Agentes (avaliação da proposta do Grok)

> **Status:** AVALIADO + **TODAS AS FASES IMPLEMENTADAS** (07/12/2026) —
> Fases 1/2/5 (router, persona, escalonamento) e Fases 3/4 (evento
> `conversation.closed`, crons de confirmação/NPS/analista, console de
> comandos com modo de teste).
> Deploy descrito em `DEPLOY-PENDENTE.md` (seção "Fase AI").
> Referências: `docs/planejamento-ai-grok-debounce.md`, `docs/ai-auto-reply.md`,
> `docs/public-api.md`.

## 1. O que o Grok propôs

- **Router** (Grok Bot com prompt restrito) classifica cada mensagem:
  staff → `staff`; lookup no cache Feegow (telefone/CPF) → `old_patient`;
  senão → `new_patient`; dúvida → humano (Georgia). Persiste a rota como tag.
- **Recepcionista Paciente Antigo** (prompt + KB próprios) e manutenção do
  **Recepcionista Novo** (o que já temos).
- **Bots adicionais:** Avaliador de Atendimento (fim de conversa),
  Confirmação de Consulta (cron 1 dia antes), Pós-serviço/NPS (após
  consulta), Analista Periódico (cron 12 h).

## 2. Auditoria — o que já existe

| Proposta | Realidade no código | Veredito |
|---|---|---|
| Webhook `message.received` | Existe (`src/lib/webhooks/events.ts`) — mas o payload **não traz telefone nem CPF** (`conversation_id, contact_id, whatsapp_message_id, content_type, text`) | ⚠️ Router externo precisaria buscar telefone via API |
| "Cache Feegow" a criar | **Já existe** — `feegow_patients` (migration 062) com `phone`, `cpf`, `nome_completo`, `paciente_id`, `contact_id`, índices únicos por conta | ✅ Melhor que o Grok supôs |
| Router como Grok Bot via webhook | Exigiria o header `Authorization` (plano B antigo, não implementado) + latência de rede + custo por mensagem | ❌ Desnecessário — ver §3 |
| Persistir rota como tag | Tags existem + `PATCH /api/v1/contacts/{id}` aceita `tags` (scope `contacts:write`) | ✅ |
| Bots respondem via API | `POST /api/v1/messages` (`messages:send`) | ✅ |
| Agendamento/leitura Feegow | `/api/v1/feegow/*`: health, catalog, slots, patients (POST ensure), appointments (GET/POST), cancel, reschedule — scopes `feegow:read`/`feegow:write` | ✅ |
| Vários bots com prompts separados | **Nossa arquitetura tem 1 assistente por conta** (`ai_configs` único: 1 system prompt, 1 KB, 1 auto-reply) | ❌ Gap central — ver §3 |
| Lista de Staff | **Não existe** em lugar nenhum (o prompt do Grok sugere hardcode) | ❌ Gap — ver §3 |
| Escalar para humano | Existe (handoff: desliga auto-reply + designa agente de handoff configurado) — mas é **um** alvo só | ⚠️ Escalonamentos por rota (Dr. Gustavo, Georgia…) não existem |
| "Fim de conversa" | **Não há evento** `conversation.closed` (só `message.received`, `message.status_updated`, `conversation.created`) | ❌ Gap — ver §4 |
| Cron para Confirmação/NPS/Analista | Não há. `feegow_appointments` tem `data`/`horario`/`contact_id`, mas **sem flag de "já notificado"** | ❌ Gap — ver §4 |
| KB "paciente antigo" | KB é única por conta (com busca semântica) — o conteúdo do Grok (04/05) entra **na mesma KB** | ✅ Conteúdo = tarefa de UI |
| Grok via API | Já integrado (OpenAI-compatible, `api.x.ai`, debounce 3 s, fila serializada) | ✅ |

## 3. Decisão de arquitetura — Router determinístico IN-APP

**Não fazer o Router como Grok Bot.** Classificação por lista de staff +
lookup SQL é determinística, ~0 ms e gratuita. O Grok via API só entra como
**persona** (já integrado). O roteamento vira uma função no pipeline que já
existe (`src/lib/ai/reply-queue.ts`, função `runQueuedReply`):

```
mensagem → [staff?] → não responde (ou persona interna)
        → [feegow_patients.phone match?] → persona "paciente antigo"
                                           + contexto (nome, id feegow)
        → [senão] → persona padrão (paciente novo)
```

### Mudanças da Fase 1 (Router)

1. **Staff:** contatos marcados com a tag `staff` (sem migration; visível na
   UI). O router lê a tag do contato (o webhook já tem o `contact_id`) e
   **desvia a mensagem para o console de comandos** (abaixo) — o IA não
   responde a staff, e os comandos são determinísticos (sem LLM).
2. **Lookup:** `feegow_patients` por telefone normalizado (dígitos) no
   `runQueuedReply` — serviço-role direto, sem API pública extra.
3. **Persistência da rota:** aplicar a tag `paciente_antigo` (ou
   `paciente_novo`) no contato via infraestrutura de tags existente; a tag
   vira cache para as próximas mensagens (evita re-lookup).
4. **Escalada na ambiguidade:** múltiplos matches/telefone sem match mas
   conversa confusa → handoff (mecanismo existente).

### Console de comandos do Staff (Fase 1)

Mensagens de contatos com tag `staff` nunca passam pelo LLM: são parseadas
por prefixo (regex, case-insensitive) e respondidas na hora (sem debounce).
Novo módulo `src/lib/ai/staff-commands.ts`, chamado pelo pipeline antes do
enqueue. Segurança: só contatos `staff` (por tag); comandos desconhecidos
respondem com a lista (`!comandos`).

| Comando | Ação |
|---|---|
| `!relatorio_atendimento` | Relatório das últimas 12 h: conversas novas, respostas do IA, escalações (com `ai_handoff_summary`), contatos novos. Enviado ao número do staff. **Compartilha a função de montagem de relatório com o Analista Periódico (Fase 4)** — a diferença é só o gatilho (comando vs cron 12 h). |
| `!agenda_da_semana` | Chama `searchAppointments` (Feegow) de hoje a +7 dias + join em `feegow_patients` para nomes → lista formatada (data, horário, paciente, procedimento) enviada ao número do staff. |
| `!retirar_ban <numero>` | Reativa o IA para um cliente: normaliza o telefone (dígitos), localiza o contato, remove a tag `escalado_humano` e seta `ai_autoreply_disabled = false` nas conversas abertas dele → confirma ao staff. É o "humano finalizou" que você descreveu. |
| `!comandos` | Lista os comandos disponíveis. |

Os números internos (Georgia `85997314567`, Dr. Gustavo `85999522563`) são
quem envia esses comandos — e como têm a tag `staff`, o IA nunca responde a
eles fora do console.

### Mudanças da Fase 2 (Personas)

5. **Persona por rota:** novo campo em `ai_configs` (migration) —
   `system_prompt_paciente_antigo` (texto, opcional). No `runQueuedReply`,
   o bloco é injetado no system prompt quando a rota é `old_patient`
   (junto de nome/paciente_id do cache). Sem o campo preenchido, o
   comportamento atual se mantém.
   **O prompt é montado a cada mensagem** (`buildSystemPrompt` em
   `runQueuedReply`): o lookup SQL acontece antes e escolhe qual bloco de
   persona concatenar. O scaffold de guardrails (não inventar, handoff em
   dúvida, anti prompt-injection) é fixo e sempre concatenado — o que muda
   é só o bloco de persona/contexto, mantido curto para não diluir a
   atenção do modelo.
6. **Conteúdo:** merge dos arquivos `04-knowledge-base-paciente-antigo.md` e
   `05-atualizacao-knowledge-base-geral.md` na KB existente (UI, zero código).
   **Valores, telefones e regras validados pela clínica** (confirmado em
   07/12/2026) — inclusive as salvaguardas de jailbreak/prompt injection,
   que permanecem no scaffold fixo do sistema.

## 4. Atribuição de webhooks e funções às atribuições escolhidas

### Atendimento principal

| Atribuição | Webhook | Funções (scopes) |
|---|---|---|
| Recepcionista (novo/antigo) | `message.received` | `messages:send`, `feegow:read`, `feegow:write` (agendar), `contacts:write` (tags) — ✅ implementado |
| Router (in-app) | — (roda no pipeline) | `feegow_patients` via serviço-role (sem API) — ✅ implementado |
| Staff (console de comandos) | `message.received` | `feegow:read` (`!agenda_da_semana`), envio interno (`messages:send`), leitura de conversas (`!relatorio_atendimento`), `contacts:write` (`!retirar_ban`) — ✅ implementado |
| Handoff | `message.received` | — (tags + `conversation_assigned` da automação) — ✅ implementado (cortesia + notificação) |

### Bots adicionais (faltam — mudanças da Fase 3/4)

| Bot | Trigger proposto | O que falta | Mudança planejada |
|---|---|---|---|
| Avaliador de Atendimento | fim da conversa | — | ✅ evento `conversation.closed` adicionado (`webhooks/events.ts`) + dispatch no step `close_conversation` (engine). O consumidor (avaliador externo ou futuro bot) assina o evento via `POST /api/v1/webhooks`. |
| Confirmação de Consulta | cron 1 dia antes | — | ✅ colunas `reminder_sent_at`/`nps_sent_at` em `feegow_appointments` (migration 065) + `GET /api/feegow-reminders/cron` (sincroniza o Feegow, envia confirmação fixa 1 dia antes, idempotente) |
| Pós-serviço / NPS | após a consulta | — | ✅ mesmo cron: consultas de hoje com horário passado recebem a pergunta NPS (fixa); o auto-reply **não responde** a uma resposta 0–10 ao NPS (a nota cai no inbox) |
| Analista Periódico | cron 12 h | — | ✅ `GET /api/ai-analyst/cron`: relatório das 12 h + amostra de mensagens → análise pelo Grok (API da conta) → envio aos números de escalação |

### Webhooks existentes vs. novos (resumo)

| Evento | Status | Usado por |
|---|---|---|
| `message.received` | ✅ existe | Recepcionista (novo/antigo), staff |
| `message.status_updated` | ✅ existe | (não usado pelos bots) |
| `conversation.created` | ✅ existe | (não usado pelos bots) |
| `conversation.closed` | ✅ implementado | Avaliador de Atendimento |
| crons (`/api/ai-reply/cron` + `/api/feegow-reminders/cron` + `/api/ai-analyst/cron`) | ✅ implementados | Confirmação, NPS, Analista |

## 5. Ordem sugerida de implementação — ✅ todas concluídas

1. **Fase 1 — Router in-app + console do staff** — ✅ `staff-commands.ts`
   (comandos + modo de teste), lookup `feegow_patients`, tag de rota.
2. **Fase 2 — Conteúdo/persona** — ✅ coluna `system_prompt_paciente_antigo`
   + UI (merge da KB é tarefa de UI no deploy).
3. **Fase 3 — `conversation.closed`** — ✅ evento + dispatch no
   `close_conversation` do engine.
4. **Fase 4 — Crons** — ✅ `/api/feegow-reminders/cron` (confirmação +
   NPS, flags na 065) e `/api/ai-analyst/cron` (relatório via Grok).
5. **Fase 5 — Escalonamentos** — ✅ tag `escalado_humano`, cortesia fixa,
   notificação aos números internos (ganham a tag `staff`), reativação via
   `!retirar_ban`.

## 6. O que NÃO fazer (descartado da proposta)

- Router como Grok Bot externo via webhook (latência + custo + header
  `Authorization` que nem implementamos).
- Multi-bot real (várias `ai_configs` por conta) — personas por injeção de
  prompt cobrem o caso com 1/10 do esforço.
- Hardcode da lista de staff no prompt do Router — usar tag `staff` no
  contato (visível e editável pela UI).
