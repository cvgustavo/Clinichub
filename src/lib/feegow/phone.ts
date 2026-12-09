/** Variantes de celular brasileiro: com/sem 55 e com/sem o nono dígito. */
export function brPhoneVariants(digits: string): string[] {
  const out = new Set<string>()
  const add = (value: string) => {
    if (value) out.add(value)
  }
  add(digits)
  const national = digits.startsWith('55') && digits.length >= 12 ? digits.slice(2) : digits
  add(national)
  add(digits.startsWith('55') ? digits : `55${national}`)
  if (national.length === 11 && national[2] === '9') {
    const without = `${national.slice(0, 2)}${national.slice(3)}`
    add(without)
    add(`55${without}`)
  }
  if (national.length === 10) {
    const withNine = `${national.slice(0, 2)}9${national.slice(2)}`
    add(withNine)
    add(`55${withNine}`)
  }
  return [...out]
}

/** Oito dígitos do assinante, sem DDI, DDD e sem o nono dígito. */
export function subscriberDigits(digits: string): string | null {
  let national = digits.replace(/\D/g, '')
  if (national.startsWith('55') && national.length >= 12) national = national.slice(2)
  if (national.length === 11 && national[2] === '9') {
    national = `${national.slice(0, 2)}${national.slice(3)}`
  }
  if (national.length === 10) return national.slice(2)
  if (national.length === 8) return national
  return null
}

/** Quatro dígitos do meio do assinante. Iguais com ou sem o nono dígito. */
export function phoneMiddle4(digits: string): string | null {
  const subscriber = subscriberDigits(digits)
  if (!subscriber) return null
  return subscriber.slice(2, 6)
}
