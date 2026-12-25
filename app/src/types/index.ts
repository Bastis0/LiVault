export interface License {
  id: number;
  description: string;
  product?: string;
  version?: string;
  registered_name?: string;
  email?: string;
  license_key?: string;
  additional_key?: string;
  download_url?: string;
  username?: string;
  password?: string;
  two_fa_secret?: string;
  two_fa_enabled: number;
  purchase_date?: string;
  expiry_date?: string;
  order_number?: string;
  category?: string;
  notes?: string;
  status: string;
  icon?: string;
  installations_count?: number;
  is_archived: number;
  vendor?: string | null;
  license_type?: string | null;
  price_cents?: number | null;
  currency?: string | null;
  billing_cycle?: string | null;
  installed_on?: string | null;
  created_at: string;
  updated_at: string;
  owner_user_id?: number | null;
  visibility?: 'private' | 'group';
  attachments?: Attachment[];
}

export interface LicenseShare {
  id: number;
  user_id: number | null;
  group_id: number | null;
  can_edit: number;
}

export interface Attachment {
  id: number;
  license_id: number;
  filename: string;
  original_name: string;
  file_path: string;
  file_size: number;
  mime_type?: string;
  created_at: string;
}

export interface User {
  id: number;
  username: string;
  email: string;
  full_name?: string;
  is_active: number;
  is_admin: number;
  two_fa_enabled?: number;
  preview_width?: number;
  copy_enabled?: number;
  design?: string | null;
  created_at: string;
  updated_at: string;
  groups?: Group[];
}

export interface Group {
  id: number;
  name: string;
  description?: string;
  created_at: string;
  permissions?: Permission[];
}

export interface Permission {
  id: number;
  name: string;
  description?: string;
}

export interface LoginCredentials {
  username: string;
  password: string;
  token?: string;
}

export interface AuthResponse {
  token: string;
  user: {
    id: number;
    username: string;
    email: string;
    fullName?: string;
    isAdmin: number;
  };
}

export interface CsvPreviewRow {
  [key: string]: string;
}

export interface CsvImportPreview {
  preview: CsvPreviewRow[];
}

export interface CsvImportResult {
  imported: number;
  failed: number;
  errors: string[];
}

export interface TwoFASetup {
  secret: string;
  qrCode: string;
}

export interface AuditLogChange {
  field: string;
  from: string;
  to: string;
}

export interface AuditLogEntry {
  id: number;
  created_at: string;
  username?: string | null;
  action: string;
  entity_type?: string | null;
  entity_id?: number | null;
  details?: string | null;
  details_json?: AuditLogChange[] | null;
}

/** An app that syncs with the server, or one that was removed and has to delete its data. */
export interface Device {
  id: number;
  kind: 'device' | 'removed';
  name: string;
  platform: string | null;
  username: string;
  /** Belongs to the signed-in user. */
  own: boolean;
  created_at: string;
  last_seen_at: string | null;
  removed_at: string | null;
  done_at: string | null;
  reason: string | null;
  state: 'active' | 'waiting' | 'delivered' | 'done';
}

/** Days without contact; 0 is off. */
export interface DevicePolicy {
  offline_wipe_days: number;
  device_expiry_days: number;
}

export interface DuplicateLicenseSummary {
  id: number;
  description?: string;
  product?: string;
  registered_name?: string;
  email?: string;
  license_key?: string;
  status?: string;
  is_archived?: number;
  created_at?: string;
}

export interface DuplicateLicenseGroup {
  license_key: string;
  items: DuplicateLicenseSummary[];
}
