import type { ChatMessage } from './types'
import { getT, type Translate } from '@/lib/i18n/translate'

/** Longest the quoted customer message runs before we ellipsize it —
 *  keeps the internal note to a glanceable one-liner. */
const MAX_QUOTE_LEN = 160

/**
 * Build the short internal note the auto-reply bot leaves on a
 * conversation when it hands off to a human. Deterministic — composed
 * from context we already have (no extra LLM call / token spend), so it
 * can't fail or add latency to the handoff.
 *
 * Reads as, e.g.:
 *   "🤖 AI agent handed off after 2 replies. Last customer message:
 *    “can I speak to a manager about my refund?”"
 *
 * `replyCount` is the bot's auto-reply tally for the thread (0 when it
 * bailed on the very first inbound without answering).
 */
export function buildHandoffSummary(args: {
  messages: ChatMessage[]
  replyCount: number
}, t: Translate = getT('Handoff')): string {
  const { messages, replyCount } = args

  const lastCustomer = [...messages]
    .reverse()
    .find((m) => m.role === 'user' && m.content.trim())

  const base = t('summary', { count: replyCount })

  if (!lastCustomer) return base

  const quote = truncate(lastCustomer.content.trim(), MAX_QUOTE_LEN)
  return base + t('lastMessage', { message: quote })
}

const BRIEFING_MAX = 1400

/**
 * WhatsApp briefing for the attendant who will send the payment link.
 * Longer than the inbox note: it keeps the recent exchange so the
 * human can charge without re-asking name, slot, CPF and address.
 */
export function buildAttendantBriefing(args: {
  messages: ChatMessage[]
  contactName: string | null
  alert?: string
}): string {
  const who = args.contactName?.trim() || 'paciente'
  const recent = args.messages
    .filter((m) => m.content.trim())
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'Paciente' : 'Recepção'}: ${m.content.trim()}`)
    .join('\n')
  const body = recent.length <= BRIEFING_MAX ? recent : `${recent.slice(0, BRIEFING_MAX - 1).trimEnd()}…`
  const head = args.alert
    ? [`⚠️ *Precisa de um humano* — ${who}`, args.alert]
    : [
        `💳 *Pagamento pendente* — ${who}`,
        'Envie o link de pagamento e confirme a vaga. O bot já coletou os dados.',
      ]
  return [...head, '', body || 'Sem histórico recente.'].join('\n')
}

function truncate(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ')
  if (collapsed.length <= max) return collapsed
  return `${collapsed.slice(0, max - 1).trimEnd()}…`
}
