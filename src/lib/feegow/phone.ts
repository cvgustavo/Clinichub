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
