import { describe, expect, it } from 'vitest'
import {
  extractCep,
  formatAgendaOptions,
  humanizeSlotDate,
  morningAndAfternoon,
  nextOpenSlots,
  unwrapSchedule,
} from './agenda-context'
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

describe('humanizeSlotDate', () => {
  const now = new Date(2026, 11, 7, 9, 0, 0)

  it('says próxima quinta-feira for a Thursday ten days ahead', () => {
    expect(humanizeSlotDate('2026-12-17', now)).toBe('próxima quinta-feira, dia 17/12')
  })
})

describe('morningAndAfternoon', () => {
  it('picks the earliest morning and the earliest afternoon', () => {
    const rows: FeegowSlotRow[] = [
      {
        profissional_id: 5249,
        local_id: 1,
        data: '2026-12-17',
        horarios: ['11:00:00', '13:00:00', '15:00:00'],
      },
    ]
    expect(morningAndAfternoon(rows, new Date(2026, 11, 7, 9, 0, 0))).toEqual({
      morning: { data: '2026-12-17', horario: '11:00', localId: 1 },
      afternoon: { data: '2026-12-17', horario: '13:00', localId: 1 },
    })
  })
})

describe('extractCep', () => {
  it('reads the last CEP in the message', () => {
    expect(extractCep('moro na rua 10, cep 60115-171')).toBe('60115171')
  })
})

describe('formatAgendaOptions', () => {
  it('offers one morning and one afternoon in humanized form', () => {
    const text = formatAgendaOptions(
      [
        { data: '2026-12-17', horario: '11:00', localId: 1 },
        { data: '2026-12-17', horario: '13:00', localId: 1 },
      ],
      [],
      new Map([[1, 'CONSULTORIO 1 (BIOMED CLINICA)']]),
      new Date(2026, 11, 7, 9, 0, 0),
    )
    expect(text).toContain('um horário de manhã e um de tarde')
    expect(text).toContain('Manhã: próxima quinta-feira, dia 17/12, às 11:00')
    expect(text).toContain('Tarde: próxima quinta-feira, dia 17/12, às 13:00')
    expect(text).toContain('CPF, rua, número e CEP')
    expect(text).not.toContain('17/12/2026')
  })
})
