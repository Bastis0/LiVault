export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

/** Response header names are lower-case. */
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface HttpClient {
  request(req: HttpRequest): Promise<HttpResponse>;
}

/** Transport failure (connection refused, DNS, timeout). */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** The server answered with status >= 400. */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** Machine-readable fields of a JSON error answer. */
    readonly code?: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'ApiError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** HttpClient on the global fetch; aborts after timeoutMs (covers headers and body). */
export function fetchHttpClient(timeoutMs = 20000): HttpClient {
  return {
    async request(req) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      try {
        const res = await fetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body as BodyInit | undefined,
          signal: controller.signal,
        });
        const body = new Uint8Array(await res.arrayBuffer());
        const headers: Record<string, string> = {};
        res.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        return { status: res.status, headers, body };
      } catch (err) {
        // Never echo request details (headers carry the token); only the failure kind.
        const reason = timedOut ? `timeout after ${timeoutMs} ms` : ((err as Error)?.name ?? 'error');
        throw new NetworkError(`Network request failed (${req.method}): ${reason}`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
