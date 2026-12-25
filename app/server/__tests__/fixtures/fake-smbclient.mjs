#!/usr/bin/env node
// Stand-in for smbclient: the "share" is the folder in FAKE_SMB_ROOT, every
// call is logged to FAKE_SMB_LOG. FAKE_SMB_FAIL makes all calls fail.
import * as fs from 'fs';
import * as path from 'path';

const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
const option = name => args[args.indexOf(name) + 1];
const credentials = fs.readFileSync(option('-A'), 'utf8');
const mode = fs.statSync(option('-A')).mode & 0o777;
fs.appendFileSync(process.env.FAKE_SMB_LOG, `${JSON.stringify({ args, credentials, mode })}\n`);

const fail = status => {
  console.log(`session setup failed: ${status}`);
  process.exit(1);
};
if (process.env.FAKE_SMB_FAIL) fail(process.env.FAKE_SMB_FAIL);
if (!credentials.includes('password = geheim-nas')) fail('NT_STATUS_LOGON_FAILURE');

const root = path.join(process.env.FAKE_SMB_ROOT, args.includes('-D') ? option('-D') : '');
if (!fs.existsSync(root)) fail('NT_STATUS_OBJECT_NAME_NOT_FOUND');
const [, verb, first, second] = /^(\w+) "([^"]+)"(?: "([^"]+)")?$/.exec(option('-c'));
const remote = name => path.join(root, name);
if (verb === 'ls') {
  const names = fs.readdirSync(root).filter(n => n.startsWith('livault-'));
  if (names.length === 0) {
    console.log('NT_STATUS_NO_SUCH_FILE listing \\livault-*');
    process.exit(1);
  }
  names.forEach(n => console.log(`  ${n}      A     1024  Wed Dec 23 02:00:00 2026`));
}
if (verb === 'put') {
  fs.copyFileSync(first, remote(second));
  if (process.env.FAKE_SMB_CORRUPT) fs.appendFileSync(remote(second), 'x');
}
if (verb === 'get') fs.copyFileSync(remote(first), second);
if (verb === 'rename') fs.existsSync(remote(second)) ? fail('NT_STATUS_OBJECT_NAME_COLLISION') : fs.renameSync(remote(first), remote(second));
if (verb === 'del') fs.unlinkSync(remote(first));
