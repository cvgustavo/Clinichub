import { describe, expect, it } from 'vitest'
import { formatAgendaOptions, nextOpenSlots, unwrapSchedule } from './agenda-context'
import type { FeegowSlotRow } from '@/lib/feegow/types'

describe('nextOpenSlots', () => {
  const now = new Date(2026, 11, 7, 12, 0, 0)

  it('skips past times and returns the earliest openings', () => {
    const rows: FeegowSlotRow[] = [
      {
        profissional_id: 5249,
        local_id: 1,
        data: '2026-12-07',
        horarios: ['08:00:00', '18:00:00'],
      },
      {
        profissional_id: 5249,
        local_id: 1,
        data: '2026-12-10',
        horarios: ['09:00:00', '10:00:00'],
      },
    ]
    expect(nextOpenSlots(rows, now, 2)).toEqual([
      { data: '2026-12-07', horario: '18:00', localId: 1 },
      { data: '2026-12-10', horario: '09:00', localId: 1 },
    ])
  })
})

describe('unwrapSchedule', () => {
  it('opens the profissional_id wrapper the live API returns', () => {
    const raw = unwrapSchedule({
      profissional_id: {
        '5249': { local_id: { '1': { '10-12-2026': ['08:00:00'] } } },
      },
    })
    expect(raw['5249']).toBeTruthy()
  })
})

describe('formatAgendaOptions', () => {
  it('tells the model to offer two real slots and not hand off', () => {
    const text = formatAgendaOptions(
      [
        { data: '2026-12-10', horario: '08:00', localId: 1 },
        { data: '2026-12-10', horario: '09:00', localId: 1 },
      ],
      [],
      new Map([[1, 'CONSULTORIO 1 (BIOMED CLINICA)']]),
    )
    expect(text).toContain('pelo menos as duas primeiras')
    expect(text).toContain('Não transfira')
    expect(text).toContain('10/12/2026 às 08:00 — CONSULTORIO 1')
    expect(text).toContain('pagamento')
  })
})
