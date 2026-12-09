import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { AiError, type AiConfig } from './types'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  logAiUsage: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  isStaffContact: vi.fn(),
  handleStaffCommand: vi.fn(),
  addContactTags: vi.fn(),
  resolveConversationByPhone: vi.fn(),
  sendMessageToConversation: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    slotClaim: true as boolean,
    /** Results for claim_ai_reply_row, consumed in order. */
    queueClaimResults: [] as boolean[],
    /** Fallback when queueClaimResults is empty. */
    queueClaimDefault: true as boolean,
    /** The fake queue store, keyed by row id. */
    queueRows: {} as Record<string, Record<string, unknown>>,
    queueSeq: 0,
    upsertError: null as { message: string } | null,
    dueRows: [] as Record<string, unknown>[],
    stalledRows: [] as Record<string, unknown>[],
    pendingSiblings: [] as Record<string, unknown>[],
    convUpdates: [] as { payload: Record<string, unknown>; isNull: string[] }[],
    requeueUpdates: [] as { payload: Record<string, unknown>; eqs: [string, unknown][] }[],
    deletedQueueRows: [] as string[],
    rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
    latestInbound: [] as { message_id: string }[],
    /** Contact row resolveRoute reads (with `contact_tags` join). */
    routeContact: null as Record<string, unknown> | null,
    /** feegow_patients row matched by contact_id (maybeSingle). */
    feegowPatient: null as Record<string, unknown> | null,
    /** feegow_patients rows matched by phone (in/limit). */
    feegowPatientByPhone: [] as Record<string, unknown>[],
    /** contact_tags rows `loadContactTagNames` reads. */
    contactTagRows: [] as { tags?: { name?: string } | null }[],
    /** Latest bot message row (NPS guard). */
    latestBotMessage: null as { content_text?: string | null } | null,
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./agenda-context', () => ({
  agendaContextBlock: async () => '',
  withAgenda: (prompt: string | null) => prompt ?? '',
}))
vi.mock('./reserve-slot', () => ({
  reserveIfChosen: async () => '',
}))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('./usage', () => ({ logAiUsage: h.logAiUsage }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}))
vi.mock('@/lib/api/v1/contacts', () => ({
  addContactTags: h.addContactTags,
}))
vi.mock('@/lib/whatsapp/resolve-conversation', () => ({
  resolveConversationByPhone: h.resolveConversationByPhone,
}))
vi.mock('@/lib/whatsapp/send-message', () => ({
  sendMessageToConversation: h.sendMessageToConversation,
}))
vi.mock('./staff-commands', async (importOriginal) => {
  const mod = await importOriginal<typeof import('./staff-commands')>()
  return {
    ...mod,
    isStaffContact: h.isStaffContact,
    handleStaffCommand: h.handleStaffCommand,
  }
})

type QueueResult = { data: unknown; error: unknown } | null

interface QueueChain {
  then: (resolve: (v: QueueResult) => void, reject?: (e: unknown) => void) => void
  select: (cols?: string) => QueueChain
  eq: (col: string, val: unknown) => QueueChain
  lte: (col: string, val: string) => QueueChain
  lt: (col: string, val: string) => QueueChain
  order: (col: string, opts: { ascending: boolean }) => QueueChain
  limit: (n: number) => QueueChain
  update: (payload: Record<string, unknown>) => QueueChain
  delete: () => QueueChain
  maybeSingle: () => QueueChain
  single: () => QueueChain
  _select: string
  _payload: Record<string, unknown> | null
  _eqs: [string, unknown][]
  _lte: [string, string] | null
  _lt: [string, string] | null
  _order: [string, { ascending: boolean }] | null
  _limit: number | null
  _isDelete: boolean
}

function queueChain(): QueueChain {
  const chain: QueueChain = {
    _select: '*',
    _payload: null,
    _eqs: [],
    _lte: null,
    _lt: null,
    _order: null,
    _limit: null,
    _isDelete: false,
    select: (cols?: string) => {
      chain._select = cols ?? '*'
      return chain
    },
    eq: (col: string, val: unknown) => {
      chain._eqs.push([col, val])
      return chain
    },
    lte: (col: string, val: string) => {
      chain._lte = [col, val]
      return chain
    },
    lt: (col: string, val: string) => {
      chain._lt = [col, val]
      return chain
    },
    order: (col: string, opts: { ascending: boolean }) => {
      chain._order = [col, opts]
      return chain
    },
    limit: (n: number) => {
      chain._limit = n
      return chain
    },
    update: (payload: Record<string, unknown>) => {
      chain._payload = payload
      return chain
    },
    delete: () => {
      chain._isDelete = true
      return chain
    },
    maybeSingle: () => chain,
    single: () => chain,
    then: (
      resolve: (v: QueueResult) => void,
      reject?: (e: unknown) => void,
    ) => {
      try {
        resolve(resolveQueueCall(chain))
      } catch (err) {
        reject?.(err)
      }
    },
  }
  return chain
}

function resolveQueueCall(chain: QueueChain): QueueResult {
  if (chain._isDelete) {
    const id = findEq(chain, 'id')
    if (typeof id === 'string') {
      delete h.state.queueRows[id]
      h.state.deletedQueueRows.push(id)
    }
    return { data: null, error: null }
  }
  if (chain._payload) {
    h.state.requeueUpdates.push({
      payload: chain._payload,
      eqs: chain._eqs,
    })
    return { data: null, error: null }
  }
  if (chain._lte && chain._order && chain._limit !== null) {
    // drainDueAiReplies: due pending rows.
    return { data: h.state.dueRows, error: null }
  }
  if (chain._lt && chain._limit !== null && chain._select.includes('conversation_id')) {
    // requeueStalledAiReplies: stalled processing rows.
    return { data: h.state.stalledRows, error: null }
  }
  if (chain._eqs.some(([c, v]) => c === 'conversation_id' && typeof v === 'string') && chain._eqs.some(([c, v]) => c === 'status' && v === 'pending')) {
    // requeueStalledAiReplies: pending sibling rows.
    return { data: h.state.pendingSiblings, error: null }
  }
  const id = findEq(chain, 'id')
  if (typeof id === 'string') {
    return { data: h.state.queueRows[id] ?? null, error: null }
  }
  return { data: null, error: null }
}

function findEq(chain: QueueChain, col: string): unknown {
  const found = chain._eqs.find(([c]) => c === col)
  return found ? found[1] : undefined
}

vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        // .select().eq().eq().in().limit() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      if (table === 'messages') {
        // hasNewerInbound (selects message_id) vs lastBotMessageIsNps
        // (selects content_text) — distinguished by the column.
        let selected = 'message_id'
        const chain = {
          select: (cols?: string) => {
            selected = cols ?? 'message_id'
            return chain
          },
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({
              data: selected === 'content_text' && h.state.latestBotMessage
                ? [h.state.latestBotMessage]
                : h.state.latestInbound,
              error: null,
            }),
        }
        return chain
      }
      if (table === 'conversations') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () =>
            Promise.resolve({ data: h.state.conv, error: null }),
          update: (payload: Record<string, unknown>) => {
            const record = { payload, isNull: [] as string[] }
            h.state.convUpdates.push(record)
            const result = Promise.resolve({ error: null })
            const filter = Object.assign(result, {
              is: (column: string) => {
                record.isNull.push(column)
                return result
              },
            })
            return { eq: () => filter }
          },
        }
        return chain
      }
      if (table === 'contacts') {
        // resolveRoute: select('name, phone, contact_tags(tags(name))')
        // .eq('id').eq('account_id').maybeSingle()
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () =>
            Promise.resolve({ data: h.state.routeContact, error: null }),
        }
        return chain
      }
      if (table === 'contact_tags') {
        // loadContactTagNames: select('tags(name)').eq('contact_id')
        // — awaitable directly (the query has no terminal method).
        const chain: Record<string, unknown> = {}
        chain.select = () => chain
        chain.eq = () => chain
        chain.limit = () =>
          Promise.resolve({ data: h.state.contactTagRows, error: null })
        chain.then = (
          resolve: (v: unknown) => void,
          reject?: (e: unknown) => void,
        ) => {
          try {
            resolve({ data: h.state.contactTagRows, error: null })
          } catch (err) {
            reject?.(err)
          }
        }
        return chain
      }
      if (table === 'feegow_patients') {
        // findPatientByContact: eq('contact_id').maybeSingle() (by link),
        // or eq('account_id').in('phone').limit(1) (by phone).
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          maybeSingle: () =>
            Promise.resolve({ data: h.state.feegowPatient, error: null }),
          limit: () =>
            Promise.resolve({ data: h.state.feegowPatientByPhone, error: null }),
        }
        return chain
      }
      // ai_reply_queue — awaitable chain, resolution decided at await.
      return queueChain()
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      h.state.rpcCalls.push({ name, args })
      if (name === 'upsert_ai_reply_row') {
        if (h.state.upsertError) {
          return Promise.resolve({ data: null, error: h.state.upsertError })
        }
        const id = `queue-${h.state.queueSeq++}`
        h.state.queueRows[id] = {
          id,
          account_id: args.p_account_id,
          conversation_id: args.p_conversation_id,
          contact_id: args.p_contact_id,
          config_owner_user_id: args.p_config_owner_user_id,
          inbound_message_id: args.p_inbound_message_id,
          status: 'pending',
          run_at: args.p_run_at,
          claimed_at: null,
        }
        return Promise.resolve({ data: id, error: null })
      }
      if (name === 'claim_ai_reply_row') {
        const result =
          h.state.queueClaimResults.length > 0
            ? h.state.queueClaimResults.shift()!
            : h.state.queueClaimDefault
        if (result) {
          const id = args.p_row_id as string
          if (h.state.queueRows[id]) h.state.queueRows[id].status = 'processing'
        }
        return Promise.resolve({ data: result, error: null })
      }
      if (name === 'claim_ai_reply_slot') {
        return Promise.resolve({ data: h.state.slotClaim, error: null })
      }
      return Promise.resolve({ data: null, error: null })
    },
  }),
}))

import {
  enqueueAiReply,
  runQueuedReply,
  runInlineFastPath,
  drainDueAiReplies,
  requeueStalledAiReplies,
  FAST_PATH_CLAIM_RETRY_MS,
  type AiReplyQueueRow,
} from './reply-queue'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
  text: 'hi',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    systemPromptReturning: null,
    handoffCourtesyMessage: null,
    escalationNotifyPhones: [],
    doctorNotifyPhone: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

function queueRow(overrides: Partial<AiReplyQueueRow> = {}): AiReplyQueueRow {
  return {
    id: 'queue-row-1',
    account_id: 'acct-1',
    conversation_id: 'conv-1',
    contact_id: 'contact-1',
    config_owner_user_id: 'user-1',
    inbound_message_id: 'wamid.inbound-1',
    status: 'processing',
    run_at: new Date(Date.now() - 1000).toISOString(),
    claimed_at: new Date().toISOString(),
    ...overrides,
  }
}

const prevDebounceEnv = process.env.AI_REPLY_DEBOUNCE_MS

beforeEach(() => {
  process.env.AI_REPLY_DEBOUNCE_MS = '0'
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.slotClaim = true
  h.state.queueClaimResults = []
  h.state.queueClaimDefault = true
  h.state.queueRows = {}
  h.state.queueSeq = 0
  h.state.upsertError = null
  h.state.dueRows = []
  h.state.stalledRows = []
  h.state.pendingSiblings = []
  h.state.convUpdates = []
  h.state.requeueUpdates = []
  h.state.deletedQueueRows = []
  h.state.rpcCalls = []
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
  h.state.routeContact = { name: 'Ada', phone: '15551230000', contact_tags: [] }
  h.state.feegowPatient = null
  h.state.feegowPatientByPhone = []
  h.state.contactTagRows = []
  h.state.latestBotMessage = null
  h.isStaffContact.mockResolvedValue(false)
  h.handleStaffCommand.mockResolvedValue(undefined)
  h.addContactTags.mockResolvedValue(undefined)
  h.resolveConversationByPhone.mockResolvedValue({
    conversationId: 'staff-conv',
    contactId: 'staff-contact',
    contactCreated: false,
    conversationCreated: false,
  })
  h.sendMessageToConversation.mockResolvedValue({
    messageId: 'msg-staff',
    whatsappMessageId: 'wamid-staff',
  })
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.logAiUsage.mockResolvedValue(undefined)
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
})

afterEach(() => {
  if (prevDebounceEnv === undefined) delete process.env.AI_REPLY_DEBOUNCE_MS
  else process.env.AI_REPLY_DEBOUNCE_MS = prevDebounceEnv
  vi.useRealTimers()
})

describe('enqueueAiReply — eligibility gates', () => {
  it('upserts, claims, generates, and sends on the happy path', async () => {
    await enqueueAiReply(ARGS)

    const upsert = h.state.rpcCalls.find((c) => c.name === 'upsert_ai_reply_row')
    expect(upsert).toBeDefined()
    expect(upsert!.args).toMatchObject({
      p_account_id: 'acct-1',
      p_conversation_id: 'conv-1',
      p_contact_id: 'contact-1',
      p_inbound_message_id: 'wamid.inbound-1',
    })
    // Debounce disabled in tests → run_at is "now".
    expect(
      new Date(upsert!.args.p_run_at as string).getTime()
    ).toBeGreaterThanOrEqual(Date.now() - 1000)
    expect(h.state.rpcCalls.map((c) => c.name)).toContain('claim_ai_reply_row')
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    // The row ends on every exit path.
    expect(h.state.deletedQueueRows).toContain('queue-0')
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await enqueueAiReply(ARGS)
    expect(h.state.rpcCalls.some((c) => c.name === 'upsert_ai_reply_row')).toBe(false)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await enqueueAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await enqueueAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await enqueueAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await enqueueAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    await enqueueAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })
})

describe('enqueueAiReply — typing indicator (#527)', () => {
  it('shows "typing…" before the upsert so the debounce window is covered', async () => {
    await enqueueAiReply(ARGS)
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
    )
    expect(h.sendTypingIndicator).toHaveBeenCalledTimes(1)
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: 'wamid.inbound-1',
    })
    const typingOrder = h.sendTypingIndicator.mock.invocationCallOrder[0]
    const upsertOrder = h.state.rpcCalls.find(
      (c) => c.name === 'upsert_ai_reply_row',
    )
    // Ordering proxy: typing must precede the LLM call at least.
    const llmOrder = h.generateReply.mock.invocationCallOrder[0]
    expect(typingOrder).toBeLessThan(llmOrder)
    expect(upsertOrder).toBeDefined()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('still sends the reply when the indicator request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.sendTypingIndicator.mockRejectedValue(new Error('Meta API error: 400'))
    await enqueueAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    warn.mockRestore()
  })

  it('still sends the reply when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account'),
    )
    await enqueueAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('does not fire when a gate short-circuits before the queue', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await enqueueAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
  })
})

describe('runInlineFastPath — claim handling', () => {
  it('gives up when a newer message slid run_at forward (the newer claimant owns the burst)', async () => {
    h.state.queueClaimDefault = false
    h.state.queueRows['queue-0'] = {
      id: 'queue-0',
      status: 'pending',
      run_at: new Date(Date.now() + 60_000).toISOString(),
      inbound_message_id: 'wamid.inbound-2',
    }

    await runInlineFastPath('queue-0', Date.now() - 1000)

    expect(h.state.queueClaimResults).toHaveLength(0)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('retries while another row of the conversation is processing, then takes over', async () => {
    vi.useFakeTimers()
    h.state.queueClaimResults = [false, true]
    h.state.queueRows['queue-0'] = {
      ...queueRow(),
      id: 'queue-0',
      status: 'processing',
      run_at: new Date(Date.now() - 1000).toISOString(),
    }

    const run = runInlineFastPath('queue-0', Date.now() - 1000)
    // First claim fails (false); the row is processing → wait and retry.
    await vi.advanceTimersByTimeAsync(FAST_PATH_CLAIM_RETRY_MS)
    await run

    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('stops retrying once the window closes and leaves the row for the pinger', async () => {
    vi.useFakeTimers()
    h.state.queueClaimDefault = false
    h.state.queueRows['queue-0'] = {
      ...queueRow(),
      id: 'queue-0',
      status: 'processing',
      run_at: new Date(Date.now() - 1000).toISOString(),
    }

    const run = runInlineFastPath('queue-0', Date.now() - 1000)
    // 20 s window ÷ 5 s retries = 4 attempts, then give up.
    await vi.advanceTimersByTimeAsync(25_000)
    await run

    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('gives up when the row was deleted (handled elsewhere)', async () => {
    h.state.queueClaimDefault = false
    await runInlineFastPath('queue-missing', Date.now() - 1000)
    expect(h.generateReply).not.toHaveBeenCalled()
  })
})

describe('runQueuedReply — generation pipeline', () => {
  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await runQueuedReply(queueRow())
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.slotClaim = false
    await runQueuedReply(queueRow())
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.deletedQueueRows).toContain('queue-row-1')
  })

  it('leaves the reply to the newer run when another inbound arrived', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }]
    await runQueuedReply(queueRow())
    expect(h.state.rpcCalls.some((c) => c.name === 'claim_ai_reply_slot')).toBe(false)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('replies when the triggering inbound is still the latest', async () => {
    await runQueuedReply(queueRow())
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('re-gates: stands down when an agent was assigned during the debounce', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await runQueuedReply(queueRow())
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('re-gates: stands down when auto-reply was disabled during the debounce', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await runQueuedReply(queueRow())
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it('re-gates: stands down when an automation became active during the debounce', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await runQueuedReply(queueRow())
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await runQueuedReply(queueRow())
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the account rate limit is exhausted', async () => {
    for (let i = 0; i < RATE_LIMITS.aiAutoReplyAccount.limit; i++) {
      checkRateLimit(`ai-autoreply:acct-rl`, RATE_LIMITS.aiAutoReplyAccount)
    }
    await runQueuedReply(queueRow({ account_id: 'acct-rl' }))
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('reschedules the row when the provider fails, instead of dropping it', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.generateReply.mockRejectedValue(
      new AiError('timed out', { code: 'timeout', status: 504 }),
    )
    await runQueuedReply(queueRow())
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.deletedQueueRows).not.toContain('queue-row-1')
    expect(h.state.requeueUpdates).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          status: 'pending',
          claimed_at: null,
          attempt_count: 1,
          last_error: 'timed out',
        }),
        eqs: [
          ['id', 'queue-row-1'],
          ['status', 'processing'],
        ],
      }),
    ])
    err.mockRestore()
    warn.mockRestore()
  })

  it('warns staff on the first Grok failure and again when it gives up', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ escalationNotifyPhones: ['85997314567'] }),
    )
    h.generateReply.mockRejectedValue(
      new AiError('timed out', { code: 'timeout', status: 504 }),
    )

    await runQueuedReply(queueRow())
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1)
    expect(h.sendMessageToConversation.mock.calls[0][2].contentText).toContain(
      'Instabilidade no atendimento automático',
    )
    expect(h.sendMessageToConversation.mock.calls[0][2].contentText).toContain('1 minuto')

    h.sendMessageToConversation.mockClear()
    await runQueuedReply(queueRow({ attempt_count: 5 }))
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1)
    expect(h.sendMessageToConversation.mock.calls[0][2].contentText).toContain(
      'Atendimento automático desistiu',
    )
    err.mockRestore()
    warn.mockRestore()
  })

  it('does not retry a permanent provider error', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.generateReply.mockRejectedValue(
      new AiError('bad key', { code: 'invalid_key', status: 401 }),
    )
    await runQueuedReply(queueRow())
    expect(h.state.deletedQueueRows).toContain('queue-row-1')
    expect(h.state.requeueUpdates).toHaveLength(0)
    err.mockRestore()
  })

  it('gives up after the last retry', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.generateReply.mockRejectedValue(new Error('still down'))
    await runQueuedReply(queueRow({ attempt_count: 5 }))
    expect(h.state.deletedQueueRows).toContain('queue-row-1')
    expect(h.state.requeueUpdates).toHaveLength(0)
    err.mockRestore()
  })
})

describe('runQueuedReply — handoff', () => {
  it('disables auto-reply, writes a summary, and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await runQueuedReply(queueRow())
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls.some((c) => c.name === 'claim_ai_reply_slot')).toBe(false)
    const pause = h.state.convUpdates.find((u) => 'ai_autoreply_disabled' in u.payload)
    expect(pause?.payload).toMatchObject({ ai_autoreply_disabled: true })
    expect(pause?.payload.ai_handoff_summary).toContain('AI agent handed off')
    // No handoff target configured → conversation left unassigned.
    expect(pause?.payload).not.toHaveProperty('assigned_agent_id')
  })

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await runQueuedReply(queueRow())
    const assign = h.state.convUpdates.find((u) => 'assigned_agent_id' in u.payload)
    expect(assign?.payload).toEqual({ assigned_agent_id: 'agent-7' })
    expect(assign?.isNull).toEqual(['assigned_agent_id'])
  })
})

describe('enqueueAiReply — staff console (Fase 1)', () => {
  it('routes staff messages to the command console instead of the LLM', async () => {
    h.isStaffContact.mockResolvedValue(true)

    await enqueueAiReply(ARGS)

    expect(h.handleStaffCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        contactId: 'contact-1',
        conversationId: 'conv-1',
        text: 'hi',
      }),
    )
    expect(h.state.rpcCalls.some((c) => c.name === 'upsert_ai_reply_row')).toBe(false)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it('lets staff in test mode talk to the bot as a patient', async () => {
    h.isStaffContact.mockResolvedValue(true)
    h.state.contactTagRows = [
      { tags: { name: 'staff' } },
      { tags: { name: 'teste_paciente_novo' } },
    ]
    h.state.routeContact = {
      name: 'Staff',
      phone: '15551230000',
      contact_tags: [
        { tags: { name: 'staff' } },
        { tags: { name: 'teste_paciente_novo' } },
      ],
    }

    await enqueueAiReply(ARGS)

    expect(h.handleStaffCommand).not.toHaveBeenCalled()
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('still routes command-looking messages to the console during a test', async () => {
    h.isStaffContact.mockResolvedValue(true)
    h.state.contactTagRows = [{ tags: { name: 'teste_paciente_novo' } }]

    await enqueueAiReply({ ...ARGS, text: '!finalizar_teste' })

    expect(h.handleStaffCommand).toHaveBeenCalledTimes(1)
    expect(h.state.rpcCalls.some((c) => c.name === 'upsert_ai_reply_row')).toBe(false)
  })

  it('stands down for a score and suggestion after the NPS question', async () => {
    h.state.latestBotMessage = {
      content_text: 'De 1 a 5, como você avalia sua experiência com a gente?',
    }

    await enqueueAiReply({ ...ARGS, text: '5\nSugestão: menos espera' })

    expect(h.state.rpcCalls.some((c) => c.name === 'upsert_ai_reply_row')).toBe(false)
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it('answers a bare number normally when it is not an NPS reply', async () => {
    h.state.latestBotMessage = { content_text: 'Quantos dias de jejum?' }

    await enqueueAiReply({ ...ARGS, text: '9' })

    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })
})

describe('runQueuedReply — router persona (Fase 1/2)', () => {
  it('uses the returning-patient prompt with Feegow context for old patients', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ systemPromptReturning: 'Persona paciente antigo' }),
    )
    h.state.feegowPatient = { paciente_id: 123, nome_completo: 'Maria Silva' }

    await runQueuedReply(queueRow())

    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Persona paciente antigo')
    expect(systemPrompt).toContain('Maria Silva')
    expect(systemPrompt).toContain('123')
    // Route persisted for the next message.
    expect(h.addContactTags).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'user-1',
      'contact-1',
      ['paciente_antigo'],
    )
  })

  it('falls back to the default prompt when no returning prompt is configured', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ systemPrompt: 'Prompt padrão' }))
    h.state.feegowPatient = { paciente_id: 123, nome_completo: 'Maria Silva' }

    await runQueuedReply(queueRow())

    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Prompt padrão')
  })

  it('tags a first-time contact as paciente_novo', async () => {
    await runQueuedReply(queueRow())
    expect(h.addContactTags).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'user-1',
      'contact-1',
      ['paciente_novo'],
    )
  })
})

describe('runQueuedReply — test mode (staff as patient)', () => {
  function staffRouteWith(tags: string[]): Record<string, unknown> {
    return {
      name: 'Staff',
      phone: '15551230000',
      contact_tags: tags.map((t) => ({ tags: { name: t } })),
    }
  }

  it('gives a returning-test persona with a synthetic visit date', async () => {
    h.state.routeContact = staffRouteWith(['staff', 'teste_paciente_antigo'])

    await runQueuedReply(queueRow())

    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('teste de recepção')
    expect(systemPrompt).toContain('Já realizou uma consulta na clínica em')
  })

  it('keeps console commands out of the model context', async () => {
    h.state.routeContact = staffRouteWith(['staff', 'teste_paciente_novo'])
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: '!teste_paciente_novo' },
      { role: 'user', content: 'olá, quero marcar uma consulta' },
    ])

    await runQueuedReply(queueRow())

    const messages = h.generateReply.mock.calls[0][0].messages as {
      role: string
      content: string
    }[]
    expect(messages.map((m) => m.content)).toEqual(['olá, quero marcar uma consulta'])
  })

  it('does not pause or escalate on handoff during a test', async () => {
    h.state.routeContact = staffRouteWith(['staff', 'teste_paciente_novo'])
    h.generateReply.mockResolvedValue({ text: '', handoff: true })

    await runQueuedReply(queueRow())

    // Test-mode courtesy message instead of a real handoff.
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('🧪') }),
    )
    // No pause, no escalation tag, no notifications.
    const pause = h.state.convUpdates.find((u) => 'ai_autoreply_disabled' in u.payload)
    expect(pause).toBeUndefined()
    expect(
      h.addContactTags.mock.calls.flatMap((c) => c[3] as string[]),
    ).not.toContain('escalado_humano')
    expect(h.resolveConversationByPhone).not.toHaveBeenCalled()
  })
})

describe('runQueuedReply — clinical alert', () => {
  it('pings the doctor and still answers, without pausing the bot', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ doctorNotifyPhone: '85999522563' }))
    h.generateReply.mockResolvedValue({
      text: 'Não consigo orientar efeito colateral. Posso ajudar com horário?',
      handoff: false,
      alertDoctor: true,
    })

    await runQueuedReply(queueRow())

    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Não consigo orientar efeito colateral. Posso ajudar com horário?',
      }),
    )
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1)
    expect(h.resolveConversationByPhone).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      '+85999522563',
    )
    const note = h.sendMessageToConversation.mock.calls[0][2] as { contentText: string }
    expect(note.contentText).toContain('Alerta clínico')
    expect(
      h.state.convUpdates.find((u) => 'ai_autoreply_disabled' in u.payload),
    ).toBeUndefined()
  })
})

describe('runQueuedReply — escalation (Fase 5)', () => {
  it('marks the contact, reassures the patient, and notifies the staff numbers', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({
        handoffCourtesyMessage: 'Vou encaminhar você para nossa equipe.',
        escalationNotifyPhones: ['85997314567', '85999522563'],
      }),
    )
    h.generateReply.mockResolvedValue({ text: '', handoff: true })

    await runQueuedReply(queueRow())

    // Escalation tag on the contact (the ban marker for !retirar_ban).
    expect(h.addContactTags).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'user-1',
      'contact-1',
      ['escalado_humano'],
    )
    // Fixed courtesy message to the patient (no LLM).
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: 'Vou encaminhar você para nossa equipe.',
      }),
    )
    // Notification to each internal number, and they get the staff tag.
    expect(h.resolveConversationByPhone).toHaveBeenCalledTimes(2)
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(2)
    expect(h.addContactTags).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'user-1',
      'staff-contact',
      ['staff'],
    )
    const notification = h.sendMessageToConversation.mock.calls[0][2] as {
      contentText: string
    }
    expect(notification.contentText).toContain('Pagamento pendente')
  })

  it('does nothing extra when no courtesy message or notify phones are configured', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await runQueuedReply(queueRow())
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.resolveConversationByPhone).not.toHaveBeenCalled()
    expect(h.sendMessageToConversation).not.toHaveBeenCalled()
  })
})

describe('drainDueAiReplies — cron pinger', () => {
  it('drains due pending rows through the claim and the pipeline', async () => {
    h.state.dueRows = [
      { id: 'queue-0', status: 'pending', run_at: new Date().toISOString() },
    ]
    h.state.queueRows['queue-0'] = {
      ...queueRow(),
      id: 'queue-0',
      status: 'pending',
    }

    const processed = await drainDueAiReplies()

    expect(processed).toBe(1)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('skips rows whose claim lost the race', async () => {
    h.state.queueClaimDefault = false
    h.state.dueRows = [
      { id: 'queue-0', status: 'pending', run_at: new Date().toISOString() },
    ]
    expect(await drainDueAiReplies()).toBe(0)
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it('returns 0 when nothing is due', async () => {
    expect(await drainDueAiReplies()).toBe(0)
    expect(h.generateReply).not.toHaveBeenCalled()
  })
})

describe('requeueStalledAiReplies — stall recovery', () => {
  it('requeues a stalled processing row with no pending sibling', async () => {
    h.state.stalledRows = [{ id: 'queue-0', conversation_id: 'conv-1' }]

    const requeued = await requeueStalledAiReplies()

    expect(requeued).toBe(1)
    expect(h.state.requeueUpdates).toEqual([
      {
        payload: { status: 'pending', claimed_at: null },
        eqs: [
          ['id', 'queue-0'],
          ['status', 'processing'],
        ],
      },
    ])
  })

  it('drops a stalled row whose conversation already has a pending row', async () => {
    h.state.stalledRows = [{ id: 'queue-0', conversation_id: 'conv-1' }]
    h.state.pendingSiblings = [{ id: 'queue-1' }]

    const requeued = await requeueStalledAiReplies()

    expect(requeued).toBe(0)
    expect(h.state.deletedQueueRows).toContain('queue-0')
    expect(h.state.requeueUpdates).toHaveLength(0)
  })
})
