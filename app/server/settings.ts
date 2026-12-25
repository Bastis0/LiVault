// Key/value access to the settings table.
import { getDb as db } from './database.js';

export const getSetting = (key: string) => {
  const row = db().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
};

export const setSetting = (key: string, value: string) => {
  db().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
};

export const setDefaultSetting = (key: string, value: string) => {
  db().prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(key, value);
};
