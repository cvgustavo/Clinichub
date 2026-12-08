import type { SupabaseClient } from '@supabase/supabase-js'
import { loadBookingOffers, type AgendaOption } from './agenda-context'
import { createAppointment, ensurePatient } from '@/lib/feegow/service'
import { feegowClient } from '@/lib/feegow/client'


export const RESERVE_PROFISSIONAL_ID = Number(process.env.FEEGOW_AGENDA_PROFISSIONAL_ID || 5249)
export const RESERVE_ESPECIALIDADE_ID = Number(process.env.FEEGOW_AGENDA_ESPECIALIDADE_ID || 229)
export const RESERVE_PRESENCIAL_ID = Number(process.env.FEEGOW_CONSULTA_PRESENCIAL_ID || 44)
export const RESERVE_ONLINE_ID = Number(process.env.FEEGOW_CONSULTA_ONLINE_ID || 3)
export const RESERVE_VALOR_CENTAVOS = Number(process.env.FEEGOW_CONSULTA_VALOR_CENTAVOS || 35000)

export interface BookableSlot extends AgendaOption {
  kind: 'presencial' | 'online'
  procedimentoId: number
}

export function matchSlotChoice(
  text: string,
  presencial: { morning?: AgendaOption; afternoon?: AgendaOption },
  online: { morning?: AgendaOption; afternoon?: AgendaOption },
): BookableSlot | null {
  const lower = text.toLowerCase()
  const wantsOnline = /online|virtual|video/.test(lower) && !/presencial|pessoal/.test(lower)
  const pair = wantsOnline ? online : presencial
  const kind = wantsOnline ? 'online' : 'presencial'
  const procedimentoId = wantsOnline ? RESERVE_ONLINE_ID : RESERVE_PRESENCIAL_ID
  const tagged = (opt?: AgendaOption): BookableSlot | null =>
    opt ? { ...opt, kind, procedimentoId } : null

  const byTime = [pair.morning, pair.afternoon].filter((opt): opt is AgendaOption => Boolean(opt))
  const timeHit = byTime.find((opt) => mentionsTime(lower, opt.horario))
  if (timeHit) return tagged(timeHit)

  const saysMorning = /manh[aã]/.test(lower)
  const saysAfternoon = /tarde/.test(lower)
  if (saysMorning && !saysAfternoon) return tagged(pair.morning)
  if (saysAfternoon && !saysMorning) return tagged(pair.afternoon)
  if (/\bprimeiro\b/.test(lower) && pair.morning) return tagged(pair.morning)
  return null
}

function isoToFeegowDate(iso: string): string {
  const [year, month, day] = iso.split('-')
  return `${day}-${month}-${year}`
}

function mentionsTime(text: string, horario: string): boolean {
  const [hh, mm] = horario.split(':')
  const hour = String(Number(hh))
  return (
    text.includes(horario) ||
    text.includes(`${hour}h`) ||
    text.includes(`${hour}:${mm}`) ||
    text.includes(`${hh}:${mm}`)
  )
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
}): Promise<{ agendamentoId: number; pacienteId: number } | { error: string }> {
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

  const patient = await ensurePatient(input.db, input.accountId, {
    nome: input.name,
    phone: input.phone,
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

export async function reserveIfChosen(input: {
  db: SupabaseClient
  accountId: string
  contactId: string
  latestUserText: string
  transcript: string
}): Promise<string> {
  if (!input.latestUserText.trim() || input.latestUserText.trim().startsWith('!')) return ''
  const { data: contact } = await input.db
    .from('contacts')
    .select('name, phone')
    .eq('id', input.contactId)
    .maybeSingle()
  const phone = (contact?.phone as string | null) ?? ''
  if (!phone) return ''
  let offers
  try {
    offers = await loadBookingOffers()
  } catch (err) {
    console.warn('[reserve] agenda unavailable:', err)
    return ''
  }
  const choice = matchSlotChoice(input.latestUserText, offers.presencial, offers.online)
  if (!choice) return ''
  const name = extractPatientName(input.transcript, (contact?.name as string | null) ?? null)
  if (!name) {
    return 'A pessoa escolheu um horário, mas ainda não há nome completo. Peça o nome antes de dizer que reservou. Não invente reserva.'
  }
  try {
    const reserved = await reserveChosenSlot({
      db: input.db,
      accountId: input.accountId,
      contactId: input.contactId,
      phone,
      name,
      choice,
    })
    return [
      `RESERVA FEITA no Feegow. agendamento_id ${reserved.agendamentoId}.`,
      `Horário ${choice.kind} ${choice.data} às ${choice.horario}, sala ${choice.localId}.`,
      'Diga que o horário está reservado e aguardando pagamento. Não ofereça esse horário de novo. Continue a coleta e a confirmação dos dados.',
    ].join(' ')
  } catch (err) {
    const message = err instanceof Error ? err.message : 'falha no Feegow'
    return `Não foi possível reservar esse horário (${message}). Ofereça outro. Não diga que reservou.`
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


