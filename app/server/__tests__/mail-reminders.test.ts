import { createTestDb, closeTestDb, testSecretsDir } from './helpers.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as tls from 'tls';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startSmtp } from './fixtures/smtp-server.js';

process.env.JWT_SECRET ||= 'test-secret';
const { app } = await import('../app.js');
const { getDb } = await import('../database.js');
const { getSetting, setSetting } = await import('../settings.js');
const { MAX_ATTEMPTS, mailState, reminderTick, saveMailSettings } = await import('../mail/reminders.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-mail-'));
const PASSWORD = 'geheim-mail';
const HOUR = 60 * 60 * 1000;
let smtp: Awaited<ReturnType<typeof startSmtp>>;
let open: Awaited<ReturnType<typeof startSmtp>>;
const ids: Record<string, number> = {};
const tokens: Record<string, string> = {};

const settings = (extra: Record<string, unknown> = {}, config: Record<string, unknown> = {}) => ({
  enabled: true, time: '08:00', zone: 'Europe/Berlin', to: 'postfach@example.org', leads: [30, 7], password: PASSWORD,
  config: { host: 'localhost', port: smtp.port, security: 'starttls', username: 'livault', from: 'livault@example.org', ...config },
  ...extra,
});
/** Eight o'clock in Berlin in winter is seven o'clock UTC. */
const at = (day: string, time = '07:00:00') => new Date(`${day}T${time}Z`);
const remind = (user: string, leads = '30,7', shared = 0) =>
  getDb().prepare('UPDATE users SET reminder_enabled = 1, reminder_leads = ?, reminder_shared = ? WHERE id = ?').run(leads, shared, ids[user]);
const license = (description: string, expiry: string, owner: string | null, extra: Record<string, unknown> = {}) => {
  const row = { visibility: 'private', is_archived: 0, is_deleted: 0, vendor: 'Muster AG', ...extra };
  return Number(getDb().prepare(`
    INSERT INTO licenses (uuid, description, vendor, license_key, password, two_fa_secret, notes, expiry_date, expiry_date_norm,
      owner_user_id, visibility, is_archived, is_deleted)
    VALUES (lower(hex(randomblob(16))), ?, ?, 'KEY-GEHEIM', 'PW-GEHEIM', 'ZWEIFA-GEHEIM', 'NOTIZ-GEHEIM', ?, ?, ?, ?, ?, ?)
  `).run(description, row.vendor, expiry, expiry, owner && ids[owner], row.visibility, row.is_archived, row.is_deleted).lastInsertRowid);
};
const plain = (data: string) => {
  const [head, ...rest] = data.split('\n\n');
  const body = rest.join('\n\n');
  if (/base64/i.test(head)) return Buffer.from(body, 'base64').toString();
  return Buffer.from(body.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString();
};
const sentTo = () => smtp.state.mails.map(m => m.to[0]);
const as = (user: string, method: 'get' | 'put' | 'post', url: string) =>
  request(app)[method](url).set('Authorization', `Bearer ${tokens[user]}`);

beforeAll(async () => {
  createTestDb();
  smtp = await startSmtp({ certDir: dir, account: { username: 'livault', password: PASSWORD } });
  open = await startSmtp();
  tls.setDefaultCACertificates([...tls.getCACertificates(), smtp.cert!]);
  const hash = bcrypt.hashSync('test-kennwort', 4);
  const add = getDb().prepare('INSERT INTO users (username, email, password_hash, is_active, is_admin) VALUES (?, ?, ?, 1, ?)');
  for (const [name, admin] of [['chef', 1], ['anna', 0], ['ben', 0]] as const) {
    ids[name] = Number(add.run(name, `${name}@example.org`, hash, admin).lastInsertRowid);
    tokens[name] = (await request(app).post('/api/auth/login').send({ username: name, password: 'test-kennwort' })).body.token;
  }
  const group = getDb().prepare("INSERT INTO groups (name) VALUES ('Leser')").run().lastInsertRowid;
  getDb().prepare("INSERT INTO group_permissions (group_id, permission_id) SELECT ?, id FROM permissions WHERE name = 'licenses.view'").run(group);
  for (const name of ['anna', 'ben']) getDb().prepare('INSERT INTO user_groups (user_id, group_id) VALUES (?, ?)').run(ids[name], group);
});
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  getDb().exec("DELETE FROM licenses; DELETE FROM settings WHERE key LIKE 'mail_%'; UPDATE users SET reminder_enabled = 0, reminder_email = NULL, is_active = 1");
  fs.rmSync(testSecretsDir, { recursive: true, force: true });
  smtp.state.mails.length = 0;
  smtp.state.auth.length = 0;
  smtp.state.refuse = () => null;
  smtp.state.refuseSender = null;
  smtp.state.refuseContent = () => null;
  open.state.mails.length = 0;
});
afterAll(async () => {
  await smtp.stop();
  await open.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  closeTestDb();
});

describe('reminder run', () => {
  it('sends one encrypted mail per user without any secret', async () => {
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    remind('anna');
    license('Büro-Paket', '2027-03-31', 'anna');
    license('Virenschutz', '2027-03-05', 'anna');
    license('Von Ben', '2027-03-05', 'ben');
    license('Archiviert', '2027-03-05', 'anna', { is_archived: 1 });
    license('Papierkorb', '2027-03-05', 'anna', { is_deleted: 1 });
    license('Abgelaufen', '2027-02-20', 'anna');
    await reminderTick(at('2027-03-01', '06:59:00'));
    expect(smtp.state.mails).toHaveLength(0);
    await reminderTick(at('2027-03-01'));
    expect(sentTo()).toEqual(['anna@example.org']);
    const [mail] = smtp.state.mails;
    expect(mail).toMatchObject({ from: 'livault@example.org', encrypted: true });
    const text = plain(mail.data);
    expect(text).toContain('- Virenschutz (Muster AG): 05.03.2027, noch 4 Tage\n- Büro-Paket (Muster AG): 31.03.2027, noch 30 Tage');
    expect(mail.data + text).not.toMatch(/GEHEIM|Von Ben|Archiviert|Papierkorb|Abgelaufen/);
    expect(mailState()).toMatchObject({ error: null, failedSince: null, sentAt: at('2027-03-01').toISOString() });
  });

  it('reminds once per stage and starts over after an extension', async () => {
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    remind('anna');
    const id = license('Büro-Paket', '2027-03-31', 'anna');
    for (const day of ['2027-03-01', '2027-03-02', '2027-03-23', '2027-03-24', '2027-03-25', '2027-03-31']) await reminderTick(at(day));
    expect(smtp.state.mails).toHaveLength(2);
    getDb().prepare("UPDATE licenses SET expiry_date = '2028-03-31', expiry_date_norm = '2028-03-31' WHERE id = ?").run(id);
    await reminderTick(at('2027-04-01'));
    expect(smtp.state.mails).toHaveLength(2);
    await reminderTick(at('2028-03-20'));
    expect(smtp.state.mails).toHaveLength(3);
  });

  it('catches up on the same day but starts the next day when turned on late', async () => {
    remind('anna');
    license('Büro-Paket', '2027-03-05', 'anna');
    saveMailSettings(settings(), at('2027-03-01', '14:00:00'));
    await reminderTick(at('2027-03-01', '14:01:00'));
    expect(smtp.state.mails).toHaveLength(0);
    await reminderTick(at('2027-03-02', '12:00:00'));
    expect(smtp.state.mails).toHaveLength(1);
    // Moving the time to later on the same day sends nothing again.
    saveMailSettings(settings({ time: '18:00' }), at('2027-03-02', '12:30:00'));
    license('Neu', '2027-03-05', 'anna');
    await reminderTick(at('2027-03-02', '17:30:00'));
    expect(smtp.state.mails).toHaveLength(1);
  });

  it('includes shared entries on request, for administrators nothing private of others', async () => {
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    license('Annas private', '2027-03-05', 'anna');
    license('Für alle', '2027-03-05', 'anna', { visibility: 'group' });
    license('Ohne Besitzer', '2027-03-05', null);
    const shared = license('Freigegeben', '2027-03-05', 'anna');
    getDb().prepare('INSERT INTO entry_shares (license_id, user_id, can_edit) VALUES (?, ?, 0)').run(shared, ids.ben);
    license('Bens eigene', '2027-03-05', 'ben');
    remind('chef', '30', 1);
    remind('ben', '30', 1);
    await reminderTick(at('2027-03-01'));
    const mails = Object.fromEntries(smtp.state.mails.map(m => [m.to[0], plain(m.data)]));
    expect(Object.keys(mails).sort()).toEqual(['ben@example.org', 'chef@example.org', 'postfach@example.org']);
    // A share with one user does not make an entry public.
    expect(mails['postfach@example.org']).not.toMatch(/Annas private|Freigegeben|Bens eigene/);
    expect(mails['chef@example.org']).toContain('Für alle');
    expect(mails['chef@example.org']).toContain('Ohne Besitzer');
    expect(mails['chef@example.org']).not.toMatch(/Annas private|Freigegeben|Bens eigene/);
    for (const name of ['Für alle', 'Ohne Besitzer', 'Freigegeben', 'Bens eigene']) expect(mails['ben@example.org']).toContain(name);
    expect(mails['ben@example.org']).not.toContain('Annas private');
  });

  it('skips deactivated users and those who may not see licenses', async () => {
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    license('A', '2027-03-05', 'anna');
    license('B', '2027-03-05', 'ben');
    remind('anna');
    remind('ben');
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(ids.anna);
    const groups = getDb().prepare('SELECT group_id FROM user_groups WHERE user_id = ?').pluck().get(ids.ben);
    getDb().prepare('DELETE FROM user_groups WHERE user_id = ?').run(ids.ben);
    await reminderTick(at('2027-03-01'));
    getDb().prepare('INSERT INTO user_groups (user_id, group_id) VALUES (?, ?)').run(ids.ben, groups);
    expect(smtp.state.mails).toHaveLength(0);
  });
});

describe.each([false, true])('failing mail server, pipelining %s', (pipelining) => {
  let previous: typeof smtp;
  beforeAll(async () => {
    previous = smtp;
    if (!pipelining) return;
    smtp = await startSmtp({ certDir: dir, account: { username: 'livault', password: PASSWORD }, pipelining });
  });
  afterAll(async () => {
    if (smtp !== previous) await smtp.stop();
    smtp = previous;
  });

  const setUp = () => {
    remind('anna');
    remind('ben');
    license('A', '2027-03-05', 'anna');
    license('B', '2027-03-05', 'ben');
  };

  it('tries eight times an hour apart, also past midnight, then reports it', async () => {
    setUp();
    saveMailSettings(settings({ time: '22:00' }), at('2027-02-28', '05:00:00'));
    smtp.state.refuseSender = '451 later';
    const before = smtp.state.connections;
    const start = at('2027-03-01', '21:00:00').getTime();
    for (let minute = 0; minute < 20 * 60; minute += 10) {
      await reminderTick(new Date(start + minute * 60_000));
      if (minute === 6 * 60 + 50) {
        expect(mailState()).toMatchObject({ attempts: 7, failedSince: null });
        expect((await as('anna', 'get', '/api/mail/notice')).body.notice).toBeNull();
      }
    }
    // One connection per attempt, not one per user.
    expect(smtp.state.connections - before).toBe(MAX_ATTEMPTS);
    expect(MAX_ATTEMPTS).toBe(8);
    const since = new Date(start + 7 * HOUR).toISOString();
    expect(mailState()).toMatchObject({ attempts: 8, failedSince: since, nextAttemptAt: null });
    expect((await as('chef', 'get', '/api/mail/notice')).body.notice).toMatchObject({ kind: 'failed', since, error: expect.stringMatching(/Absender/) });
    expect((await as('anna', 'get', '/api/mail/notice')).body.notice).toEqual({ kind: 'failed', since, error: null });

    // The next daily run gets new attempts, the notice stays until one succeeds.
    await reminderTick(at('2027-03-02', '21:00:00'));
    expect(mailState()).toMatchObject({ attempts: 1, failedSince: since });
    smtp.state.refuseSender = null;
    await reminderTick(at('2027-03-02', '22:00:00'));
    expect(sentTo()).toEqual(['anna@example.org', 'ben@example.org']);
    expect((await as('chef', 'get', '/api/mail/notice')).body.notice).toBeNull();
  });

  it('counts an unreachable server and says so', async () => {
    setUp();
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    await smtp.stop();
    await reminderTick(at('2027-03-01'));
    expect(mailState()).toMatchObject({ attempts: 1, error: expect.stringMatching(/nicht erreichbar/), nextAttemptAt: at('2027-03-01', '08:00:00').toISOString() });
    await smtp.start();
    await reminderTick(at('2027-03-01', '08:00:00'));
    expect(smtp.state.mails).toHaveLength(2);
    expect(mailState().error).toBeNull();
  });

  it('checks the server after a failure even if nothing is due any more', async () => {
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    setSetting('mail_run', JSON.stringify({ day: '2027-02-28', state: 'failed', attempts: 8, failedSince: 'x', error: 'y' }));
    await reminderTick(at('2027-03-01'));
    expect(mailState()).toMatchObject({ failedSince: null, error: null });
    expect(smtp.state.mails).toHaveLength(0);
  });

  it('repeats nothing for those who already got their mail', async () => {
    setUp();
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    smtp.state.refuse = to => (to.startsWith('ben') ? '451 greylisted' : null);
    await reminderTick(at('2027-03-01'));
    expect(sentTo()).toEqual(['anna@example.org']);
    smtp.state.refuse = () => null;
    await reminderTick(at('2027-03-01', '08:00:00'));
    expect(sentTo()).toEqual(['anna@example.org', 'ben@example.org']);
  });

  it('goes on when only the content for one user is refused', async () => {
    setUp();
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    smtp.state.refuseContent = to => (to.startsWith('anna') ? '554 looks like spam' : null);
    for (let hour = 0; hour < 9; hour++) await reminderTick(new Date(at('2027-03-01').getTime() + hour * HOUR));
    expect(sentTo()).toEqual(['ben@example.org']);
    expect(mailState()).toMatchObject({ attempts: 8, rejected: [], error: expect.stringMatching(/nicht angenommen \(Code 554\)/) });
    expect(mailState().failedSince).not.toBeNull();
  });

  it('goes on after a refused address and names it to the administrator only', async () => {
    setUp();
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    smtp.state.refuse = to => (to.startsWith('anna') ? '550 unknown' : null);
    await reminderTick(at('2027-03-01'));
    await reminderTick(at('2027-03-01', '09:00:00'));
    expect(sentTo()).toEqual(['ben@example.org']);
    expect((await as('chef', 'get', '/api/mail/notice')).body.notice).toEqual({ kind: 'rejected', users: ['anna'] });
    expect((await as('ben', 'get', '/api/mail/notice')).body.notice).toBeNull();
    smtp.state.refuse = () => null;
    await reminderTick(at('2027-03-02'));
    expect(sentTo()).toEqual(['ben@example.org', 'anna@example.org']);
  });

  it('starts over on request and after a working test mail', async () => {
    setUp();
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    const failed = () => setSetting('mail_run', JSON.stringify({ day: '2999-01-01', state: 'failed', attempts: 8, failedSince: 'x', error: 'y' }));
    failed();
    expect((await as('chef', 'post', '/api/mail/retry')).body).toMatchObject({ failedSince: null });
    failed();
    const { config } = settings();
    expect((await as('chef', 'post', '/api/mail/test').send({ config })).body).toEqual({ success: true, to: 'postfach@example.org' });
    expect(mailState().failedSince).toBeNull();
    failed();
    // Values that are not stored prove nothing about the stored ones.
    expect((await as('chef', 'post', '/api/mail/test').send({ config: { ...config, from: 'neu@example.org' } })).status).toBe(200);
    expect(mailState().failedSince).toBe('x');
  });
});

describe('central mailbox', () => {
  it('gets everything that is not private to a user, whoever owns it', async () => {
    saveMailSettings(settings({ leads: [14] }), at('2027-02-28', '05:00:00'));
    license('Gruppe', '2027-03-10', 'anna', { visibility: 'group' });
    license('Altbestand', '2027-03-11', null);
    license('Privat', '2027-03-10', 'ben');
    license('Archiv', '2027-03-10', null, { is_archived: 1 });
    license('Später', '2027-03-20', null);
    await reminderTick(at('2027-03-01'));
    expect(sentTo()).toEqual(['postfach@example.org']);
    const body = plain(smtp.state.mails[0].data);
    expect(body).toContain('Gruppe');
    expect(body).toContain('Altbestand');
    expect(body).not.toMatch(/Privat|Archiv|Später|GEHEIM/);
    // Once per stage, and independent of who reminds themselves.
    remind('anna');
    await reminderTick(at('2027-03-02'));
    expect(sentTo()).toEqual(['postfach@example.org', 'anna@example.org']);
  });

  it('is mandatory for sending and takes the test mail', async () => {
    const put = (extra: object) => as('chef', 'put', '/api/mail').send(settings(extra));
    for (const to of ['', undefined, 'kein', 'a@b.de, c@d.de', 'a@b.de\r\nBcc: c@d.de']) expect((await put({ to })).status).toBe(400);
    expect((await put({ leads: [] })).status).toBe(400);
    expect(getSetting('mail_config')).toBeUndefined();
    expect((await put({ to: ' postfach@example.org ', leads: [7, 60] })).body).toMatchObject({ to: 'postfach@example.org', leads: [60, 7] });
    const { config } = settings();
    const test = (to?: string) => as('chef', 'post', '/api/mail/test').send({ config, to });
    expect((await test('')).body.error).toMatch(/Zieladresse/);
    expect(smtp.state.mails).toHaveLength(0);
    expect((await test('neu@example.org')).body).toEqual({ success: true, to: 'neu@example.org' });
    expect((await test()).body).toEqual({ success: true, to: 'postfach@example.org' });
  });

  it('names the address when the mail server refuses it, users still get theirs', async () => {
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    smtp.state.refuse = to => (to.startsWith('postfach') ? '550 unknown' : null);
    license('Gruppe', '2027-03-05', 'anna', { visibility: 'group' });
    remind('anna');
    await reminderTick(at('2027-03-01'));
    expect(sentTo()).toEqual(['anna@example.org']);
    expect(mailState().rejected).toEqual(['postfach@example.org']);
  });
});

describe('login and encryption', () => {
  const due = () => { remind('anna'); license('A', '2027-03-05', 'anna'); };

  it('never falls back to plain text', async () => {
    due();
    const naked = await startSmtp({ account: { username: 'livault', password: PASSWORD } });
    saveMailSettings(settings({}, { port: naked.port }), at('2027-02-28', '05:00:00'));
    await reminderTick(at('2027-03-01'));
    expect(naked.state.auth).toHaveLength(0);
    expect(naked.state.mails).toHaveLength(0);
    expect(mailState().error).toMatch(/STARTTLS/);
    await naked.stop();
  });

  it('refuses a certificate it does not know', async () => {
    due();
    saveMailSettings(settings({}, { host: '127.0.0.1' }), at('2027-02-28', '05:00:00'));
    await reminderTick(at('2027-03-01'));
    expect(smtp.state.auth).toHaveLength(0);
    expect(mailState().error).toMatch(/Zertifikat/);
  });

  it('reports a refused login', async () => {
    due();
    saveMailSettings(settings({ password: 'falsch' }), at('2027-02-28', '05:00:00'));
    await reminderTick(at('2027-03-01'));
    expect(mailState().error).toMatch(/Anmeldung/);
  });

  it('a copied database sends nothing, not even without a login', async () => {
    due();
    saveMailSettings(settings({}, { host: '127.0.0.1', port: open.port, security: 'none', username: '' }), at('2027-02-28', '05:00:00'));
    fs.rmSync(testSecretsDir, { recursive: true, force: true });
    await reminderTick(at('2027-03-01'));
    expect(open.state.mails).toHaveLength(0);
    expect(mailState().error).toMatch(/kein Zugang/);
    saveMailSettings(settings({}, { host: '127.0.0.1', port: open.port, security: 'none', username: '' }), at('2027-03-01', '07:10:00'));
    await reminderTick(at('2027-03-01', '07:11:00'));
    expect(open.state.mails).toHaveLength(1);
  });

  it('can be turned off without the password, e.g. after a restore elsewhere', async () => {
    due();
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    fs.rmSync(testSecretsDir, { recursive: true, force: true });
    await reminderTick(at('2027-03-01'));
    expect(mailState().error).toMatch(/kein Zugang/);
    expect((await as('chef', 'put', '/api/mail').send(settings({ password: '' }))).status).toBe(400);
    const off = await as('chef', 'put', '/api/mail').send(settings({ enabled: false, password: '' }));
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ enabled: false, passwordSet: false, error: null, failedSince: null });
  });

  it('tries again as soon as corrected settings are saved', async () => {
    due();
    saveMailSettings(settings({ password: 'falsch' }), at('2027-02-28', '05:00:00'));
    setSetting('mail_run', JSON.stringify({ day: '2999-01-01', state: 'failed', attempts: 8, failedSince: 'x', error: 'y' }));
    const still = await as('chef', 'put', '/api/mail').send(settings({ password: 'auch falsch' }));
    expect(still.body).toMatchObject({ attempts: 1, failedSince: 'x', error: expect.stringMatching(/Anmeldung/) });
    expect(still.body.nextAttemptAt).not.toBeNull();
    expect((await as('chef', 'put', '/api/mail').send(settings())).body).toMatchObject({ error: null, failedSince: null });
  });

  it('the password stays with its server', async () => {
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    setSetting('mail_config', JSON.stringify({ ...settings().config, host: 'boese.example.org' }));
    expect(mailState().passwordSet).toBe(false);
    for (const change of [{ host: 'boese.example.org' }, { security: 'none' }, { username: 'x' }]) {
      expect(() => saveMailSettings({ ...settings({}, change), password: '' })).toThrow(/Kennwort/);
    }
  });
});

describe('mail API', () => {
  it.each([['get', '/api/mail'], ['put', '/api/mail'], ['post', '/api/mail/test'], ['post', '/api/mail/retry']] as const)(
    '%s %s is for administrators', async (method, url) => {
      expect((await request(app)[method](url)).status).toBe(401);
      expect((await as('anna', method, url)).status).toBe(403);
    });

  it('stores the settings and never returns the password', async () => {
    const saved = await as('chef', 'put', '/api/mail').send(settings({ time: '17:30' }));
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ enabled: true, passwordSet: true, time: '17:30', zone: 'Europe/Berlin', maxAttempts: 8 });
    expect(JSON.stringify(saved.body)).not.toContain(PASSWORD);
    expect(getDb().prepare('SELECT value FROM settings').pluck().all().join()).not.toContain(PASSWORD);
    expect(JSON.stringify(getDb().prepare('SELECT * FROM audit_log').all())).not.toContain(PASSWORD);
    // Without a new password the stored one stays.
    expect((await as('chef', 'put', '/api/mail').send(settings({ password: '' }))).body.passwordSet).toBe(true);
  });

  it.each([
    [{ time: '25:00' }, {}], [{ time: '8' }, {}], [{ zone: 'Mond' }, {}], [{}, { host: '' }], [{}, { host: 'smtp://x' }],
    [{}, { port: 0 }], [{}, { security: 'ssl' }], [{}, { from: 'kein' }], [{}, { from: 'a@b\r\nBcc: c@d' }],
  ])('refuses %j %j', async (extra, config) => {
    const res = await as('chef', 'put', '/api/mail').send(settings(extra, config));
    expect(res.status).toBe(400);
    expect(getSetting('mail_config')).toBeUndefined();
  });

  it('lets every user choose for themselves, off by default', async () => {
    expect((await as('anna', 'get', '/api/user/reminders')).body)
      .toEqual({ available: false, email: 'anna@example.org', enabled: false, leads: [30, 7], shared: false, time: '08:00', canChangeEmail: false });
    const res = await as('anna', 'put', '/api/user/reminders').send({ enabled: true, leads: [14, 60], shared: true });
    expect(res.body).toMatchObject({ enabled: true, leads: [60, 14], shared: true });
    expect((await as('anna', 'put', '/api/user/reminders').send({ enabled: true, leads: [] })).status).toBe(400);
    expect((await as('ben', 'get', '/api/user/reminders')).body.enabled).toBe(false);
  });

  it('lets only administrators send to another address than that of the account', async () => {
    saveMailSettings(settings(), at('2027-02-28', '05:00:00'));
    const put = (user: string, email: string) => as(user, 'put', '/api/user/reminders').send({ enabled: true, leads: [7], shared: false, email });
    expect((await put('anna', 'fremd@example.com')).status).toBe(400);
    expect((await as('anna', 'get', '/api/user/reminders')).body).toMatchObject({ enabled: false, email: 'anna@example.org', canChangeEmail: false });
    expect((await put('anna', 'anna@example.org')).status).toBe(200);
    expect((await put('chef', ' anna@example.org ')).body).toMatchObject({ email: 'anna@example.org', canChangeEmail: true });
    expect(getDb().prepare("SELECT details FROM audit_log WHERE action = 'user.reminders.update' ORDER BY id DESC").pluck().get()).toBe('enabled, anna@example.org');
    for (const user of ['anna', 'chef']) license(`von ${user} ${'x'.repeat(900)}`, '2027-03-05', user);
    await reminderTick(at('2027-03-01'));
    expect(sentTo()).toEqual(['anna@example.org', 'anna@example.org']);
    expect(plain(smtp.state.mails[0].data)).not.toContain('x'.repeat(200));
    // Without the role the address of the account counts again.
    getDb().prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(ids.chef);
    try {
      expect((await as('chef', 'get', '/api/user/reminders')).body.email).toBe('chef@example.org');
    } finally {
      getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(ids.chef);
    }
  });

  it('demands an address, the built-in one of the first account does not count', async () => {
    const email = getDb().prepare('UPDATE users SET email = ? WHERE id = ?');
    email.run('chef@localhost', ids.chef);
    try {
      const put = (body: object) => as('chef', 'put', '/api/user/reminders').send({ leads: [7], shared: false, ...body });
      expect((await as('chef', 'get', '/api/user/reminders')).body.email).toBe('');
      expect((await put({ enabled: true })).status).toBe(400);
      expect((await put({ enabled: true, email: '' })).status).toBe(400);
      expect((await put({ enabled: true, email: 'a@b.de, c@d.de' })).status).toBe(400);
      expect((await as('chef', 'get', '/api/user/reminders')).body.enabled).toBe(false);
      expect((await put({ enabled: false, email: '' })).status).toBe(200);
    } finally {
      email.run('chef@example.org', ids.chef);
    }
  });
});
