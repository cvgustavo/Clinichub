import { describe, expect, it } from 'vitest'
import { phoneMiddle4 } from './phone'
import {
  nameScore,
  phonesSimilar,
  pickNameMatch,
  saysReturningPatient,
} from './patient-match'

describe('patient identity match', () => {
  it('treats a forgotten doctor name as a returning patient', () => {
    expect(saysReturningPatient('Acho que é o Dr Gustavo, eu não lembro o nome.')).toBe(true)
    expect(saysReturningPatient('é a primeira vez')).toBe(false)
  })

  it('matches Pamella by name even when the phone is different', () => {
    const picked = pickNameMatch('Pamella Isadora', [
      { pacienteId: 115783, nome: 'PAMELLA ISADORA MENDES', phone: '85999634538' },
      { pacienteId: 116928, nome: 'Pamella Isadora', phone: '558599634538' },
    ], '558599634538')
    expect(picked).toMatchObject({ pacienteId: 115783 })
  })

  it('does not guess between two different people with the same first names', () => {
    expect(
      pickNameMatch('Maria Silva', [
        { pacienteId: 1, nome: 'Maria Silva Santos', phone: '85999999999' },
        { pacienteId: 2, nome: 'Maria Silva Souza', phone: '85988888888' },
      ], '85977777777'),
    ).toBe('ambiguous')
  })

  it('uses the same four middle digits with or without the ninth digit', () => {
    expect(phoneMiddle4('558599634538')).toBe('6345')
    expect(phoneMiddle4('85999634538')).toBe('6345')
  })

  it('sees the ninth digit as the same phone', () => {
    expect(nameScore('Pamella Isadora', 'PAMELLA ISADORA MENDES')).toBe(1)
    expect(phonesSimilar('558599634538', '85999634538')).toBe(true)
    expect(phonesSimilar('5585988881234', '85999634538')).toBe(false)
  })
})
