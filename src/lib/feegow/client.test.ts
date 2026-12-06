import { describe, expect, it } from 'vitest';

import {
  FeegowNotConfiguredError,
  digitsOnly,
  feegowClient,
  feegowTokenExpiresAt,
  fromFeegowDate,
  toFeegowDate,
} from './client';

describe('toFeegowDate', () => {
  it('formats ISO dates as dd-mm-YYYY', () => {
    expect(toFeegowDate('2026-12-05')).toBe('05-12-2026');
    expect(toFeegowDate('2026-01-02')).toBe('02-01-2026');
  });

  it('pads day and month', () => {
    expect(toFeegowDate('2026-03-09')).toBe('09-03-2026');
  });

  it('rejects invalid dates', () => {
    expect(() => toFeegowDate('not-a-date')).toThrow(/Invalid date/);
  });
});

describe('fromFeegowDate', () => {
  it('converts dd-mm-YYYY to ISO', () => {
    expect(fromFeegowDate('05-12-2026')).toBe('2026-12-05');
    expect(fromFeegowDate('02-01-2026')).toBe('2026-01-02');
  });

  it('passes ISO through unchanged', () => {
    expect(fromFeegowDate('2026-12-05')).toBe('2026-12-05');
  });

  it('rejects malformed values', () => {
    expect(() => fromFeegowDate('05/12/2026')).toThrow(/Invalid Feegow date/);
  });
});

describe('digitsOnly', () => {
  it('strips formatting from phones and CPFs', () => {
    expect(digitsOnly('+55 (11) 97458-4321')).toBe('5511974584321');
    expect(digitsOnly('123.456.789-00')).toBe('12345678900');
  });
});

describe('feegowTokenExpiresAt', () => {
  it('returns null when the token is absent', () => {
    expect(feegowTokenExpiresAt()).toBeNull();
  });

  it('returns null for a malformed token', () => {
    process.env.FEEGOW_TOKEN = 'not-a-jwt';
    expect(feegowTokenExpiresAt()).toBeNull();
    delete process.env.FEEGOW_TOKEN;
  });
});

describe('FeegowNotConfiguredError', () => {
  it('carries a stable name', () => {
    const err = new FeegowNotConfiguredError();
    expect(err.name).toBe('FeegowNotConfiguredError');
  });
});

describe('no-deletion rule', () => {
  // REGRA DE NEGÓCIO: nada de exclusões no banco do Feegow. Este
  // teste falha se alguém adicionar um método destrutivo ao client.
  it('exposes no destructive operations against Feegow', () => {
    const methods = Object.keys(feegowClient).filter(
      (k) => k !== 'tokenExpiresAt'
    );
    expect(methods.length).toBeGreaterThan(0);
    for (const key of methods) {
      expect(key).not.toMatch(/delete|remove|destroy|purge|erase/i);
    }
  });
});
