// ============================================================
// GET /api/v1/feegow/catalog/[kind] — catálogos Feegow (scope: feegow:read)
//
// kinds: professionals | specialties | procedures | statuses |
//        motives | channels | units | locals
//
// Filtros (opcionais, conforme o kind):
//   professionals: ativo, unidade_id, especialidade_id
//   procedures:    unidade_id, paciente_id, tipo_procedimento,
//                  especialidade_id, profissional_id, tabela_id
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  FEEGOW_CATALOG_KINDS,
  getCatalog,
  type CatalogParams,
  type FeegowCatalogKind,
} from '@/lib/feegow/service';
import { numParam, toFeegowErrorResponse } from '@/lib/feegow/http';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ kind: string }> }
) {
  try {
    const apiCtx = await requireApiKey(request, 'feegow:read');
    const { kind } = await params;

    if (!(FEEGOW_CATALOG_KINDS as readonly string[]).includes(kind)) {
      return fail(
        'bad_request',
        `Unknown catalog kind '${kind}' — use one of: ${FEEGOW_CATALOG_KINDS.join(', ')}`,
        400
      );
    }

    const url = new URL(request.url);
    const filters: CatalogParams = {
      ativo:
        (numParam(url.searchParams.get('ativo')) as 0 | 1 | null) ?? undefined,
      unidade_id: numParam(url.searchParams.get('unidade_id')) ?? undefined,
      especialidade_id:
        numParam(url.searchParams.get('especialidade_id')) ?? undefined,
      profissional_id:
        numParam(url.searchParams.get('profissional_id')) ?? undefined,
      paciente_id: numParam(url.searchParams.get('paciente_id')) ?? undefined,
      tipo_procedimento:
        numParam(url.searchParams.get('tipo_procedimento')) ?? undefined,
      tabela_id: numParam(url.searchParams.get('tabela_id')) ?? undefined,
    };

    const { data, from_cache } = await getCatalog(
      apiCtx.supabase,
      apiCtx.accountId,
      kind as FeegowCatalogKind,
      filters
    );
    return ok({ kind, from_cache, data });
  } catch (err) {
    return toFeegowErrorResponse(err) ?? toApiErrorResponse(err);
  }
}
