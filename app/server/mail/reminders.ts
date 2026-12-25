// Daily reminder mails before licenses expire. One run per day at the time the
// administrator chose; if the mail server fails, hourly attempts, then a notice.
import { logAudit } from '../audit.js';
import { hasPermission, isAdminUser } from '../auth.js';
import { getDb as db } from '../database.js';
import { getSetting, setSetting } from '../settings.js';
import { visibleLicenseSql } from '../sync/acl.js';
import { formatDay, termLabel } from '../../src/shared/visuals.js';
import {
  isAddress, isPasswordSet, MailError, readMailConfig, saveMailConfig, sendTestMail, storedMailer, type MailInput,
} from './mailer.js';
import { checkLeads, dueStage, expiryKey, isZone, localTime, parseLeads } from './schedule.js';

export const MAX_ATTEMPTS = 8;
const RETRY_MS = 60 * 60 * 1000;
const DEFAULT_TIME = '08:00';
const DEFAULT_ZONE = 'Europe/Berlin';

/** Survives restarts, otherwise each one would allow new attempts. */
interface Run {
  /** Local day the run belongs to; its attempts may go past midnight. */
  day?: string;
  state?: 'open' | 'done' | 'failed';
  attempts?: number;
  attemptAt?: string;
  error?: string;
  /** Set after the last attempt, cleared once the mail server accepts something again. */
  failedSince?: string;
  sentAt?: string;
  /** Users, or the central address, the mail server refuses. */
  rejected?: string[];
}

const readRun = (): Run => {
  try {
    return JSON.parse(getSetting('mail_run') ?? '') as Run;
  } catch {
    return {};
  }
};
const writeRun = (run: Run) => setSetting('mail_run', JSON.stringify(run));

const isEnabled = () => getSetting('mail_enabled') === '1';
const mailTime = () => getSetting('mail_time') ?? DEFAULT_TIME;
/** Central mailbox, empty if none is set. */
const mailTo = () => getSetting('mail_to') ?? '';
const mailLeads = () => parseLeads(getSetting('mail_leads') ?? null);
const mailZone = () => {
  const zone = getSetting('mail_zone');
  return isZone(zone) ? zone : DEFAULT_ZONE;
};

interface Recipient {
  id: number;
  username: string;
  full_name: string | null;
  email: string;
  reminder_email: string | null;
  reminder_leads: string | null;
  reminder_shared: number | null;
}

/**
 * The account's own address is the default, but not the one the first account is created with.
 * Only administrators may use another one: anybody else could send mail to strangers.
 */
const reminderAddress = (user: { id: number; email: string | null; reminder_email: string | null } | undefined): string => {
  const address = (user && isAdminUser(user.id) && user.reminder_email) || user?.email;
  return isAddress(address) && !/@localhost$/i.test(address) ? address : '';
};

interface DueLicense { id: number; description: string; vendor: string | null; expiry: string; stage: number; days: number }

/** Never the rights of an administrator: they would get everybody's entries. */
const scopeOf = (user: Recipient) => user.reminder_shared
    ? visibleLicenseSql({ userId: user.id, isAdmin: false })
    : { sql: ' AND owner_user_id = ?', params: [user.id] };

interface Mailing {
  to: string;
  /** For the log and the notice if the address is refused. */
  label: string;
  greeting: string;
  footer: string;
  leads: number[];
  scope: ReturnType<typeof scopeOf>;
  sentStages: (licenseId: number, expiry: string) => number[];
  note: (license: DueLicense) => void;
  userId?: number;
}

const userMailing = (user: Recipient): Mailing => ({
  to: reminderAddress(user),
  label: user.username,
  greeting: `Hallo ${oneLine(user.full_name || user.username)},`,
  footer: 'Einstellungen, Mein Konto, Erinnerung per E-Mail',
  leads: parseLeads(user.reminder_leads),
  scope: scopeOf(user),
  sentStages: (id, expiry) => db().prepare('SELECT lead_days FROM sent_reminders WHERE user_id = ? AND license_id = ? AND expiry_date = ?')
    .pluck().all(user.id, id, expiry) as number[],
  note: l => db().prepare('INSERT OR IGNORE INTO sent_reminders (user_id, license_id, expiry_date, lead_days) VALUES (?, ?, ?, ?)')
    .run(user.id, l.id, l.expiry, l.stage),
  userId: user.id,
});

/** Several people may read it: nothing that is private to one user. */
const centralMailing = (to: string): Mailing => ({
  to,
  label: to,
  greeting: 'Hallo,',
  footer: 'Einstellungen, E-Mail (Administratoren)',
  leads: mailLeads(),
  scope: { sql: " AND (visibility = 'group' OR owner_user_id IS NULL)", params: [] },
  sentStages: (id, expiry) => db().prepare('SELECT lead_days FROM sent_central_reminders WHERE license_id = ? AND expiry_date = ?')
    .pluck().all(id, expiry) as number[],
  note: l => db().prepare('INSERT OR IGNORE INTO sent_central_reminders (license_id, expiry_date, lead_days) VALUES (?, ?, ?)')
    .run(l.id, l.expiry, l.stage),
});

const dueLicenses = ({ scope, leads, sentStages }: Mailing, day: string): DueLicense[] => {
  const rows = db().prepare(`
    SELECT id, description, vendor, expiry_date, expiry_date_norm FROM licenses
    WHERE COALESCE(is_deleted, 0) = 0 AND COALESCE(is_archived, 0) = 0 AND COALESCE(expiry_date, '') != ''${scope.sql}
  `).all(...scope.params) as { id: number; description: string; vendor: string | null; expiry_date: string; expiry_date_norm: string | null }[];
  return rows.flatMap(row => {
    const expiry = expiryKey(row);
    if (!expiry) return [];
    const due = dueStage(row, day, leads, sentStages(row.id, expiry));
    return due ? [{ id: row.id, description: row.description, vendor: row.vendor, expiry, ...due }] : [];
  }).sort((a, b) => a.days - b.days || a.description.localeCompare(b.description, 'de'));
};

const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, 150);

/** Name, vendor and date only: mails stay readable in many places. */
const compose = ({ greeting, footer }: Mailing, due: DueLicense[]) => ({
  subject: due.length === 1 ? 'LiVault: 1 Lizenz läuft bald ab' : `LiVault: ${due.length} Lizenzen laufen bald ab`,
  body: [
    greeting, '',
    due.length === 1 ? 'diese Lizenz läuft bald ab:' : 'diese Lizenzen laufen bald ab:', '',
    ...due.map(l => {
      const vendor = oneLine(l.vendor ?? '');
      return `- ${oneLine(l.description)}${vendor ? ` (${vendor})` : ''}: ${formatDay(l.expiry)}, ${termLabel(l.days).replace(/^./, c => c.toLowerCase())}`;
    }), '',
    `Diese Erinnerung kommt von LiVault. Ändern oder abschalten: ${footer}.`, '',
  ].join('\n'),
});

/** Sends what is due. Whoever got their mail is noted at once, so a later failure repeats nothing. */
const sendDue = async (day: string, checkServer: boolean) => {
  const mailer = storedMailer();
  const users = db().prepare(`
    SELECT id, username, full_name, email, reminder_email, reminder_leads, reminder_shared FROM users
    WHERE is_active = 1 AND reminder_enabled = 1 ORDER BY id
  `).all() as Recipient[];
  const central = mailTo();
  const mailings = [
    ...(central ? [centralMailing(central)] : []),
    ...users.filter(user => hasPermission(user.id, 'licenses.view')).map(userMailing),
  ];
  const rejected: string[] = [];
  let sent = 0;
  let deferred: MailError | undefined;
  for (const mailing of mailings) {
    const due = dueLicenses(mailing, day);
    if (due.length === 0) continue;
    const { subject, body } = compose(mailing, due);
    try {
      await mailer.send(mailing.to, subject, body);
    } catch (err) {
      if (!(err instanceof MailError) || err.scope === 'server') throw err;
      if (err.scope === 'recipient') rejected.push(mailing.label);
      else deferred = err;
      continue;
    }
    sent++;
    db().transaction(() => due.forEach(mailing.note))();
    logAudit({
      action: 'mail.reminder.sent', details: `${mailing.label}: ${due.length}`,
      ...(mailing.userId ? { entityType: 'user', entityId: mailing.userId } : {}),
    });
  }
  if (deferred) throw deferred;
  // Nothing to send is no proof that the mail server works again.
  if (sent === 0 && rejected.length === 0 && checkServer) await mailer.verify();
  return { sent, rejected };
};

const attempt = async (previous: Run, now: Date) => {
  // Written first: a crash during the attempt counts as well.
  const run: Run = { ...previous, state: 'open', attempts: (previous.attempts ?? 0) + 1, attemptAt: now.toISOString() };
  writeRun(run);
  // Saving the settings or a restore in the meantime starts over; the result here is outdated then.
  const finish = (result: Run) => {
    const current = readRun();
    if (current.attemptAt === run.attemptAt && current.state === 'open') writeRun(result);
  };
  try {
    const { sent, rejected } = await sendDue(localTime(now, mailZone()).day, !!previous.failedSince);
    finish({
      day: run.day, state: 'done',
      sentAt: sent > 0 ? now.toISOString() : run.sentAt,
      ...(rejected.length > 0 ? { rejected } : {}),
    });
  } catch (err) {
    const error = err instanceof MailError ? err.message : 'Der Versand ist auf einen unerwarteten Fehler gelaufen.';
    console.error(`reminder mail failed (attempt ${run.attempts} of ${MAX_ATTEMPTS}):`, (err as Error).message);
    const givenUp = run.attempts! >= MAX_ATTEMPTS;
    if (givenUp) logAudit({ action: 'mail.reminder.error', details: `${MAX_ATTEMPTS} Versuche: ${error}` });
    finish({ ...run, error, state: givenUp ? 'failed' : 'open', ...(givenUp ? { failedSince: run.failedSince ?? now.toISOString() } : {}) });
  }
};

let running: Promise<void> | null = null;

export const reminderTick = (now = new Date()): Promise<void> => {
  if (running) return running;
  if (!isEnabled()) return Promise.resolve();
  const run = readRun();
  let next: Run | null = null;
  if (run.state === 'open') {
    const waited = run.attemptAt ? now.getTime() - Date.parse(run.attemptAt) : RETRY_MS;
    // A clock that was set back must not stop the attempts.
    if (waited >= RETRY_MS || waited < 0) next = run;
  } else {
    const { day, time } = localTime(now, mailZone());
    if (run.day !== day && time >= mailTime()) next = { ...run, day, attempts: 0, attemptAt: undefined };
  }
  if (!next) return Promise.resolve();
  running = attempt(next, now).finally(() => { running = null; });
  return running;
};

/** After a change by the administrator: an attempt still under way used the old values. */
export const reminderTickNow = async () => {
  await running;
  await reminderTick();
};

/** New attempts right away; the notice stays until one succeeds. */
export const retryReminders = () => {
  const run = readRun();
  if (run.state !== 'open' && run.state !== 'failed') return;
  writeRun({ ...run, state: 'open', attempts: 0, attemptAt: undefined });
};

export interface MailSettingsInput extends MailInput { enabled?: unknown; time?: unknown; zone?: unknown; to?: unknown; leads?: unknown }

export const saveMailSettings = (input: MailSettingsInput, now = new Date()) => {
  const enabled = input.enabled === true;
  const { time, zone } = input;
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new MailError('Bitte eine gültige Uhrzeit wählen.');
  if (!isZone(zone)) throw new MailError('Die Zeitzone ist unbekannt.');
  const to = typeof input.to === 'string' ? input.to.trim() : '';
  if (to ? !isAddress(to) : enabled) throw new MailError('Bitte eine gültige Zieladresse für die Erinnerungen eingeben.');
  const leads = checkLeads(input.leads);
  if (!leads) throw new MailError('Bitte mindestens einen Vorlauf auswählen.');
  saveMailConfig(input, enabled);

  const run = readRun();
  const changed = !isEnabled() || time !== mailTime() || zone !== mailZone();
  setSetting('mail_enabled', enabled ? '1' : '0');
  setSetting('mail_to', to);
  setSetting('mail_leads', leads.join(','));
  setSetting('mail_time', time);
  setSetting('mail_zone', zone);
  if (!enabled) return writeRun({ day: run.day, state: 'done', sentAt: run.sentAt });
  if (run.state === 'open' || run.state === 'failed') return retryReminders();
  // Turned on after the chosen time: start tomorrow, unlike a server that was down at that time.
  const local = localTime(now, zone);
  if (changed && local.time >= time) writeRun({ ...run, day: local.day, state: 'done' });
};

/** With the stored values it proves that the mail server works again. */
export const testMailSettings = async (input: MailInput, to: string) => {
  const isStored = await sendTestMail(input, to);
  if (!isStored || !isEnabled()) return;
  const run = readRun();
  if (!run.error && !run.failedSince) return;
  writeRun({ ...run, state: 'open', attempts: 0, attemptAt: undefined, error: undefined, failedSince: undefined });
};

export const mailState = () => {
  const config = readMailConfig();
  const run = readRun();
  const retrying = isEnabled() && run.state === 'open' && !!run.error && !!run.attemptAt;
  return {
    enabled: isEnabled(),
    config,
    passwordSet: isPasswordSet(config),
    to: mailTo(),
    leads: mailLeads(),
    time: mailTime(),
    zone: getSetting('mail_zone') ?? null,
    sentAt: run.sentAt ?? null,
    error: run.error ?? null,
    attempts: run.attempts ?? 0,
    maxAttempts: MAX_ATTEMPTS,
    failedSince: run.failedSince ?? null,
    nextAttemptAt: retrying ? new Date(Date.parse(run.attemptAt!) + RETRY_MS).toISOString() : null,
    rejected: run.rejected ?? [],
  };
};

/** What the web app shows above the list. The reason is for administrators only. */
export const mailNotice = (userId: number, isAdmin: boolean) => {
  if (!isEnabled()) return null;
  const run = readRun();
  if (isAdmin) {
    if (run.failedSince) return { kind: 'failed', since: run.failedSince, error: run.error ?? null };
    return run.rejected?.length ? { kind: 'rejected', users: run.rejected } : null;
  }
  const wants = db().prepare('SELECT reminder_enabled FROM users WHERE id = ?').pluck().get(userId) === 1;
  return wants && run.failedSince ? { kind: 'failed', since: run.failedSince, error: null } : null;
};

export const userReminders = (userId: number) => {
  const user = db().prepare('SELECT id, email, reminder_email, reminder_enabled, reminder_leads, reminder_shared FROM users WHERE id = ?').get(userId) as
    { id: number; email: string; reminder_email: string | null; reminder_enabled: number | null; reminder_leads: string | null; reminder_shared: number | null } | undefined;
  return {
    available: isEnabled(),
    email: reminderAddress(user),
    canChangeEmail: isAdminUser(userId),
    enabled: user?.reminder_enabled === 1,
    leads: parseLeads(user?.reminder_leads ?? null),
    shared: user?.reminder_shared === 1,
    time: mailTime(),
  };
};

export const saveUserReminders = (userId: number, input: Record<string, unknown>) => {
  const leads = checkLeads(input.leads);
  if (!leads) throw new MailError('Bitte mindestens einen Zeitpunkt auswählen.');
  const enabled = input.enabled === true;
  const current = userReminders(userId);
  const email = typeof input.email === 'string' ? input.email.trim() : current.email;
  if (!current.canChangeEmail && email !== current.email) throw new MailError('Die Adresse ändert ein Administrator unter Benutzer.');
  if (email ? !isAddress(email) : enabled) throw new MailError('Bitte eine gültige Empfängeradresse eingeben.');
  db().prepare(`UPDATE users SET reminder_enabled = ?, reminder_leads = ?, reminder_shared = ?, reminder_email = ?,
    updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(enabled ? 1 : 0, leads.join(','), input.shared === true ? 1 : 0, (current.canChangeEmail && email) || null, userId);
};

export const startReminderScheduler = () => {
  const check = () => {
    try {
      reminderTick().catch(err => console.error('reminder mail failed:', (err as Error).message));
    } catch (err) {
      console.error('reminder mail failed:', (err as Error).message);
    }
  };
  setInterval(check, 60 * 1000).unref();
};
