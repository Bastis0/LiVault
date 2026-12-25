import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, closeTestDb, testDbPath } from './helpers.js';
import { getDb, initDatabase, DB_PATH } from '../database.js';

describe('test infrastructure', () => {
  beforeAll(() => createTestDb());
  afterAll(() => closeTestDb());

  it('runs against an isolated temp database', () => {
    expect(DB_PATH).toBe(testDbPath);
    const users = (getDb().prepare('SELECT COUNT(*) AS c FROM users') as any).get() as { c: number };
    expect(users.c).toBeGreaterThanOrEqual(1); // Default-Admin angelegt
  });

  it('supports idempotent re-initialization of the default schema', () => {
    // initDatabase() darf nach createTestDb() erneut aufgerufen werden, ohne zu fehlschlagen
    expect(() => initDatabase()).not.toThrow();
    const groups = (getDb().prepare('SELECT COUNT(*) AS c FROM groups') as any).get() as { c: number };
    expect(groups.c).toBeGreaterThanOrEqual(1); // Default-Gruppen vorhanden
  });
});
