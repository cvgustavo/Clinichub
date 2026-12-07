// ============================================================
// GET /api/feegow-reminders/cron — confirmação de consulta + NPS
//
// Meant to be hit on a schedule (crontab on the VM) with the shared
// `x-cron-secret` (`AUTOMATION_CRON_SECRET`), like the automations /
// flows / ai-reply pingers. Two jobs, both idempotent via the
// *_sent_at flags on feegow_appointments (migration 065):
//
//   1. Confirmation — appointments scheduled for TOMORROW whose
//      contact we know (contact_id) and that weren't reminded yet get
//      a fixed confirmation message.
//   2. NPS — TODAY's appointments whose time has passed and that
//      weren't surveyed yet get the NPS question. The auto-reply bot
//      stands down for a bare 0–10 answer (see reply-queue.ts), so
//      the score lands in the inbox for the humans.
//
// Both send through the same WhatsApp pipeline the bot uses
// (engineSendText) — no LLM, no external API key needed.
// ============================================================

import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'

import { supabaseAdmin } from '@/lib/ai/admin-client'
import { engineSendText } from '@/lib/flows/meta-send'
import { searchAppointments } from '@/lib/feegow/service'
import { resolveAuditUserId } from '@/lib/api/v1/contacts'
import { toFeegowDate } from '@/lib/feegow/client'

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

  // Accounts with a Feegow integration (single-account deployments
  // have exactly one; the loop keeps it tenant-safe).
  const { data: configs, error: configsErr } = await db
    .from('feegow_config')
    .select('account_id')
  if (configsErr) {
    return NextResponse.json({ error: configsErr.message }, { status: 500 })
  }

  let confirmedSent = 0
  let npsSent = 0

  for (const row of configs ?? []) {
    const accountId = (row as { account_id: string }).account_id
    try {
      const auditUserId = await resolveAuditUserId(db, accountId)

      // Refresh the local mirror for today + tomorrow so the flags and
      // rows are current (the upsert preserves reminder/nps flags).
      const today = new Date()
      const tomorrow = new Date(today)
      tomorrow.setDate(tomorrow.getDate() + 1)
      await searchAppointments(db, accountId, {
        data_start: toFeegowDate(today),
        data_end: toFeegowDate(tomorrow),
      })

      const tomorrowKey = toFeegowDate(tomorrow)
      const todayKey = toFeegowDate(today)
      const nowHhMm = `${String(today.getHours()).padStart(2, '0')}:${String(
        today.getMinutes()
      ).padStart(2, '0')}`

      const { data: candidates } = await db
        .from('feegow_appointments')
        .select('id, contact_id, data, horario')
        .eq('account_id', accountId)
        .not('contact_id', 'is', null)
        .or(
          `and(data.eq.${tomorrowKey},reminder_sent_at.is.null),and(data.eq.${todayKey},nps_sent_at.is.null)`
        )
        .limit(200)

      for (const appt of candidates ?? []) {
        const a = appt as {
          id: string
          contact_id: string
          data: string
          horario: string | null
        }
        const horario = (a.horario ?? '').slice(0, 5)

        // Conversation of the contact (one per contact convention).
        const { data: conv } = await db
          .from('conversations')
          .select('id')
          .eq('account_id', accountId)
          .eq('contact_id', a.contact_id)
          .limit(1)
        const conversationId = conv?.[0]?.id
        if (!conversationId) continue

        const { data: contact } = await db
          .from('contacts')
          .select('name')
          .eq('id', a.contact_id)
          .maybeSingle()
        const name = (contact?.name as string | undefined) ?? 'paciente'

        if (a.data === tomorrowKey) {
          const pretty = tomorrowKey.split('-').reverse().join('/')
          await engineSendText({
            accountId,
            userId: auditUserId,
            conversationId,
            contactId: a.contact_id,
            text:
              `Olá, ${name}! 😊\n\nPassando para confirmar sua consulta amanhã:\n` +
              `📅 ${pretty} às ${horario}\n\nVocê confirma a presença?`,
          })
          await db
            .from('feegow_appointments')
            .update({ reminder_sent_at: new Date().toISOString() })
            .eq('id', a.id)
          confirmedSent++
          continue
        }

        if (a.data === todayKey && horario && horario <= nowHhMm) {
          await engineSendText({
            accountId,
            userId: auditUserId,
            conversationId,
            contactId: a.contact_id,
            text:
              `Olá, ${name}! 😊\n\nEsperamos que sua consulta tenha sido ótima.\n\n` +
              'De 0 a 10, quanto você recomendaria a Biomed Nutrologia para um amigo ou familiar?\n\n' +
              'Sua opinião é muito importante para nós.',
          })
          await db
            .from('feegow_appointments')
            .update({ nps_sent_at: new Date().toISOString() })
            .eq('id', a.id)
          npsSent++
        }
      }
    } catch (err) {
      console.error('[feegow-reminders] account failed:', err)
    }
  }

  return NextResponse.json({ confirmed_sent: confirmedSent, nps_sent: npsSent })
}
