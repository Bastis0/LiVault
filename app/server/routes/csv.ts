// CSV import (preview, full, confirm) and CSV/JSON export.
import { Router } from 'express';
import type { Response } from 'express';
import csvParser from 'csv-parser';
import { Readable } from 'stream';
import { authenticateToken, checkPermission } from '../auth.js';
import { importedCsvValue, sendCsv, toCsv } from '../csv-export.js';
import { getAclUser } from '../sync/acl.js';
import { importCsvLicense, importedDate, importedStatus, listAllVisibleLicenses, type LicenseFieldInput } from '../sync/licensing.js';
import { upload } from '../upload.js';
import { cycleFromText, cycleLabel, parsePrice, priceText, typeFromText, typeLabel } from '../../src/shared/fields.js';

export const csvRouter = Router();

const IMPORT_TEXT_FIELDS = [
  'product', 'version', 'registered_name', 'email', 'license_key', 'additional_key', 'download_url', 'username', 'password',
  'order_number', 'category', 'notes', 'two_fa_secret', 'vendor', 'currency', 'installed_on'
] as const;

/** Entry from one row, whose cells are already sorted by field. */
function importedFields(row: Record<string, unknown>, fallbackName: string): LicenseFieldInput {
  const cell = (name: string) => String(row[name] ?? '').trim();
  const price = parsePrice(row.price_cents);
  // Text such as "gratis" must not get lost without a word.
  const unreadPrice = cell('price_cents') && price === null ? `Preis: ${cell('price_cents')}` : '';
  const cycle = cycleFromText(row.billing_cycle);
  return {
    description: cell('description') || fallbackName,
    ...Object.fromEntries(IMPORT_TEXT_FIELDS.map(name => [name, cell(name)])),
    notes: [cell('notes'), unreadPrice].filter(Boolean).join('\n'),
    purchase_date: importedDate(row.purchase_date),
    expiry_date: importedDate(row.expiry_date),
    status: importedStatus(row.status),
    installations_count: cell('installations_count'),
    two_fa_enabled: cell('two_fa_secret') ? 1 : 0,
    // Only a subscription has a billing cycle.
    license_type: typeFromText(row.license_type) ?? (cycle ? 'subscription' : null),
    price_cents: price,
    billing_cycle: cycle
  };
}

/** The preview stops after 100 rows, so the parser must not get everything at once. */
function* inChunks(content: Buffer, size = 64 * 1024) {
  for (let start = 0; start < content.length; start += size) yield content.subarray(start, start + size);
}

// CSV Import/Export Routes
csvRouter.post('/api/import/csv', authenticateToken, checkPermission('licenses.create'), upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Keine Datei' });

  let delimiter = req.body.delimiter || ';';
  if (delimiter === '\\t') delimiter = '\t';
  
  const results: unknown[] = [];
  const previewLimit = 100; // Für die Vorschau reichen 100 Zeilen
  let count = 0;

  const stream = Readable.from(inChunks(req.file.buffer));
  const parser = csvParser({ separator: delimiter, mapValues: ({ value }) => importedCsvValue(value) });

  stream.pipe(parser)
    .on('data', (data) => {
      if (count < previewLimit) {
        results.push(data);
        count++;
      } else {
        stream.unpipe(parser);
        parser.end();
        stream.destroy();
      }
    })
    .on('end', () => {
      res.json({ preview: results });
    })
    .on('error', (err) => {
      res.status(500).json({ error: err.message });
    });
});

csvRouter.post('/api/import/csv/full', authenticateToken, checkPermission('licenses.create'), upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Keine Datei empfangen.' });
  
  let mappings = {};
  try {
    mappings = JSON.parse(req.body.mappings || '{}');
    if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings)) throw new Error('not an object');
  } catch {
    return res.status(400).json({ error: 'Ungültige Mapping-Daten.' });
  }

  let delimiter = req.body.delimiter || ';';
  if (delimiter === '\\t') delimiter = '\t';

  let importedCount = 0;
  let failedCount = 0;
  const errors: string[] = [];

  const actor = getAclUser(req.user?.userId);
  const stream = Readable.from(inChunks(req.file.buffer));
  const parser = csvParser({
    separator: delimiter,
    mapValues: ({ value }) => importedCsvValue(value),
    mapHeaders: ({ header }) => header.replace(/["']/g, '').replace(/^\uFEFF/, '').trim()
  });

  stream.pipe(parser)
    .on('data', (row) => {
      try {
        const d: Record<string, string> = {};
        Object.entries(mappings).forEach(([dbKey, csvCol]: [string, string]) => {
          if (csvCol && csvCol !== '_ignore') {
            d[dbKey] = String(row[csvCol] || '').trim();
          }
        });

        importCsvLicense(importedFields(d, 'Import ' + new Date().toLocaleDateString('de-DE')), actor);
        importedCount++;
      } catch (err: unknown) {
        failedCount++;
        if (errors.length < 10) errors.push((err as Error).message);
        console.error('Row Import Error:', (err as Error).message);
      }
    })
    .on('end', () => {
      res.json({ imported: importedCount, failed: failedCount, errors });
    })
    .on('error', (err) => {
      console.error('Stream Error:', err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Fehler beim Verarbeiten: ' + err.message });
    });
});

csvRouter.post('/api/import/csv/confirm', authenticateToken, checkPermission('licenses.create'), (req, res) => {
  const { data } = req.body;
  if (!Array.isArray(data)) {
    return res.status(400).json({ error: 'Daten müssen ein Array sein.' });
  }

  let importedCount = 0;
  let failedCount = 0;
  const errors: string[] = [];

  const actor = getAclUser(req.user?.userId);

  data.forEach((row, index) => {
    try {
      importCsvLicense(importedFields(row, 'Importierte Lizenz'), actor);
      importedCount++;
    } catch (err: unknown) {
      const message = (err as Error).message;
      failedCount++;
      console.error(`Import-Fehler Zeile ${index + 1}:`, message);
      errors.push(`Zeile ${index + 1}: ${message}`);
    }
  });

  res.json({ 
    imported: importedCount, 
    failed: failedCount, 
    errors: errors.slice(0, 10) // Nur die ersten 10 Fehler senden
  });
});

const resolveCsvDelimiter = (raw?: string) => {
  if (!raw) return ';';
  if (raw === 'tab') return '\t';
  if (raw.length === 1 && !/["\r\n]/.test(raw)) return raw;
  return ';';
};

const EXPORT_COLUMNS = [
  { id: 'description', title: 'Name' },
  { id: 'product', title: 'Produkt' },
  { id: 'version', title: 'Version' },
  { id: 'registered_name', title: 'Registrierter Name' },
  { id: 'email', title: 'E-Mail-Adresse' },
  { id: 'license_key', title: 'Lizenzschlüssel' },
  { id: 'additional_key', title: 'Zusätzlicher Schlüssel' },
  { id: 'download_url', title: 'Download-URL' },
  { id: 'username', title: 'Benutzername' },
  { id: 'password', title: 'Kennwort' },
  { id: 'purchase_date', title: 'Kaufdatum' },
  { id: 'expiry_date', title: 'Gültig bis' },
  { id: 'order_number', title: 'Bestellnummer' },
  { id: 'category', title: 'Kategorie' },
  { id: 'notes', title: 'Anmerkungen' },
  { id: 'installations_count', title: 'Erlaubte Installationen' },
  { id: 'status', title: 'Status' },
  { id: 'vendor', title: 'Hersteller' },
  { id: 'license_type', title: 'Lizenzart' },
  { id: 'price_cents', title: 'Preis' },
  { id: 'currency', title: 'Währung' },
  { id: 'billing_cycle', title: 'Zahlweise' },
  { id: 'installed_on', title: 'Installiert auf' }
];

const exportLicensesAsCsv = (res: Response, licenses: unknown[], delimiter: string) => {
  const rows = (licenses as Record<string, unknown>[]).map(l => ({
    ...l,
    license_type: typeLabel(l.license_type),
    price_cents: priceText(l.price_cents),
    billing_cycle: cycleLabel(l.billing_cycle)
  }));
  sendCsv(res, 'licenses-export.csv', toCsv(EXPORT_COLUMNS, rows, delimiter));
};

csvRouter.get('/api/export', authenticateToken, checkPermission('licenses.view'), (req, res) => {
  const format = String(req.query.format || 'csv').toLowerCase();
  const delimiter = resolveCsvDelimiter(typeof req.query.delimiter === 'string' ? req.query.delimiter : undefined);
  // Full data export, but ACL-filtered: only entries the user may see.
  const licenses = listAllVisibleLicenses(getAclUser(req.user?.userId));

  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="licenses-export.json"');
    res.send(JSON.stringify(licenses, null, 2));
    return;
  }

  exportLicensesAsCsv(res, licenses, delimiter);
});

csvRouter.get('/api/export/csv', authenticateToken, checkPermission('licenses.view'), (req, res) => {
  const delimiter = resolveCsvDelimiter(typeof req.query.delimiter === 'string' ? req.query.delimiter : undefined);
  // ACL-filtered, see above
  const licenses = listAllVisibleLicenses(getAclUser(req.user?.userId));
  exportLicensesAsCsv(res, licenses, delimiter);
});
