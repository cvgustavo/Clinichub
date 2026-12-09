import type { SupabaseClient } from '@supabase/supabase-js'
import { loadBookingCatalog, type AgendaOption } from './agenda-context'
import { createAppointment, ensurePatient, lookupPatient } from '@/lib/feegow/service'
import { feegowClient } from '@/lib/feegow/client'
import { brPhoneVariants } from '@/lib/feegow/phone'
import { saysReturningPatient } from '@/lib/feegow/patient-match'


export const RESERVE_PROFISSIONAL_ID = Number(process.env.FEEGOW_AGENDA_PROFISSIONAL_ID || 5249)
export const RESERVE_ESPECIALIDADE_ID = Number(process.env.FEEGOW_AGENDA_ESPECIALIDADE_ID || 229)
export const RESERVE_PRESENCIAL_ID = Number(process.env.FEEGOW_CONSULTA_PRESENCIAL_ID || 44)
export const RESERVE_ONLINE_ID = Number(process.env.FEEGOW_CONSULTA_ONLINE_ID || 3)
export const RESERVE_VALOR_CENTAVOS = Number(process.env.FEEGOW_CONSULTA_VALOR_CENTAVOS || 35000)

export interface BookableSlot extends AgendaOption {
  kind: 'presencial' | 'online'
  procedimentoId: number
}

export interface SlotPools {
  presencial: AgendaOption[]
  online: AgendaOption[]
}

export interface ReserveOutcome {
  note: string
  escalate: boolean
  reason: string
  patientText: string
}

const EMPTY_OUTCOME: ReserveOutcome = {
  note: '',
  escalate: false,
  reason: '',
  patientText: '',
}

const INSURANCE =
  /sulam[eé]rica|amil|cassi|unimed|bradesco|hapvida|liv\s*sa[uú]de|conv[eê]nio/i

export function stripGreetings(text: string): string {
  return text
    .toLowerCase()
    .replace(/\bboa\s+tarde\b/g, ' ')
    .replace(/\bboa\s+noite\b/g, ' ')
    .replace(/\bbom\s+dia\b/g, ' ')
}

export function mentionedTimes(text: string): Array<{ hour: number; minute: number | null }> {
  const found: Array<{ hour: number; minute: number | null }> = []
  const re = /\b(\d{1,2})(?:\s*:\s*(\d{2})|\s*(?:h|ah))\b/gi
  for (const match of text.matchAll(re)) {
    const hour = Number(match[1])
    const minute = match[2] == null ? null : Number(match[2])
    if (hour >= 0 && hour <= 23 && (minute == null || minute <= 59)) {
      found.push({ hour, minute })
    }
  }
  return found
}

export function extractCpf(text: string): string | null {
  const match = text.match(/\b(\d{3})\.?(\d{3})\.?(\d{3})-?(\d{2})\b/)
  return match ? match.slice(1).join('') : null
}

export function matchSlotChoice(
  text: string,
  presencial: { morning?: AgendaOption; afternoon?: AgendaOption },
  online: { morning?: AgendaOption; afternoon?: AgendaOption },
  slots?: SlotPools,
): BookableSlot | null {
  const stripped = stripGreetings(text)
  const wantsOnline = /online|virtual|video/.test(stripped) && !/presencial|pessoal/.test(stripped)
  const pair = wantsOnline ? online : presencial
  const pool = (wantsOnline ? slots?.online : slots?.presencial) ??
    [pair.morning, pair.afternoon].filter((opt): opt is AgendaOption => Boolean(opt))
  const kind = wantsOnline ? 'online' : 'presencial'
  const procedimentoId = wantsOnline ? RESERVE_ONLINE_ID : RESERVE_PRESENCIAL_ID
  const tagged = (opt?: AgendaOption): BookableSlot | null =>
    opt ? { ...opt, kind, procedimentoId } : null

  const times = mentionedTimes(stripped)
  if (times.length === 1) {
    const asked = times[0]
    const exact = pool.find((opt) => sameClock(opt.horario, asked.hour, asked.minute))
    if (exact) return tagged(exact)
    if (asked.minute == null) {
      const onTheHour = pool.find(
        (opt) => sameClock(opt.horario, asked.hour, 0),
      )
      if (onTheHour) return tagged(onTheHour)
    }
    return null
  }
  if (times.length > 1) return null

  const saysMorning = /manh[aã]/.test(stripped)
  const saysAfternoon = /\btarde\b/.test(stripped)
  if (saysMorning && !saysAfternoon) return tagged(pair.morning)
  if (saysAfternoon && !saysMorning) return tagged(pair.afternoon)
  if (/\bprimeiro\b/.test(stripped) && pair.morning) return tagged(pair.morning)
  return null
}

function sameClock(horario: string, hour: number, minute: number | null): boolean {
  const [hh, mm] = horario.split(':')
  if (Number(hh) !== hour) return false
  if (minute == null) return true
  return Number(mm) === minute
}

export function describeRequestedTimes(text: string, slots: AgendaOption[]): string {
  const times = mentionedTimes(stripGreetings(text))
  if (times.length === 0 || slots.length === 0) return ''
  const lines = times.map((asked) => {
    const exact = slots.find((opt) => sameClock(opt.horario, asked.hour, asked.minute ?? 0))
    if (exact) return `${exact.horario} está livre em ${exact.data}.`
    const near = nearestSlot(slots, asked.hour, asked.minute ?? 0)
    const label = asked.minute == null ? `${asked.hour}h` : `${asked.hour}:${String(asked.minute).padStart(2, '0')}`
    return near
      ? `${label} não está livre. O mais perto é ${near.horario} em ${near.data}.`
      : `${label} não está livre nos próximos horários.`
  })
  return `A pessoa pediu um horário específico. ${lines.join(' ')} Ofereça só horário que exista. Não diga que reservou.`
}

function nearestSlot(slots: AgendaOption[], hour: number, minute: number): AgendaOption | null {
  let best: AgendaOption | null = null
  let bestDelta = 41
  for (const opt of slots) {
    const [hh, mm] = opt.horario.split(':').map(Number)
    const delta = Math.abs(hh * 60 + mm - (hour * 60 + minute))
    if (delta < bestDelta) {
      best = opt
      bestDelta = delta
    }
  }
  return best
}

function isoToFeegowDate(iso: string): string {
  const [year, month, day] = iso.split('-')
  return `${day}-${month}-${year}`
}

export function extractPatientName(transcript: string, contactName: string | null): string | null {
  const said = transcript.match(/meu nome (?:é|e)\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ' ]{2,80})/i)
  if (said) return said[1].trim()
  const name = contactName?.trim() ?? ''
  if (name.length < 3) return null
  if (name.replace(/\D/g, '').length >= 10) return null
  return name
}

export async function reserveChosenSlot(input: {
  db: SupabaseClient
  accountId: string
  contactId: string
  phone: string
  name: string
  choice: BookableSlot
  cpf?: string
  pacienteId?: number
}): Promise<{ agendamentoId: number; pacienteId: number }> {
  const { data: existing } = await input.db
    .from('feegow_appointments')
    .select('agendamento_id, status')
    .eq('account_id', input.accountId)
    .eq('contact_id', input.contactId)
    .eq('data', input.choice.data)
    .eq('horario', `${input.choice.horario}:00`)
    .in('status', ['criado', 'reservado', 'pago'])
    .limit(1)
  if (existing?.[0]?.agendamento_id) {
    return {
      agendamentoId: existing[0].agendamento_id as number,
      pacienteId: 0,
    }
  }

  const patient = input.pacienteId
    ? { paciente_id: input.pacienteId }
    : await ensurePatient(input.db, input.accountId, {
        nome: input.name,
        phone: input.phone,
        cpf: input.cpf,
        contactId: input.contactId,
      })
  const created = await createAppointment(input.db, input.accountId, {
    paciente_id: patient.paciente_id,
    profissional_id: RESERVE_PROFISSIONAL_ID,
    especialidade_id: RESERVE_ESPECIALIDADE_ID,
    procedimento_id: input.choice.procedimentoId,
    data: isoToFeegowDate(input.choice.data),
    horario: `${input.choice.horario}:00`,
    valor: RESERVE_VALOR_CENTAVOS,
    plano: 0,
    local_id: input.choice.localId,
    celular: input.phone,
    contactId: input.contactId,
    notas: 'Reservado pelo WhatsApp. Aguardando pagamento.',
  })
  await input.db
    .from('feegow_appointments')
    .update({ status: 'reservado' })
    .eq('account_id', input.accountId)
    .eq('agendamento_id', created.agendamento_id)
  return { agendamentoId: created.agendamento_id, pacienteId: patient.paciente_id }
}

export function paymentMethodFromText(text: string): number {
  const lower = text.toLowerCase()
  if (/cart[aã]o|credito|crédito/.test(lower)) return 8
  if (/d[eé]bito/.test(lower)) return 9
  if (/dinheiro/.test(lower)) return 1
  return 15
}

function escalate(reason: string, patientText: string): ReserveOutcome {
  return { note: '', escalate: true, reason, patientText }
}

function todayInFortaleza(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Fortaleza' }).format(new Date())
}

function feegowDateToIso(value: string): string | null {
  const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(value)
  if (match) return `${match[3]}-${match[2]}-${match[1]}`
  return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null
}

export async function reserveIfChosen(input: {
  db: SupabaseClient
  accountId: string
  contactId: string
  latestUserText: string
  transcript: string
}): Promise<ReserveOutcome> {
  if (!input.latestUserText.trim() || input.latestUserText.trim().startsWith('!')) {
    return EMPTY_OUTCOME
  }
  const { data: contact } = await input.db
    .from('contacts')
    .select('name, phone')
    .eq('id', input.contactId)
    .maybeSingle()
  const phone = (contact?.phone as string | null) ?? ''
  if (!phone) return EMPTY_OUTCOME
  let catalog
  try {
    catalog = await loadBookingCatalog()
  } catch (err) {
    console.error('[reserve] agenda unavailable:', err)
    const asked = mentionedTimes(stripGreetings(input.latestUserText)).length > 0
    if (!asked) return EMPTY_OUTCOME
    return escalate(
      'A pessoa escolheu um horário, mas a agenda do Feegow não respondeu.',
      'Não consegui consultar a agenda agora. Já chamei nossa equipe para confirmar o horário com você.',
    )
  }
  const slots = {
    presencial: catalog.presencialSlots,
    online: catalog.onlineSlots,
  }
  const choice = matchSlotChoice(
    input.latestUserText,
    catalog.presencial,
    catalog.online,
    slots,
  )
  if (!choice) {
    const hint = describeRequestedTimes(input.latestUserText, [
      ...catalog.presencialSlots,
      ...catalog.onlineSlots,
    ])
    return hint ? { ...EMPTY_OUTCOME, note: hint } : EMPTY_OUTCOME
  }
  const cpf = extractCpf(input.transcript) ?? undefined
  const name = extractPatientName(input.transcript, (contact?.name as string | null) ?? null)
  const lookedUp = await lookupPatient(input.db, input.accountId, {
    nome: name ?? undefined,
    phone,
    cpf,
    contactId: input.contactId,
  })
  if (lookedUp.status === 'ambiguous') {
    return escalate(
      `Mais de uma ficha parecida: ${lookedUp.names.join(', ')}. Não criei cadastro novo.`,
      'Encontrei mais de um cadastro parecido. Já chamei a equipe para confirmar qual é o seu.',
    )
  }
  if (lookedUp.status === 'missing' && saysReturningPatient(input.transcript)) {
    return escalate(
      'A pessoa indicou que já é paciente, mas a API não achou ficha pelo telefone nem por nome parecido. Não criei cadastro novo. O telefone do WhatsApp pode estar errado.',
      'Não encontrei seu cadastro com esse telefone. Já chamei a equipe para localizar sua ficha e te responder por aqui.',
    )
  }
  const phoneNote =
    lookedUp.status === 'found' && lookedUp.phoneDiffers
      ? ` Ficha ${lookedUp.pacienteId} encontrada pelo nome; o telefone do WhatsApp difere do cadastro.`
      : ''
  const existingVisit = await findFutureVisit({
    db: input.db,
    accountId: input.accountId,
    phone,
    cpf,
    pacienteId: lookedUp.status === 'found' ? lookedUp.pacienteId : undefined,
  })
  const already =
    existingVisit && existingVisit.data !== choice.data
      ? ` Já tem consulta em ${existingVisit.data} às ${existingVisit.horario}.`
      : ''
  if (INSURANCE.test(input.transcript)) {
    return escalate(
      `Paciente pediu convênio. Horário desejado: ${choice.kind} ${choice.data} às ${choice.horario}.${already}${phoneNote} Não reservei como particular. Confirme a vaga no Feegow no plano certo.`,
      'Vou pedir para a equipe confirmar essa vaga no seu convênio. Ela te responde por aqui.',
    )
  }
  if (existingVisit && existingVisit.data !== choice.data) {
    return escalate(
      `Paciente já tem consulta em ${existingVisit.data} às ${existingVisit.horario} e pediu ${choice.data} às ${choice.horario}. Não criei outra vaga. Decida se remarca ou mantém as duas.`,
      'Vi que você já tem uma consulta marcada. Já chamei a equipe para confirmar o melhor horário com você.',
    )
  }
  if (!name) {
    return {
      ...EMPTY_OUTCOME,
      note: 'A pessoa escolheu um horário, mas ainda não há nome completo. Peça o nome antes de dizer que reservou. Não invente reserva.',
    }
  }
  try {
    const reserved = await reserveChosenSlot({
      db: input.db,
      accountId: input.accountId,
      contactId: input.contactId,
      phone,
      name,
      choice,
      cpf,
      pacienteId: lookedUp.status === 'found' ? lookedUp.pacienteId : undefined,
    })
    return {
      ...EMPTY_OUTCOME,
      note: [
        `RESERVA FEITA no Feegow. agendamento_id ${reserved.agendamentoId}. paciente_id ${reserved.pacienteId}.${phoneNote}`,
        `Horário ${choice.kind} ${choice.data} às ${choice.horario}, sala ${choice.localId}.`,
        'Diga que o horário está reservado e aguardando pagamento. Não ofereça esse horário de novo. Continue a coleta e a confirmação dos dados.',
      ].join(' '),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'falha no Feegow'
    console.error('[reserve] Feegow booking failed:', message)
    return escalate(
      `Não foi possível reservar ${choice.data} às ${choice.horario} no Feegow: ${message}`,
      'Não consegui confirmar esse horário no sistema. Já chamei nossa equipe para te responder por aqui e confirmar a vaga.',
    )
  }
}

async function findFutureVisit(input: {
  db: SupabaseClient
  accountId: string
  phone: string
  cpf?: string
  pacienteId?: number
}): Promise<{ data: string; horario: string } | null> {
  try {
    let pacienteId: number | null = input.pacienteId ?? null
    const { data: cached } = await input.db
      .from('feegow_patients')
      .select('paciente_id, nome_completo, cpf, data_nascimento')
      .eq('account_id', input.accountId)
      .in('phone', brPhoneVariants(input.phone.replace(/\D/g, '')))
      .limit(8)
    const best = [...(cached ?? [])].sort((a, b) => {
      const score = (row: { cpf?: string | null; nome_completo?: string | null }) =>
        (row.cpf ? 4 : 0) + ((row.nome_completo ?? '').trim().split(/\s+/).length >= 3 ? 1 : 0)
      return score(b) - score(a)
    })[0]
    if (!pacienteId && best?.paciente_id) pacienteId = best.paciente_id as number
    if (!pacienteId && input.cpf) {
      const found = await feegowClient.searchPatient({ paciente_cpf: input.cpf })
      pacienteId = found?.id ?? null
    }
    if (!pacienteId) return null
    const today = todayInFortaleza()
    const [year, month, day] = today.split('-')
    const end = new Date(`${today}T12:00:00`)
    end.setDate(end.getDate() + 60)
    const endIso = end.toISOString().slice(0, 10)
    const [ey, em, ed] = endIso.split('-')
    const visits = await feegowClient.searchAppointments({
      paciente_id: pacienteId,
      data_start: `${day}-${month}-${year}`,
      data_end: `${ed}-${em}-${ey}`,
      profissional_id: RESERVE_PROFISSIONAL_ID,
      list_procedures: 0,
    })
    const next = visits.find((visit) => {
      const iso = feegowDateToIso(visit.data)
      return iso != null && iso >= today
    })
    if (!next) return null
    return { data: feegowDateToIso(next.data) ?? next.data, horario: next.horario.slice(0, 5) }
  } catch (err) {
    console.warn('[reserve] future visit lookup failed:', err)
    return null
  }
}

export async function markAppointmentPaid(input: {
  bookingId: number
  amountCentavos: number
  paymentMethod: number
}): Promise<{ paymentId?: number }> {
  const reais = (input.amountCentavos / 100).toFixed(2)
  const today = new Date()
  const paymentDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  return feegowClient.payBooking({
    bookingId: input.bookingId,
    amount: reais,
    paymentMethod: input.paymentMethod,
    paymentDate,
  })
}


