// Minimal WebDAV server with a self-signed certificate for tests.
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import type { AddressInfo } from 'net';
import * as path from 'path';

export const startWebdav = async (dir: string, account: { username: string; password: string }) => {
  const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=test-nas', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const root = path.join(dir, 'share');
  fs.mkdirSync(root);
  const requests: { method?: string; authorization?: string }[] = [];
  const expected = `Basic ${Buffer.from(`${account.username}:${account.password}`).toString('base64')}`;

  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    requests.push({ method: req.method, authorization: req.headers.authorization });
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer)).on('end', () => {
      const answer = (status: number, body?: string | Buffer) => { res.statusCode = status; res.end(body); };
      if (req.headers.authorization !== expected) return answer(401);
      const file = (url: string) => path.join(root, decodeURIComponent(new URL(url, 'https://x').pathname).replace(/^\/dav\//, ''));
      const target = file(req.url!);
      if (req.method === 'PROPFIND') {
        return answer(207, fs.readdirSync(root).map(n => `<d:href>/dav/${encodeURIComponent(n)}</d:href>`).join(''));
      }
      if (req.method === 'PUT') { fs.writeFileSync(target, Buffer.concat(chunks)); return answer(201); }
      if (!fs.existsSync(target)) return answer(404);
      if (req.method === 'GET') return answer(200, fs.readFileSync(target));
      if (req.method === 'DELETE') { fs.unlinkSync(target); return answer(204); }
      if (req.method === 'MOVE') { fs.renameSync(target, file(req.headers.destination as string)); return answer(201); }
      answer(405);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    root,
    requests,
    url: `https://127.0.0.1:${(server.address() as AddressInfo).port}/dav`,
    fingerprint: new crypto.X509Certificate(fs.readFileSync(cert)).fingerprint256,
    close: () => new Promise(resolve => server.close(resolve)),
  };
};
