import { describe, expect, it } from 'vitest'
import { matchSlotChoice, paymentMethodFromText } from './reserve-slot'

const presencial = {
  morning: { data: '2026-12-17', horario: '11:00', localId: 1 },
  afternoon: { data: '2026-12-17', horario: '13:00', localId: 1 },
}
const online = {
  morning: { data: '2026-12-18', horario: '09:00', localId: 6 },
  afternoon: { data: '2026-12-18', horario: '15:00', localId: 6 },
}

describe('matchSlotChoice', () => {
  it('picks the afternoon presencial slot when the patient says tarde', () => {
    expect(matchSlotChoice('prefiro a tarde', presencial, online)).toMatchObject({
      horario: '13:00',
      kind: 'presencial',
      procedimentoId: 44,
    })
  })

  it('picks online when the patient asks for a virtual visit', () => {
    expect(matchSlotChoice('quero online de manhã', presencial, online)).toMatchObject({
      horario: '09:00',
      kind: 'online',
    })
  })

  it('does not guess when the message does not choose a slot', () => {
    expect(matchSlotChoice('qual o valor?', presencial, online)).toBeNull()
  })
})

describe('paymentMethodFromText', () => {
  it('defaults to PIX and accepts card', () => {
    expect(paymentMethodFromText('!pago 8599')).toBe(15)
    expect(paymentMethodFromText('cartao')).toBe(8)
  })
})
