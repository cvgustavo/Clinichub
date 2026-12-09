// ============================================================
// Staff command console (WhatsApp → WACRM).
//
// Messages from contacts tagged `staff` never reach the LLM. They are
// parsed here as deterministic commands (no debounce, no AI) and
// answered immediately in the staff member's own conversation with the
// clinic number. See docs/planejamento-router-agentes.md.
//
// Commands:
//   !comandos                 — list this help
//   !relatorio_atendimento    — last-12h activity report
//   !agenda_da_semana         — Feegow appointments today → +7 days
//   !ban <numero>             — stop the bot from replying to a customer
//   !retirar_ban <numero>     — re-enable the bot for a customer
//   !reabordar <numero>       — send the latest customer text to Grok now
// ============================================================

import { supabaseAdmin } from './admin-client'
import { engineSendText } from '@/lib/flows/meta-send'
import { searchAppointments } from '@/lib/feegow/service'
import { markAppointmentPaid, paymentMethodFromText } from './reserve-slot'
import { feegowClient } from '@/lib/feegow/client'
import type { FeegowAppointment } from '@/lib/feegow/types'
import { findExistingContact } from '@/lib/contacts/dedupe'
import { addContactTags } from '@/lib/api/v1/contacts'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'

/**
 * Agenda que o console do staff mostra. Nesta fase é só o Dr. Gustavo
 * (Feegow: GUSTAVO CAVALCANTE- NUTROLOGO). Outros profissionais misturam
 * horários no mesmo minuto. Override: FEEGOW_AGENDA_PROFISSIONAL_ID.
 */
const AGENDA_PROFISSIONAL_ID = Number(
  process.env.FEEGOW_AGENDA_PROFISSIONAL_ID || 5249
)
/** Desmarcado / cancelado — não entra na grade que a recepção vê. */
const CANCELLED_STATUS_IDS = new Set([11, 16, 22])

export const STAFF_TAG = 'staff'
export const ESCALATED_TAG = 'escalado_humano'
export const RETURNING_TAG = 'paciente_antigo'
export const NEW_PATIENT_TAG = 'paciente_novo'
/** Test-mode tags: while present, the staff contact is answered by the
 *  bot as if they were a patient (see the `!teste_*` commands). */
export const TEST_NEW_TAG = 'teste_paciente_novo'
export const TEST_RETURNING_TAG = 'teste_paciente_antigo'

const REPORT_WINDOW_MS = 12 * 60 * 60 * 1000

export interface StaffCommandArgs {
  accountId: string
  contactId: string
  conversationId: string
  configOwnerUserId: string
  text: string
}

/**
 * Contact tag names as a Set (lowercased names come normalized from the
 * tag infra). Shared by the staff gate and the router.
 */
export async function loadContactTagNames(
  db: ReturnType<typeof supabaseAdmin>,
  contactId: string
): Promise<Set<string>> {
  const { data, error } = await db
    .from('contact_tags')
    .select('tags(name)')
    .eq('contact_id', contactId)
  if (error || !data) return new Set()
  return new Set(
    data
      .map((r) => (r as { tags?: { name?: string } | null }).tags?.name)
      .filter((n): n is string => typeof n === 'string')
  )
}

/**
 * True when the contact carries the `staff` tag. The router checks this
 * before enqueueing the AI auto-reply.
 */
export async function isStaffContact(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  contactId: string
): Promise<boolean> {
  // Tags are contact-scoped; `accountId` stays in the signature for
  // symmetry with the other router helpers.
  void accountId
  const names = await loadContactTagNames(db, contactId)
  return names.has(STAFF_TAG)
}

/**
 * Parse and execute a staff command. Always returns true (the message
 * was handled — the staff contact must never fall through to the AI
 * auto-reply); unknown text gets the command list as a reply. Never
 * throws.
 */
export async function handleStaffCommand(args: StaffCommandArgs): Promise<void> {
  const db = supabaseAdmin()
  const reply = async (body: string) => {
    await engineSendText({
      accountId: args.accountId,
      userId: args.configOwnerUserId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      text: body,
    })
  }

  const lower = args.text.trim().toLowerCase()

  try {
    if (lower === '!comandos') {
      await reply(commandList())
      return
    }
    if (lower === '!relatorio_atendimento') {
      await reply(await buildAttendanceReport(db, args.accountId))
      return
    }
    if (lower === '!agenda_da_semana') {
      await reply(await buildWeekAgenda(db, args.accountId))
      return
    }
    if (lower.startsWith('!pago')) {
      await reply(await confirmPayment(db, args.accountId, args.configOwnerUserId, lower))
      return
    }
    const unbanMatch = lower.match(/^!retirar_ban\s+(\d[\d\s().-]*)$/)
    if (lower.startsWith('!retirar_ban')) {
      if (!unbanMatch) {
        await reply('❌ Informe um número válido: *!retirar_ban 85999999999*')
        return
      }
      await reply(await unbanContact(db, args.accountId, unbanMatch[1]))
      return
    }
    const reapproachMatch = lower.match(/^!reabordar\s+(\d[\d\s().-]*)$/)
    if (lower.startsWith('!reabordar')) {
      if (!reapproachMatch) {
        await reply('❌ Informe um número válido: *!reabordar 85999999999*')
        return
      }
      await reply(
        await reapproachCustomer(
          db,
          args.accountId,
          args.configOwnerUserId,
          reapproachMatch[1]
        )
      )
      return
    }
    const banMatch = lower.match(/^!ban\s+(\d[\d\s().-]*)$/)
    if (lower.startsWith('!ban')) {
      if (!banMatch) {
        await reply('❌ Informe um número válido: *!ban 85999999999*')
        return
      }
      await reply(
        await banContact(db, args.accountId, args.configOwnerUserId, banMatch[1])
      )
      return
    }
    if (lower === '!teste_paciente_novo') {
      await startTest(db, args.accountId, args.contactId, args.configOwnerUserId, 'new')
      await reply(
        [
          '🧪 *Modo de teste ativado: paciente novo.*',
          'A partir de agora, suas mensagens serão respondidas pelo Grok como se você fosse um paciente novo da clínica.',
          'Para encerrar, envie *!finalizar_teste*.',
        ].join('\n')
      )
      return
    }
    if (lower === '!teste_paciente_antigo') {
      await startTest(db, args.accountId, args.contactId, args.configOwnerUserId, 'returning')
      await reply(
        [
          '🧪 *Modo de teste ativado: paciente antigo.*',
          'O Grok vai te atender como um paciente que já consultou na clínica (data simulada).',
          'Para encerrar, envie *!finalizar_teste*.',
        ].join('\n')
      )
      return
    }
    if (lower === '!finalizar_teste') {
      await endTest(db, args.accountId, args.contactId, args.conversationId)
      await reply(
        '🧹 *Teste finalizado.* O Grok esqueceu tudo o que foi discutido no teste e você voltou a ser staff (console de comandos).'
      )
      return
    }

    // Unknown staff message → show the help list.
    await reply(commandList())
  } catch (err) {
    console.error('[staff commands] failed:', err)
    try {
      await reply(
        '❌ Não consegui processar o comando. Tente novamente ou fale com o suporte técnico.'
      )
    } catch {
      // The reply failing too — nothing else we can do.
    }
  }
}

function commandList(): string {
  return [
    '🤖 *Console do staff — Biomed*',
    '',
    '*!comandos* — esta lista',
    '*!relatorio_atendimento* — resumo das últimas 12h',
    '*!agenda_da_semana* — consultas de hoje a +7 dias',
    '*!pago <paciente>* — nome ou telefone. Opcional no fim: pix, cartao, debito, dinheiro',
    '*!ban <numero>* — tira o cliente do atendimento do IA',
    '*!retirar_ban <numero>* — devolve o cliente ao atendimento do IA',
    '*!reabordar <numero>* — manda a última mensagem do cliente ao Grok agora',
    '*!teste_paciente_novo* — testar o Grok como paciente novo',
    '*!teste_paciente_antigo* — testar o Grok como paciente antigo',
    '*!finalizar_teste* — encerra o teste e apaga a conversa de teste',
  ].join('\n')
}

function toDdMmYyyy(d: Date): string {
  const dd = String(d.getDate()).padStart(2, '0')
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  return `${dd}-${mm}-${d.getFullYear()}`
}

/** Build the last-12h attendance report text. Shared by the staff
 *  command (`!relatorio_atendimento`) and the analyst cron. */
export async function buildAttendanceReport(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string
): Promise<string> {  const cutoff = new Date(Date.now() - REPORT_WINDOW_MS).toISOString()

  // Conversations with activity in the window — the account-scoped
  // anchor every message stat below is joined through. Fetched as rows
  // (not a head-count) because the message stats need the ids.
  const { data: activeRows, error: activeErr } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .gte('updated_at', cutoff)
    .limit(1000)
  if (activeErr || !activeRows) {
    return '❌ Não consegui montar o relatório (erro ao ler conversas).'
  }
  const activeCount = activeRows.length
  const activeIds = activeRows.map((r) => r.id as string)

  let inbound = 0
  let aiReplies = 0
  if (activeIds.length > 0) {
    const { count: inboundCount } = await db
      .from('messages')
      .select('id', { count: 'exact', head: true })
      .in('conversation_id', activeIds)
      .eq('sender_type', 'customer')
      .gte('created_at', cutoff)
    const { count: aiCount } = await db
      .from('messages')
      .select('id', { count: 'exact', head: true })
      .in('conversation_id', activeIds)
      .eq('ai_generated', true)
      .gte('created_at', cutoff)
    inbound = inboundCount ?? 0
    aiReplies = aiCount ?? 0
  }

  const { count: newContacts } = await db
    .from('contacts')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', accountId)
    .gte('created_at', cutoff)

  // Escalations in the window: bot paused on the thread.
  const { data: escalations, error: escErr } = await db
    .from('conversations')
    .select('id, ai_handoff_summary, contact:contacts(name, phone)')
    .eq('account_id', accountId)
    .eq('ai_autoreply_disabled', true)
    .gte('updated_at', cutoff)
    .order('updated_at', { ascending: false })
    .limit(10)
  if (escErr) {
    return '❌ Não consegui montar o relatório (erro ao ler escalações).'
  }

  const lines = [
    '📊 *Relatório de atendimento — últimas 12h*',
    '',
    `• Conversas ativas: ${activeCount}`,
    `• Mensagens recebidas: ${inbound}`,
    `• Respostas do IA: ${aiReplies}`,
    `• Contatos novos: ${newContacts ?? 0}`,
    `• Escalações: ${(escalations ?? []).length}`,
  ]

  const escs = escalations ?? []
  if (escs.length > 0) {
    lines.push('', '*Escalações recentes:*')
    for (const esc of escs) {
      const contact = (esc as { contact?: { name?: string | null; phone?: string | null } | null })
        .contact
      const name = contact?.name || contact?.phone || 'contato'
      const summary = (esc as { ai_handoff_summary?: string | null })
        .ai_handoff_summary
      const note = summary ? summary.replace(/\s+/g, ' ').slice(0, 120) : 'sem nota'
      lines.push(`— ${name}: ${note}`)
    }
  }

  return lines.join('\n')
}

async function loadAgendaPage(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  dataStart: string,
  dataEnd: string
): Promise<FeegowAppointment[]> {
  const all: FeegowAppointment[] = []
  for (let start = 0; start < 400; start += 50) {
    const page = await searchAppointments(db, accountId, {
      profissional_id: AGENDA_PROFISSIONAL_ID,
      data_start: dataStart,
      data_end: dataEnd,
      start,
      offset: 50,
    })
    all.push(...page)
    if (page.length < 50) break
  }
  return all.filter((a) => !CANCELLED_STATUS_IDS.has(a.status_id ?? -1))
}

async function roomNames(): Promise<Map<number, string>> {
  try {
    const locals = await feegowClient.listLocals()
    return new Map(locals.map((l) => [l.id, l.local]))
  } catch (err) {
    console.warn('[staff commands] room lookup failed:', err)
    return new Map()
  }
}

function agendaSortKey(a: FeegowAppointment): string {
  const [dd, mm, yyyy] = (a.data ?? '').split('-')
  return `${yyyy}-${mm}-${dd} ${a.horario ?? ''}`
}

async function buildWeekAgenda(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string
): Promise<string> {
  const today = new Date()
  const end = new Date(today)
  end.setDate(end.getDate() + 7)

  let appointments: FeegowAppointment[]
  try {
    appointments = await loadAgendaPage(
      db,
      accountId,
      toDdMmYyyy(today),
      toDdMmYyyy(end)
    )
  } catch (err) {
    console.error('[staff commands] agenda lookup failed:', err)
    return '❌ Agenda indisponível agora (falha ao consultar o Feegow). Tente mais tarde.'
  }

  if (appointments.length === 0) {
    return '🗓️ *Agenda da semana* — nenhuma consulta do Dr. Gustavo de hoje a +7 dias.'
  }

  // A busca do Feegow não traz o nome. O cache local cobre os pacientes
  // já sincronizados; o que faltar continua como "paciente <id>".
  const patientIds = [
    ...new Set(
      appointments
        .map((a) => a.paciente_id)
        .filter((id): id is number => typeof id === 'number')
    ),
  ]
  let names = new Map<number, string>()
  if (patientIds.length > 0) {
    const { data: rows } = await db
      .from('feegow_patients')
      .select('paciente_id, nome_completo')
      .eq('account_id', accountId)
      .in('paciente_id', patientIds)
    names = new Map(
      (rows ?? [])
        .filter((r) => r.nome_completo)
        .map((r) => [r.paciente_id as number, r.nome_completo as string])
    )
  }

  const rooms = await roomNames()
  const sorted = [...appointments].sort((a, b) =>
    agendaSortKey(a).localeCompare(agendaSortKey(b))
  )
  const lines = ['🗓️ *Agenda do Dr. Gustavo* (hoje → +7 dias)', '']
  for (const a of sorted) {
    const horario = (a.horario ?? '').slice(0, 5)
    const name = names.get(a.paciente_id) ?? `paciente ${a.paciente_id}`
    const room = a.local_id != null ? rooms.get(a.local_id) : undefined
    const encaixe = a.encaixe === true ? ' (encaixe)' : ''
    const where = room ? ` · ${room}` : ''
    lines.push(`• ${a.data} às ${horario} — ${name}${encaixe}${where}`)
  }
  return lines.join('\n')
}

const PAYMENT_METHODS = new Set(['pix', 'cartao', 'cartão', 'debito', 'débito', 'dinheiro'])

export function parsePagoCommand(
  command: string,
): { patient: string; method: string } | null {
  const rest = command.trim().replace(/^!pago\s+/i, '')
  if (!rest || rest === command.trim()) return null
  const parts = rest.split(/\s+/)
  const last = parts[parts.length - 1]?.toLowerCase()
  const method = last && PAYMENT_METHODS.has(last) ? last : 'pix'
  const patient = (method === 'pix' && last !== 'pix' ? parts : parts.slice(0, -1))
    .join(' ')
    .trim()
  if (patient.length < 2) return null
  return { patient, method }
}

async function findPatientForPayment(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  query: string,
): Promise<{
  contact?: { id: string; name: string | null; phone: string | null }
  pacienteId?: number
  label: string
  error?: string
}> {
  const digits = normalizePhone(query)
  const looksLikePhone = digits.length >= 8 && digits.length >= query.replace(/\s/g, '').length - 2
  if (looksLikePhone) {
    const { data: contacts } = await db
      .from('contacts')
      .select('id, name, phone')
      .eq('account_id', accountId)
      .in('phone', brMobileVariants(digits))
      .limit(5)
    const contact = contacts?.[0]
    if (!contact) return { label: query, error: '❌ Não achei um contato com esse telefone.' }
    return { contact, label: contact.name || contact.phone || query }
  }

  const like = `%${query.replace(/%/g, '')}%`
  const { data: contacts } = await db
    .from('contacts')
    .select('id, name, phone')
    .eq('account_id', accountId)
    .ilike('name', like)
    .limit(5)
  const { data: patients } = await db
    .from('feegow_patients')
    .select('paciente_id, nome_completo, contact_id')
    .eq('account_id', accountId)
    .ilike('nome_completo', like)
    .limit(5)

  const labels = [
    ...(contacts ?? []).map((c) => c.name || c.phone),
    ...(patients ?? []).map((p) => p.nome_completo),
  ].filter(Boolean)
  const unique = [...new Set(labels.map((l) => String(l)))]
  if (unique.length > 1) {
    return {
      label: query,
      error: `❌ Achei mais de um paciente: ${unique.slice(0, 4).join(', ')}. Use o nome completo ou o telefone.`,
    }
  }
  const contact = contacts?.[0]
  const patient = patients?.[0]
  if (!contact && !patient) return { label: query, error: '❌ Não achei esse paciente pelo nome.' }
  return {
    contact,
    pacienteId: patient?.paciente_id as number | undefined,
    label: contact?.name || patient?.nome_completo || query,
  }
}

async function confirmPayment(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  userId: string,
  command: string,
): Promise<string> {
  const parsed = parsePagoCommand(command)
  if (!parsed) return '❌ Use *!pago Maria Silva* ou *!pago 85999999999 pix*.'
  const found = await findPatientForPayment(db, accountId, parsed.patient)
  if (found.error) return found.error
  const contact = found.contact
  const { data: appointments } = await db
    .from('feegow_appointments')
    .select('id, agendamento_id, data, horario, status, contact_id, paciente_id')
    .eq('account_id', accountId)
    .or(
      [
        contact?.id ? `contact_id.eq.${contact.id}` : '',
        found.pacienteId ? `paciente_id.eq.${found.pacienteId}` : '',
      ]
        .filter(Boolean)
        .join(','),
    )
    .in('status', ['criado', 'reservado'])
    .order('created_at', { ascending: false })
    .limit(1)
  const appt = appointments?.[0]
  if (!appt?.agendamento_id) {
    return '❌ Não há horário reservado aguardando pagamento para esse paciente.'
  }
  try {
    const paid = await markAppointmentPaid({
      bookingId: appt.agendamento_id as number,
      amountCentavos: Number(process.env.FEEGOW_CONSULTA_VALOR_CENTAVOS || 35000),
      paymentMethod: paymentMethodFromText(parsed.method),
    })
    await db
      .from('feegow_appointments')
      .update({ status: 'pago' })
      .eq('id', appt.id)
    const notifyId = (contact?.id ?? appt.contact_id) as string | null
    if (notifyId) {
      const { data: conv } = await db
        .from('conversations')
        .select('id')
        .eq('account_id', accountId)
        .eq('contact_id', notifyId)
        .limit(1)
      if (conv?.[0]?.id) {
        await engineSendText({
          accountId,
          userId,
          conversationId: conv[0].id as string,
          contactId: notifyId,
          text: 'Pagamento confirmado. Sua consulta está marcada e a vaga foi confirmada no sistema.',
        })
      }
    }
    const when = `${appt.data} às ${String(appt.horario ?? '').slice(0, 5)}`
    return `✅ Pagamento lançado no Feegow para ${found.label}. Consulta ${when}. Recibo ${paid.paymentId ?? 'sem id'}.`
  } catch (err) {
    const message = err instanceof Error ? err.message : 'falha no Feegow'
    return `❌ Reserva encontrada, mas o Feegow não aceitou o pagamento: ${message}`
  }
}

function brMobileVariants(digits: string): string[] {
  const out = new Set<string>([digits])
  const national = digits.startsWith('55') ? digits.slice(2) : digits
  out.add(national)
  out.add(`55${national}`)
  if (national.length === 11 && national[2] === '9') {
    const without = `${national.slice(0, 2)}${national.slice(3)}`
    out.add(without)
    out.add(`55${without}`)
  }
  if (national.length === 10) {
    const withNine = `${national.slice(0, 2)}9${national.slice(2)}`
    out.add(withNine)
    out.add(`55${withNine}`)
  }
  return [...out]
}

async function reapproachCustomer(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  auditUserId: string,
  rawPhone: string
): Promise<string> {
  const digits = normalizePhone(rawPhone)
  if (!digits) {
    return '❌ Informe um número válido: *!reabordar 85999999999*'
  }

  const contact = await findExistingContact(db, accountId, digits)
  if (!contact) {
    return `❌ Nenhum contato encontrado para ${digits}.`
  }

  const { data: convs, error: convErr } = await db
    .from('conversations')
    .select('id, assigned_agent_id')
    .eq('contact_id', contact.id)
    .eq('account_id', accountId)
    .order('updated_at', { ascending: false })
    .limit(1)
  const conv = convs?.[0] as
    | { id: string; assigned_agent_id: string | null }
    | undefined
  if (convErr || !conv) {
    return `❌ *${contact.name ?? digits}* não tem conversa para reenviar.`
  }
  if (conv.assigned_agent_id) {
    return `❌ *${contact.name ?? digits}* está com um atendente humano. Tire a atribuição no inbox antes de reenviar ao Grok.`
  }

  const { data: msgs, error: msgErr } = await db
    .from('messages')
    .select('message_id, content_text')
    .eq('conversation_id', conv.id)
    .eq('sender_type', 'customer')
    .eq('content_type', 'text')
    .order('created_at', { ascending: false })
    .limit(1)
  const msg = msgs?.[0] as
    | { message_id: string | null; content_text: string | null }
    | undefined
  const text = msg?.content_text?.trim()
  if (msgErr || !msg?.message_id || !text) {
    return `❌ Não há mensagem de texto de *${contact.name ?? digits}* para reenviar.`
  }

  // Lift a ban so the next messages are answered too, not only this one.
  const unbanned = await unbanContact(db, accountId, digits)
  if (unbanned.startsWith('❌')) return unbanned

  const { forceAiReply } = await import('./reply-queue')
  try {
    await forceAiReply({
      accountId,
      conversationId: conv.id,
      contactId: contact.id,
      configOwnerUserId: auditUserId,
      inboundMessageId: msg.message_id,
      text,
    })
  } catch (err) {
    console.error('[staff commands] reapproach failed:', err)
    return '❌ Não consegui reenviar ao Grok. Tente de novo em instantes.'
  }

  const name = contact.name ?? digits
  return `🔁 Reenviei a conversa de *${name}* (${digits}) para o Grok. Se o provedor falhar, tento de novo sozinho.`
}

async function banContact(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  auditUserId: string,
  rawPhone: string
): Promise<string> {
  const digits = normalizePhone(rawPhone)
  if (!digits) {
    return '❌ Informe um número válido: *!ban 85999999999*'
  }

  const contact = await findExistingContact(db, accountId, digits)
  if (!contact) {
    return `❌ Nenhum contato encontrado para ${digits}.`
  }

  // Same marker the automatic handoff uses, so !retirar_ban undoes it.
  await addContactTags(db, accountId, auditUserId, contact.id, [ESCALATED_TAG])

  const { error: convErr } = await db
    .from('conversations')
    .update({ ai_autoreply_disabled: true })
    .eq('contact_id', contact.id)
    .eq('account_id', accountId)
  if (convErr) {
    console.error('[staff commands] ban conversation update failed:', convErr)
    return '❌ Não consegui tirar o cliente do atendimento (erro ao atualizar a conversa).'
  }

  const name = contact.name ?? digits
  return `🚫 *${name}* (${digits}) saiu do atendimento do IA. As próximas mensagens ficam só para a equipe. Para devolver, envie *!retirar_ban ${digits}*.`
}

async function unbanContact(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  rawPhone: string
): Promise<string> {
  const digits = normalizePhone(rawPhone)
  if (!digits) {
    return '❌ Informe um número válido: *!retirar_ban 85999999999*'
  }

  const contact = await findExistingContact(db, accountId, digits)
  if (!contact) {
    return `❌ Nenhum contato encontrado para ${digits}.`
  }

  // 1. Remove the escalation tag (the "ban" marker).
  const { data: tagRow } = await db
    .from('tags')
    .select('id')
    .eq('account_id', accountId)
    .eq('name', ESCALATED_TAG)
    .maybeSingle()
  if (tagRow) {
    await db
      .from('contact_tags')
      .delete()
      .eq('contact_id', contact.id)
      .eq('tag_id', (tagRow as { id: string }).id)
  }

  // 2. Re-enable the bot on every conversation of this contact.
  const { error: convErr } = await db
    .from('conversations')
    .update({ ai_autoreply_disabled: false })
    .eq('contact_id', contact.id)
    .eq('account_id', accountId)
  if (convErr) {
    console.error('[staff commands] unban conversation update failed:', convErr)
    return '❌ Não consegui reativar o atendimento (erro ao atualizar a conversa).'
  }

  const name = contact.name ?? digits
  return `✅ Atendimento do IA reativado para *${name}* (${digits}). A próxima mensagem dele volta a ser respondida.`
}

// ============================================================
// Test mode — staff can talk to the bot as if they were a patient.
// ============================================================

/**
 * Pure tag-name check used by the router at generation time: a staff
 * contact carrying one of the test tags is answered by the LLM as a
 * patient instead of being routed to the command console.
 */
export function testModeFromTagNames(
  tagNames: Set<string>
): 'new' | 'returning' | null {
  if (tagNames.has(TEST_RETURNING_TAG)) return 'returning'
  if (tagNames.has(TEST_NEW_TAG)) return 'new'
  return null
}

/** True when `text` looks like the staff typing a console command. */
export function looksLikeCommand(text: string): boolean {
  return text.trim().startsWith('!')
}

async function startTest(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  contactId: string,
  auditUserId: string,
  mode: 'new' | 'returning'
): Promise<void> {
  // Test tags are mutually exclusive — entering one mode clears the other.
  const other = mode === 'new' ? TEST_RETURNING_TAG : TEST_NEW_TAG
  const add = mode === 'new' ? TEST_NEW_TAG : TEST_RETURNING_TAG
  await removeTagByName(db, accountId, contactId, other)
  await addContactTags(db, accountId, auditUserId, contactId, [add])
}

async function endTest(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  contactId: string,
  conversationId: string
): Promise<void> {
  // Leave test mode and wipe the test transcript so the next real
  // interaction (and any future test) starts clean.
  await removeTagByName(db, accountId, contactId, TEST_NEW_TAG)
  await removeTagByName(db, accountId, contactId, TEST_RETURNING_TAG)

  // Bot replies generated during the test + the command messages.
  const { error: delBot } = await db
    .from('messages')
    .delete()
    .eq('conversation_id', conversationId)
    .eq('ai_generated', true)
  if (delBot) console.warn('[staff commands] test transcript cleanup (bot):', delBot)
  const { error: delCmds } = await db
    .from('messages')
    .delete()
    .eq('conversation_id', conversationId)
    .like('content_text', '!%')
  if (delCmds) console.warn('[staff commands] test transcript cleanup (cmds):', delCmds)

  // Reply slots consumed by the test — reset so a future test (or a real
  // patient reply, never the case for staff) starts from zero.
  const { error: resetErr } = await db
    .from('conversations')
    .update({ ai_reply_count: 0 })
    .eq('id', conversationId)
  if (resetErr) console.warn('[staff commands] test counter reset failed:', resetErr)
}

async function removeTagByName(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  contactId: string,
  tagName: string
): Promise<void> {
  const { data: tagRow } = await db
    .from('tags')
    .select('id')
    .eq('account_id', accountId)
    .eq('name', tagName)
    .maybeSingle()
  if (!tagRow) return
  await db
    .from('contact_tags')
    .delete()
    .eq('contact_id', contactId)
    .eq('tag_id', (tagRow as { id: string }).id)
}
