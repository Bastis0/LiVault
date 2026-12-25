// WebDAV target over HTTPS. The TLS connection is opened and checked first, so
// the password is only sent to a server whose certificate is trusted.
import * as fs from 'fs';
import type { IncomingMessage } from 'http';
import * as https from 'https';
import * as net from 'net';
import { pipeline } from 'stream/promises';
import * as tls from 'tls';
import { OffsiteError, ownFiles, type RemoteStore } from './store.js';

export interface WebdavConfig {
  url: string;
  username: string;
}

/** The certificate is unknown; the administrator may confirm its fingerprint. */
export class CertificateError extends OffsiteError {
  constructor(public fingerprint: string) {
    super('Das Zertifikat des NAS ist nicht bekannt oder hat sich geändert. Bitte die Verbindung testen und den Fingerabdruck bestätigen.');
  }
}

const IDLE_TIMEOUT_MS = 60 * 1000;

export const checkWebdavConfig = (input: Record<string, unknown>): WebdavConfig => {
  const username = String(input.username ?? '').trim();
  let url: URL;
  try {
    url = new URL(String(input.url ?? '').trim());
  } catch {
    throw new OffsiteError('Bitte eine vollständige WebDAV-Adresse angeben, zum Beispiel https://nas:5006/sicherung.');
  }
  if (url.protocol !== 'https:') throw new OffsiteError('WebDAV ist nur über https möglich, sonst ginge das Kennwort unverschlüsselt durchs Netz.');
  if (url.username || url.password || url.search || url.hash) throw new OffsiteError('Die Adresse darf keine Zugangsdaten oder Zusätze enthalten.');
  if (!username || /[:\p{Cc}]/u.test(username)) throw new OffsiteError('Bitte einen gültigen Benutzernamen angeben.');
  return { url: url.href.replace(/\/*$/, '/'), username };
};

const connect = (url: URL, trusted: string | undefined, done: (err: Error | null, socket?: tls.TLSSocket) => void) => {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const socket = tls.connect({
    host,
    port: Number(url.port || 443),
    ...(net.isIP(host) ? {} : { servername: host }),
    ALPNProtocols: ['http/1.1'],
    // Checked right below, before anything is sent.
    rejectUnauthorized: false,
  });
  const failed = (err: Error) => done(err);
  socket.setTimeout(IDLE_TIMEOUT_MS, () => socket.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
  socket.once('error', failed);
  socket.once('secureConnect', () => {
    socket.off('error', failed);
    const { fingerprint256 } = socket.getPeerCertificate();
    if (trusted ? fingerprint256 === trusted : socket.authorized) return done(null, socket);
    socket.destroy();
    done(new CertificateError(fingerprint256));
  });
};

const describeStatus = (status: number) => {
  if (status === 401) return 'Anmeldung am NAS abgelehnt. Benutzername und Kennwort prüfen.';
  if (status === 403) return 'Der NAS-Benutzer darf in diesem Ordner nicht schreiben.';
  if (status === 404 || status === 409) return 'Der Ordner oder die Datei wurde auf dem NAS nicht gefunden.';
  if (status === 507) return 'Auf dem NAS ist kein Platz mehr.';
  if (status === 405 || status === 501) return 'Unter dieser Adresse antwortet kein WebDAV-Dienst.';
  if (status >= 300 && status < 400) return 'Die Adresse leitet weiter. Bitte die endgültige WebDAV-Adresse eintragen.';
  return `Das NAS meldet einen Fehler (HTTP ${status}).`;
};

export const webdavStore = (config: WebdavConfig, password: string, fingerprint?: string): RemoteStore => {
  const base = new URL(config.url);
  const authorization = `Basic ${Buffer.from(`${config.username}:${password}`).toString('base64')}`;
  const address = (name: string) => new URL(encodeURIComponent(name), base);

  const send = async (
    method: string,
    url: URL,
    options: { headers?: Record<string, string>; file?: string; body?: string } = {}
  ): Promise<IncomingMessage> => {
    const length = options.file ? fs.statSync(options.file).size : Buffer.byteLength(options.body ?? '');
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const request = https.request(url, {
          method,
          headers: { Authorization: authorization, 'Content-Length': length, Connection: 'close', ...options.headers },
          createConnection: (_options, callback) => {
            connect(url, fingerprint, callback as (err: Error | null, socket?: tls.TLSSocket) => void);
            return undefined;
          },
        }, resolve);
        request.once('error', reject);
        if (options.file) pipeline(fs.createReadStream(options.file), request).catch(reject);
        else request.end(options.body);
      });
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.resume();
        throw new OffsiteError(describeStatus(status));
      }
      return response;
    } catch (err) {
      if (err instanceof OffsiteError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      throw new OffsiteError(`Das NAS ist per WebDAV nicht erreichbar${code ? ` (${code})` : ''}.`);
    }
  };

  const text = async (response: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  };

  return {
    async list() {
      const body = '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>';
      return ownFiles(await text(await send('PROPFIND', base, { body, headers: { Depth: '1', 'Content-Type': 'application/xml' } })));
    },
    async put(localFile, name) {
      await text(await send('PUT', address(name), { file: localFile, headers: { 'Content-Type': 'application/octet-stream' } }));
    },
    async get(name, localFile) {
      await pipeline(await send('GET', address(name)), fs.createWriteStream(localFile, { mode: 0o600 }));
    },
    async rename(from, to) {
      await text(await send('MOVE', address(from), { headers: { Destination: address(to).href, Overwrite: 'T' } }));
    },
    async remove(name) {
      await text(await send('DELETE', address(name)));
    },
  };
};
