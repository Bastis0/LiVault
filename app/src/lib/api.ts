import type { Design } from '@/shared/design';
import type { License, LicenseShare, User, Group, Permission, LoginCredentials, AuthResponse, CsvImportPreview, CsvImportResult, CsvPreviewRow, TwoFASetup, AuditLogEntry, Device, DevicePolicy, DuplicateLicenseGroup } from '@/types';

const API_BASE = '/api';

export type OffsiteTargetId = 'smb' | 'webdav';

export interface OffsiteTarget {
  enabled: boolean;
  config: Record<string, string> | null;
  passwordSet: boolean;
  fingerprint: string | null;
  copiedAt: string | null;
  error: string | null;
  errorAt: string | null;
}

export interface OffsiteState {
  passphraseSet: boolean;
  smbAvailable: boolean;
  running: boolean;
  smb: OffsiteTarget;
  webdav: OffsiteTarget;
}

export interface OffsiteInput {
  enabled: boolean;
  config: Record<string, string>;
  password?: string;
  fingerprint?: string;
}

export interface OverviewEntry {
  id: number;
  expiry_date: string | null;
  expiry_date_norm: string | null;
  is_archived: number;
  license_type: string | null;
  price_cents: number | null;
  currency: string | null;
  billing_cycle: string | null;
  purchase_date: string | null;
  category: string | null;
  vendor: string | null;
}

export type MailSecurity = 'tls' | 'starttls' | 'none';

export interface MailConfig {
  host: string;
  port: number;
  security: MailSecurity;
  username: string;
  from: string;
}

export interface MailState {
  enabled: boolean;
  config: MailConfig | null;
  passwordSet: boolean;
  /** Central mailbox, required to send reminders. */
  to: string;
  leads: number[];
  time: string;
  /** Null until it was saved once. */
  zone: string | null;
  sentAt: string | null;
  error: string | null;
  attempts: number;
  maxAttempts: number;
  failedSince: string | null;
  nextAttemptAt: string | null;
  rejected: string[];
}

export interface MailInput {
  config: MailConfig;
  password?: string;
}

export type MailNotice =
  | { kind: 'failed'; since: string; error: string | null }
  | { kind: 'rejected'; users: string[] };

export interface ReminderInput {
  enabled: boolean;
  leads: number[];
  shared: boolean;
  /** Where the reminders go; required to turn them on. */
  email: string;
}

export interface ReminderSettings extends ReminderInput {
  /** Administrators only; for others it is the address of the account. */
  canChangeEmail: boolean;
  /** The administrator has set up outgoing mail. */
  available: boolean;
  time: string;
}

/** Error answer of the server; fingerprint: unknown certificate of a WebDAV target. */
export class ApiError extends Error {
  fingerprint?: string;
  constructor(message: string, fingerprint?: string) {
    super(message);
    this.fingerprint = fingerprint;
  }
}

/** Fields several entries can get at once; an empty text clears the field. */
export interface BulkFields {
  vendor?: string;
  category?: string;
  license_type?: string;
}

class ApiClient {
  private token: string | null = null;

  setToken(token: string) {
    this.token = token;
    localStorage.setItem('token', token);
  }

  getToken(): string | null {
    if (!this.token) {
      this.token = localStorage.getItem('token');
    }
    return this.token;
  }

  clearToken() {
    this.token = null;
    localStorage.removeItem('token');
  }

  private async fetch<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const url = `${API_BASE}${endpoint}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...options.headers as Record<string, string>
    };

    const token = this.getToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(url, {
      ...options,
      headers
    });

    if (response.status === 401) {
      this.clearToken();
      window.dispatchEvent(new Event('auth:logout'));
      throw new Error('Unauthorized');
    }

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Unknown error' }));
      throw new ApiError(error.error || `HTTP ${response.status}`, error.fingerprint);
    }

    return response.json().catch(() => null);
  }

  // Auth
  async login(credentials: LoginCredentials): Promise<AuthResponse> {
    const response = await fetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials)
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Unknown error' }));
      const err = new Error(error.error || `HTTP ${response.status}`);
      if (error.requires2fa) {
        (err as { requires2fa?: boolean }).requires2fa = true;
      }
      throw err;
    }

    const data = await response.json();
    this.setToken(data.token);
    return data;
  }

  async getCurrentUser(): Promise<User> {
    return this.fetch('/auth/me');
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    return this.fetch('/user/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword })
    });
  }

  async setupUser2FA(): Promise<TwoFASetup> {
    return this.fetch('/user/2fa/setup', {
      method: 'POST'
    });
  }

  async verifyUser2FA(token: string, secret: string): Promise<{ verified: boolean }> {
    return this.fetch('/user/2fa/verify', {
      method: 'POST',
      body: JSON.stringify({ token, secret })
    });
  }

  async disableUser2FA(): Promise<void> {
    return this.fetch('/user/2fa/disable', {
      method: 'POST'
    });
  }

  async generateUserBackupCodes(): Promise<{ codes: string[] }> {
    return this.fetch('/user/2fa/backup', {
      method: 'POST'
    });
  }

  async updateUserSettings(previewWidth?: number, copyEnabled?: boolean, design?: Design): Promise<void> {
    const payload: Record<string, number | boolean | string> = {};
    if (design) payload.design = design;
    if (typeof previewWidth === 'number') payload.previewWidth = previewWidth;
    if (typeof copyEnabled === 'boolean') payload.copyEnabled = copyEnabled;
    return this.fetch('/user/settings', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  // Licenses
  async getLicenses(search?: string, category?: string, status?: string, view?: string): Promise<License[]> {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (category) params.append('category', category);
    if (status) params.append('status', status);
    if (view) params.append('view', view);
    return this.fetch(`/licenses?${params.toString()}`);
  }

  async getLicense(id: number): Promise<License> {
    return this.fetch(`/licenses/${id}`);
  }

  async createLicense(license: Partial<License>): Promise<{ id: number }> {
    return this.fetch('/licenses', {
      method: 'POST',
      body: JSON.stringify(license)
    });
  }

  async updateLicense(id: number, license: Partial<License>): Promise<void> {
    return this.fetch(`/licenses/${id}`, {
      method: 'PUT',
      body: JSON.stringify(license)
    });
  }

  async restoreLicense(id: number): Promise<void> {
    return this.fetch(`/licenses/${id}/restore`, {
      method: 'POST'
    });
  }

  async archiveLicense(id: number): Promise<void> {
    return this.fetch(`/licenses/${id}/archive`, {
      method: 'POST'
    });
  }

  async unarchiveLicense(id: number): Promise<void> {
    return this.fetch(`/licenses/${id}/unarchive`, {
      method: 'POST'
    });
  }

  async archiveLicenses(ids: number[], archived: boolean): Promise<void> {
    return this.fetch('/licenses/archive', {
      method: 'POST',
      body: JSON.stringify({ ids, archived })
    });
  }

  async bulkEdit(ids: number[], fields: BulkFields): Promise<{ count: number; skipped: number }> {
    return this.fetch('/licenses/bulk-edit', {
      method: 'POST',
      body: JSON.stringify({ ids, fields })
    });
  }

  async deleteLicense(id: number): Promise<void> {
    return this.fetch(`/licenses/${id}`, {
      method: 'DELETE'
    });
  }

  async deleteLicensesBulk(ids: number[]): Promise<void> {
    return this.fetch('/licenses/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ ids })
    });
  }

  // Shares + visibility (Phase 2 Web-ACL-UI)
  async getShares(licenseId: number): Promise<LicenseShare[]> {
    return this.fetch(`/licenses/${licenseId}/shares`);
  }

  async addShare(licenseId: number, body: { user_id?: number; group_id?: number; can_edit?: boolean }): Promise<void> {
    return this.fetch(`/licenses/${licenseId}/shares`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
  }

  async removeShare(licenseId: number, shareId: number): Promise<void> {
    return this.fetch(`/licenses/${licenseId}/shares/${shareId}`, {
      method: 'DELETE'
    });
  }

  async setVisibility(licenseId: number, visibility: 'private' | 'group'): Promise<void> {
    return this.fetch(`/licenses/${licenseId}/visibility`, {
      method: 'PUT',
      body: JSON.stringify({ visibility })
    });
  }

  // Directory
  async getDirectory(): Promise<{ users: { id: number; username: string; full_name: string | null; is_active: number }[]; groups: { id: number; name: string }[] }> {
    return this.fetch('/directory');
  }

  async getVersion(): Promise<{ version: string; source: string }> {
    return this.fetch('/version');
  }

  // Attachments
  async uploadAttachment(licenseId: number, file: File): Promise<{ id: number }> {
    const formData = new FormData();
    formData.append('file', file);

    const response = await fetch(`${API_BASE}/licenses/${licenseId}/attachments`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.getToken() || ''}`
      },
      body: formData
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(error.error || `HTTP ${response.status}`);
    }

    return response.json();
  }

  async deleteAttachment(id: number): Promise<void> {
    return this.fetch(`/attachments/${id}`, {
      method: 'DELETE'
    });
  }

  /**
   * Downloads an attachment as a Blob and returns its object URL, e.g. for an
   * inline preview. The CALLER owns the returned URL and must release it with
   * URL.revokeObjectURL (e.g. on unmount) to keep memory from leaking. For a
   * one-shot download use downloadAttachment, which revokes on its own.
   */
  async getAttachmentBlobUrl(att: { id: number }): Promise<string> {
    const response = await fetch(`${API_BASE}/attachments/${att.id}/file`, {
      headers: {
        'Authorization': `Bearer ${this.getToken() || ''}`
      }
    });

    if (response.status === 401) {
      this.clearToken();
      window.dispatchEvent(new Event('auth:logout'));
      throw new Error('Sitzung abgelaufen. Bitte neu anmelden.');
    }

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(error.error || `HTTP ${response.status}`);
    }

    const blob = await response.blob();
    return URL.createObjectURL(blob);
  }

  // Triggers a browser download of an attachment via a temporary anchor
  // element. Callers MUST pass the attachment's original_name: the file is
  // fetched as a Blob, so the server's Content-Disposition header does not
  // survive and the anchor's download attribute is the only file name. The
  // object URL is kept alive while the download starts and revoked after 5
  // seconds.
  async downloadAttachment(attId: number, fallbackName: string): Promise<void> {
    const objectUrl = await this.getAttachmentBlobUrl({ id: attId });

    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = fallbackName;
    document.body.appendChild(link);
    link.click();
    link.remove();

    setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
  }

  async getCategories(): Promise<string[]> {
    return this.fetch('/categories');
  }

  async getVendors(): Promise<string[]> {
    return this.fetch('/vendors');
  }

  // CSV Import/Export
  async previewCsvImport(file: File, delimiter: string = ';'): Promise<CsvImportPreview> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('delimiter', delimiter);

    const token = this.getToken();
    const response = await fetch(`${API_BASE}/import/csv`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token || ''}`
      },
      body: formData
    });

    if (response.status === 401) {
      this.clearToken();
      window.dispatchEvent(new Event('auth:logout'));
      throw new Error('Sitzung abgelaufen. Bitte neu anmelden.');
    }

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Vorschau fehlgeschlagen' }));
      throw new Error(error.error || `Fehler ${response.status}`);
    }

    return response.json();
  }

  async confirmCsvImport(data: CsvPreviewRow[]): Promise<CsvImportResult> {
    return this.fetch('/import/csv/confirm', {
      method: 'POST',
      body: JSON.stringify({ data })
    });
  }

  async importCsvFull(file: File, mappings: Record<string, string>, delimiter: string): Promise<CsvImportResult> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('mappings', JSON.stringify(mappings));
    formData.append('delimiter', delimiter);

    const token = this.getToken();
    const response = await fetch(`${API_BASE}/import/csv/full`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token || ''}`
      },
      body: formData
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Import fehlgeschlagen' }));
      throw new Error(error.error || `Fehler ${response.status}`);
    }

    return response.json();
  }

  async exportCsv(): Promise<Blob> {
    return this.exportLicenses({ format: 'csv', delimiter: ';' });
  }

  async exportLicenses(options?: { format?: 'csv' | 'json'; delimiter?: string }): Promise<Blob> {
    const params = new URLSearchParams();
    if (options?.format) params.append('format', options.format);
    if (options?.delimiter) params.append('delimiter', options.delimiter);
    const suffix = params.toString();
    const response = await fetch(`${API_BASE}/export${suffix ? `?${suffix}` : ''}`, {
      headers: {
        'Authorization': `Bearer ${this.getToken() || ''}`
      }
    });

    if (!response.ok) {
      throw new Error('Export failed');
    }

    return response.blob();
  }

  // Backup/Restore
  async backupDatabase(passphrase: string): Promise<{ blob: Blob; missing: number }> {
    const response = await fetch(`${API_BASE}/backup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.getToken() || ''}`
      },
      body: JSON.stringify({ passphrase })
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || 'Backup fehlgeschlagen');
    }

    return { blob: await response.blob(), missing: Number(response.headers.get('X-Backup-Missing-Files') || 0) };
  }

  async getAutoBackupSettings(): Promise<{ enabled: boolean; unit: 'hours' | 'days' | 'weekly'; value: number; time: string; weekday: number; keep: number; keepDays: number; keepWeeks: number; keepMonths: number; directory: string; databaseEncrypted: boolean; encryptionError: string | null; plainAttachments: number }> {
    return this.fetch('/backup/auto');
  }

  async updateAutoBackupSettings(payload: { enabled: boolean; unit: 'hours' | 'days' | 'weekly'; value: number; time: string; weekday: number; keep: number; keepDays: number; keepWeeks: number; keepMonths: number }): Promise<void> {
    return this.fetch('/backup/auto', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  async runAutoBackupNow(): Promise<{ attachments: number; missing: number }> {
    return this.fetch('/backup/auto/run', { method: 'POST' });
  }

  async getOverview(): Promise<OverviewEntry[]> {
    return this.fetch('/overview');
  }

  async getMailState(): Promise<MailState> {
    return this.fetch('/mail');
  }

  async saveMailSettings(input: MailInput & { enabled: boolean; time: string; zone: string; to: string; leads: number[] }): Promise<MailState> {
    return this.fetch('/mail', { method: 'PUT', body: JSON.stringify(input) });
  }

  async sendTestMail(input: MailInput & { to: string }): Promise<{ to: string }> {
    return this.fetch('/mail/test', { method: 'POST', body: JSON.stringify(input) });
  }

  async retryMail(): Promise<MailState> {
    return this.fetch('/mail/retry', { method: 'POST' });
  }

  async getMailNotice(): Promise<MailNotice | null> {
    return (await this.fetch<{ notice: MailNotice | null }>('/mail/notice')).notice;
  }

  async getReminders(): Promise<ReminderSettings> {
    return this.fetch('/user/reminders');
  }

  async saveReminders(input: ReminderInput): Promise<ReminderSettings> {
    return this.fetch('/user/reminders', { method: 'PUT', body: JSON.stringify(input) });
  }

  async getOffsiteState(): Promise<OffsiteState> {
    return this.fetch('/backup/offsite');
  }

  async setOffsitePassphrase(passphrase: string): Promise<void> {
    return this.fetch('/backup/offsite/passphrase', { method: 'PUT', body: JSON.stringify({ passphrase }) });
  }

  async saveOffsiteTarget(id: OffsiteTargetId, input: OffsiteInput): Promise<void> {
    return this.fetch(`/backup/offsite/${id}`, { method: 'PUT', body: JSON.stringify(input) });
  }

  async testOffsiteTarget(id: OffsiteTargetId, input: OffsiteInput): Promise<void> {
    return this.fetch(`/backup/offsite/${id}/test`, { method: 'POST', body: JSON.stringify(input) });
  }

  async runOffsiteCopy(): Promise<void> {
    return this.fetch('/backup/offsite/run', { method: 'POST' });
  }

  async restoreDatabase(file: File, passphrase?: string): Promise<{ includesAttachments: boolean; attachments: number; previousState: string }> {
    const formData = new FormData();
    formData.append('file', file);
    if (passphrase) formData.append('passphrase', passphrase);

    const response = await fetch(`${API_BASE}/restore`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.getToken() || ''}`
      },
      body: formData
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(error.error || 'Restore failed');
    }
    return response.json();
  }

  // Users
  async getUsers(): Promise<User[]> {
    return this.fetch('/users');
  }

  async createUser(user: Partial<User> & { password: string }): Promise<{ id: number }> {
    return this.fetch('/users', {
      method: 'POST',
      body: JSON.stringify(user)
    });
  }

  async updateUser(id: number, user: Partial<User> & { password?: string }): Promise<void> {
    return this.fetch(`/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify(user)
    });
  }

  async deleteUser(id: number): Promise<void> {
    return this.fetch(`/users/${id}`, {
      method: 'DELETE'
    });
  }

  async resetUser2FA(id: number): Promise<void> {
    return this.fetch(`/users/${id}/2fa/reset`, {
      method: 'POST'
    });
  }

  // Groups
  async getGroups(): Promise<Group[]> {
    return this.fetch('/groups');
  }

  async createGroup(group: Partial<Group>): Promise<{ id: number }> {
    return this.fetch('/groups', {
      method: 'POST',
      body: JSON.stringify(group)
    });
  }

  async updateGroup(id: number, group: Partial<Group>): Promise<void> {
    return this.fetch(`/groups/${id}`, {
      method: 'PUT',
      body: JSON.stringify(group)
    });
  }

  async deleteGroup(id: number): Promise<void> {
    return this.fetch(`/groups/${id}`, {
      method: 'DELETE'
    });
  }

  async getGroupPermissions(id: number): Promise<Permission[]> {
    return this.fetch(`/groups/${id}/permissions`);
  }

  async addGroupPermission(groupId: number, permissionId: number): Promise<void> {
    return this.fetch(`/groups/${groupId}/permissions`, {
      method: 'POST',
      body: JSON.stringify({ permissionId })
    });
  }

  async removeGroupPermission(groupId: number, permissionId: number): Promise<void> {
    return this.fetch(`/groups/${groupId}/permissions/${permissionId}`, {
      method: 'DELETE'
    });
  }

  // User Groups
  async getUserGroups(userId: number): Promise<Group[]> {
    return this.fetch(`/users/${userId}/groups`);
  }

  async addUserToGroup(userId: number, groupId: number): Promise<void> {
    return this.fetch(`/users/${userId}/groups`, {
      method: 'POST',
      body: JSON.stringify({ groupId })
    });
  }

  async removeUserFromGroup(userId: number, groupId: number): Promise<void> {
    return this.fetch(`/users/${userId}/groups/${groupId}`, {
      method: 'DELETE'
    });
  }

  // Permissions
  async getPermissions(): Promise<Permission[]> {
    return this.fetch('/permissions');
  }

  async getAuditLogs(search?: string, action?: string, userOnly?: boolean, days?: number): Promise<AuditLogEntry[]> {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (action) params.append('action', action);
    if (userOnly) params.append('userOnly', 'true');
    if (typeof days === 'number') params.append('days', String(days));
    return this.fetch(`/audit-log?${params.toString()}`);
  }

  async getAuditLogActions(): Promise<string[]> {
    return this.fetch('/audit-log/actions');
  }

  async exportAuditLogs(params: { search?: string; action?: string; userOnly?: boolean }): Promise<Blob> {
    const qs = new URLSearchParams();
    if (params.search) qs.append('search', params.search);
    if (params.action) qs.append('action', params.action);
    if (params.userOnly) qs.append('userOnly', 'true');

    const response = await fetch(`${API_BASE}/audit-log/export?${qs.toString()}`, {
      headers: {
        'Authorization': `Bearer ${this.getToken() || ''}`
      }
    });
    if (!response.ok) {
      throw new Error('Export failed');
    }
    return response.blob();
  }

  async exportAuditLogsJson(params: { search?: string; action?: string; userOnly?: boolean; days?: number }): Promise<Blob> {
    const qs = new URLSearchParams();
    if (params.search) qs.append('search', params.search);
    if (params.action) qs.append('action', params.action);
    if (params.userOnly) qs.append('userOnly', 'true');
    if (typeof params.days === 'number') qs.append('days', String(params.days));

    const response = await fetch(`${API_BASE}/audit-log/export?format=json&${qs.toString()}`, {
      headers: {
        'Authorization': `Bearer ${this.getToken() || ''}`
      }
    });
    if (!response.ok) {
      throw new Error('Export failed');
    }
    return response.blob();
  }

  async resetAuditLog(): Promise<void> {
    return this.fetch('/audit-log', {
      method: 'DELETE'
    });
  }

  async getAuditRetention(): Promise<{ days: number }> {
    return this.fetch('/audit-log/retention');
  }

  async setAuditRetention(days: number): Promise<{ days: number }> {
    return this.fetch('/audit-log/retention', {
      method: 'POST',
      body: JSON.stringify({ days })
    });
  }

  // Devices
  async getDevices(): Promise<Device[]> {
    return this.fetch('/devices');
  }

  async removeDevice(id: number): Promise<void> {
    return this.fetch(`/devices/${id}`, { method: 'DELETE' });
  }

  async getDevicePolicy(): Promise<DevicePolicy> {
    return this.fetch('/devices/policy');
  }

  async setDevicePolicy(policy: DevicePolicy): Promise<DevicePolicy> {
    return this.fetch('/devices/policy', { method: 'PUT', body: JSON.stringify(policy) });
  }

  // Duplicate Licenses
  async getDuplicateLicenses(): Promise<DuplicateLicenseGroup[]> {
    return this.fetch('/licenses/duplicates');
  }

  async mergeDuplicateLicenses(masterId: number, mergeIds: number[]): Promise<void> {
    return this.fetch('/licenses/duplicates/merge', {
      method: 'POST',
      body: JSON.stringify({ masterId, mergeIds })
    });
  }
}

export const api = new ApiClient();
