import { describe, expect, it } from 'vitest';
import { changedFields, formValues } from '../src/lib/licenseForm';

const stored = {
  description: 'Office', license_type: 'subscription', price_cents: 999, currency: 'USD', billing_cycle: 'monthly',
  two_fa_secret: 'JBSWY3DPEHPK3PXP', two_fa_enabled: 1, status: null, expiry_date: '2027-01-31', expiry_date_norm: '2027-01-31',
};
const edit = (change: object) => {
  const initial = formValues(stored);
  return changedFields({ ...initial, ...change }, initial, false);
};

describe('license form', () => {
  it('writes only what was changed', () => {
    expect(edit({})).toEqual({});
    expect(edit({ notes: ' neu ' })).toEqual({ notes: 'neu' });
  });
  it('keeps values that depend on each other together', () => {
    expect(edit({ expiry_date: '2028-02-01' })).toEqual({ expiry_date: '2028-02-01', expiry_date_norm: '2028-02-01' });
    expect(edit({ expiry_date: '' })).toEqual({ expiry_date: null, expiry_date_norm: null });
    expect(edit({ license_type: 'lifetime' })).toEqual({ license_type: 'lifetime', billing_cycle: null });
    expect(edit({ price_cents: '' })).toEqual({ price_cents: null, currency: null });
    expect(edit({ price_cents: '1.234,5' })).toEqual({ price_cents: 123450, currency: 'USD' });
    expect(edit({ two_fa_secret: '' })).toEqual({ two_fa_secret: null, two_fa_enabled: 0 });
  });
  it('refuses what it cannot read', () => {
    expect(() => edit({ price_cents: 'viel' })).toThrow('Preis');
    expect(() => edit({ two_fa_secret: '!!' })).toThrow('2FA');
  });
  it('fills a new entry with sensible defaults', () => {
    const empty = formValues(null);
    expect(changedFields({ ...empty, description: 'Neu', installed_on: 'PC\n\nPC' }, empty, true)).toMatchObject({
      description: 'Neu', status: 'active', installed_on: 'PC', price_cents: null, currency: null, two_fa_enabled: 0, is_archived: 0, vendor: null,
    });
  });
});
