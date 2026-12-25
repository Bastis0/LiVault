// Target fields of the CSV import and the column names that map to them by themselves.
// Only names that clearly mean the field: a wrong suggestion spoils every imported entry.
export interface ImportField {
  key: string;
  label: string;
  aliases: string[];
  required?: boolean;
}

export const IMPORT_FIELDS: ImportField[] = [
  { key: 'description', label: 'Name (Pflichtfeld)', aliases: ['name', 'beschreibung', 'description', 'titel'], required: true },
  { key: 'license_key', label: 'Lizenzschlüssel', aliases: ['lizenzschlüssel', 'key', 'license key', 'seriennummer', 's/n', 'sn'] },
  { key: 'product', label: 'Produkt / Software', aliases: ['produkt', 'software', 'product'] },
  { key: 'version', label: 'Version', aliases: ['version'] },
  { key: 'category', label: 'Kategorie', aliases: ['kategorie', 'category', 'ordner', 'gruppe'] },
  { key: 'registered_name', label: 'Registrierter Name / Inhaber', aliases: ['registrierter name', 'inhaber', 'registered name'] },
  { key: 'email', label: 'E-Mail-Adresse', aliases: ['e-mail', 'email', 'e-mail-adresse', 'mail'] },
  { key: 'notes', label: 'Anmerkungen', aliases: ['anmerkungen', 'notes', 'bemerkung', 'kommentar', 'info'] },
  { key: 'purchase_date', label: 'Kaufdatum', aliases: ['kaufdatum', 'purchase date'] },
  { key: 'expiry_date', label: 'Gültig bis (Ablaufdatum)', aliases: ['gültig bis', 'expiry date', 'ablaufdatum', 'verfällt'] },
  { key: 'order_number', label: 'Bestellnummer', aliases: ['bestellnummer', 'order number', 'bestell-id'] },
  { key: 'status', label: 'Status', aliases: ['status'] },
  { key: 'additional_key', label: 'Zusätzlicher Schlüssel', aliases: ['zusätzlicher schlüssel', 'additional key', 'key2'] },
  { key: 'download_url', label: 'Download-URL', aliases: ['download-url', 'link', 'url', 'webseite'] },
  { key: 'username', label: 'Benutzername (Login)', aliases: ['benutzername', 'user', 'username', 'login'] },
  { key: 'password', label: 'Kennwort (Login)', aliases: ['passwort', 'password', 'kennwort', 'pw'] },
  { key: 'two_fa_secret', label: '2FA Geheimcode', aliases: ['2fa', 'secret', 'otp'] },
  { key: 'installations_count', label: 'Erlaubte Installationen', aliases: ['erlaubte installationen', 'installationen', 'installations', 'installations_count', 'anzahl installations', 'anzahl'] },
  { key: 'vendor', label: 'Hersteller', aliases: ['hersteller', 'anbieter', 'vendor', 'publisher'] },
  { key: 'license_type', label: 'Lizenzart (Kauf, Abo, Unbegrenzt)', aliases: ['lizenzart', 'lizenztyp', 'license type'] },
  { key: 'price_cents', label: 'Preis', aliases: ['preis', 'price', 'kosten'] },
  { key: 'currency', label: 'Währung', aliases: ['währung', 'currency'] },
  { key: 'billing_cycle', label: 'Zahlweise (monatlich, jährlich)', aliases: ['zahlweise', 'abrechnung', 'billing cycle'] },
  { key: 'installed_on', label: 'Installiert auf', aliases: ['installiert auf', 'geräte', 'installed on'] },
];

/** Matching column per field; fields without one stay out. */
export function suggestMappings(headers: string[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const field of IMPORT_FIELDS) {
    const match = headers.find((h) => [field.key, ...field.aliases].includes(h.toLowerCase().trim()));
    if (match) found[field.key] = match;
  }
  return found;
}
