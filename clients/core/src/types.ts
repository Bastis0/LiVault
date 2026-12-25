/** Since server 1.7.0. Older servers refuse them, see SyncEngine. */
export const ADDED_FIELDS = ['vendor', 'license_type', 'price_cents', 'currency', 'billing_cycle', 'installed_on'] as const;

// Must stay identical (names and order) to LICENSE_FIELDS in app/server/sync/licensing.ts.
export const LICENSE_FIELDS = [
  'description', 'product', 'version', 'registered_name', 'email',
  'license_key', 'additional_key', 'download_url', 'username', 'password',
  'two_fa_secret', 'two_fa_enabled', 'purchase_date', 'expiry_date',
  'expiry_date_norm', 'order_number', 'category', 'notes', 'status',
  'icon', 'installations_count', 'is_archived',
  ...ADDED_FIELDS,
] as const;

export type LicenseFieldName = (typeof LICENSE_FIELDS)[number];

export type LicenseFields = Partial<Record<LicenseFieldName, string | number | null>>;
