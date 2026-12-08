import { feegowClient } from '@/lib/feegow/client'
import { fromFeegowDate, toFeegowDate } from '@/lib/feegow/client'
import { normalizeSchedule } from '@/lib/feegow/service'
import type { FeegowRawSchedule, FeegowSlotRow } from '@/lib/feegow/types'

/** Dr. Gustavo — Feegow: GUSTAVO CAVALCANTE- NUTROLOGO. */
const PROFISSIONAL_ID = Number(process.env.FEEGOW_AGENDA_PROFISSIONAL_ID || 5249)
const ESPECIALIDADE_ID = Number(process.env.FEEGOW_AGENDA_ESPECIALIDADE_ID || 229)
/** Consulta online no catálogo da clínica. */
const CONSULTA_ONLINE_ID = Number(process.env.FEEGOW_CONSULTA_ONLINE_ID || 3)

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
  const options: AgendaOption[] = []
  const sorted = [...rows].sort((a, b) =>
    `${a.data} ${a.horarios[0] ?? ''}`.localeCompare(`${b.data} ${b.horarios[0] ?? ''}`),
  )
  for (const row of sorted) {
    for (const horario of [...row.horarios].sort()) {
      if (!isFutureSlot(row.data, horario, now)) continue
      options.push({ data: row.data, horario: horario.slice(0, 5), localId: row.local_id })
      if (options.length >= limit) return options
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

export function formatAgendaOptions(
  presencial: AgendaOption[],
  online: AgendaOption[],
  rooms: Map<number, string>,
): string {
  const line = (opt: AgendaOption, i: number) => {
    const sala = rooms.get(opt.localId)
    const where = sala ? ` — ${sala}` : ''
    return `${i + 1}. ${toBrDate(opt.data)} às ${opt.horario}${where}`
  }
  const parts = [
    'Horários livres do Dr. Gustavo, consultados agora no sistema. Use só estes. Não invente outro horário. Não transfira só porque a pessoa quer marcar.',
    'Ao pedir consulta, ofereça pelo menos as duas primeiras opções do tipo pedido (presencial ou online). Se não disse o tipo, pergunte e já mostre duas de cada.',
    'Depois que escolher, colete o que faltar: nome completo, data de nascimento e se é particular ou convênio. Não confirme a consulta ainda.',
    'Particular: a vaga só fica confirmada depois do pagamento. Diga que o link de pagamento será enviado na sequência. Não invente link.',
    'Convênio: confirme com a lista da base. Se não atender, diga não e cite os que atendemos.',
  ]
  parts.push(
    presencial.length
      ? `Presencial:\n${presencial.map(line).join('\n')}`
      : 'Presencial: nenhum horário livre nos próximos 21 dias.',
  )
  parts.push(
    online.length
      ? `Online:\n${online.map(line).join('\n')}`
      : 'Online: nenhum horário livre nos próximos 21 dias.',
  )
  return parts.join('\n\n')
}

function toBrDate(iso: string): string {
  const [year, month, day] = iso.split('-')
  return `${day}/${month}/${year}`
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

/** Bloco para o prompt. Vazio se o Feegow não responder — a conversa segue. */
export async function agendaContextBlock(): Promise<string> {
  try {
    const [presencial, online, rooms] = await Promise.all([
      loadKind('E', { especialidade_id: ESPECIALIDADE_ID }),
      loadKind('P', { procedimento_id: CONSULTA_ONLINE_ID }),
      loadRooms(),
    ])
    return formatAgendaOptions(
      nextOpenSlots(presencial, new Date(), 4),
      nextOpenSlots(online, new Date(), 2),
      rooms,
    )
  } catch (err) {
    console.warn('[ai agenda] slots unavailable:', err)
    return ''
  }
}

export function withAgenda(userPrompt: string | null, agenda: string): string {
  if (!agenda.trim()) return userPrompt ?? ''
  return `${userPrompt ?? ''}\n\n${agenda}`.trim()
}

/** Reexportado para o teste não depender do formato dd-mm do client. */
export { fromFeegowDate }
