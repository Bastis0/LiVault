// The web app sends snake_case fields, older callers camelCase.
import { createTestDb, closeTestDb } from './helpers.js';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';

const { app } = await import('../app.js');
const { getDb } = await import('../database.js');
const { JWT_SECRET } = await import('../auth.js');
let admin: Record<string, string>;
const row = (name: string) => getDb().prepare('SELECT id, full_name, is_active, is_admin FROM users WHERE username = ?').get(name) as
  { id: number; full_name: string; is_active: number; is_admin: number };

beforeAll(() => {
  createTestDb();
  const { id } = getDb().prepare('SELECT id FROM users WHERE is_admin = 1').get() as { id: number };
  admin = { Authorization: `Bearer ${jwt.sign({ userId: id, username: 'admin' }, JWT_SECRET)}` };
});
afterAll(closeTestDb);

it('creates an active user with name from the fields the web app sends', async () => {
  await request(app).post('/api/users').set(admin)
    .send({ username: 'eva', email: 'e@test', full_name: 'Eva Test', password: 'geheim123', is_active: 1, is_admin: 0 }).expect(201);
  expect(row('eva')).toMatchObject({ full_name: 'Eva Test', is_active: 1, is_admin: 0 });
});

it('keeps the name when the web app saves the user', async () => {
  await request(app).put(`/api/users/${row('eva').id}`).set(admin)
    .send({ email: 'neu@test', full_name: 'Eva Neu', is_active: 1, is_admin: 0 }).expect(200);
  expect(row('eva')).toMatchObject({ full_name: 'Eva Neu', is_active: 1 });
});

it('applies the rights check to is_admin as well', async () => {
  await request(app).post('/api/users').set(admin)
    .send({ username: 'max', email: 'm@test', password: 'geheim123', is_active: 1, is_admin: 1 }).expect(201);
  expect(row('max').is_admin).toBe(1);
});
