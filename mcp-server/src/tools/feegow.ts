// ============================================================
// Feegow tools — clinic scheduling (opt-in via WACRM_ENABLE_FEEGOW).
//
// Thin wrappers over /api/v1/feegow/* on the wacrm instance. Reads
// are safe; the booking/cancel/reschedule tools mutate the clinic
// agenda and are enforced server-side by the API key's feegow:write
// scope (the same key scope discipline as message sends).
//
// Dates on the Feegow wire are dd-mm-YYYY, times HH:MM:SS. `valor`
// is in CENTAVOS (35000 = R$ 350,00) and must be 0 for plano=1.
// ============================================================

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WacrmClient } from '../client.js';
import { handle, jsonResult } from './shared.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;

const CATALOG_KINDS = z.enum([
  'professionals',
  'specialties',
  'procedures',
  'statuses',
  'motives',
  'channels',
  'units',
  'locals',
]);

const DDMM = z
  .string()
  .regex(/^\d{2}-\d{2}-\d{4}$/, 'must be dd-mm-YYYY (e.g. 15-12-2026)');
const TIME = z
  .string()
  .regex(/^\d{2}:\d{2}:\d{2}$/, 'must be HH:MM:SS in 24h format');

export function registerFeegowTools(
  server: McpServer,
  client: WacrmClient
): void {
  server.registerTool(
    'feegow_health',
    {
      title: 'Feegow health',
      description:
        'Check the Feegow integration status: whether the deployment token is configured, when it expires, and the account settings (unidade, local, canal). Call this first to confirm Feegow is available.',
      inputSchema: {},
      annotations: { ...READ_ONLY, title: 'Feegow health' },
    },
    handle(async () => jsonResult(await client.feegowHealth()))
  );

  server.registerTool(
    'feegow_list_catalog',
    {
      title: 'List Feegow catalog',
      description:
        'List a Feegow catalog: professionals (with embedded specialties), specialties, procedures (with price in centavos), appointment statuses, cancel/reschedule motives, channels, units, or locals. Optional numeric filters: ativo (0|1), unidade_id, especialidade_id, profissional_id, paciente_id, tipo_procedimento, tabela_id. Use this to discover the ids needed to search slots and book.',
      inputSchema: {
        kind: CATALOG_KINDS.describe('Catalog to list.'),
        ativo: z.union([z.literal(0), z.literal(1)]).optional(),
        unidade_id: z.number().int().optional(),
        especialidade_id: z.number().int().optional(),
        profissional_id: z.number().int().optional(),
        paciente_id: z.number().int().optional(),
        tipo_procedimento: z.number().int().optional(),
        tabela_id: z.number().int().optional(),
      },
      annotations: { ...READ_ONLY, title: 'List Feegow catalog' },
    },
    handle(async (args) =>
      jsonResult(
        await client.feegowCatalog(args.kind, {
          ativo: args.ativo,
          unidade_id: args.unidade_id,
          especialidade_id: args.especialidade_id,
          profissional_id: args.profissional_id,
          paciente_id: args.paciente_id,
          tipo_procedimento: args.tipo_procedimento,
          tabela_id: args.tabela_id,
        })
      )
    )
  );

  server.registerTool(
    'feegow_get_available_slots',
    {
      title: 'Get available slots',
      description:
        'List available appointment slots in the clinic agenda for a procedure (tipo=P) or specialty (tipo=E) in a date range. Dates dd-mm-YYYY. Requires procedimento_id OR especialidade_id; profissional_id/unidade_id/convenio_id optional. Returns one row per (professional, local, date) with the free times.',
      inputSchema: {
        procedimento_id: z
          .number()
          .int()
          .optional()
          .describe('Procedure id (tipo P).'),
        especialidade_id: z
          .number()
          .int()
          .optional()
          .describe('Specialty id (tipo E).'),
        profissional_id: z
          .number()
          .int()
          .optional()
          .describe('Restrict to one professional.'),
        unidade_id: z
          .number()
          .int()
          .optional()
          .describe('Unit id (0 = main unit).'),
        convenio_id: z.number().int().optional().describe('Insurance id.'),
        data_start: DDMM.describe('Start date dd-mm-YYYY.'),
        data_end: DDMM.describe('End date dd-mm-YYYY.'),
      },
      annotations: { ...READ_ONLY, title: 'Get available slots' },
    },
    handle(async (args) =>
      jsonResult(
        await client.feegowSlots({
          procedimento_id: args.procedimento_id,
          especialidade_id: args.especialidade_id,
          profissional_id: args.profissional_id,
          unidade_id: args.unidade_id,
          convenio_id: args.convenio_id,
          data_start: args.data_start,
          data_end: args.data_end,
        })
      )
    )
  );

  server.registerTool(
    'feegow_ensure_patient',
    {
      title: 'Ensure Feegow patient',
      description:
        'Ensure a patient exists in Feegow (finds by local cache or CPF, creates when a name is provided). Call before booking. Returns paciente_id and whether it was created. phone in E.164 or digits; cpf 11 digits; data_nascimento yyyy-mm-dd.',
      inputSchema: {
        phone: z
          .string()
          .optional()
          .describe('WhatsApp phone (E.164 or digits).'),
        contact_id: z
          .string()
          .optional()
          .describe('wacrm contact UUID to link.'),
        nome: z
          .string()
          .optional()
          .describe('Full name — required if the patient must be created.'),
        cpf: z.string().optional().describe('CPF, 11 digits.'),
        data_nascimento: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'yyyy-mm-dd')
          .optional(),
        genero: z.enum(['M', 'F']).optional(),
        email: z.string().email().optional(),
      },
      annotations: { title: 'Ensure Feegow patient' },
    },
    handle(async (args) =>
      jsonResult(
        await client.feegowEnsurePatient({
          phone: args.phone,
          contact_id: args.contact_id,
          nome: args.nome,
          cpf: args.cpf,
          data_nascimento: args.data_nascimento,
          genero: args.genero,
          email: args.email,
        })
      )
    )
  );

  server.registerTool(
    'feegow_create_appointment',
    {
      title: 'Create Feegow appointment',
      description:
        'Book an appointment in the clinic agenda. Requires paciente_id (use feegow_ensure_patient first), profissional_id, especialidade_id, procedimento_id, data dd-mm-YYYY, horario HH:MM:SS, valor in CENTAVOS (plano=1 must send 0). The horario MUST be exactly one of the times feegow_get_available_slots returned for that professional, local, and date — the server rejects anything outside the grid (no retroactive bookings either). A 409 conflict means the slot was just taken — re-check slots and offer alternatives. Never invent or split time slots.',
      inputSchema: {
        paciente_id: z.number().int(),
        profissional_id: z.number().int(),
        especialidade_id: z.number().int(),
        procedimento_id: z.number().int(),
        data: DDMM,
        horario: TIME,
        valor: z.number().int().describe('Price in centavos (plano=1 → 0).'),
        plano: z
          .union([z.literal(0), z.literal(1)])
          .default(0)
          .describe('0 particular, 1 insurance.'),
        local_id: z
          .number()
          .int()
          .optional()
          .describe('Physical local id (defaults to account config).'),
        convenio_id: z.number().int().optional(),
        convenio_plano_id: z.number().int().optional(),
        tabela_id: z.number().int().optional(),
        notas: z.string().optional(),
        celular: z.string().optional(),
        email: z.string().email().optional(),
        contact_id: z
          .string()
          .optional()
          .describe('wacrm contact UUID to link.'),
      },
      annotations: { title: 'Create Feegow appointment' },
    },
    handle(async (args) =>
      jsonResult(
        await client.feegowCreateAppointment({
          paciente_id: args.paciente_id,
          profissional_id: args.profissional_id,
          especialidade_id: args.especialidade_id,
          procedimento_id: args.procedimento_id,
          data: args.data,
          horario: args.horario,
          valor: args.valor,
          plano: args.plano,
          local_id: args.local_id,
          convenio_id: args.convenio_id,
          convenio_plano_id: args.convenio_plano_id,
          tabela_id: args.tabela_id,
          notas: args.notas,
          celular: args.celular,
          email: args.email,
          contact_id: args.contact_id,
        })
      )
    )
  );

  server.registerTool(
    'feegow_search_appointments',
    {
      title: 'Search Feegow appointments',
      description:
        'Search appointments in the clinic agenda by patient, professional, appointment id, date range (dd-mm-YYYY), or status id (comma-separated ok). Useful to confirm or find an appointment before rescheduling/cancelling.',
      inputSchema: {
        paciente_id: z.number().int().optional(),
        profissional_id: z.number().int().optional(),
        agendamento_id: z.number().int().optional(),
        data_start: DDMM.optional(),
        data_end: DDMM.optional(),
        status_id: z.string().optional(),
      },
      annotations: { ...READ_ONLY, title: 'Search Feegow appointments' },
    },
    handle(async (args) =>
      jsonResult(
        await client.feegowListAppointments({
          paciente_id: args.paciente_id,
          profissional_id: args.profissional_id,
          agendamento_id: args.agendamento_id,
          data_start: args.data_start,
          data_end: args.data_end,
          status_id: args.status_id,
        })
      )
    )
  );

  server.registerTool(
    'feegow_cancel_appointment',
    {
      title: 'Cancel Feegow appointment',
      description:
        'Cancel an existing appointment. motivo_id comes from feegow_list_catalog kind=motives (e.g. 1 = requested by patient). Optional obs note.',
      inputSchema: {
        agendamento_id: z.number().int(),
        motivo_id: z.number().int(),
        obs: z.string().optional(),
      },
      annotations: { title: 'Cancel Feegow appointment' },
    },
    handle(async ({ agendamento_id, motivo_id, obs }) =>
      jsonResult(
        await client.feegowCancelAppointment(agendamento_id, { motivo_id, obs })
      )
    )
  );

  server.registerTool(
    'feegow_reschedule_appointment',
    {
      title: 'Reschedule Feegow appointment',
      description:
        'Move an existing appointment to a new date/time. motivo_id from feegow_list_catalog kind=motives. New slot should first be confirmed with feegow_get_available_slots.',
      inputSchema: {
        agendamento_id: z.number().int(),
        motivo_id: z.number().int(),
        data: DDMM,
        horario: TIME,
        obs: z.string().optional(),
      },
      annotations: { title: 'Reschedule Feegow appointment' },
    },
    handle(async ({ agendamento_id, motivo_id, data, horario, obs }) =>
      jsonResult(
        await client.feegowRescheduleAppointment(agendamento_id, {
          motivo_id,
          data,
          horario,
          obs,
        })
      )
    )
  );
}
