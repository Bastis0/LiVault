// Values of the license form as text, and what has to be written after an edit.
import { LICENSE_FIELDS, type LicenseFieldName, type LicenseFields } from '../../../clients/core/src/types';
import { DEFAULT_CURRENCY, deviceList, parsePrice, priceText } from '../../../app/src/shared/fields';
import { normalizeTotp } from '../../../app/src/shared/totp';
import { parseDay } from '../../../app/src/shared/visuals';

export type FormValues = Record<LicenseFieldName, string>;

export function formValues(license: LicenseFields | null): FormValues {
  const out = {} as FormValues;
  for (const field of LICENSE_FIELDS) out[field] = String(license?.[field] ?? '');
  out.price_cents = priceText(license?.price_cents);
  out.currency ||= DEFAULT_CURRENCY;
  out.status ||= 'active';
  out.is_archived = license?.is_archived ? '1' : '0';
  return out;
}

/**
 * Only the changed fields: a sync may have brought new values for the others while the form
 * was open. Throws an Error with a German message if something cannot be read.
 */
export function changedFields(values: FormValues, initial: FormValues, isNew: boolean): LicenseFields {
  const fields: LicenseFields = {};
  const changed = (...names: LicenseFieldName[]) => isNew || names.some((f) => values[f] !== initial[f]);
  const plain = LICENSE_FIELDS.filter((f) => ![
    'expiry_date_norm', 'two_fa_secret', 'two_fa_enabled', 'installations_count', 'is_archived',
    'price_cents', 'currency', 'billing_cycle', 'installed_on',
  ].includes(f));
  for (const field of plain) if (changed(field)) fields[field] = values[field].trim() || null;

  // Always derived, like on the server.
  if (changed('expiry_date')) {
    const day = parseDay(values.expiry_date);
    fields.expiry_date_norm = day === null ? null : new Date(day).toISOString().slice(0, 10);
  }
  if (changed('two_fa_secret')) {
    fields.two_fa_secret = normalizeTotp(values.two_fa_secret) || null;
    fields.two_fa_enabled = fields.two_fa_secret ? 1 : 0;
  }
  if (changed('installations_count')) {
    const n = parseInt(values.installations_count, 10);
    fields.installations_count = Number.isFinite(n) ? n : null;
  }
  if (changed('is_archived')) fields.is_archived = values.is_archived === '1' ? 1 : 0;
  if (changed('installed_on')) fields.installed_on = deviceList(values.installed_on).join('\n') || null;
  if (changed('price_cents', 'currency')) {
    const cents = parsePrice(values.price_cents);
    if (values.price_cents.trim() && cents === null) throw new Error('Der Preis ist nicht lesbar. Beispiel: 59,99');
    fields.price_cents = cents;
    fields.currency = cents === null ? null : values.currency;
  }
  // Only a subscription is paid again and again.
  if (changed('license_type', 'billing_cycle')) {
    fields.billing_cycle = values.license_type === 'subscription' ? values.billing_cycle || null : null;
  }
  return fields;
}
