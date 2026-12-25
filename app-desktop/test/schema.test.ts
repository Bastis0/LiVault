import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { migrate } from '../../clients/core/src/schema';
import { LICENSE_FIELDS } from '../../clients/core/src/types';
import type { SqlStore } from '../../clients/core/src/store';

const flat = (sql: string) => sql.replace(/\s+/g, ' ').replace(/\( /g, '(').trim();

describe('schema.sql', () => {
  it('has the same tables and indexes as the client core', async () => {
    const executed: string[] = [];
    const store = {
      transaction: (run: () => Promise<unknown>) => run(),
      exec: async (sql: string) => void executed.push(sql),
      // Every column exists already, as in a new database.
      query: async (sql: string) => (sql.includes('table_info') ? LICENSE_FIELDS.map((name) => ({ name })) : [{ n: 1 }]),
    } as unknown as SqlStore;
    await migrate(store);
    const core = executed.filter((sql) => sql.startsWith('CREATE') && !sql.startsWith('CREATE TRIGGER')).map((sql) => flat(sql.replace('IF NOT EXISTS ', '')));

    const file = readFileSync(new URL('../src-tauri/src/schema.sql', import.meta.url), 'utf8');
    const rust = file.replace(/^--.*$/gm, '').split(';').map((sql) => flat(sql.replace('main.', ''))).filter(Boolean);
    expect(rust).toEqual(core);
  });
});
