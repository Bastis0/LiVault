// Shared rules for prices, license types, devices, filter and one-time codes.
import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  cycleFromText, deviceList, filterLicenses, filterOptions, formatPrice, installationsLabel, NO_FILTER, parsePrice, priceText, typeFromText,
} from '../../app/src/shared/fields';
import { normalizeTotp, parseTotp, totpCode, totpSecondsLeft } from '../../app/src/shared/totp';
import { subtitleParts } from '../../app/src/shared/visuals';

describe('price', () => {
  it.each([
    ['59,99', 5999], ['59.9', 5990], ['59', 5900], ['59,99 €', 5999], ['EUR 1.234,56', 123456], ['1,234.56 USD', 123456], ['1.234', 123400],
    ['1.234.567,8', 123456780], ["1'234.50", 123450], ['0', 0], ['', null], ['gratis', null], ['-5', null], ['5,999,1', null], ['1.23.45', null],
  ])('reads %s', (text, cents) => {
    expect(parsePrice(text)).toBe(cents);
  });
  it('writes what it reads', () => {
    for (const cents of [0, 5, 999, 123456, 100000000]) expect(parsePrice(priceText(cents))).toBe(cents);
    expect(priceText(null)).toBe('');
    expect(formatPrice(123456, 'EUR').replace(/\s/g, ' ')).toBe('1.234,56 €');
    expect(formatPrice(999, null, 'monthly').replace(/\s/g, ' ')).toBe('9,99 € monatlich');
    expect(formatPrice(null, 'EUR', 'monthly')).toBe('');
    expect(formatPrice(0, 'EUR')).not.toBe('');
  });
});

it('reads types by key and by wording, counts devices', () => {
  expect(['Abo', 'subscription', ' kauf ', 'Dauer', null].map(typeFromText)).toEqual(['subscription', 'subscription', 'purchase', null, null]);
  expect(['Jährlich', 'monthly', 'x'].map(cycleFromText)).toEqual(['yearly', 'monthly', null]);
  expect(deviceList(' PC \r\n\nLaptop\nPC')).toEqual(['PC', 'Laptop']);
  expect([['PC\nLaptop', 3], ['PC', null], ['', 3], ['', 0], [null, null]].map(([a, b]) => installationsLabel(a, b)))
    .toEqual(['2 von 3', '1', 'bis zu 3', '', '']);
});

it('shows the product only if it differs from the name', () => {
  expect(subtitleParts({ description: 'Office', product: ' office ', vendor: 'Microsoft' })).toEqual(['Microsoft']);
  expect(subtitleParts({ description: 'Office', product: 'Word' })).toEqual(['Word']);
});

describe('filter', () => {
  const list = [
    { category: 'Audio', vendor: 'A', license_type: 'purchase' }, { category: ' Audio ', vendor: '', license_type: null }, { category: null, vendor: 'A' },
  ];
  it('combines the fields and finds entries without a value', () => {
    expect(filterLicenses(list, NO_FILTER)).toBe(list);
    expect(filterLicenses(list, { ...NO_FILTER, category: 'Audio' })).toHaveLength(2);
    expect(filterLicenses(list, { ...NO_FILTER, category: 'Audio', vendor: '' })).toEqual([list[1]]);
    expect(filterLicenses(list, { ...NO_FILTER, license_type: '' })).toHaveLength(2);
  });
  it('lists each value once and keeps the chosen one', () => {
    expect(filterOptions(list, 'category')).toEqual(['Audio']);
    expect(filterOptions(list, 'vendor', 'Weg')).toEqual(['A', 'Weg']);
  });
});

describe('one-time codes', () => {
  const RFC = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const RFC256 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA';
  it.each([
    [59, '94287082', '46119246'], [1111111109, '07081804', '68084774'], [1234567890, '89005924', '91819424'], [20000000000, '65353130', '77737706'],
  ])('match RFC 6238 at %i s', (seconds, sha1, sha256) => {
    expect(totpCode(parseTotp(`otpauth://totp/x?secret=${RFC}&digits=8`), seconds * 1000)).toBe(sha1);
    expect(totpCode(parseTotp(`otpauth://totp/x?secret=${RFC256}&digits=8&algorithm=SHA256`), seconds * 1000)).toBe(sha256);
  });
  it('match the platform for keys of any length', () => {
    for (const [name, algorithm] of [['sha1', 'SHA1'], ['sha256', 'SHA256']] as const) {
      for (const length of [1, 20, 55, 63, 64, 65, 130]) {
        const secret = new Uint8Array(length).map((_, i) => (i * 37 + length) & 255);
        const now = 1_700_000_000_000 + length * 30_000;
        const counter = Buffer.alloc(8);
        counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
        const mac = createHmac(name, secret).update(counter).digest();
        const expected = String((mac.readUInt32BE(mac[mac.length - 1] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
        expect(totpCode({ secret, digits: 6, period: 30, algorithm }, now), `${name} ${length}`).toBe(expected);
      }
    }
  });
  it('count down to the next code', () => {
    const totp = parseTotp(RFC);
    expect([0, 29_999, 30_000].map((t) => totpSecondsLeft(totp, t))).toEqual([30, 1, 30]);
  });
  it('store the bare secret unless the account differs', () => {
    expect(normalizeTotp(' jbsw y3dp-ehpk 3pxp ')).toBe('JBSWY3DPEHPK3PXP');
    expect(normalizeTotp('otpauth://totp/Firma:ich@x.de?secret=JBSWY3DPEHPK3PXP&issuer=Firma')).toBe('JBSWY3DPEHPK3PXP');
    const special = normalizeTotp('otpauth://totp/F?secret=JBSWY3DPEHPK3PXP&digits=8&period=60');
    expect(parseTotp(special)).toMatchObject({ digits: 8, period: 60, algorithm: 'SHA1' });
    expect(normalizeTotp(special)).toBe(special);
    expect(normalizeTotp('  ')).toBe('');
  });
  it('refuse what they cannot compute', () => {
    for (const bad of ['0189', 'otpauth://hotp/x?secret=JBSWY3DP&counter=1', 'otpauth://totp/x?secret=JBSWY3DP&algorithm=SHA512', 'otpauth://totp/x', 'otpauth://totp/x?secret=JBSWY3DP&period=0']) {
      expect(() => normalizeTotp(bad), bad).toThrow();
    }
  });
});
