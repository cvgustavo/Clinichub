// ============================================================
// GET /api/ai-analyst/cron — relatório do analista (12 h)
//
// Meant to be hit on a schedule (crontab on the VM, e.g. every 12 h)
// with the shared `x-cron-secret` (`AUTOMATION_CRON_SECRET`). For each
// account with an active AI config it:
//
//   1. builds the last-12h attendance report (same numbers the staff
//      command `!relatorio_atendimento` shows), plus a sample of the
//      period's messages;
//   2. asks the account's own LLM (Grok via API, OpenAI-compatible) to
//      analyze it and suggest knowledge-base improvements;
//   3. sends the resulting report to the configured escalation
//      notification numbers (`escalation_notify_phones`).
//
// No-ops gracefully when the account has no AI config or no notify
// phones. Every failure is logged and swallowed per account.
// ============================================================

import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'

import { supabaseAdmin } from '@/lib/ai/admin-client'
import { loadAiConfig } from '@/lib/ai/config'
import { buildAttendanceReport } from '@/lib/ai/staff-commands'
import { buildSystemPrompt } from '@/lib/ai/defaults'
import { generateReply } from '@/lib/ai/generate'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'
import { sendMessageToConversation } from '@/lib/whatsapp/send-message'
import type { ChatMessage } from '@/lib/ai/types'

const ANALYST_PROMPT = [
  'Você é o analista interno de uma clínica de nutrologia.',
  'Receberá o relatório de atendimento das últimas 12 horas e uma amostra das mensagens trocadas.',
  'Produza um relatório curto em português, no formato:',
  '1) *Números* (resumo em 1-2 linhas);',
  '2) *Dúvidas novas* que a base de conhecimento não cobre bem (máx. 3, com sugestão de resposta);',
  '3) *Alertas* (regras de segurança violadas, reclamações recorrentes).',
  'Seja objetivo e acionável. Não invente dados — baseie-se apenas no material recebido.',
].join('\n')

export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = request.headers.get('x-cron-secret') ?? ''
  const suppliedBuf = Buffer.from(supplied)
  const expectedBuf = Buffer.from(expected)
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const db = supabaseAdmin()
  let reportsSent = 0

  const { data: accounts } = await db
    .from('ai_configs')
    .select('account_id')
    .eq('is_active', true)
    .eq('auto_reply_enabled', true)

  for (const row of accounts ?? []) {
    const accountId = (row as { account_id: string }).account_id
    try {
      const config = await loadAiConfig(db, accountId)
      if (!config || config.escalationNotifyPhones.length === 0) continue

      const reportText = await buildAttendanceReport(db, accountId)
      if (reportText.startsWith('❌')) continue

      const sample = await buildMessageSample(db, accountId)
      const systemPrompt = buildSystemPrompt({
        userPrompt: ANALYST_PROMPT,
        mode: 'draft',
      })
      const messages: ChatMessage[] = [
        {
          role: 'user',
          content: `${reportText}\n\nAmostra de mensagens do período:\n${sample}`,
        },
      ]

      const { text } = await generateReply({ config, systemPrompt, messages })
      if (!text.trim()) continue

      const body = `🤖 *Relatório do analista (últimas 12h)*\n\n${text.trim()}`
      for (const digits of config.escalationNotifyPhones) {
        try {
          const resolved = await resolveConversationByPhone(
            db,
            accountId,
            `+${digits}`
          )
          await sendMessageToConversation(db, accountId, {
            conversationId: resolved.conversationId,
            messageType: 'text',
            contentText: body,
          })
        } catch (err) {
          console.warn(`[ai-analyst] send to ${digits} failed:`, err)
        }
      }
      reportsSent++
    } catch (err) {
      console.error('[ai-analyst] account failed:', err)
    }
  }

  return NextResponse.json({ reports_sent: reportsSent })
}

/**
 * A compact sample of the period's traffic: the last 40 messages of the
 * account's most recently active conversations (newest first).
 */
async function buildMessageSample(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string
): Promise<string> {
  const { data: convs } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .order('updated_at', { ascending: false })
    .limit(10)
  const ids = (convs ?? []).map((r) => r.id as string)
  if (ids.length === 0) return '(sem conversas no período)'

  const { data: msgs } = await db
    .from('messages')
    .select('sender_type, content_text, created_at')
    .in('conversation_id', ids)
    .order('created_at', { ascending: false })
    .limit(40)
  if (!msgs || msgs.length === 0) return '(sem mensagens no período)'

  return [...msgs]
    .reverse()
    .map((m) => {
      const who = m.sender_type === 'customer' ? 'paciente' : 'clínica'
      return `[${who}] ${m.content_text ?? ''}`.slice(0, 200)
    })
    .join('\n')
}
