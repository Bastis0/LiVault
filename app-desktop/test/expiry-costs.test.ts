// View "Läuft bald ab", notice above the list and cost overview (app/src/shared/expiry.ts, costs.ts).
import { describe, expect, it } from 'vitest';
import { costOverview, perMonth } from '../../app/src/shared/costs';
import { isNoticeDue, noticeKeys, parseHidden, soonLicenses } from '../../app/src/shared/expiry';
import { DAY_MS } from '../../app/src/shared/visuals';

const today = Date.UTC(2027, 0, 1);
const inDays = (n: number) => new Date(today + n * DAY_MS).toISOString().slice(0, 10);
const entry = (days: number, extra = {}) => ({ description: `T${days}`, expiry_date: inDays(days), ...extra });

describe('ending soon', () => {
  it('lists the next 60 days, next date first', () => {
    const list = [entry(59), entry(-1), entry(0), entry(60), entry(7), entry(3, { is_archived: 1 }), { description: 'ohne' }];
    expect(soonLicenses(list, today).map((l) => l.description)).toEqual(['T0', 'T7', 'T59']);
  });

  it('the notice comes back for a new entry, the last week and a new date', () => {
    const keys = (days: number[], at = today) => noticeKeys(days.map((d) => ({ key: `k${d}`, license: entry(d) })), at);
    expect(keys([-1, 31, 60])).toEqual([]);
    const hidden = keys([20, 30]);
    expect(hidden).toHaveLength(2);
    expect(isNoticeDue(keys([20, 30]), hidden)).toBe(false);
    expect(isNoticeDue(keys([20]), hidden)).toBe(false);
    expect(isNoticeDue(keys([20, 30, 31], today + DAY_MS), hidden)).toBe(true);
    expect(isNoticeDue(keys([20], today + 12 * DAY_MS), hidden)).toBe(false);
    expect(isNoticeDue(keys([20], today + 13 * DAY_MS), hidden)).toBe(true);
    expect(isNoticeDue(noticeKeys([{ key: 'k20', license: entry(25) }], today), hidden)).toBe(true);
  });

  it('survives a damaged store', () => {
    for (const bad of [null, '', '{', '{}', '5']) expect(parseHidden(bad)).toEqual([]);
    expect(parseHidden('["a",1]')).toEqual(['a']);
  });
});

describe('costs', () => {
  const abo = (price: number | null, cycle: string | null, extra = {}) =>
    ({ license_type: 'subscription', price_cents: price, billing_cycle: cycle, currency: 'EUR', category: 'Büro', vendor: 'A', ...extra });
  const kauf = (price: number | null, date: string | null, extra = {}) =>
    ({ license_type: 'purchase', price_cents: price, purchase_date: date, currency: 'EUR', ...extra });

  it('adds up running subscriptions per year, by category and vendor', () => {
    const { currencies: [eur], missing } = costOverview([
      abo(999, 'monthly'), abo(5000, 'yearly', { category: 'Sicherheit' }), abo(100, 'monthly', { vendor: '', expiry_date: inDays(0) }),
      abo(100000, 'yearly', { expiry_date: inDays(-1) }), abo(100000, 'yearly', { is_archived: 1 }),
    ], today);
    expect(eur).toMatchObject({ currency: 'EUR', subscriptions: 3, yearCents: 11988 + 5000 + 1200 });
    expect(eur.byCategory).toEqual([{ name: 'Büro', yearCents: 13188 }, { name: 'Sicherheit', yearCents: 5000 }]);
    expect(eur.byVendor).toEqual([{ name: 'A', yearCents: 16988 }, { name: '', yearCents: 1200 }]);
    expect(missing).toEqual({ price: 0, cycle: 0, type: 0 });
    expect(perMonth(5000)).toBe(417);
  });

  it('adds up purchases per year, archived ones as well', () => {
    const { currencies: [eur] } = costOverview([
      kauf(1000, '2025-05-01'), kauf(500, '01.06.2025', { is_archived: 1, expiry_date: inDays(-9) }),
      kauf(0, '2026-01-01'), kauf(700, null, { license_type: 'lifetime' }),
    ], today);
    expect(eur.purchases).toEqual([
      { year: 2026, count: 1, cents: 0 }, { year: 2025, count: 2, cents: 1500 }, { year: null, count: 1, cents: 700 },
    ]);
  });

  it('keeps currencies apart and reports what it cannot count', () => {
    const { currencies, missing } = costOverview([
      kauf(100, '2026-01-01', { currency: 'USD' }), kauf(100, '2026-01-01', { currency: null }),
      kauf(null, '2026-01-01'), abo(null, 'yearly'), abo(100, null), { price_cents: 100 }, {},
    ], today);
    expect(currencies.map((c) => c.currency)).toEqual(['EUR', 'USD']);
    expect(missing).toEqual({ price: 3, cycle: 1, type: 1 });
  });
});
