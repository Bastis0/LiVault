// The derived expiry date must never win over the date the user entered.
import { describe, expect, it } from 'vitest';
import { daysLeft, formatDay, parseDay } from '../../app/src/shared/visuals';

describe('expiry date shown', () => {
  const today = Date.UTC(2026, 11, 25);
  it('follows the entered date when an older version left the derived one behind', () => {
    expect(daysLeft({ expiry_date: '2026-12-31', expiry_date_norm: '2020-01-31' }, today)).toBe(6);
  });
  it('reads imported dates with a time', () => {
    expect(formatDay('3.12.2017 14:05:09')).toBe('03.12.2017');
    expect(parseDay('03.12.2017x')).toBeNull();
  });
});
