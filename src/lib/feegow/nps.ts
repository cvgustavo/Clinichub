/** NPS sai 10 horas depois do horário da consulta, não no minuto em que ela acaba. */
export const NPS_DELAY_MS = 10 * 60 * 60 * 1000
/** Não dispara pesquisa de consulta antiga se o cron ficou parado. */
const NPS_LATE_MS = 36 * 60 * 60 * 1000

export const NPS_MESSAGE = [
  'De 1 a 5, como você avalia sua experiência com a gente?',
  '',
  '5 - Excelente 😍',
  '4 - Bom 🙂',
  '3 - Neutro 😐',
  '2 - Cansativo 😴',
  '1 - Ruim 😠',
  '',
  'Se quiser, conte também uma sugestão.',
  '',
  'Por favor, responda com o número da sua escolha. Agradecemos muito por compartilhar! 💚',
].join('\n')

export function npsDue(
  data: string | null,
  horario: string | null,
  now: Date,
): boolean {
  const start = appointmentStart(data, horario)
  if (!start) return false
  const elapsed = now.getTime() - start.getTime()
  return elapsed >= NPS_DELAY_MS && elapsed <= NPS_LATE_MS
}

function appointmentStart(data: string | null, horario: string | null): Date | null {
  if (!data || !horario) return null
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(data)
    ? data
    : /^\d{2}-\d{2}-\d{4}$/.test(data)
      ? `${data.slice(6, 10)}-${data.slice(3, 5)}-${data.slice(0, 2)}`
      : null
  if (!iso) return null
  const [year, month, day] = iso.split('-').map(Number)
  const [hour, minute] = horario.slice(0, 5).split(':').map(Number)
  if (!year || !month || !day || Number.isNaN(hour)) return null
  return new Date(year, month - 1, day, hour, minute || 0, 0, 0)
}
