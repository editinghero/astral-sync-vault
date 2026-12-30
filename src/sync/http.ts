import type { HttpClient, HttpRequest, HttpResponse } from "../types";

export interface RateLimitInfo {
  remaining: number | null;
  resetAtMs: number | null;
  retryAfterMs: number | null;
}

export function getHeader(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

export function parseRateLimitHeaders(
  headers: Record<string, string>,
  nowMs = Date.now(),
): RateLimitInfo {
  const remRaw = getHeader(headers, "x-ratelimit-remaining");
  const resetRaw = getHeader(headers, "x-ratelimit-reset");
  const retryRaw = getHeader(headers, "retry-after");

  const remaining = remRaw !== undefined && remRaw !== "" ? Number(remRaw) : null;
  let resetAtMs: number | null = null;
  if (resetRaw !== undefined && resetRaw !== "") {
    const parsed = Number(resetRaw);
    if (Number.isFinite(parsed) && parsed > 0) resetAtMs = parsed * 1000;
  }

  let retryAfterMs: number | null = null;
  if (retryRaw !== undefined && retryRaw !== "") {
    const secs = Number(retryRaw);
    if (Number.isFinite(secs) && secs >= 0) {
      retryAfterMs = secs * 1000;
    } else {
      const dateMs = Date.parse(retryRaw);
      if (Number.isFinite(dateMs)) retryAfterMs = Math.max(0, dateMs - nowMs);
    }
  }

  return {
    remaining: remaining !== null && Number.isFinite(remaining) ? remaining : null,
    resetAtMs,
    retryAfterMs,
  };
}

export function computeBackoffMs(
  attempt: number,
  retryAfterMs?: number | null,
  baseMs = 2000,
  maxMs = 300_000,
): number {
  if (retryAfterMs !== undefined && retryAfterMs !== null && retryAfterMs > 0) {
    return Math.min(maxMs, Math.max(baseMs, retryAfterMs));
  }
  const exp = Math.min(attempt, 8);
  return Math.min(maxMs, baseMs * Math.pow(2, exp));
}

export function createObsidianHttpClient(
  requestUrlFn: (params: {
    url: string;
    method?: string;
    contentType?: string;
    headers?: Record<string, string>;
    body?: string | ArrayBuffer;
    throw?: boolean;
  }) => Promise<{
    status: number;
    headers: Record<string, string>;
    text: string;
    arrayBuffer: ArrayBuffer;
  }>,
): HttpClient {
  return async (req: HttpRequest): Promise<HttpResponse> => {
    let body: string | ArrayBuffer | undefined;
    if (req.body instanceof Uint8Array) {
      const copy = new Uint8Array(req.body.byteLength);
      copy.set(req.body);
      body = copy.buffer;
    } else {
      body = req.body;
    }
    let contentType: string | undefined;
    let headers: Record<string, string> | undefined;
    if (req.headers) {
      headers = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === "content-type") {
          contentType = v;
        } else {
          headers[k] = v;
        }
      }
    }
    const resp = await requestUrlFn({
      url: req.url,
      method: req.method,
      contentType,
      headers,
      body,
      throw: false,
    });
    return {
      status: resp.status,
      headers: resp.headers ?? {},
      text: resp.text ?? "",
      arrayBuffer: resp.arrayBuffer ?? new ArrayBuffer(0),
    };
  };
}
