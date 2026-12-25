import { ApiError, type HttpClient, type HttpResponse } from './http.js';

export interface PullChange {
  changelog_id: number;
  entity_type: 'license' | 'attachment';
  entity_id: number;
  entity_uuid: string;
  revision: number;
  deleted: number;
  /** Access was taken away: also drop local changes that were never sent. */
  revoked?: number;
  updated_at: string;
  payload?: Record<string, any>;
}
export interface PullResponse {
  changes: PullChange[];
  next_cursor: number;
  has_more: boolean;
  /** Days without contact after which the app deletes the server data; 0 or missing: never. */
  offline_wipe_days?: number;
  /** License fields the server knows; missing before 1.7.0. */
  license_fields?: string[];
}
export interface PushChange {
  entity_type: 'license' | 'attachment';
  uuid: string;
  base_revision: number;
  fields?: Record<string, any>;
  deleted?: boolean;
  changed_at: string;
}
export interface PushResult {
  uuid: string;
  status: 'created' | 'applied' | 'merged' | 'rejected';
  revision?: number;
  current?: Record<string, any>;
  reason?: string;
}

const decoder = new TextDecoder();

export class ServerApi {
  private baseUrl: string;

  constructor(
    private http: HttpClient,
    baseUrl: string,
    private token?: string,
    /** The connection this object belongs to, see connectionId(). */
    readonly connection?: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  registerDevice(input: {
    username: string;
    password: string;
    totp?: string;
    name: string;
    platform: string;
  }): Promise<{ token: string; deviceId: number; userId: number }> {
    return this.json('POST', '/api/auth/device', input);
  }

  pull(cursor: number, limit?: number): Promise<PullResponse> {
    return this.json('POST', '/api/sync/pull', limit === undefined ? { cursor } : { cursor, limit });
  }

  async push(changes: PushChange[]): Promise<PushResult[]> {
    const body = await this.json<{ results: PushResult[] }>('POST', '/api/sync/push', { changes });
    return body.results;
  }

  async uploadAttachment(
    uuid: string,
    bytes: Uint8Array,
    meta: { sha256: string; originalName: string; mimeType?: string },
  ): Promise<{ uuid: string; sha256: string }> {
    const headers: Record<string, string> = { 'x-sha256': meta.sha256 };
    // An absent content type must stay absent: the server uses COALESCE and
    // would otherwise replace the metadata MIME type with octet-stream.
    if (meta.mimeType) headers['content-type'] = meta.mimeType;
    // The server stores the header verbatim and header values must be printable ASCII, so a
    // non-ASCII name is omitted; the pushed metadata row already carries the real name.
    if (/^[\x20-\x7e]+$/.test(meta.originalName)) headers['x-original-name'] = meta.originalName;
    const res = await this.send('PUT', `/api/sync/attachments/${encodeURIComponent(uuid)}/content`, bytes, headers);
    return JSON.parse(decoder.decode(res.body));
  }

  /** Signs this device off; its token is worthless afterwards. */
  async signOff(deviceId: number): Promise<void> {
    await this.send('DELETE', `/api/sync/devices/${deviceId}`);
  }

  /** Tells the server that its data is gone from this device. */
  async wipeDone(): Promise<void> {
    await this.send('POST', '/api/sync/wipe-done');
  }

  usesToken(token: string | null): boolean {
    return token !== null && token === this.token;
  }

  async downloadAttachment(uuid: string): Promise<Uint8Array> {
    const res = await this.send('GET', `/api/sync/attachments/${encodeURIComponent(uuid)}`);
    return res.body;
  }

  private async json<T>(method: 'GET' | 'POST', path: string, payload?: unknown): Promise<T> {
    const res = await this.send(
      method,
      path,
      payload === undefined ? undefined : JSON.stringify(payload),
      payload === undefined ? {} : { 'content-type': 'application/json' },
    );
    return JSON.parse(decoder.decode(res.body)) as T;
  }

  private async send(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: string | Uint8Array,
    headers: Record<string, string> = {},
  ): Promise<HttpResponse> {
    // The token only ever goes into the Authorization header.
    const h = this.token ? { ...headers, authorization: `Bearer ${this.token}` } : headers;
    const res = await this.http.request({ method, url: this.baseUrl + path, headers: h, body });
    if (res.status >= 400) {
      const text = decoder.decode(res.body);
      let message = text;
      let code: string | undefined;
      let reason: string | undefined;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.error === 'string') message = parsed.error;
        if (parsed && typeof parsed.code === 'string') code = parsed.code;
        if (parsed && typeof parsed.reason === 'string') reason = parsed.reason;
      } catch {
        // not JSON; keep the text
      }
      throw new ApiError(res.status, friendlyServerMessage(res.status, message), code, reason);
    }
    return res;
  }
}

/**
 * A server (or a proxy/website in front of it) can answer with a whole HTML page. That text
 * is useless in an error line, so it is replaced by a short hint; long plain texts are cut.
 */
export function friendlyServerMessage(status: number, message: string): string {
  const text = message.trim();
  if (text === '') return `HTTP ${status}`;
  if (/^\s*<(!doctype|html|head|body)/i.test(text) || /<\/(html|body|head)>/i.test(text)) {
    return `Der Server hat unerwartet geantwortet (HTTP ${status}). Bitte die Server-Adresse prüfen.`;
  }
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
