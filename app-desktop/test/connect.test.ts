// Tests for the desktop connect helpers: device-name generation/persistence
// and the German error formatting used by the connect dialog.
import { describe, expect, it } from 'vitest';
import { ApiError, NetworkError } from '../../clients/core/src/http';
import { MemorySecretStore } from '../../clients/core/src/secrets';
import {
  devicePlatform,
  formatConnectError,
  getOrCreateDeviceName,
  randomDeviceSuffix,
  rememberDeviceName,
} from '../src/lib/connect.ts';

describe('device name', () => {
  it('suggests desktop-<8 hex> on the first call', async () => {
    const secrets = new MemorySecretStore();
    const name = await getOrCreateDeviceName(secrets);
    expect(name).toMatch(/^desktop-[0-9a-f]{8}$/);
    // Nothing was persisted by the lookup itself.
    expect(await secrets.get('device_name')).toBeNull();
  });

  it('reuses the stored device name', async () => {
    const secrets = new MemorySecretStore();
    await secrets.set('device_name', 'desktop-abc12345');
    expect(await getOrCreateDeviceName(secrets)).toBe('desktop-abc12345');
  });

  it('persists the edited name via rememberDeviceName', async () => {
    const secrets = new MemorySecretStore();
    const suggested = await getOrCreateDeviceName(secrets);
    await rememberDeviceName(secrets, `${suggested}-edited`);
    expect(await secrets.get('device_name')).toBe(`${suggested}-edited`);
    expect(await getOrCreateDeviceName(secrets)).toBe(`${suggested}-edited`);
  });

  it('draws a fresh 8-hex suffix each call', () => {
    const a = randomDeviceSuffix();
    const b = randomDeviceSuffix();
    expect(a).toMatch(/^[0-9a-f]{8}$/);
    expect(b).toMatch(/^[0-9a-f]{8}$/);
    // 8 hex chars are too little to be a full UUID segment.
    expect(a.includes('-')).toBe(false);
    expect(a).not.toBe(b);
  });
});

describe('devicePlatform', () => {
  it.each([
    ['Mozilla/5.0 (Linux; Android 16; SM-S928B) AppleWebKit/537.36', 'android'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/143.0', 'windows'],
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15', 'linux'],
  ])('%s', (agent, platform) => expect(devicePlatform(agent)).toBe(platform));
});

describe('formatConnectError', () => {
  it('names the status for ApiError', () => {
    const text = formatConnectError(new ApiError(401, 'ungültige Anmeldedaten'));
    expect(text).toBe('Serverfehler 401: ungültige Anmeldedaten');
  });

  it('marks network failures as transport errors', () => {
    const text = formatConnectError(new NetworkError('connection refused'));
    expect(text).toBe('Netzwerkfehler: connection refused');
  });

  it('keeps plain error messages and stringifies the rest', () => {
    expect(formatConnectError(new Error('Invalid server URL'))).toBe('Invalid server URL');
    expect(formatConnectError('kaputt')).toBe('kaputt');
  });
});
