# AI auto-reply — debounce e operação

## O que faz

O bot de auto-resposta (Settings → AI Assistant) responde mensagens de
texto recebidas no WhatsApp. Desde a migration 063, a resposta passa por
uma **fila com debounce** (`ai_reply_queue`):

- cada mensagem recebida que passa nos gates de elegibilidade vira uma
  linha pendente por conversa, com `run_at = agora + AI_REPLY_DEBOUNCE_MS`
  (default **3000 ms**);
- uma nova mensagem na mesma conversa **empurra `run_at` para frente**
  (janela deslizante) — mensagens picotadas ("quero agendar…", "terça de
  manhã") viram **uma** geração com a rajada inteira como contexto;
- a linha é **claimada** atomicamente (`claim_ai_reply_row`, pending →
  processing) por exatamente um worker — nunca há duas gerações
  simultâneas na mesma conversa (anti-resposta repetida);
- antes de enviar, o bot re-verifica: agente humano designado? bot
  desligado nessa conversa? automações de mensagem ativas? cap de
  respostas por conversa? mensagem mais nova chegou? Qualquer sim → não
  responde (sub-responder é melhor que responder duas vezes).

## Caminhos de execução

1. **Fast-path inline** — dentro do `after()` do webhook do WhatsApp: a
   resposta sai ~`debounce + tempo do modelo` após a última mensagem
   (com Grok via API: tipicamente 4–7 s). O "digitando…" é disparado
   imediatamente, escondendo a janela.
2. **Pinger de cron** — `GET /api/ai-reply/cron` drena linhas vencidas
   que o fast-path não processou (processo morreu na janela, claim
   perdido, janela de retry fechou) e requeueia linhas travadas em
   `processing` há mais de 2 min. **Requer crontab na VM** (ver abaixo).
   Se o Grok falhar (timeout, 429, 5xx, rede), a linha volta para a fila
   e o pinger tenta de novo: 1 min, 5 min, 20 min, 1 h e 3 h. Na sexta
   falha desiste. Na primeira falha e ao desistir, avisa os números
   internos de escalação no WhatsApp. Chave inválida não entra nesse ciclo.

## Configuração (env)

| Variável | Default | Efeito |
| --- | --- | --- |
| `AI_REPLY_DEBOUNCE_MS` | `3000` | Janela de debounce em ms. `0` desliga o debounce (resposta imediata por mensagem). |
| `AUTOMATION_CRON_SECRET` | — | Segredo compartilhado do pinger (`x-cron-secret`), o mesmo das automações/flows. |

## Cron na VM

```bash
* * * * * curl -sf -H "x-cron-secret: SEU_SEGREDO" https://SEU_DOMINIO/api/ai-reply/cron >/dev/null
```

O pinger é rede de segurança — no caminho comum a resposta sai pelo
fast-path. Sem essa linha, falhas raras (processo reiniciando no meio da
janela) deixam a conversa sem resposta automática até o cliente escrever
de novo.

## Operação / diagnóstico

- **Respostas não saem:** conferir `AUTOMATION_CRON_SECRET` na VM,
  crontab ativo, e o log do app (`[ai reply queue]`, `[ai auto-reply]`).
- **Dupla resposta:** não deve acontecer com a 063 aplicada — o claim
  atômico serializa. Se ocorrer, olhar `ai_reply_queue` no Supabase
  (linhas `processing` órfãs indicam pinger sem segredo correto).
- **Latência:** fast-path = debounce + chamada ao provedor. Com
  OpenAI-compatible apontando para `https://api.x.ai/v1` (Grok), esperar
  1–4 s de inferência.
- **Cap:** `auto_reply_max_per_conversation` (Settings → AI Assistant)
  continua valendo; o slot é consumido atomicamente antes do envio.

## Grok via API (xAI)

O assistente aceita qualquer provedor OpenAI-compatible. Para usar Grok:

1. Criar API key em `console.x.ai` (a assinatura do Grok Bot não cobre a
   API — é pay-per-token separado).
2. Settings → AI Assistant → Provider **OpenAI-compatible** → Base URL
   `https://api.x.ai/v1` → Model `grok-4.7` (ou o modelo atual listado
   na console) → colar a key.
3. Ativar auto-reply, definir cap e agente de handoff, preencher o
   system prompt (identidade/recepcionista) e a knowledge base
   (horários, valores, preparo).

## Router de pacientes e console do staff

- **Rota por contato:** o bot identifica paciente antigo pelo cache
  `feegow_patients` (por `contact_id` ou telefone) e usa o **Prompt do
  paciente antigo** (Settings → AI Assistant); contatos novos usam o
  prompt padrão. A rota fica salva como tag (`paciente_antigo` /
  `paciente_novo`).
- **Staff:** contatos com a tag **`staff`** nunca são respondidos pelo
  bot. Mensagens deles viram comandos determinísticos (sem LLM):
  `!comandos`, `!relatorio_atendimento` (últimas 12 h),
  `!agenda_da_semana` (Feegow, hoje → +7 dias) e
  `!ban <numero>` (tira o cliente do atendimento do IA) e
  `!retirar_ban <numero>` (devolve o cliente ao atendimento; espera a próxima mensagem) e
  `!reabordar <numero>` (manda a última mensagem do cliente ao Grok agora).
- **Modo de teste:** `!teste_paciente_novo` e `!teste_paciente_antigo`
  fazem o bot atender o staff como um paciente (o modelo não sabe que é
  staff; o teste "antigo" simula uma data de consulta). `!finalizar_teste`
  encerra, apaga a transcrição do teste e devolve o contato ao console.
  Mensagens começando com `!` nunca chegam ao modelo.
- **Escalonamento:** quando o bot pede handoff, o contato ganha a tag
  `escalado_humano` (o "ban" que o `!retirar_ban` remove), o paciente
  recebe a **mensagem de cortesia** configurada e os **números internos
  de escalação** recebem a notificação no próprio WhatsApp (e ganham a
  tag `staff` automaticamente). Em modo de teste o handoff não gera
  efeitos colaterais.

## Crons da Fase 4 (confirmação, NPS e analista)

| Cron | Quando | O que faz |
| --- | --- | --- |
| `GET /api/feegow-reminders/cron` | crontab (sugerido 3×/dia) | Confirma consultas de amanhã (contatos conhecidos, flag `reminder_sent_at`) e envia NPS após o horário da consulta de hoje (flag `nps_sent_at`). Textos fixos, sem LLM. O bot não responde a uma resposta 0–10 ao NPS (a nota cai no inbox). |
| `GET /api/ai-analyst/cron` | crontab (12 em 12 h) | Monta o relatório das últimas 12 h, pede análise ao Grok (via API, key da conta) e envia o relatório aos números de escalação. |

Ambos usam o mesmo `x-cron-secret` (`AUTOMATION_CRON_SECRET`) dos demais
pingers.
