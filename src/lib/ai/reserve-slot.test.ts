import { describe, expect, it } from 'vitest'
import { brPhoneVariants } from '@/lib/feegow/phone'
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

  it('does not treat a greeting as an afternoon choice', () => {
    expect(matchSlotChoice('Boa tarde', presencial, online)).toBeNull()
  })

  it('reads a typo like 12ah as 12:00', () => {
    expect(
      matchSlotChoice(
        '12ah',
        { morning: presencial.morning, afternoon: { data: '2026-12-14', horario: '12:00', localId: 6 } },
        online,
      ),
    ).toMatchObject({ horario: '12:00' })
  })

  it('accepts a requested hour that was not one of the two offered slots', () => {
    expect(
      matchSlotChoice('Tem 14h?', presencial, online, {
        presencial: [
          presencial.morning,
          presencial.afternoon,
          { data: '2026-12-14', horario: '14:00', localId: 6 },
        ],
        online: [],
      }),
    ).toMatchObject({ horario: '14:00', kind: 'presencial' })
  })
})

describe('brPhoneVariants', () => {
  it('links a WhatsApp number without the ninth digit to the Feegow mobile', () => {
    expect(brPhoneVariants('558599634538')).toContain('85999634538')
  })
})

describe('paymentMethodFromText', () => {
  it('defaults to PIX and accepts card', () => {
    expect(paymentMethodFromText('!pago 8599')).toBe(15)
    expect(paymentMethodFromText('cartao')).toBe(8)
  })
})
