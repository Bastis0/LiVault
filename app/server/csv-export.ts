// CSV output, built in memory: exports contain license keys and passwords in
// plain text, so no temporary file may reach the disk.
import type { Response } from 'express';

export interface CsvColumn {
  id: string;
  title: string;
}

// Spreadsheets run text starting with these characters as a formula. Such text
// gets a leading ' (also if it already starts with one, so that the import can
// restore the exact value).
const FORMULA = /^'*[=+\-@\t\r]/;

/** Undoes the ' that csvField puts in front of formula-like text. */
export const importedCsvValue = (value: string) =>
  value.startsWith("'") && FORMULA.test(value) ? value.slice(1) : value;

/** Quotes a value only when needed; empty for null and undefined. */
const csvField = (value: unknown, delimiter: string) => {
  const raw = value === null || value === undefined ? '' : String(value);
  const text = typeof value === 'string' && FORMULA.test(raw) ? `'${raw}` : raw;
  return text.includes(delimiter) || /["\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export const toCsv = (columns: CsvColumn[], rows: unknown[], delimiter: string) =>
  [
    columns.map(c => csvField(c.title, delimiter)).join(delimiter),
    ...rows.map(row => columns.map(c => csvField((row as Record<string, unknown>)[c.id], delimiter)).join(delimiter))
  ].join('\n') + '\n';

export const sendCsv = (res: Response, filename: string, csv: string) => {
  res.attachment(filename).send(csv);
};
