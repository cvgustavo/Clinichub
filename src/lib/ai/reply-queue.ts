// ============================================================
// Debounced AI auto-reply queue.
//
// Every inbound message that passes the bot's eligibility gates is
// upserted as one pending `ai_reply_queue` row per conversation whose
// `run_at` slides forward by the debounce window (`aiReplyDebounceMs`,
// default 3000 ms) — so a burst of rapid-fire messages (the classic
// "typed in parts" pattern) collapses into a single generation that
// sees the whole burst as context.
//
// Exactly one worker runs a row:
//   - the inline fast-path, right inside the inbound webhook's
//     `after()` block (low latency — the reply lands ~debounce +
//     model time after the last message), or
//   - the /api/ai-reply/cron pinger, which drains rows the fast-path
//     could not (process died mid-wait, lost claim race, etc.).
// The atomic claim (`claim_ai_reply_row`) serializes generations per
// conversation — never two concurrent generations for one thread.
//
// Durability semantics mirror `automation_pending_executions`:
// at-least-once processing (a row claimed but abandoned by a dead
// process is requeued by the pinger), best-effort send (any error
// drops the reply and the inbound stays in the inbox for a human).
// ============================================================

import { AiError } from './types'
import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt, aiReplyDebounceMs } from './defaults'
import { agendaContextBlock, withAgenda } from './agenda-context'
import { reserveIfChosen, type ReserveOutcome } from './reserve-slot'
import { brPhoneVariants } from '@/lib/feegow/phone'
import { buildAttendantBriefing, buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import {
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'
import { sendMessageToConversation } from '@/lib/whatsapp/send-message'
import { addContactTags } from '@/lib/api/v1/contacts'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import {
  isStaffContact,
  handleStaffCommand,
  loadContactTagNames,
  testModeFromTagNames,
  looksLikeCommand,
  STAFF_TAG,
  ESCALATED_TAG,
  RETURNING_TAG,
  NEW_PATIENT_TAG,
} from './staff-commands'

export interface EnqueueAiReplyArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Meta's wamid of the customer message that (re)scheduled the row.
   *  Used for the typing indicator and the newer-inbound abort. */
  inboundMessageId: string
  /** The customer's message text — needed by the staff command console
   *  and kept here so the webhook passes everything in one object. */
  text: string
}

export interface AiReplyQueueRow {
  id: string
  account_id: string
  conversation_id: string
  contact_id: string
  config_owner_user_id: string
  inbound_message_id: string
  status: 'pending' | 'processing'
  run_at: string
  claimed_at: string | null
  /** Failed provider attempts already spent on this row. */
  attempt_count?: number
  last_error?: string | null
}

const ROW_SELECT =
  'id, account_id, conversation_id, contact_id, config_owner_user_id, inbound_message_id, status, run_at, claimed_at, attempt_count, last_error'

/** Immediate try plus five delayed retries (1 min, 5 min, 20 min, 1 h, 3 h). */
export const MAX_AI_REPLY_ATTEMPTS = 6

/** Wait after attempt 1, 2, 3, 4, 5 before the next try. */
export const AI_REPLY_RETRY_BACKOFF_MS = [
  60_000,
  5 * 60_000,
  20 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
]

const PERMANENT_AI_ERROR_CODES = new Set([
  'invalid_key',
  'unsupported_provider',
  'invalid_base_url',
])

/** Rows drained per cron invocation (mirrors the automations pinger). */
export const DRAIN_BATCH_LIMIT = 50

/** A row claimed but not finished within this window is requeued. */
export const STALLED_CLAIM_MS = 2 * 60 * 1000

/** How often the inline fast-path re-attempts a failed claim. */
export const FAST_PATH_CLAIM_RETRY_MS = 5000

/** Total window the inline fast-path keeps retrying before giving up
 *  and leaving the row for the cron pinger. */
export const FAST_PATH_CLAIM_RETRY_WINDOW_MS = 20000

/**
 * Enqueue an inbound message for the debounced AI auto-reply, then run
 * the inline fast-path. Never throws — the inbound webhook's `after()`
 * block awaits this, and a failing or slow LLM call must not affect the
 * webhook's 200 OK to Meta.
 *
 * Eligibility gates run here (cheap, pre-queue) AND again inside
 * `runQueuedReply` (authoritative, at generation time — a human agent
 * may have been assigned while the row waited out the debounce).
 */
export async function enqueueAiReply(args: EnqueueAiReplyArgs): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    text,
  } = args

  try {
    const db = supabaseAdmin()

    // Staff console first — contacts tagged `staff` never reach the LLM,
    // EXCEPT during a bot test (`!teste_paciente_novo` /
    // `!teste_paciente_antigo`): then plain messages flow through the
    // normal pipeline as if the staff member were a patient, while
    // command-looking messages still hit the console (`!finalizar_teste`
    // ends the session).
    if (await isStaffContact(db, accountId, contactId)) {
      const tagNames = await loadContactTagNames(db, contactId)
      const testMode = testModeFromTagNames(tagNames)
      if (!testMode || looksLikeCommand(text)) {
        await handleStaffCommand({
          accountId,
          contactId,
          conversationId,
          configOwnerUserId,
          text,
        })
        return
      }
    }

    // NPS guard: the score (and an optional suggestion) lands in the
    // inbox. The bot does not reply to that message.
    if (await lastBotMessageIsNps(db, conversationId)) {
      return
    }

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    if (conv.assigned_agent_id) return // a human owns this thread
    if (conv.ai_autoreply_disabled) return // handed off / turned off here
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      await handoffUnanswered({
        db,
        accountId,
        contactId,
        conversationId,
        configOwnerUserId,
        config,
        alert: 'O bot atingiu o limite de respostas e o paciente escreveu de novo sem receber resposta.',
        patientText: 'Já chamei nossa equipe para continuar seu atendimento por aqui.',
      })
      return
    }

    // Typing indicator up front — it has to hide the debounce window,
    // not just the model call. Strictly best-effort: Meta clears the
    // indicator after 25 s or when the reply lands, whichever is first.
    await showTypingIndicator(db, accountId, inboundMessageId)

    const runAt = Date.now() + aiReplyDebounceMs()
    const { data: rowId, error: upsertErr } = await db.rpc(
      'upsert_ai_reply_row',
      {
        p_account_id: accountId,
        p_conversation_id: conversationId,
        p_contact_id: contactId,
        p_config_owner_user_id: configOwnerUserId,
        p_inbound_message_id: inboundMessageId,
        p_run_at: new Date(runAt).toISOString(),
      }
    )
    if (upsertErr || !rowId) {
      console.error('[ai reply queue] upsert failed:', upsertErr)
      return
    }

    // Fast-path: wait out the debounce and try to claim. A newer
    // message slides `run_at` forward, so the claim guard (run_at <=
    // now) hands the burst to the newest claimant; anything left over
    // is drained by the cron pinger.
    await runInlineFastPath(rowId as string, runAt)
  } catch (err) {
    console.error('[ai auto-reply] enqueue failed:', err)
  }
}

/**
 * Staff command `!reabordar`: send the customer's latest text to Grok
 * now, without waiting for another inbound message. Skips the
 * assignment, pause and per-conversation cap — the human asked for
 * this reply. Still no-ops when AI is off.
 */
export async function forceAiReply(args: EnqueueAiReplyArgs): Promise<void> {
  const db = supabaseAdmin()
  const now = new Date().toISOString()
  const { data: rowId, error: upsertErr } = await db.rpc('upsert_ai_reply_row', {
    p_account_id: args.accountId,
    p_conversation_id: args.conversationId,
    p_contact_id: args.contactId,
    p_config_owner_user_id: args.configOwnerUserId,
    p_inbound_message_id: args.inboundMessageId,
    p_run_at: now,
  })
  if (upsertErr || !rowId) {
    console.error('[ai reply queue] reapproach upsert failed:', upsertErr)
    throw new Error('upsert failed')
  }

  await showTypingIndicator(db, args.accountId, args.inboundMessageId)

  const { data: claimed } = await db.rpc('claim_ai_reply_row', {
    p_row_id: rowId,
    p_now: now,
  })
  if (!claimed) return

  const row = await fetchQueueRow(rowId as string)
  if (!row) return
  await runQueuedReply(row, { force: true })
}

/**
 * The low-latency path: wait until the row is due, claim it, and run
 * the generation — all inside the inbound webhook's `after()` block
 * (bounded by the route's maxDuration). A failed claim is re-examined
 * with bounded retries:
 *   - row gone            → someone else already handled the burst
 *   - run_at slid forward → a newer message owns the burst; give up
 *   - another row of the same conversation is processing → wait and
 *     retry (that generation may abort, leaving the burst to us)
 * Anything still pending when the retry window closes is left for the
 * cron pinger — durability never depends on this in-process path.
 */
export async function runInlineFastPath(
  rowId: string,
  runAt: number
): Promise<void> {
  const waitMs = Math.max(0, runAt - Date.now())
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs))
  }

  const deadline = Date.now() + FAST_PATH_CLAIM_RETRY_WINDOW_MS
  for (;;) {
    const { data: claimed } = await supabaseAdmin().rpc('claim_ai_reply_row', {
      p_row_id: rowId,
      p_now: new Date().toISOString(),
    })
    if (claimed) {
      await runClaimedRow(rowId)
      return
    }

    const row = await fetchQueueRow(rowId)
    if (!row) return // handled elsewhere (claimed + deleted), or cascade-removed
    if (row.status === 'pending' && new Date(row.run_at).getTime() > Date.now()) {
      return // a newer message slid the debounce — it owns the burst
    }
    if (Date.now() >= deadline) return // leave it pending for the pinger
    await new Promise((resolve) => setTimeout(resolve, FAST_PATH_CLAIM_RETRY_MS))
  }
}

/**
 * Drain due pending rows (`run_at <= now`). Called by the cron pinger;
 * the claim is the serialization lock, so overlapping invocations or a
 * concurrent fast-path can't double-process a row. Returns the number
 * of rows attempted.
 */
export async function drainDueAiReplies(
  limit = DRAIN_BATCH_LIMIT
): Promise<number> {
  const db = supabaseAdmin()
  const now = new Date().toISOString()
  const { data: due, error } = await db
    .from('ai_reply_queue')
    .select(ROW_SELECT)
    .eq('status', 'pending')
    .lte('run_at', now)
    .order('run_at', { ascending: true })
    .limit(limit)

  if (error) {
    console.error('[ai reply queue] drain select failed:', error)
    return 0
  }
  if (!due || due.length === 0) return 0

  let processed = 0
  for (const row of due as AiReplyQueueRow[]) {
    const { data: claimed } = await db.rpc('claim_ai_reply_row', {
      p_row_id: row.id,
      p_now: new Date().toISOString(),
    })
    if (!claimed) continue
    await runClaimedRow(row.id)
    processed++
  }
  return processed
}

/**
 * Requeue rows stuck in 'processing' past the stall threshold — the
 * owner process died between claim and completion. A processing row
 * whose conversation already has a *newer* pending row is dropped
 * instead: the newer row owns the burst (and re-queuing both would
 * violate the one-pending-per-conversation unique index).
 */
export async function requeueStalledAiReplies(
  now = new Date()
): Promise<number> {
  const db = supabaseAdmin()
  const cutoff = new Date(now.getTime() - STALLED_CLAIM_MS).toISOString()

  const { data: stalled, error } = await db
    .from('ai_reply_queue')
    .select('id, conversation_id')
    .eq('status', 'processing')
    .lt('claimed_at', cutoff)
    .limit(50)

  if (error) {
    console.error('[ai reply queue] stalled select failed:', error)
    return 0
  }
  if (!stalled || stalled.length === 0) return 0

  let requeued = 0
  for (const row of stalled as { id: string; conversation_id: string }[]) {
    const { data: pending } = await db
      .from('ai_reply_queue')
      .select('id')
      .eq('conversation_id', row.conversation_id)
      .eq('status', 'pending')
      .limit(1)
    if (pending && pending.length > 0) {
      await db.from('ai_reply_queue').delete().eq('id', row.id)
      continue
    }
    const { error: updErr } = await db
      .from('ai_reply_queue')
      .update({ status: 'pending', claimed_at: null })
      .eq('id', row.id)
      .eq('status', 'processing')
    if (!updErr) requeued++
  }
  return requeued
}

async function runClaimedRow(rowId: string): Promise<void> {
  const row = await fetchQueueRow(rowId)
  if (!row) return
  await runQueuedReply(row)
}

async function fetchQueueRow(rowId: string): Promise<AiReplyQueueRow | null> {
  const { data, error } = await supabaseAdmin()
    .from('ai_reply_queue')
    .select(ROW_SELECT)
    .eq('id', rowId)
    .maybeSingle()
  if (error) {
    console.error('[ai reply queue] row fetch failed:', error)
    return null
  }
  return (data as AiReplyQueueRow | null) ?? null
}

/**
 * Run one claimed queue row through the reply pipeline. Owns its
 * try/catch and never throws. A finished burst (sent, handed off, or
 * gated) deletes the row. A transient provider error puts the row back
 * to `pending` with a future `run_at` so `/api/ai-reply/cron` retries
 * it — a dead process (no finally) still leaves a 'processing' row,
 * which the pinger's requeue-stalled pass recovers.
 */
export async function runQueuedReply(
  row: AiReplyQueueRow,
  opts: { force?: boolean } = {}
): Promise<void> {
  const force = opts.force === true
  const db = supabaseAdmin()
  const {
    account_id: accountId,
    conversation_id: conversationId,
    contact_id: contactId,
    config_owner_user_id: configOwnerUserId,
    inbound_message_id: inboundMessageId,
  } = row

  let retryError: string | null = null
  let failureHandoff: ((reason: string) => Promise<void>) | null = null

  try {
    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    // Re-gate: a human agent assigned (or the bot disabled) while the
    // row waited out the debounce wins over the LLM.
    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    // A staff !reabordar already decided this thread should be answered.
    if (!force && conv.assigned_agent_id) return // a human owns this thread
    if (!force && conv.ai_autoreply_disabled) return // handed off / turned off here
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    if (!force && conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      await handoffUnanswered({
        db,
        accountId,
        contactId,
        conversationId,
        configOwnerUserId,
        config,
        alert: 'O bot atingiu o limite de respostas e o paciente escreveu de novo sem receber resposta.',
        patientText: 'Já chamei nossa equipe para continuar seu atendimento por aqui.',
      })
      return
    }

    // Same stand-down as enqueue: message-level automations may have
    // been activated while the row waited.
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (!force && autoResponders && autoResponders.length > 0) return

    // Router (Fase 1): classify the contact. Returning patients get the
    // dedicated persona + their Feegow context; new patients keep the
    // default prompt. Staff never reach this point (intercepted at
    // enqueue), but the tag is re-checked as belt-and-braces.
    const route = await resolveRoute(db, accountId, contactId, configOwnerUserId)
    if (!route) return

    const rawMessages = await buildConversationContext(db, conversationId)
    if (rawMessages.length === 0) return

    // Command messages (`!teste_*`, `!finalizar_teste`…) are console
    // traffic, not patient speech — keep them out of the model's view so
    // a staff member testing the bot stays anonymous to the model.
    const messages = rawMessages.filter(
      (m) => !(m.role === 'user' && m.content.trim().startsWith('!'))
    )
    if (messages.length === 0) return

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`
      )
      return
    }

    // Ground the reply in the account's knowledge base (best-effort).
    const knowledge = await retrieveKnowledge(
      db,
      accountId,
      config,
      latestUserMessage(messages)
    )

    // Persona (Fase 2): returning patients get the dedicated prompt
    // (falls back to the default when not configured) plus their
    // Feegow context so the model greets them as an existing patient.
    // Test mode (staff) gets a synthetic visit date instead — the model
    // must not learn anything about the real staff member.
    let userPrompt = config.systemPrompt
    if (route.persona === 'returning') {
      userPrompt = config.systemPromptReturning?.trim()
        ? config.systemPromptReturning
        : config.systemPrompt
      let contextBlock: string | null = null
      if (route.patient?.name) {
        contextBlock = [
          'Contexto adicional do paciente (confirmado pelo cadastro):',
          `- Nome completo: ${route.patient.name}`,
          `- ID Feegow: ${route.patient.pacienteId}`,
          'Trate-o como paciente antigo da clínica.',
        ].join('\n')
      } else if (route.patient?.syntheticVisitDate) {
        contextBlock = [
          'Contexto adicional do paciente (teste de recepção):',
          `- Já realizou uma consulta na clínica em ${route.patient.syntheticVisitDate}.`,
          'Trate-o como paciente antigo da clínica.',
        ].join('\n')
      }
      if (contextBlock) {
        userPrompt = `${userPrompt ?? ''}\n\n${contextBlock}`.trim()
      }
    }

    const transcript = messages.map((m) => m.content).join('\n')
    const reservation = route.testMode
      ? emptyReservation()
      : normalizeReservation(
          await reserveIfChosen({
            db,
            accountId,
            contactId,
            latestUserText: messages[messages.length - 1]?.content ?? '',
            transcript,
          }),
        )
    if (reservation.escalate) {
      await pauseAndEscalate({
        db,
        accountId,
        contactId,
        conversationId,
        configOwnerUserId,
        config,
        contactName: route.contactName,
        summary: buildHandoffSummary({
          messages,
          replyCount: conv.ai_reply_count ?? 0,
        }),
        messages,
        alert: reservation.reason,
        patientText: reservation.patientText,
      })
      return
    }
    const systemPrompt = buildSystemPrompt({
      userPrompt: [withAgenda(userPrompt, await agendaContextBlock(transcript)), reservation.note]
        .filter(Boolean)
        .join('\n\n'),
      mode: 'auto_reply',
      knowledge,
    })

    failureHandoff = async (reason: string) => {
      await pauseAndEscalate({
        db,
        accountId,
        contactId,
        conversationId,
        configOwnerUserId,
        config,
        contactName: route.contactName,
        summary: buildHandoffSummary({
          messages,
          replyCount: conv.ai_reply_count ?? 0,
        }),
        messages,
        alert: `O bot falhou e o paciente ficou sem resposta: ${reason}`,
        patientText:
          'Tive uma instabilidade e não consegui responder agora. Já chamei nossa equipe para te responder por aqui.',
      })
    }

    const { text, handoff, alertDoctor, usage } = await generateReply({
      config,
      systemPrompt,
      messages,
    })

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    if (alertDoctor && !handoff && text && !route.testMode) {
      // Clinical ping only — the bot stays in the conversation and the
      // patient-facing text (below) offers other, non-clinical help.
      await notifyDoctor({
        db,
        accountId,
        configOwnerUserId,
        doctorPhone: config.doctorNotifyPhone,
        contactName: route.contactName,
        summary: buildHandoffSummary({
          messages,
          replyCount: conv.ai_reply_count ?? 0,
        }),
      })
    }

    if (handoff || !text) {
      // Test mode: no real handoff side effects — the staff contact
      // must stay usable, so no disable, no tags, no notifications.
      if (route.testMode) {
        try {
          await engineSendText({
            accountId,
            userId: configOwnerUserId,
            conversationId,
            contactId,
            text: '🧪 *Teste finalizado.* Em produção, eu transferiria esta conversa para um humano agora. Envie *!finalizar_teste* para encerrar o modo de teste.',
            aiGenerated: false,
          })
        } catch (err) {
          console.warn('[ai auto-reply] test handoff message failed:', err)
        }
        return
      }

      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human. We (a) pause the bot here
      // (sticky until re-enabled), (b) route the conversation to the
      // configured handoff agent — null leaves it in the shared queue —
      // and (c) leave a short internal note so whoever picks it up has
      // context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent.
      await pauseAndEscalate({
        db,
        accountId,
        contactId,
        conversationId,
        configOwnerUserId,
        config,
        contactName: route.contactName,
        summary: buildHandoffSummary({
          messages,
          replyCount: conv.ai_reply_count ?? 0,
        }),
        messages,
      })
      return
    }

    if (await hasNewerInbound(db, conversationId, inboundMessageId)) {
      return
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.) A forced
    // reapproach skips the cap — the staff asked for this one reply.
    if (!force) {
      const { data: claimed, error: claimErr } = await db.rpc(
        'claim_ai_reply_slot',
        {
          conversation_id: conversationId,
          max_replies: config.autoReplyMaxPerConversation,
        }
      )
      if (claimErr) {
        // A real error here (vs. losing the cap race) is almost always a
        // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
        // service role, or the migration not applied. Log it loudly: a
        // silent return makes "auto-reply never fires" undiagnosable.
        console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
        return
      }
      if (claimed !== true) {
        await handoffUnanswered({
          db,
          accountId,
          contactId,
          conversationId,
          configOwnerUserId,
          config,
          alert: 'O bot atingiu o limite de respostas e esta mensagem ficou sem resposta automática.',
          patientText: 'Já chamei nossa equipe para continuar seu atendimento por aqui.',
        })
        return
      }
    }

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
      aiGenerated: true,
    })
  } catch (err) {
    console.error('[ai auto-reply] generation failed:', err)
    if (failureHandoff) {
      try {
        await failureHandoff(errorText(err))
      } catch (handoffErr) {
        console.error('[ai auto-reply] failure handoff failed:', handoffErr)
        if (isRetryableAiFailure(err)) retryError = errorText(err)
      }
    } else if (isRetryableAiFailure(err)) {
      retryError = errorText(err)
    }
  } finally {
    const rescheduled = retryError
      ? await scheduleAiReplyRetry(db, row, retryError)
      : false
    if (!rescheduled) {
      // Sent, handed off, gated, permanent error, or retries exhausted.
      // A completed burst must never re-run.
      const { error } = await db.from('ai_reply_queue').delete().eq('id', row.id)
      if (error) {
        console.error('[ai reply queue] row cleanup failed:', error)
      }
    }
  }
}

/**
 * Transient provider failures (timeout, 429, 5xx, network) are worth
 * another try. A bad key or a bad base URL will fail the same way
 * every time — don't keep the row.
 */
export function isRetryableAiFailure(err: unknown): boolean {
  if (err instanceof AiError) return !PERMANENT_AI_ERROR_CODES.has(err.code)
  // Unknown throw (undocumented provider glitch). Retry a few times;
  // a programming error still stops at MAX_AI_REPLY_ATTEMPTS.
  return err instanceof Error
}

function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.slice(0, 500)
}

/**
 * Put a failed processing row back to pending, later. Returns false
 * when the caller should delete it (retries exhausted, a newer pending
 * row already owns the conversation, or the update failed).
 */
async function scheduleAiReplyRetry(
  db: ReturnType<typeof supabaseAdmin>,
  row: AiReplyQueueRow,
  message: string
): Promise<boolean> {
  const nextAttempt = (row.attempt_count ?? 0) + 1
  if (nextAttempt >= MAX_AI_REPLY_ATTEMPTS) {
    console.error(
      `[ai auto-reply] giving up after ${nextAttempt} attempts on ${row.conversation_id}:`,
      message
    )
    await notifyStaffInstability(db, row, 'gave_up')
    return false
  }

  // A message that arrived mid-failure already has its own pending row.
  // Re-pending this one would violate the one-pending-per-conversation
  // index, and the newer row has the full burst in context anyway.
  const { data: pending } = await db
    .from('ai_reply_queue')
    .select('id')
    .eq('conversation_id', row.conversation_id)
    .eq('status', 'pending')
    .limit(1)
  if (pending && pending.length > 0) {
    console.warn(
      '[ai auto-reply] dropping failed row; a newer pending row owns',
      row.conversation_id
    )
    return false
  }

  const delay =
    AI_REPLY_RETRY_BACKOFF_MS[
      Math.min(nextAttempt - 1, AI_REPLY_RETRY_BACKOFF_MS.length - 1)
    ]
  const { error } = await db
    .from('ai_reply_queue')
    .update({
      status: 'pending',
      claimed_at: null,
      attempt_count: nextAttempt,
      last_error: message,
      run_at: new Date(Date.now() + delay).toISOString(),
    })
    .eq('id', row.id)
    .eq('status', 'processing')
  if (error) {
    console.error('[ai reply queue] retry schedule failed:', error)
    return false
  }
  console.warn(
    `[ai auto-reply] Grok failed; retry ${nextAttempt}/${MAX_AI_REPLY_ATTEMPTS - 1} in ${Math.round(delay / 1000)}s for ${row.conversation_id}`
  )
  // One WhatsApp on the first failure. Later retries stay quiet so the
  // staff aren't pinged six times; the give-up path alerts again.
  if (nextAttempt === 1) {
    await notifyStaffInstability(db, row, 'retrying', delay)
  }
  return true
}

function formatRetryDelay(ms: number): string {
  if (ms % 3_600_000 === 0) {
    const hours = ms / 3_600_000
    return hours === 1 ? '1 hora' : `${hours} horas`
  }
  const minutes = Math.round(ms / 60_000)
  return minutes === 1 ? '1 minuto' : `${minutes} minutos`
}

/**
 * Tell the configured internal numbers that the bot could not answer.
 * Best-effort: a failed alert must not drop the retry or the cleanup.
 */
async function notifyStaffInstability(
  db: ReturnType<typeof supabaseAdmin>,
  row: AiReplyQueueRow,
  kind: 'retrying' | 'gave_up',
  delayMs = 0
): Promise<void> {
  try {
    const config = await loadAiConfig(db, row.account_id)
    const phones = config?.escalationNotifyPhones ?? []
    if (phones.length === 0) return

    const { data: contact } = await db
      .from('contacts')
      .select('name, phone')
      .eq('id', row.contact_id)
      .maybeSingle()
    const who =
      (contact?.name as string | null) ||
      (contact?.phone as string | null) ||
      'um paciente'

    const text =
      kind === 'gave_up'
        ? `⚠️ *Atendimento automático desistiu*\nNão consegui responder *${who}* depois de ${MAX_AI_REPLY_ATTEMPTS} tentativas. A mensagem ficou sem resposta automática. Assuma no inbox.`
        : `⚠️ *Instabilidade no atendimento automático*\nNão consegui responder *${who}* agora. Vou tentar de novo em ${formatRetryDelay(delayMs)}.\nSe for urgente, assuma a conversa no inbox.`

    for (const digits of phones) {
      try {
        const resolved = await resolveConversationByPhone(db, row.account_id, `+${digits}`)
        await addContactTags(db, row.account_id, row.config_owner_user_id, resolved.contactId, [
          STAFF_TAG,
        ]).catch(() => {})
        await sendMessageToConversation(db, row.account_id, {
          conversationId: resolved.conversationId,
          messageType: 'text',
          contentText: text,
        })
      } catch (err) {
        console.warn(`[ai auto-reply] instability alert failed for ${digits}:`, err)
      }
    }
  } catch (err) {
    console.warn('[ai auto-reply] instability alert failed:', err)
  }
}

async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
  if (error || !data || data.length === 0) return false
  return data[0].message_id !== inboundMessageId
}

/**
 * True when the conversation's latest bot message is the NPS question
 * sent by the reminders cron. A bare 0–10 answer to it is a survey
 * score — the bot stands down and the score lands in the inbox.
 */
async function lastBotMessageIsNps(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('content_text')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'bot')
    .order('created_at', { ascending: false })
    .limit(1)
  if (error || !data || data.length === 0) return false
  const text = (data[0] as { content_text?: string | null }).content_text ?? ''
  return text.includes('como você avalia sua experiência')
}

// ============================================================
// Router (Fase 1) — deterministic contact classification.
// ============================================================

interface PatientInfo {
  name: string | null
  pacienteId: number | null
  /** Synthetic last-visit date for test mode (ISO yyyy-mm-dd). */
  syntheticVisitDate?: string | null
}

interface RouteInfo {
  persona: 'returning' | 'new'
  patient: PatientInfo | null
  contactName: string | null
  /** True when the contact is staff running a bot test. */
  testMode: boolean
}

/**
 * Classify the contact for this generation:
 *   - `staff` tag without a test tag → null (the enqueue gate already
 *     intercepted them; belt-and-braces here)
 *   - `staff` + test tag → the requested test persona (returning tests
 *     get a synthetic patient with a stable pseudo-random visit date)
 *   - `paciente_antigo` tag or a `feegow_patients` match (by
 *     `contact_id`, then phone) → returning + patient context
 *   - otherwise → new patient
 * On first classification the route is persisted as a contact tag so
 * the next message skips the lookup.
 */
async function resolveRoute(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  contactId: string,
  auditUserId: string
): Promise<RouteInfo | null> {
  const { data: contact, error } = await db
    .from('contacts')
    .select('name, phone, contact_tags(tags(name))')
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle()
  if (error || !contact) return null

  const tagNames = new Set(
    ((contact.contact_tags as { tags?: { name?: string } | null }[] | null) ?? [])
      .map((j) => j.tags?.name)
      .filter((n): n is string => typeof n === 'string')
  )

  const contactName = (contact.name as string | null) ?? null

  if (tagNames.has(STAFF_TAG)) {
    const testMode = testModeFromTagNames(tagNames)
    if (testMode === 'returning') {
      return {
        persona: 'returning',
        patient: syntheticReturningPatient(contactId),
        contactName,
        testMode: true,
      }
    }
    if (testMode === 'new') {
      return { persona: 'new', patient: null, contactName, testMode: true }
    }
    return null
  }

  const phoneDigits = normalizePhone((contact.phone as string) ?? '')
  const patient = await findPatientByContact(db, accountId, contactId, phoneDigits)

  if (patient) {
    if (!tagNames.has(RETURNING_TAG)) {
      await addContactTags(db, accountId, auditUserId, contactId, [
        RETURNING_TAG,
      ]).catch((err) =>
        console.warn('[ai router] tag paciente_antigo failed:', err)
      )
    }
    return { persona: 'returning', patient, contactName, testMode: false }
  }

  if (!tagNames.has(NEW_PATIENT_TAG)) {
    await addContactTags(db, accountId, auditUserId, contactId, [
      NEW_PATIENT_TAG,
    ]).catch((err) =>
      console.warn('[ai router] tag paciente_novo failed:', err)
    )
  }
  return { persona: 'new', patient: null, contactName, testMode: false }
}

/**
 * A stable pseudo-random patient for `!teste_paciente_antigo`: the same
 * contact always gets the same simulated visit date (within the last
 * ~180 days), so the bot stays consistent across the test session
 * without knowing anything about the real staff member.
 */
function syntheticReturningPatient(contactId: string): PatientInfo {
  let seed = 0
  for (let i = 0; i < contactId.length; i++) {
    seed = (seed * 31 + contactId.charCodeAt(i)) >>> 0
  }
  const daysAgo = (seed % 180) + 1
  const date = new Date(Date.now() - daysAgo * 86_400_000)
  const dd = String(date.getDate()).padStart(2, '0')
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  return {
    name: null,
    pacienteId: null,
    syntheticVisitDate: `${dd}/${mm}/${date.getFullYear()}`,
  }
}

/**
 * Look the contact up in the Feegow patient cache: `contact_id` link
 * first (exact), then phone (with BR country-code variants).
 */
async function findPatientByContact(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  contactId: string,
  phoneDigits: string
): Promise<PatientInfo | null> {
  const { data: byContact, error: byContactErr } = await db
    .from('feegow_patients')
    .select('paciente_id, nome_completo')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .maybeSingle()
  if (byContactErr) {
    console.warn('[ai router] feegow contact lookup failed:', byContactErr)
  } else if (byContact) {
    return {
      name: (byContact.nome_completo as string | null) ?? null,
      pacienteId: byContact.paciente_id as number,
    }
  }

  if (!phoneDigits) return null
  const variants = brPhoneVariants(phoneDigits)
  const { data: byPhone } = await db
    .from('feegow_patients')
    .select('paciente_id, nome_completo')
    .eq('account_id', accountId)
    .in('phone', variants)
    .limit(1)
  if (!byPhone || byPhone.length === 0) return null
  return {
    name: (byPhone[0].nome_completo as string | null) ?? null,
    pacienteId: byPhone[0].paciente_id as number,
  }
}

/**
 * Ping the doctor about a clinical mention without pausing the bot.
 * Best-effort: a failed send must not drop the patient-facing reply.
 */
async function notifyDoctor(input: {
  db: ReturnType<typeof supabaseAdmin>
  accountId: string
  configOwnerUserId: string
  doctorPhone: string | null
  contactName: string | null
  summary: string
}): Promise<void> {
  const { db, accountId, configOwnerUserId, doctorPhone, contactName, summary } = input
  if (!doctorPhone) {
    console.warn('[ai auto-reply] clinical alert with no medico: number configured')
    return
  }
  const who = contactName ?? 'contato'
  const short = summary.replace(/\s+/g, ' ').slice(0, 160)
  try {
    const resolved = await resolveConversationByPhone(db, accountId, `+${doctorPhone}`)
    await addContactTags(db, accountId, configOwnerUserId, resolved.contactId, [
      STAFF_TAG,
    ]).catch(() => {})
    await sendMessageToConversation(db, accountId, {
      conversationId: resolved.conversationId,
      messageType: 'text',
      contentText:
        `⚠️ *Alerta clínico* — ${who}\n${short}\n\n` +
        'A recepção virtual avisou que não orienta esse caso e segue disponível para outros assuntos. Assuma o ponto clínico no inbox.',
    })
  } catch (err) {
    console.warn(`[ai auto-reply] doctor alert failed for ${doctorPhone}:`, err)
  }
}

// ============================================================
// Fase 5 — escalation to humans.
// ============================================================

interface EscalateInput {
  db: ReturnType<typeof supabaseAdmin>
  accountId: string
  contactId: string
  conversationId: string
  configOwnerUserId: string
  config: import('./types').AiConfig
  contactName: string | null
  summary: string
  messages: import('./types').ChatMessage[]
  alert?: string
  patientText?: string
}

async function pauseAndEscalate(input: EscalateInput): Promise<void> {
  await input.db
    .from('conversations')
    .update({
      ai_autoreply_disabled: true,
      ai_handoff_summary: input.summary,
    })
    .eq('id', input.conversationId)
  if (input.config.handoffAgentId) {
    await input.db
      .from('conversations')
      .update({ assigned_agent_id: input.config.handoffAgentId })
      .eq('id', input.conversationId)
      .is('assigned_agent_id', null)
  }
  await escalateToHumans(input)
}

async function handoffUnanswered(input: {
  db: ReturnType<typeof supabaseAdmin>
  accountId: string
  contactId: string
  conversationId: string
  configOwnerUserId: string
  config: import('./types').AiConfig
  alert: string
  patientText: string
}): Promise<void> {
  const raw = await buildConversationContext(input.db, input.conversationId)
  const messages = raw.filter(
    (m) => !(m.role === 'user' && m.content.trim().startsWith('!')),
  )
  const { data: contact } = await input.db
    .from('contacts')
    .select('name')
    .eq('id', input.contactId)
    .maybeSingle()
  await pauseAndEscalate({
    ...input,
    contactName: (contact?.name as string | null) ?? null,
    summary: buildHandoffSummary({
      messages,
      replyCount: input.config.autoReplyMaxPerConversation,
    }),
    messages,
  })
}

function emptyReservation(): ReserveOutcome {
  return { note: '', escalate: false, reason: '', patientText: '' }
}

function normalizeReservation(value: ReserveOutcome | string): ReserveOutcome {
  if (typeof value === 'string') return { ...emptyReservation(), note: value }
  return value
}

/**
 * After the bot pauses a thread: mark the contact, reassure the
 * patient (fixed, non-LLM message), and ping the configured internal
 * numbers so a human takes over. Everything is best-effort — the
 * handoff itself already happened.
 */
async function escalateToHumans(input: EscalateInput): Promise<void> {
  const {
    db,
    accountId,
    contactId,
    conversationId,
    configOwnerUserId,
    config,
    contactName,
  } = input

  // 1. Visibility: the `escalado_humano` tag is the ban marker that
  //    `!retirar_ban <numero>` removes.
  try {
    await addContactTags(db, accountId, configOwnerUserId, contactId, [
      ESCALATED_TAG,
    ])
  } catch (err) {
    console.warn('[ai auto-reply] escalation tag failed:', err)
  }

  // 2. Reassure the patient before the bot goes quiet. An error path
  //    passes its own text so the patient is never left in silence.
  const patientText = input.patientText?.trim() || config.handoffCourtesyMessage?.trim()
  if (patientText) {
    try {
      await engineSendText({
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        text: patientText,
        aiGenerated: false,
      })
    } catch (err) {
      console.warn('[ai auto-reply] handoff courtesy send failed:', err)
    }
  }

  // 3. Notify the internal numbers on their own WhatsApp. The resolved
  //    contact gets the `staff` tag so the bot never answers them, and
  //    their reply (even just "ok") is handled by the command console.
  if (config.escalationNotifyPhones.length === 0) return
  const briefing = buildAttendantBriefing({
    messages: input.messages,
    contactName,
    alert: input.alert,
  })
  for (const digits of config.escalationNotifyPhones) {
    try {
      const resolved = await resolveConversationByPhone(
        db,
        accountId,
        `+${digits}`
      )
      await addContactTags(db, accountId, configOwnerUserId, resolved.contactId, [
        STAFF_TAG,
      ]).catch(() => {})
      await sendMessageToConversation(db, accountId, {
        conversationId: resolved.conversationId,
        messageType: 'text',
        contentText: briefing,
      })
    } catch (err) {
      console.warn(
        `[ai auto-reply] escalation notify failed for ${digits}:`,
        err
      )
    }
  }
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId
    )
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err)
  }
}
