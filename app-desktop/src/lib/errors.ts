// Error text helpers for the UI. The Rust layer reports short English texts
// ("network: timeout after 20000 ms (https://host/path)"); the user sees German.

import { LockFailure } from './bridge';

/** True when the user closed a system dialog (e.g. the Android file picker) without choosing. */
export function isUserCancel(e: unknown): boolean {
  const text = e instanceof Error ? e.message : String(e);
  return /cancel+ed/i.test(text) && /user cancel/i.test(text);
}

/** German text for a failed app lock call; empty when the user cancelled it. */
export function lockErrorText(e: unknown): string {
  if (!(e instanceof LockFailure)) return germanError(e);
  switch (e.code) {
    case 'wrong_password': return 'Das Kennwort stimmt nicht.';
    case 'wait': return 'Zu viele falsche Eingaben.';
    case 'damaged': return 'Die Schutzdatei dieses Geräts ist beschädigt oder fehlt. Damit lassen sich die Einträge nicht mehr öffnen.';
    case 'too_short': return 'Das Kennwort braucht mindestens 8 Zeichen.';
    case 'cancelled': return '';
    case 'invalidated': return 'Auf diesem Gerät haben sich die Fingerabdrücke geändert. Bitte das Kennwort eingeben und den Fingerabdruck in den Einstellungen neu einschalten.';
    case 'finger_lockout': return 'Zu viele Versuche mit dem Fingerabdruck. Bitte das Kennwort eingeben.';
    case 'failed': return `Das hat nicht geklappt: ${germanError(e)}`;
  }
}

/** Readable German text for an error thrown by the bridge or the sync core. */
export function germanError(e: unknown): string {
  // The NAS commands reject with { message, fingerprint }, already in German.
  const own = (e as { message?: unknown } | null)?.message;
  const text = typeof own === 'string' ? own : String(e);
  const net = /^network: (.*?)(?: \((.*)\))?$/.exec(text);
  if (net) {
    const where = net[2] ? ` (${net[2]})` : '';
    if (/^timeout/.test(net[1])) return `Zeitüberschreitung: der Server antwortet nicht${where}`;
    if (/^connection failed/.test(net[1])) return `Verbindung fehlgeschlagen${where}`;
    if (/certificate/i.test(net[1])) return `Das Zertifikat des Servers wird nicht als vertrauenswürdig akzeptiert${where}`;
    if (/^reading the response/.test(net[1])) return `Die Antwort des Servers konnte nicht gelesen werden${where}`;
  }
  if (/backup not available while connected/.test(text)) {
    return 'Mit verbundenem Server ist die Sicherung gesperrt, damit dessen Daten das Gerät nicht verlassen.';
  }
  if (/wrong passphrase or not a LiVault backup/.test(text)) {
    return 'Die Passphrase stimmt nicht oder die Datei ist keine LiVault-Sicherung.';
  }
  if (/unsupported backup format/.test(text)) {
    return 'Diese Datei ist keine LiVault-Sicherung oder stammt aus einer neueren Version.';
  }
  if (/update check failed/i.test(text)) return `Update-Suche fehlgeschlagen: ${text.replace(/^.*update check failed:?\s*/i, '')}`;
  return text;
}
