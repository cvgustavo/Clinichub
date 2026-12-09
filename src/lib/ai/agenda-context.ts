import { feegowClient } from '@/lib/feegow/client'
import { fromFeegowDate, toFeegowDate } from '@/lib/feegow/client'
import { normalizeSchedule } from '@/lib/feegow/service'
import type { FeegowRawSchedule, FeegowSlotRow } from '@/lib/feegow/types'

/** Dr. Gustavo — Feegow: GUSTAVO CAVALCANTE- NUTROLOGO. */
const PROFISSIONAL_ID = Number(process.env.FEEGOW_AGENDA_PROFISSIONAL_ID || 5249)
/** Consulta online no catálogo da clínica. */
const CONSULTA_ONLINE_ID = Number(process.env.FEEGOW_CONSULTA_ONLINE_ID || 3)
/** CONSULTA Em consultório (correta) — a grade presencial que dá para reservar. */
const CONSULTA_PRESENCIAL_ID = Number(process.env.FEEGOW_CONSULTA_PRESENCIAL_ID || 44)

export interface AgendaOption {
  data: string
  horario: string
  localId: number
  sala?: string
}

/**
 * A API devolve `{ profissional_id: { "5249": { local_id } } }`.
 * `normalizeSchedule` espera o mapa já aberto por id.
 */
export function unwrapSchedule(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {}
  const obj = raw as Record<string, unknown>
  const wrapped = obj.profissional_id
  if (wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped)) {
    return wrapped as Record<string, unknown>
  }
  return obj
}

export function nextOpenSlots(
  rows: FeegowSlotRow[],
  now = new Date(),
  limit = 4,
): AgendaOption[] {
  return flattenFutureSlots(rows, now).slice(0, limit)
}

/** Um horário de manhã e um de tarde — os mais cedo de cada período. */
export function morningAndAfternoon(
  rows: FeegowSlotRow[],
  now = new Date(),
): { morning?: AgendaOption; afternoon?: AgendaOption } {
  let morning: AgendaOption | undefined
  let afternoon: AgendaOption | undefined
  for (const opt of flattenFutureSlots(rows, now)) {
    const hour = Number(opt.horario.slice(0, 2))
    if (hour < 12 && !morning) morning = opt
    if (hour >= 12 && !afternoon) afternoon = opt
    if (morning && afternoon) break
  }
  return { morning, afternoon }
}

function flattenFutureSlots(rows: FeegowSlotRow[], now: Date): AgendaOption[] {
  const options: AgendaOption[] = []
  const sorted = [...rows].sort((a, b) => a.data.localeCompare(b.data))
  for (const row of sorted) {
    for (const horario of [...row.horarios].sort()) {
      if (!isFutureSlot(row.data, horario, now)) continue
      options.push({ data: row.data, horario: horario.slice(0, 5), localId: row.local_id })
    }
  }
  return options
}

function isFutureSlot(isoDate: string, horario: string, now: Date): boolean {
  const [year, month, day] = isoDate.split('-').map(Number)
  const [hour, minute] = horario.split(':').map(Number)
  if (!year || !month || !day || Number.isNaN(hour)) return false
  const slot = new Date(year, month - 1, day, hour, minute || 0, 0, 0)
  return slot.getTime() > now.getTime() + 30 * 60 * 1000
}

const WEEKDAYS = [
  'domingo',
  'segunda-feira',
  'terça-feira',
  'quarta-feira',
  'quinta-feira',
  'sexta-feira',
  'sábado',
] as const

/** "próxima quinta-feira, dia 17/12" — nunca "17/12/2026". */
export function humanizeSlotDate(iso: string, now: Date): string {
  const [year, month, day] = iso.split('-').map(Number)
  const slot = new Date(year, month - 1, day)
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const days = Math.round((slot.getTime() - today.getTime()) / 86_400_000)
  const dd = String(day).padStart(2, '0')
  const mm = String(month).padStart(2, '0')
  const date = `dia ${dd}/${mm}`
  if (days === 0) return `hoje, ${date}`
  if (days === 1) return `amanhã, ${date}`
  const weekday = WEEKDAYS[slot.getDay()]
  const proxima = weekday.endsWith('o') ? 'próximo' : 'próxima'
  if (days > 1 && days <= 14) return `${proxima} ${weekday}, ${date}`
  return `${weekday}, ${date}`
}

export function extractCep(text: string): string | null {
  const matches = text.match(/\b(\d{5})-?(\d{3})\b/g)
  if (!matches?.length) return null
  const last = matches[matches.length - 1].replace('-', '')
  return last.length === 8 ? last : null
}

export interface CepAddress {
  cep: string
  rua: string
  bairro: string
  cidade: string
  uf: string
}

export function formatCepBlock(address: CepAddress): string {
  return [
    `CEP consultado (${address.cep}):`,
    `Rua: ${address.rua || 'não informada'}`,
    `Bairro: ${address.bairro}`,
    `Cidade: ${address.cidade}`,
    `Estado: ${address.uf}`,
    'Confirme rua, bairro, cidade e estado com a pessoa. O número ela precisa ter dito. Não peça bairro, cidade nem estado de novo.',
  ].join('\n')
}

export async function lookupCep(cep: string): Promise<CepAddress | null> {
  const res = await fetch(`https://viacep.com.br/ws/${cep}/json/`, {
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) return null
  const body = (await res.json()) as {
    erro?: boolean
    logradouro?: string
    bairro?: string
    localidade?: string
    uf?: string
  }
  if (body.erro || !body.localidade || !body.uf) return null
  return {
    cep: `${cep.slice(0, 5)}-${cep.slice(5)}`,
    rua: body.logradouro ?? '',
    bairro: body.bairro ?? '',
    cidade: body.localidade,
    uf: body.uf,
  }
}

export function formatPeriodPair(
  label: 'Presencial' | 'Online',
  pair: { morning?: AgendaOption; afternoon?: AgendaOption },
  rooms: Map<number, string>,
  now: Date,
): string {
  const line = (period: 'Manhã' | 'Tarde', opt?: AgendaOption) => {
    if (!opt) return `${period}: nenhum horário livre nos próximos 21 dias.`
    const sala = rooms.get(opt.localId)
    const where = sala ? ` — ${sala}` : ''
    return `${period}: ${humanizeSlotDate(opt.data, now)}, às ${opt.horario}${where}`
  }
  return [
    `${label} — ofereça estes dois, um de manhã e um de tarde. Copie a data humanizada. Nunca escreva DD/MM/AAAA.`,
    line('Manhã', pair.morning),
    line('Tarde', pair.afternoon),
  ].join('\n')
}

export function formatAgendaOptions(
  presencial: AgendaOption[],
  online: AgendaOption[],
  rooms: Map<number, string>,
  now = new Date(),
): string {
  const parts = [
    'Horários livres do Dr. Gustavo, consultados agora no sistema. Use só estes. Não invente outro horário. Não transfira só porque a pessoa quer marcar.',
    'Sempre indique um horário de manhã e um de tarde, com a data humanizada do bloco abaixo (exemplo: próxima quinta-feira, dia 17/12).',
    'Depois que a pessoa escolher, peça numa única mensagem o que faltar: nome completo, data de nascimento, CPF, rua, número e CEP.',
    'Quando tiver os dados, confirme tudo numa mensagem só, inclusive o nome completo, o horário humanizado e o endereço. Pergunte se está correto. Não transfira nessa mensagem.',
    'Não peça bairro, cidade nem estado. Quando houver um bloco "CEP consultado", use esses dados na confirmação.',
    'Particular: depois que a pessoa confirmar os dados, diga que a atendente envia o link de pagamento e confirma a vaga, e só então transfira. Não invente link e não confirme a consulta você mesma.',
    'Convênio: confirme com a lista da base. Se não atender, diga não e cite os que atendemos.',
    formatPeriodPair('Presencial', morningAndAfternoonFromOptions(presencial), rooms, now),
    formatPeriodPair('Online', morningAndAfternoonFromOptions(online), rooms, now),
  ]
  return parts.join('\n\n')
}

function morningAndAfternoonFromOptions(options: AgendaOption[]): {
  morning?: AgendaOption
  afternoon?: AgendaOption
} {
  return {
    morning: options.find((opt) => Number(opt.horario.slice(0, 2)) < 12),
    afternoon: options.find((opt) => Number(opt.horario.slice(0, 2)) >= 12),
  }
}

async function loadRooms(): Promise<Map<number, string>> {
  try {
    const locals = await feegowClient.listLocals()
    return new Map(locals.map((local) => [local.id, local.local]))
  } catch {
    return new Map()
  }
}

async function loadKind(
  tipo: 'E' | 'P',
  extra: { especialidade_id?: number; procedimento_id?: number },
): Promise<FeegowSlotRow[]> {
  const start = new Date()
  const end = new Date(start)
  end.setDate(end.getDate() + 21)
  const raw = await feegowClient.availableSchedule({
    tipo,
    profissional_id: PROFISSIONAL_ID,
    data_start: toFeegowDate(start),
    data_end: toFeegowDate(end),
    ...extra,
  })
  return normalizeSchedule(unwrapSchedule(raw) as FeegowRawSchedule)
}

export async function loadBookingCatalog(now = new Date()) {
  const [presencial, online] = await Promise.all([
    loadKind('P', { procedimento_id: CONSULTA_PRESENCIAL_ID }),
    loadKind('P', { procedimento_id: CONSULTA_ONLINE_ID }),
  ])
  return {
    presencial: morningAndAfternoon(presencial, now),
    online: morningAndAfternoon(online, now),
    presencialSlots: flattenFutureSlots(presencial, now),
    onlineSlots: flattenFutureSlots(online, now),
  }
}

export async function loadBookingOffers(now = new Date()) {
  const catalog = await loadBookingCatalog(now)
  return { presencial: catalog.presencial, online: catalog.online }
}

/** Bloco para o prompt. Vazio se o Feegow não responder — a conversa segue. */
export async function agendaContextBlock(transcript = ''): Promise<string> {
  const now = new Date()
  const parts: string[] = []
  try {
    const [offers, rooms] = await Promise.all([loadBookingOffers(now), loadRooms()])
    const presencialPair = offers.presencial
    const onlinePair = offers.online
    parts.push(
      formatAgendaOptions(
        [presencialPair.morning, presencialPair.afternoon].filter(
          (opt): opt is AgendaOption => Boolean(opt),
        ),
        [onlinePair.morning, onlinePair.afternoon].filter(
          (opt): opt is AgendaOption => Boolean(opt),
        ),
        rooms,
        now,
      ),
    )
  } catch (err) {
    console.warn('[ai agenda] slots unavailable:', err)
  }

  const cep = extractCep(transcript)
  if (cep) {
    try {
      const address = await lookupCep(cep)
      parts.push(
        address
          ? formatCepBlock(address)
          : `CEP ${cep} não foi encontrado. Peça o CEP de novo. Não invente bairro, cidade nem estado.`,
      )
    } catch (err) {
      console.warn('[ai agenda] cep lookup failed:', err)
    }
  }

  return parts.filter(Boolean).join('\n\n')
}

export function withAgenda(userPrompt: string | null, agenda: string): string {
  if (!agenda.trim()) return userPrompt ?? ''
  return `${userPrompt ?? ''}\n\n${agenda}`.trim()
}

/** Reexportado para o teste não depender do formato dd-mm do client. */
export { fromFeegowDate }
