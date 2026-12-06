'use client';

import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { TriangleAlert } from 'lucide-react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

interface FeegowStatus {
  token_configured: boolean;
  token_expires_at: string | null;
  token_expired: boolean;
  token_expiring_soon: boolean;
  token_error: boolean;
}

/**
 * Aviso de token do Feegow vencido/vencendo.
 *
 * O service marca `feegow_config.token_error_at` quando a API Feegow
 * responde 401 (token vencido/revogado em runtime) e este componente
 * consulta `/api/feegow/status` ao montar. Também avisa
 * proativamente quando o `exp` do JWT está a menos de 30 dias.
 *
 * Renders nothing on the happy path — e quando o token nem está
 * configurado (integração desligada de propósito, sem ruído).
 */
export function FeegowTokenAlert() {
  const t = useTranslations('FeegowToken');
  const format = useFormatter();
  const [status, setStatus] = useState<FeegowStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/feegow/status')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: FeegowStatus | null) => {
        if (!cancelled && data) setStatus(data);
      })
      .catch(() => {
        // Sem rede/erro transitório: melhor ficar quieto do que alarmar.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!status) return null;

  // Token vencido (JWT exp no passado) ou revogado em runtime (401).
  const hardFailure = status.token_error || status.token_expired;
  // Vence em < 30 dias mas ainda funciona.
  const expiringSoon = !hardFailure && status.token_expiring_soon;

  if (!hardFailure && !expiringSoon) return null;

  const expiryDate = status.token_expires_at
    ? format.dateTime(new Date(status.token_expires_at), {
        dateStyle: 'medium',
      })
    : null;

  return (
    <Alert
      variant={hardFailure ? 'destructive' : 'default'}
      className={
        hardFailure
          ? 'mb-4'
          : 'mb-4 border-amber-500/50 text-amber-700 dark:text-amber-400'
      }
    >
      <TriangleAlert />
      <AlertTitle>
        {hardFailure ? t('expiredTitle') : t('expiringTitle')}
      </AlertTitle>
      <AlertDescription>
        {hardFailure
          ? t('expiredBody')
          : t('expiringBody', { date: expiryDate ?? '' })}
      </AlertDescription>
    </Alert>
  );
}
