// Minimal SMTP server for tests: records what arrives and can refuse on demand.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as tls from 'tls';

export interface ReceivedMail { from: string; to: string[]; data: string; encrypted: boolean }

interface Options {
  /** Empty: the server does not offer STARTTLS. */
  certDir?: string;
  account?: { username: string; password: string };
  pipelining?: boolean;
}

export const startSmtp = async ({ certDir, account, pipelining }: Options = {}) => {
  let secure: { key: Buffer; cert: Buffer } | undefined;
  if (certDir) {
    const [key, cert] = [path.join(certDir, 'smtp-key.pem'), path.join(certDir, 'smtp-cert.pem')];
    // One certificate per folder: two with the same name would be mistaken for each other.
    if (!fs.existsSync(cert)) execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    secure = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  }
  const state = {
    mails: [] as ReceivedMail[],
    connections: 0,
    /** Every AUTH line that arrived, to prove that none was sent in the clear. */
    auth: [] as { line: string; encrypted: boolean }[],
    /** Answer to RCPT TO, null accepts. */
    refuse: (_to: string): string | null => null,
    /** Answer to the content of the mail, null accepts. */
    refuseContent: (_to: string): string | null => null,
    /** Answer to MAIL FROM, null accepts. */
    refuseSender: null as string | null,
  };

  const serve = (socket: net.Socket, encrypted: boolean) => {
    let buffer = '';
    let mail: ReceivedMail | null = null;
    let inData = false;
    const say = (line: string) => socket.write(`${line}\r\n`);
    const onLine = (line: string) => {
      if (inData) {
        if (line !== '.') { mail!.data += `${line}\n`; return; }
        inData = false;
        const refusal = state.refuseContent(mail!.to[0]);
        if (refusal) return say(refusal);
        state.mails.push(mail!);
        return say('250 queued');
      }
      const command = line.toUpperCase();
      if (command.startsWith('EHLO')) {
        const extras = [...(secure && !encrypted ? ['STARTTLS'] : []), ...(account ? ['AUTH PLAIN'] : []), ...(pipelining ? ['PIPELINING'] : [])];
        ['localhost', ...extras].forEach((e, i, all) => say(`250${i === all.length - 1 ? ' ' : '-'}${e}`));
      } else if (command === 'STARTTLS' && secure) {
        say('220 go ahead');
        socket.removeAllListeners('data');
        const upgraded = new tls.TLSSocket(socket, { isServer: true, ...secure });
        upgraded.on('error', () => {});
        serve(upgraded, true);
      } else if (command.startsWith('AUTH PLAIN')) {
        state.auth.push({ line, encrypted });
        const [, username, password] = Buffer.from(line.slice(11), 'base64').toString().split('\0');
        say(username === account?.username && password === account?.password ? '235 ok' : '535 wrong');
      } else if (command.startsWith('MAIL FROM')) {
        mail = null;
        if (state.refuseSender) return say(state.refuseSender);
        mail = { from: /<(.*?)>/.exec(line)![1], to: [], data: '', encrypted };
        say('250 ok');
      } else if (command.startsWith('RCPT TO')) {
        if (!mail) return say('503 need MAIL first');
        const to = /<(.*?)>/.exec(line)![1];
        const refusal = state.refuse(to);
        if (!refusal) mail.to.push(to);
        say(refusal ?? '250 ok');
      } else if (command === 'DATA') {
        if (!mail?.to.length) return say('554 no valid recipients');
        inData = true;
        say('354 go');
      }
      else if (command === 'QUIT') { say('221 bye'); socket.end(); }
      else say('502 unknown command');
    };
    socket.on('error', () => {});
    socket.on('data', chunk => {
      buffer += chunk.toString();
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        onLine(line);
      }
    });
  };

  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    state.connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 test\r\n');
    serve(socket, false);
  });
  const listen = (port: number) => new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  await listen(0);
  const { port } = server.address() as net.AddressInfo;
  const stop = () => new Promise<void>(resolve => { server.close(() => resolve()); sockets.forEach(s => s.destroy()); });
  return { state, port, cert: secure?.cert.toString(), stop, start: () => listen(port) };
};
