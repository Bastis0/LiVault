// Outgoing mail: configuration, login and sending. The configuration is in the
// database, the password in the secrets file (see offsite/secrets.ts).
import nodemailer from 'nodemailer';
import { readSecrets, writeSecrets, type TargetSecret } from '../offsite/secrets.js';
import { getSetting, setSetting } from '../settings.js';

export const SECURITY = ['tls', 'starttls', 'none'] as const;

export interface MailConfig {
  host: string;
  port: number;
  security: (typeof SECURITY)[number];
  /** Empty: the mail server needs no login. */
  username: string;
  from: string;
}

export interface MailInput {
  config?: Record<string, unknown>;
  /** Empty or missing: keep the stored one, if server and account are unchanged. */
  password?: unknown;
}

/**
 * recipient: this address is refused for good. later: this address, for now.
 * server: nothing can be sent, no point in trying the next recipient.
 */
export class MailError extends Error {
  constructor(message: string, public scope: 'recipient' | 'later' | 'server' = 'server') {
    super(message);
  }
}

export const isAddress = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 254 && /^[^\s@<>"',;:()[\]\\]+@[^\s@<>"',;:()[\]\\]+$/.test(value);

const text = (value: unknown) => String(value ?? '').trim();

export const checkMailConfig = (input: Record<string, unknown>): MailConfig => {
  const config = {
    host: text(input.host), port: Number(input.port), security: input.security as MailConfig['security'],
    username: text(input.username), from: text(input.from),
  };
  if (!/^[A-Za-z0-9.\-:]{1,253}$/.test(config.host)) throw new MailError('Bitte den Namen oder die Adresse des Mailservers eingeben, ohne „smtp://".');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new MailError('Der Port muss zwischen 1 und 65535 liegen.');
  if (!SECURITY.includes(config.security)) throw new MailError('Bitte die Verschlüsselung auswählen.');
  // eslint-disable-next-line no-control-regex -- control characters could break out of the login
  if (config.username.length > 254 || /[\x00-\x1f]/.test(config.username)) throw new MailError('Der Benutzername ist ungültig.');
  if (!isAddress(config.from)) throw new MailError('Bitte eine gültige Absenderadresse eingeben.');
  return config;
};

/** The configuration may come from a restored backup; the password never goes to another server. */
const bindingOf = ({ host, port, security, username }: MailConfig) =>
  JSON.stringify([host.toLowerCase(), port, security, username]);

export const readMailConfig = (): MailConfig | null => {
  try {
    return checkMailConfig(JSON.parse(getSetting('mail_config') ?? ''));
  } catch {
    return null;
  }
};

const storedSecret = (config: MailConfig): TargetSecret | undefined => {
  const secret = readSecrets().mail;
  return secret?.boundTo === bindingOf(config) ? secret : undefined;
};

export const isPasswordSet = (config: MailConfig | null) => !!config && !!storedSecret(config)?.password;

const resolveInput = (input: MailInput) => {
  const config = checkMailConfig(input.config ?? {});
  const password = typeof input.password === 'string' && input.password ? input.password : storedSecret(config)?.password;
  if (config.username && !password) throw new MailError('Bitte das Kennwort für den Mailserver eingeben.');
  return { config, secret: { boundTo: bindingOf(config), password: config.username ? password! : '' } };
};

/** Without `needsLogin` a missing password is no error: turning off must work after a restore elsewhere. */
export const saveMailConfig = (input: MailInput, needsLogin: boolean) => {
  const config = checkMailConfig(input.config ?? {});
  if (needsLogin || input.password || storedSecret(config)) {
    writeSecrets({ ...readSecrets(), mail: resolveInput(input).secret });
  }
  setSetting('mail_config', JSON.stringify(config));
};

interface SmtpError extends Error { code?: string; command?: string; responseCode?: number }

/** Own wording: answers of the server could contain anything. */
const translate = (error: SmtpError, config: MailConfig): MailError => {
  const code = error.responseCode ? ` (Code ${error.responseCode})` : '';
  if (error.command === 'RCPT TO') {
    return (error.responseCode ?? 0) >= 500
      ? new MailError(`Der Mailserver lehnt die Empfängeradresse ab${code}.`, 'recipient')
      : new MailError(`Der Mailserver nimmt die Mail gerade nicht an${code}.`, 'later');
  }
  if (error.command === 'API' && error.code === 'EENVELOPE') return new MailError('Die Empfängeradresse ist ungültig.', 'recipient');
  if (/certificate|self[- ]signed|altnames|unable to verify/i.test(error.message)) {
    return new MailError('Dem Zertifikat des Mailservers wird nicht vertraut. Steht im Zertifikat ein anderer Name, diesen als Server eintragen.');
  }
  // Often about the content for this one user (spam filter), the others must still get theirs.
  if (error.command === 'DATA' && error.responseCode) return new MailError(`Der Mailserver hat die Mail nicht angenommen${code}.`, 'later');
  if (error.command === 'MAIL FROM') return new MailError(`Der Mailserver lehnt den Absender ab${code}.`);
  switch (error.code) {
    case 'EAUTH': return new MailError(`Der Mailserver lehnt die Anmeldung ab${code}. Bitte Benutzername und Kennwort prüfen.`);
    case 'ETLS': return new MailError(config.security === 'starttls'
      ? 'Der Mailserver bietet kein STARTTLS an oder die Verschlüsselung kam nicht zustande.'
      : 'Die verschlüsselte Verbindung zum Mailserver kam nicht zustande. Passt der Port zur Verschlüsselung?');
    case 'EMESSAGE': return new MailError(`Der Mailserver hat die Mail nicht angenommen${code}.`);
    default: return new MailError(`Der Mailserver ${config.host}:${config.port} ist nicht erreichbar oder antwortet nicht wie erwartet.`);
  }
};

const connect = ({ config, secret }: { config: MailConfig; secret: TargetSecret }) => {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.security === 'tls',
    // Without requireTLS a missing STARTTLS would silently mean plain text.
    requireTLS: config.security === 'starttls',
    ignoreTLS: config.security === 'none',
    ...(config.username ? { auth: { user: config.username, pass: secret.password } } : {}),
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  const attempt = async (task: () => Promise<unknown>) => {
    try {
      await task();
    } catch (err) {
      throw translate(err as SmtpError, config);
    }
  };
  return {
    verify: () => attempt(() => transport.verify()),
    send: (to: string, subject: string, body: string) => {
      if (!isAddress(to)) return Promise.reject(new MailError('Die Empfängeradresse ist ungültig.', 'recipient'));
      return attempt(() => transport.sendMail({
        from: { name: 'LiVault', address: config.from }, to: { name: '', address: to }, subject, text: body,
        headers: { 'Auto-Submitted': 'auto-generated' },
      }));
    },
  };
};

export type Mailer = ReturnType<typeof connect>;

/** The mail server as it is set up; fails where only the database was copied to. */
export const storedMailer = (): Mailer => {
  const config = readMailConfig();
  if (!config) throw new MailError('Es ist kein Mailserver eingerichtet.');
  const secret = storedSecret(config);
  if (!secret) throw new MailError('Auf diesem Server ist kein Zugang zum Mailserver gespeichert. Bitte das Kennwort neu eingeben und speichern.');
  return connect({ config, secret });
};

/** Sends with the given, unsaved values; true if they are what is stored. */
export const sendTestMail = async (input: MailInput, to: string): Promise<boolean> => {
  const resolved = resolveInput(input);
  await connect(resolved).send(to, 'LiVault: Testmail', 'Der Mailversand von LiVault funktioniert.\n');
  return JSON.stringify(resolved.config) === JSON.stringify(readMailConfig()) &&
    storedSecret(resolved.config)?.password === resolved.secret.password;
};
