// SMB target through Debian's smbclient. Every operation is one call, because
// smbclient only reports the result of the last command of a list.
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OffsiteError, ownFiles, type RemoteStore } from './store.js';

export interface SmbConfig {
  server: string;
  share: string;
  folder: string;
  username: string;
}

const TIMEOUT_MS = 10 * 60 * 1000;

const program = () => process.env.LIVAULT_SMBCLIENT || 'smbclient';

// smbclient -c has its own syntax (quotes, semicolons, "!" runs a shell
// command), so everything that reaches a command or argument is an allowlist.
const SERVER = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const NAME = /^[\p{L}\p{N}_$][\p{L}\p{N}_$ .-]{0,99}$/u;

export const checkSmbConfig = (input: Record<string, unknown>): SmbConfig => {
  const text = (key: string) => String(input[key] ?? '').trim();
  const server = text('server').replace(/^[\\/]+/, '');
  const share = text('share').replace(/^[\\/]+|[\\/]+$/g, '');
  const parts = text('folder').split(/[\\/]+/).filter(Boolean);
  const username = text('username');
  if (!SERVER.test(server)) throw new OffsiteError('Bitte einen gültigen Servernamen oder eine IP-Adresse angeben.');
  if (!NAME.test(share)) throw new OffsiteError('Der Name der Freigabe fehlt oder enthält unzulässige Zeichen.');
  if (!parts.every(part => NAME.test(part) && !part.endsWith('.'))) throw new OffsiteError('Der Ordner enthält unzulässige Zeichen.');
  if (!username || /[\p{Cc}]/u.test(username)) throw new OffsiteError('Bitte einen Benutzernamen angeben.');
  return { server, share, folder: parts.join('/'), username };
};

const MESSAGES: [RegExp, string][] = [
  [/LOGON_FAILURE|WRONG_PASSWORD|ACCOUNT_/, 'Anmeldung am NAS abgelehnt. Benutzername und Kennwort prüfen.'],
  [/ACCESS_DENIED|MEDIA_WRITE_PROTECTED/, 'Der NAS-Benutzer darf in diesem Ordner nicht schreiben.'],
  [/BAD_NETWORK_NAME/, 'Die Freigabe gibt es auf dem NAS nicht.'],
  [/OBJECT_NAME_NOT_FOUND|OBJECT_PATH_NOT_FOUND|NOT_A_DIRECTORY|NO_SUCH_FILE/, 'Der Ordner oder die Datei wurde auf dem NAS nicht gefunden.'],
  [/DISK_FULL|QUOTA/, 'Auf dem NAS ist kein Platz mehr.'],
  [/PROTOCOL|NOT_SUPPORTED|CONNECTION_RESET|CONNECTION_DISCONNECTED/, 'Das NAS bietet kein SMB 3 an.'],
  [/HOST_UNREACHABLE|NETWORK_UNREACHABLE|IO_TIMEOUT|CONNECTION_REFUSED|NOT_FOUND|UNSUCCESSFUL/, 'Das NAS ist nicht erreichbar.'],
];

const describe = (output: string) => {
  const status = /NT_STATUS_(\w+)/.exec(output)?.[1];
  const known = status && MESSAGES.find(([pattern]) => pattern.test(status));
  return (known ? known[1] : 'Die Übertragung per SMB ist fehlgeschlagen.') + (status ? ` (${status})` : '');
};

export const smbAvailable = () => new Promise<boolean>(resolve => {
  execFile(program(), ['--version'], { timeout: 5000 }, err => resolve(!err));
});

export const smbStore = (config: SmbConfig, password: string): RemoteStore => {
  if (/[\r\n\0]/.test(password)) throw new OffsiteError('Das Kennwort enthält unzulässige Zeichen.');

  const run = async (command: string, cwd?: string): Promise<string> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-smb-'));
    try {
      // A file, because arguments are visible to every user in the process list.
      const credentials = path.join(dir, 'credentials');
      const [domain, account] = config.username.includes('\\') ? config.username.split('\\', 2) : ['', config.username];
      fs.writeFileSync(
        credentials,
        `username = ${account}\npassword = ${password}\n${domain ? `domain = ${domain}\n` : ''}`,
        { mode: 0o600 }
      );
      const args = [
        `//${config.server}/${config.share}`,
        '-A', credentials,
        '-m', 'SMB3',
        // Plain SMB3 would mean 3.1.1 and lock out a NAS that speaks 3.0.
        '--option=client min protocol=SMB3_00',
        ...(config.folder ? ['-D', config.folder] : []),
        '-c', command,
      ];
      return await new Promise<string>((resolve, reject) => {
        execFile(program(), args, { cwd: cwd ?? dir, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
          const output = `${stdout}\n${stderr}`;
          if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
            reject(new OffsiteError('Auf dem Server fehlt das Programm smbclient.'));
          } else if (err?.killed) {
            reject(new OffsiteError('Das NAS antwortet nicht (Zeitüberschreitung).'));
          } else if (err || /NT_STATUS_/.test(output)) {
            reject(Object.assign(new OffsiteError(describe(output)), { output }));
          } else {
            resolve(output);
          }
        });
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  return {
    async list() {
      try {
        return ownFiles(await run('ls "livault-*"'));
      } catch (err) {
        // An empty folder; a missing folder fails with a different status.
        if (/NT_STATUS_NO_SUCH_FILE/.test((err as { output?: string }).output ?? '')) return [];
        throw err;
      }
    },
    async put(localFile, name) {
      await run(`put "${path.basename(localFile)}" "${name}"`, path.dirname(localFile));
    },
    async get(name, localFile) {
      await run(`get "${name}" "${path.basename(localFile)}"`, path.dirname(localFile));
    },
    async rename(from, to) {
      await run(`rename "${from}" "${to}"`);
    },
    async remove(name) {
      await run(`del "${name}"`);
    },
  };
};
