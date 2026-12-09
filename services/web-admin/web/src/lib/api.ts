// Fetch wrapper for the web-admin API: same-origin cookie session, CSRF header,
// RFC 9457 problem responses turned into ApiError.

export interface FieldError { field: string; message: string }

export class ApiError extends Error {
  constructor(public status: number, public code: string, public title: string, public detail?: string, public errors: FieldError[] = [], public problem: Record<string, unknown> | null = null) {
    super(detail ?? title);
  }
  fieldError(name: string) {
    return this.errors.find((e) => e.field === name)?.message;
  }
}

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (fn: () => void) => (onUnauthorized = fn);

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method: init.method ?? "GET",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "X-Requested-With": "zenconnect",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/auth/login")) onUnauthorized?.();
    throw new ApiError(res.status, data?.code ?? "error", data?.title ?? res.statusText, data?.detail, data?.errors ?? [], data);
  }
  return data as T;
}

export const post = <T,>(path: string, body: unknown = {}) => api<T>(path, { method: "POST", body });
export const patch = <T,>(path: string, body: unknown) => api<T>(path, { method: "PATCH", body });
export const del = (path: string) => api<void>(path, { method: "DELETE" });

export const errorText = (e: unknown) => {
  if (!(e instanceof ApiError)) return "Something went wrong. Try again.";
  if (e.detail) return e.detail;
  // No detail but field errors (e.g. a 422 on an action, not a form): say what they are.
  if (e.errors.length) {
    const t = e.errors.map((x) => x.message).join("; ");
    return t.charAt(0).toUpperCase() + t.slice(1) + ".";
  }
  return e.title;
};
