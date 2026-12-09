/** Compara nome e telefone quando o número do WhatsApp pode estar errado. */

const PARTICLES = new Set(['da', 'de', 'do', 'dos', 'das', 'e'])

export function normalizePersonName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function nameTokens(value: string): string[] {
  return normalizePersonName(value)
    .split(' ')
    .filter((token) => token.length >= 3 && !PARTICLES.has(token))
}

/** 1 quando o nome dito cobre a ficha. 0 quando não tem nada em comum. */
export function nameScore(said: string, chart: string): number {
  const left = nameTokens(said)
  const right = new Set(nameTokens(chart))
  if (left.length === 0 || right.size === 0) return 0
  const shared = left.filter((token) => right.has(token)).length
  return shared / left.length
}

export function phonesSimilar(left: string, right: string): boolean {
  const a = left.replace(/\D/g, '')
  const b = right.replace(/\D/g, '')
  if (a.length < 8 || b.length < 8) return false
  if (a.endsWith(b) || b.endsWith(a)) return true
  const na = a.startsWith('55') && a.length >= 12 ? a.slice(2) : a
  const nb = b.startsWith('55') && b.length >= 12 ? b.slice(2) : b
  if (na === nb) return true
  if (na.slice(-8) === nb.slice(-8)) return true
  const withNine = (value: string) =>
    value.length === 10 ? `${value.slice(0, 2)}9${value.slice(2)}` : value
  return withNine(na) === withNine(nb)
}

/**
 * A pessoa indicou que já é da clínica. "É a primeira vez" sozinho não conta.
 * "Não lembro o nome" também conta: quem nunca veio não esquece o médico.
 */
export function saysReturningPatient(text: string): boolean {
  const lower = text.toLowerCase()
  if (/n[aã]o\s+(?:é|e|foi)\s+a\s+primeira/.test(lower)) return true
  if (/j[aá]\s+(?:sou|fui|consultei|passei|marquei|me consultei)/.test(lower)) return true
  if (/n[aã]o\s+lembro\s+o\s+nome/.test(lower)) return true
  if (/paciente\s+antig/.test(lower)) return true
  if (/\bj[aá]\s+é\s+pacient/.test(lower) || /\bja\s+e\s+pacient/.test(lower)) return true
  return false
}

export interface NameCandidate {
  pacienteId: number
  nome: string
  phone?: string | null
}

export function pickNameMatch(
  said: string,
  candidates: NameCandidate[],
  phone?: string,
): { pacienteId: number; nome: string; phoneDiffers: boolean } | 'ambiguous' | null {
  const ranked = candidates
    .map((candidate) => ({
      ...candidate,
      score: nameScore(said, candidate.nome),
      phoneOk: phone && candidate.phone ? phonesSimilar(phone, candidate.phone) : false,
    }))
    .filter((candidate) => candidate.score >= 0.67 && nameTokens(said).filter((token) =>
      nameTokens(candidate.nome).includes(token),
    ).length >= 2)
    .sort((a, b) => b.score - a.score || Number(b.phoneOk) - Number(a.phoneOk))
  const best = ranked[0]
  if (!best) return null
  const top = ranked.filter((candidate) => candidate.score >= best.score - 0.01)
  const longest = Math.max(...top.map((candidate) => nameTokens(candidate.nome).length))
  const fullest = top.filter((candidate) => nameTokens(candidate.nome).length === longest)
  if (fullest.length > 1) return 'ambiguous'
  const winner = fullest[0]
  return {
    pacienteId: winner.pacienteId,
    nome: winner.nome,
    phoneDiffers: Boolean(phone && winner.phone && !winner.phoneOk),
  }
}
