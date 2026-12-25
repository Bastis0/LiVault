// Maintenance commands for the shell scripts, run as the service user:
//   counts       four numbers for `livault status`, read-only
//   reset-admin  sets the password of "admin" to ADMIN_PASS, service stopped
import { DB_PATH } from './config.js';
import { openDatabase } from './db-file.js';

const counts = () => {
  const db = openDatabase(DB_PATH, { readonly: true });
  const count = (from: string) => db.prepare(`SELECT COUNT(*) FROM ${from}`).pluck().get();
  console.log([
    count('licenses WHERE is_deleted = 0'), count('licenses WHERE is_deleted = 1'), count('users'), count('attachments')
  ].join(' '));
  db.close();
};

const resetAdmin = async () => {
  const { default: bcrypt } = await import('bcryptjs');
  // Creates the database on a new installation and encrypts an older one.
  const { getDb, initDatabase } = await import('./database.js');
  initDatabase();
  const hash = bcrypt.hashSync(process.env.ADMIN_PASS || 'admin123', 10);
  const updated = getDb().prepare("UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE username = 'admin'").run(hash);
  if (updated.changes === 0) {
    getDb().prepare("INSERT INTO users (username, email, password_hash, full_name, is_admin) VALUES ('admin', 'admin@localhost', ?, 'Administrator', 1)").run(hash);
  }
  console.log(updated.changes === 0 ? 'Admin-User angelegt und Passwort gesetzt.' : 'Admin-Passwort aktualisiert.');
  getDb().close();
};

try {
  const command = process.argv[2];
  if (command === 'counts') counts();
  else if (command === 'reset-admin') await resetAdmin();
  else throw new Error('usage: cli.ts counts | reset-admin');
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
