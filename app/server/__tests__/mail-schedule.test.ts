import { describe, expect, it } from 'vitest';
import { checkLeads, dueStage, expiryKey, isZone, localTime, parseLeads } from '../mail/schedule.js';

describe('local time of the reminder', () => {
  it.each([
    ['2027-01-15T06:59:00Z', '2027-01-15', '07:59'],
    ['2027-01-15T07:00:00Z', '2027-01-15', '08:00'],
    ['2027-07-15T06:00:00Z', '2027-07-15', '08:00'],
    ['2027-01-15T23:30:00Z', '2027-01-16', '00:30'],
    // Clocks go forward at 02:00 on this day.
    ['2027-03-28T01:00:00Z', '2027-03-28', '03:00'],
  ])('%s is %s %s in Berlin', (utc, day, time) => {
    expect(localTime(new Date(utc), 'Europe/Berlin')).toEqual({ day, time });
  });

  it('knows zones', () => {
    expect(isZone('Europe/Berlin')).toBe(true);
    for (const zone of ['Europa/Berlin', '', null, 5]) expect(isZone(zone)).toBe(false);
  });
});

describe('due stages', () => {
  const at = (expiry_date: string, day: string, sent: number[] = [], leads = [30, 7]) =>
    dueStage({ expiry_date }, day, leads, sent)?.stage ?? null;

  it('reminds once per stage', () => {
    expect(at('2027-03-31', '2027-02-28')).toBeNull();
    expect(at('2027-03-31', '2027-03-01')).toBe(30);
    expect(at('2027-03-31', '2027-03-10', [30])).toBeNull();
    expect(at('2027-03-31', '2027-03-24', [30])).toBe(7);
    expect(at('2027-03-31', '2027-03-31', [30, 7])).toBeNull();
  });

  it('sends one reminder for several missed stages and none after the end', () => {
    expect(at('2027-03-31', '2027-03-29')).toBe(7);
    expect(at('2027-03-31', '2027-03-31')).toBe(7);
    expect(at('2027-03-31', '2027-04-01')).toBeNull();
  });

  it('does not repeat itself when the stages change', () => {
    expect(at('2027-03-31', '2027-03-10', [30], [60, 7])).toBeNull();
    expect(at('2027-03-31', '2027-03-28', [7], [30, 14])).toBeNull();
    expect(at('2027-03-31', '2027-03-20', [30], [30, 14])).toBe(14);
  });

  it('reads German dates and ignores unusable ones', () => {
    expect(at('31.03.2027', '2027-03-01')).toBe(30);
    expect(expiryKey({ expiry_date: '31.03.2027' })).toBe('2027-03-31');
    expect(at('unbegrenzt', '2027-03-01')).toBeNull();
    expect(at('', '2027-03-01')).toBeNull();
  });

  it('checks the stages', () => {
    expect(checkLeads([7, 30, 7])).toEqual([30, 7]);
    for (const bad of [[], [0], [366], [1.5], ['7'], '30,7', null, [1, 2, 3, 4, 5, 6, 7]]) expect(checkLeads(bad)).toBeNull();
    expect(parseLeads('60,14')).toEqual([60, 14]);
    expect(parseLeads(null)).toEqual([30, 7]);
    expect(parseLeads('kaputt')).toEqual([30, 7]);
  });
});
