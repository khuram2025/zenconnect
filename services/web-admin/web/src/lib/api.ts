import { fromServer } from "@/i18n";
import { isPhoneApp } from "./phone-app";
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

/** Something this page refuses or could not do itself, in words for the person (errorText shows them). */
export class PlainError extends Error {}

/** True when the server has no such endpoint (feature not installed on this system). */
export const isMissing = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 501);

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (fn: () => void) => (onUnauthorized = fn);

/** Gateways sometimes reject a request before it reaches the JSON API. */
export async function readJson(res: Response, path: string) {
  const text = await res.text();
  if (!text.trim() && res.ok) return null;
  try {
    const value = JSON.parse(text);
    if (!res.ok && (!value || typeof value !== "object")) throw new Error();
    return value;
  } catch {
    if (res.status === 401) throw new ApiError(401,"unauthorized","Please sign in again.");
    if (res.status === 403) {
      const phone=path.endsWith("/agent/sip");
      throw new ApiError(403, "gateway_restricted", phone
        ? "Browser calling requires an active extension and calling access."
        : "This action is unavailable for the current session.");
    }
    if (res.status === 429) throw new ApiError(429,"rate_limited","Too many requests. Please wait a minute and try again.");
    throw new ApiError(res.status || 502,"invalid_response","The service returned an unexpected response. Please try again later.");
  }
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown; /** Finish even when the page goes away. */ keepalive?: boolean } = {}): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method: init.method ?? "GET",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "X-Requested-With": "zenconnect",
      ...(isPhoneApp ? {"X-Zen-Phone":"1"} : {}),
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    keepalive: init.keepalive,
  });
  if (res.status === 204) return undefined as T;
  if (res.status === 401 && !path.startsWith("/auth/login")) onUnauthorized?.();
  const data = await readJson(res,path);
  if (!res.ok) {
    throw new ApiError(res.status, data?.code ?? "error", fromServer(data?.title ?? res.statusText), fromServer(data?.detail),
      Array.isArray(data?.errors) ? data.errors.map((e: FieldError) => ({ ...e, message: fromServer(e.message) })) : [], data);
  }
  return data as T;
}

export const post = <T,>(path: string, body: unknown = {}, opts: { keepalive?: boolean } = {}) => api<T>(path, { method: "POST", body, ...opts });
export const patch = <T,>(path: string, body: unknown) => api<T>(path, { method: "PATCH", body });
export const del = (path: string) => api<void>(path, { method: "DELETE" });

export const errorText = (e: unknown) => {
  if (e instanceof PlainError) return e.message;
  if (!(e instanceof ApiError)) return "Something went wrong. Try again.";
  if (e.detail) return e.detail;
  // No detail but field errors (e.g. a 422 on an action, not a form): say what they are.
  if (e.errors.length) {
    const t = e.errors.map((x) => x.message).join("; ");
    return t.charAt(0).toUpperCase() + t.slice(1) + ".";
  }
  return e.title;
};
