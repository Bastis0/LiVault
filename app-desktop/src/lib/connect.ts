// Connect helpers for the desktop UI: a stable, per-installation device name
// (kept in the keyring, no Rust command needed) and a German, human-readable
// error message for the connect dialog.
import { ApiError, NetworkError } from '../../../clients/core/src/http';
import type { SecretStore } from '../../../clients/core/src/secrets';

const DEVICE_NAME_KEY = 'device_name';

/**
 * Draws the random eight-hex-character suffix of the device name from the
 * WebView's Web Crypto (randomUUID's first segment is exactly 8 hex chars).
 */
export function randomDeviceSuffix(): string {
  return crypto.randomUUID().slice(0, 8);
}

/** True on Android (told apart by the WebView's user agent). */
export function isAndroid(): boolean {
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
}

/** Shown in the device list of the server. */
export function devicePlatform(agent = navigator.userAgent): 'android' | 'windows' | 'linux' {
  if (/Android/i.test(agent)) return 'android';
  return /Windows/i.test(agent) ? 'windows' : 'linux';
}

/** `android` on Android, `desktop` elsewhere. */
function devicePrefix(): string {
  return isAndroid() ? 'android' : 'desktop';
}

/**
 * Returns the stored device name; on the very first call it generates the
 * suggested `<android|desktop>-<8 hex>` name, which the connect dialog shows as an
 * editable prefill. It is persisted only after a successful connect.
 */
export async function getOrCreateDeviceName(secrets: SecretStore): Promise<string> {
  const stored = await secrets.get(DEVICE_NAME_KEY);
  if (stored) return stored;
  return `${devicePrefix()}-${randomDeviceSuffix()}`;
}

/** Persists the (possibly edited) device name once a connect has succeeded. */
export async function rememberDeviceName(secrets: SecretStore, name: string): Promise<void> {
  await secrets.set(DEVICE_NAME_KEY, name.trim());
}

/** Human-readable message for connect failures; the dialog shows it locally. */
export function formatConnectError(err: unknown): string {
  if (err instanceof ApiError) return `Serverfehler ${err.status}: ${err.message}`;
  if (err instanceof NetworkError) return `Netzwerkfehler: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}
