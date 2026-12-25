import process from 'node:process';

const API_BASE = process.env.SMOKE_API_BASE || 'http://localhost:3001/api';
const USER = process.env.SMOKE_USER || 'admin';
const PASS = process.env.SMOKE_PASS || 'admin123';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const request = async (path, options = {}) => {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data?.error || res.statusText;
    throw new Error(`${res.status} ${msg}`);
  }
  return data;
};

const run = async () => {
  console.log(`[smoke] API: ${API_BASE}`);
  const login = await request('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: USER, password: PASS })
  });
  const token = login.token;
  const authed = (path, options = {}) => request(path, {
    ...options,
    headers: {
      ...(options.headers || {}),
      Authorization: `Bearer ${token}`
    }
  });

  const stamp = Date.now();
  const description = `SmokeTest-${stamp}`;

  const created = await authed('/licenses', {
    method: 'POST',
    body: JSON.stringify({
      description,
      product: 'SmokeTest',
      status: 'active',
      is_archived: 0
    })
  });
  const id = created.id;
  console.log(`[smoke] created license ${id}`);

  await authed(`/licenses/${id}`, {
    method: 'PUT',
    body: JSON.stringify({
      description,
      notes: 'smoke update',
      status: 'active',
      is_archived: 0
    })
  });

  await authed(`/licenses/${id}/archive`, { method: 'POST' });
  const archived = await authed('/licenses?view=archive');
  if (!archived.find(l => l.id === id)) {
    throw new Error('archive check failed');
  }
  console.log('[smoke] archive ok');

  await authed(`/licenses/${id}/unarchive`, { method: 'POST' });
  const active = await authed('/licenses');
  if (!active.find(l => l.id === id)) {
    throw new Error('unarchive check failed');
  }
  console.log('[smoke] unarchive ok');

  await authed(`/licenses/${id}`, { method: 'DELETE' });
  await sleep(200);
  await authed(`/licenses/${id}`, { method: 'DELETE' });
  console.log('[smoke] delete ok');

  console.log('[smoke] done');
};

run().catch((err) => {
  console.error('[smoke] failed:', err.message);
  process.exit(1);
});
