import { describe, it, expect, vi, beforeEach } from 'vitest'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  engineSendText: vi.fn(),
  searchAppointments: vi.fn(),
  findExistingContact: vi.fn(),
  addContactTags: vi.fn(),
  forceAiReply: vi.fn(),
  state: {
    /** Rows `isStaffContact` sees (`contact_tags` join shape). */
    staffTags: [] as { tags?: { name?: string } | null }[],
    /** `tags` row matched by name for unban. */
    escalatedTagRow: null as { id: string } | null,
    /** Count select results, consumed in order (inbound, ai replies). */
    messageCounts: [] as number[],
    /** Conversation rows with activity in the report window. */
    activeRows: [] as { id: string }[],
    newContactsCount: 0,
    escalations: [] as {
      id: string
      ai_handoff_summary?: string | null
      contact?: { name?: string | null; phone?: string | null } | null
    }[],
    patientNameRows: [] as { paciente_id: number; nome_completo: string | null }[],
    /** contact_tags deletes (unban / test mode). */
    tagDeletes: [] as { contactId: string; tagId: string }[],
    /** conversations updates (unban / test reset). */
    convUpdates: [] as { payload: Record<string, unknown>; eqs: [string, unknown][] }[],
    /** messages deletes (test transcript cleanup). */
    messageDeletes: [] as { eqs: [string, unknown][]; like: [string, string] | null }[],
    reapproachConv: null as { id: string; assigned_agent_id: string | null } | null,
    reapproachMessage: null as { message_id: string; content_text: string } | null,
  },
}))

vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({ from: (table: string) => makeChain(table) }),
}))

vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
}))

vi.mock('@/lib/feegow/service', () => ({
  searchAppointments: h.searchAppointments,
}))

vi.mock('@/lib/feegow/client', () => ({
  feegowClient: {
    listLocals: vi.fn().mockResolvedValue([
      { id: 1, local: 'CONSULTORIO 1 (BIOMED CLINICA)', unidade_id: 0 },
    ]),
  },
}))

vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: h.findExistingContact,
}))

vi.mock('./reply-queue', () => ({
  forceAiReply: h.forceAiReply,
}))

vi.mock('@/lib/api/v1/contacts', () => ({
  addContactTags: h.addContactTags,
}))

interface ChainSpec {
  select: unknown[]
  eqs: [string, unknown][]
  in: [string, unknown[]][]
  gte: [string, string] | null
  like: [string, string] | null
  order: [string, unknown] | null
  limit: number | null
  updatePayload: Record<string, unknown> | null
  isDelete: boolean
}

function makeChain(table: string) {
  const s: ChainSpec = {
    select: [],
    eqs: [],
    in: [],
    gte: null,
    like: null,
    order: null,
    limit: null,
    updatePayload: null,
    isDelete: false,
  }
  const chain: Record<string, unknown> = {}
  chain.select = (...args: unknown[]) => {
    s.select = args
    return chain
  }
  chain.eq = (col: string, val: unknown) => {
    s.eqs.push([col, val])
    return chain
  }
  chain.in = (col: string, vals: unknown[]) => {
    s.in.push([col, vals])
    return chain
  }
  chain.gte = (col: string, val: string) => {
    s.gte = [col, val]
    return chain
  }
  chain.like = (col: string, val: string) => {
    s.like = [col, val]
    return chain
  }
  chain.order = (col: string, opts: unknown) => {
    s.order = [col, opts]
    return chain
  }
  chain.limit = (n: number) => {
    s.limit = n
    return chain
  }
  chain.update = (payload: Record<string, unknown>) => {
    s.updatePayload = payload
    return chain
  }
  chain.delete = () => {
    s.isDelete = true
    return chain
  }
  chain.maybeSingle = () => Promise.resolve(resolveCall(table, s))
  chain.then = (
    resolve: (v: unknown) => void,
    reject?: (e: unknown) => void,
  ) => {
    try {
      resolve(resolveCall(table, s))
    } catch (err) {
      reject?.(err)
    }
  }
  return chain
}

function resolveCall(table: string, s: ChainSpec): unknown {
  if (table === 'contact_tags') {
    if (s.isDelete) {
      const contactId = s.eqs.find(([c]) => c === 'contact_id')?.[1]
      const tagId = s.eqs.find(([c]) => c === 'tag_id')?.[1]
      h.state.tagDeletes.push({ contactId: String(contactId), tagId: String(tagId) })
      return { data: null, error: null }
    }
    return { data: h.state.staffTags, error: null }
  }
  if (table === 'tags') {
    return { data: h.state.escalatedTagRow, error: null }
  }
  if (table === 'conversations') {
    if (s.updatePayload) {
      h.state.convUpdates.push({ payload: s.updatePayload, eqs: s.eqs })
      return { data: null, error: null }
    }
    if (s.eqs.some(([c]) => c === 'contact_id')) {
      return {
        data: h.state.reapproachConv ? [h.state.reapproachConv] : [],
        error: null,
      }
    }
    if (s.order) {
      return { data: h.state.escalations, error: null }
    }
    return { data: h.state.activeRows, error: null }
  }
  if (table === 'messages') {
    if (s.isDelete) {
      h.state.messageDeletes.push({
        eqs: s.eqs,
        like: s.like,
      })
      return { data: null, error: null }
    }
    if (String(s.select).includes('content_text')) {
      return {
        data: h.state.reapproachMessage ? [h.state.reapproachMessage] : [],
        error: null,
      }
    }
    const count = h.state.messageCounts.length > 0 ? h.state.messageCounts.shift()! : 0
    return { data: [], count, error: null }
  }
  if (table === 'contacts') {
    return { data: [], count: h.state.newContactsCount, error: null }
  }
  if (table === 'feegow_patients') {
    return { data: h.state.patientNameRows, error: null }
  }
  return { data: null, error: null }
}

import {
  isStaffContact,
  handleStaffCommand,
  parsePagoCommand,
  STAFF_TAG,
  type StaffCommandArgs,
} from './staff-commands'

const ARGS: StaffCommandArgs = {
  accountId: 'acct-1',
  contactId: 'contact-1',
  conversationId: 'conv-1',
  configOwnerUserId: 'user-1',
  text: '!comandos',
}

beforeEach(() => {
  h.state.staffTags = []
  h.state.escalatedTagRow = null
  h.state.messageCounts = []
  h.state.activeRows = []
  h.state.newContactsCount = 0
  h.state.escalations = []
  h.state.patientNameRows = []
  h.state.tagDeletes = []
  h.state.convUpdates = []
  h.state.messageDeletes = []
  h.state.reapproachConv = null
  h.state.reapproachMessage = null
  h.forceAiReply.mockReset()
  h.forceAiReply.mockResolvedValue(undefined)
  h.engineSendText.mockReset()
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.searchAppointments.mockReset()
  h.findExistingContact.mockReset()
  h.addContactTags.mockReset()
  h.addContactTags.mockResolvedValue(undefined)
})

function lastReply(): { text: string } | null {
  const calls = h.engineSendText.mock.calls
  if (calls.length === 0) return null
  const last = calls[calls.length - 1][0] as { text: string }
  return last
}

describe('parsePagoCommand', () => {
  it('accepts a name or a phone, with an optional payment method', () => {
    expect(parsePagoCommand('!pago Maria Silva')).toEqual({
      patient: 'Maria Silva',
      method: 'pix',
    })
    expect(parsePagoCommand('!pago 85999999999 cartao')).toEqual({
      patient: '85999999999',
      method: 'cartao',
    })
    expect(parsePagoCommand('!pago')).toBeNull()
  })
})

describe('isStaffContact', () => {
  it('is true when the contact carries the staff tag', async () => {
    h.state.staffTags = [{ tags: { name: STAFF_TAG } }]
    const db = { from: () => makeChain('contact_tags') }
    await expect(
      isStaffContact(db as never, 'acct-1', 'contact-1'),
    ).resolves.toBe(true)
  })

  it('is false otherwise', async () => {
    h.state.staffTags = [{ tags: { name: 'paciente_antigo' } }]
    const db = { from: () => makeChain('contact_tags') }
    await expect(
      isStaffContact(db as never, 'acct-1', 'contact-1'),
    ).resolves.toBe(false)
  })
})

describe('handleStaffCommand', () => {
  it('lists commands on !comandos', async () => {
    await handleStaffCommand({ ...ARGS, text: '!comandos' })
    expect(lastReply()?.text).toContain('*!relatorio_atendimento*')
    expect(lastReply()?.text).toContain('*!agenda_da_semana*')
    expect(lastReply()?.text).toContain('*!ban <numero>*')
    expect(lastReply()?.text).toContain('*!retirar_ban <numero>*')
  })

  it('replies with the command list on unknown text', async () => {
    await handleStaffCommand({ ...ARGS, text: 'bom dia' })
    expect(lastReply()?.text).toContain('Console do staff')
  })

  it('builds the 12h report from the counters', async () => {
    h.state.activeRows = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }, { id: 'c5' }, { id: 'c6' }, { id: 'c7' }]
    h.state.messageCounts = [12, 4]
    h.state.newContactsCount = 2
    h.state.escalations = [
      {
        id: 'conv-9',
        ai_handoff_summary: 'AI agent handed off',
        contact: { name: 'João', phone: '5511999999999' },
      },
    ]

    await handleStaffCommand({ ...ARGS, text: '!relatorio_atendimento' })

    const reply = lastReply()?.text ?? ''
    expect(reply).toContain('Conversas ativas: 7')
    expect(reply).toContain('Mensagens recebidas: 12')
    expect(reply).toContain('Respostas do IA: 4')
    expect(reply).toContain('Contatos novos: 2')
    expect(reply).toContain('Escalações: 1')
    expect(reply).toContain('João')
  })

  it('formats the week agenda with patient names', async () => {
    h.searchAppointments.mockResolvedValue([
      {
        agendamento_id: 1,
        data: '08-12-2026',
        horario: '09:00:00',
        paciente_id: 77,
        local_id: 1,
      },
      { agendamento_id: 2, data: '08-12-2026', horario: '10:30:00', paciente_id: 88 },
    ])
    h.state.patientNameRows = [
      { paciente_id: 77, nome_completo: 'Maria Silva' },
      { paciente_id: 88, nome_completo: null },
    ]

    await handleStaffCommand({ ...ARGS, text: '!agenda_da_semana' })

    const reply = lastReply()?.text ?? ''
    expect(reply).toContain('08-12-2026 às 09:00 — Maria Silva')
    expect(reply).toContain('CONSULTORIO 1')
    expect(reply).toContain('08-12-2026 às 10:30 — paciente 88')
    expect(h.searchAppointments).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      expect.objectContaining({ profissional_id: 5249 })
    )
  })

  it('answers gracefully when the agenda lookup fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.searchAppointments.mockRejectedValue(new Error('token expired'))

    await handleStaffCommand({ ...ARGS, text: '!agenda_da_semana' })

    expect(lastReply()?.text).toContain('❌ Agenda indisponível')
    err.mockRestore()
  })

  it('unbans a contact: removes the tag and re-enables the bot', async () => {
    h.findExistingContact.mockResolvedValue({
      id: 'contact-9',
      name: 'Maria',
      phone: '5511999999999',
    })
    h.state.escalatedTagRow = { id: 'tag-1' }

    await handleStaffCommand({ ...ARGS, text: '!retirar_ban 859997314567' })

    expect(h.state.tagDeletes).toEqual([{ contactId: 'contact-9', tagId: 'tag-1' }])
    expect(h.state.convUpdates).toEqual([
      {
        payload: { ai_autoreply_disabled: false },
        eqs: [
          ['contact_id', 'contact-9'],
          ['account_id', 'acct-1'],
        ],
      },
    ])
    expect(lastReply()?.text).toContain('reativado para *Maria*')
  })

  it('bans a contact: tags them and disables the bot', async () => {
    h.findExistingContact.mockResolvedValue({
      id: 'contact-9',
      name: 'Maria',
      phone: '5511999999999',
    })

    await handleStaffCommand({ ...ARGS, text: '!ban 859997314567' })

    expect(h.addContactTags).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'user-1',
      'contact-9',
      ['escalado_humano'],
    )
    expect(h.state.convUpdates).toEqual([
      {
        payload: { ai_autoreply_disabled: true },
        eqs: [
          ['contact_id', 'contact-9'],
          ['account_id', 'acct-1'],
        ],
      },
    ])
    expect(lastReply()?.text).toContain('saiu do atendimento do IA')
  })

  it('reabordar sends the latest customer text to Grok now', async () => {
    h.findExistingContact.mockResolvedValue({
      id: 'contact-9',
      name: 'João',
      phone: '558585104750',
    })
    h.state.reapproachConv = { id: 'conv-9', assigned_agent_id: null }
    h.state.reapproachMessage = {
      message_id: 'wamid.joao',
      content_text: 'Quando o Dr. Alessandrino atende?',
    }

    await handleStaffCommand({ ...ARGS, text: '!reabordar 558585104750' })

    expect(h.forceAiReply).toHaveBeenCalledWith({
      accountId: 'acct-1',
      conversationId: 'conv-9',
      contactId: 'contact-9',
      configOwnerUserId: 'user-1',
      inboundMessageId: 'wamid.joao',
      text: 'Quando o Dr. Alessandrino atende?',
    })
    expect(lastReply()?.text).toContain('Reenviei a conversa de *João*')
    expect(h.state.convUpdates).toEqual([
      expect.objectContaining({
        payload: { ai_autoreply_disabled: false },
      }),
    ])
  })

  it('does not reabordar a thread a human already owns', async () => {
    h.findExistingContact.mockResolvedValue({
      id: 'contact-9',
      name: 'João',
      phone: '558585104750',
    })
    h.state.reapproachConv = { id: 'conv-9', assigned_agent_id: 'agent-1' }

    await handleStaffCommand({ ...ARGS, text: '!reabordar 558585104750' })

    expect(h.forceAiReply).not.toHaveBeenCalled()
    expect(lastReply()?.text).toContain('atendente humano')
  })

  it('rejects !reabordar without a number', async () => {
    await handleStaffCommand({ ...ARGS, text: '!reabordar' })
    expect(lastReply()?.text).toContain('Informe um número válido')
  })

  it('rejects !ban without a number', async () => {
    await handleStaffCommand({ ...ARGS, text: '!ban' })
    expect(lastReply()?.text).toContain('Informe um número válido')
  })

  it('rejects !retirar_ban without a number', async () => {
    await handleStaffCommand({ ...ARGS, text: '!retirar_ban' })
    expect(lastReply()?.text).toContain('Informe um número válido')
  })

  it('reports when no contact matches the unban number', async () => {
    h.findExistingContact.mockResolvedValue(null)
    await handleStaffCommand({ ...ARGS, text: '!retirar_ban 85900000000' })
    expect(lastReply()?.text).toContain('Nenhum contato encontrado')
  })
})

describe('handleStaffCommand — test mode', () => {
  it('starts a new-patient test', async () => {
    await handleStaffCommand({ ...ARGS, text: '!teste_paciente_novo' })

    expect(h.addContactTags).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'user-1',
      'contact-1',
      ['teste_paciente_novo'],
    )
    expect(lastReply()?.text).toContain('Modo de teste ativado')
  })

  it('starts a returning-patient test (and clears the other test tag)', async () => {
    h.state.escalatedTagRow = { id: 'tag-other' }
    await handleStaffCommand({ ...ARGS, text: '!teste_paciente_antigo' })

    expect(h.addContactTags).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'user-1',
      'contact-1',
      ['teste_paciente_antigo'],
    )
    expect(lastReply()?.text).toContain('paciente antigo')
  })

  it('finalizes the test: removes tags, wipes the transcript, resets the counter', async () => {
    h.state.escalatedTagRow = { id: 'tag-1' }

    await handleStaffCommand({ ...ARGS, text: '!finalizar_teste' })

    // Both test tags removed.
    expect(h.state.tagDeletes).toHaveLength(2)
    // Bot replies + command messages deleted.
    const botDelete = h.state.messageDeletes.find(
      (d) => d.eqs.some(([c]) => c === 'ai_generated') && d.like === null,
    )
    const cmdDelete = h.state.messageDeletes.find((d) => d.like !== null)
    expect(botDelete).toBeDefined()
    expect(cmdDelete?.like).toEqual(['content_text', '!%'])
    // Reply counter reset so a future test starts clean.
    expect(h.state.convUpdates).toContainEqual({
      payload: { ai_reply_count: 0 },
      eqs: [['id', 'conv-1']],
    })
    expect(lastReply()?.text).toContain('Teste finalizado')
  })
})
