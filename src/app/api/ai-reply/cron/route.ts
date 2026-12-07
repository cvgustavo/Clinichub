import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import {
  drainDueAiReplies,
  requeueStalledAiReplies,
} from '@/lib/ai/reply-queue'

/**
 * Drain due `ai_reply_queue` rows. Meant to be hit on a schedule
 * (crontab on the VM) — requires the same shared secret as
 * /api/automations/cron via the `x-cron-secret` header
 * (`AUTOMATION_CRON_SECRET`).
 *
 * This is the durability backstop for the inline fast-path: rows whose
 * in-process claim never happened (process died mid-debounce, lost
 * claim race, claim retry window closed) are drained here, and rows
 * stuck in 'processing' past the stall threshold are requeued. The
 * claim step is the lock, so overlapping invocations can't
 * double-process a row.
 */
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

  const requeued = await requeueStalledAiReplies()
  const processed = await drainDueAiReplies()

  return NextResponse.json({ processed, requeued })
}
