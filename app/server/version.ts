// Server version for the UI: prefers the VERSION stamp written by
// install.sh/update.sh (/opt/livault/VERSION), falls back to the app's
// package.json version in development. LIVAULT_VERSION_FILE overrides the
// path so tests can point it at an isolated temp file.
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function currentVersion(): { version: string; source: 'file' | 'package' } {
  const file = process.env.LIVAULT_VERSION_FILE || path.join(__dirname, '..', '..', 'VERSION');
  try {
    const v = String(fs.readFileSync(file, 'utf8')).trim();
    if (v) return { version: v, source: 'file' };
  } catch {
    // no stamp (development checkout or older install) -> fall through
  }
  return { version: process.env.npm_package_version || 'Entwicklung', source: 'package' };
}
