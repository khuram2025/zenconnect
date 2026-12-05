/**
 * Server address handling. Users type what the administrator told them: "192.168.1.50:9443",
 * "zen.acme.local", or a full https URL. The console is always HTTPS (the appliance's web
 * console listens on 9443 by default).
 */

export const DEFAULT_CONSOLE_PORT = 9443;

export class ServerAddressError extends Error {}

/** Turns what the user typed into the console origin, e.g. "https://192.168.1.50:9443". */
export function normalizeServerUrl(input: string): string {
  let s = String(input ?? "").trim();
  if (!s) throw new ServerAddressError("Enter the address of your ZenConnect server.");
  if (/^http:\/\//i.test(s)) throw new ServerAddressError("The console needs a secure address (https://).");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new ServerAddressError("That does not look like a server address.");
  }
  if (u.protocol !== "https:") throw new ServerAddressError("The console needs a secure address (https://).");
  if (u.username || u.password) throw new ServerAddressError("Leave the user name and password out of the address.");
  if (!u.hostname) throw new ServerAddressError("That does not look like a server address.");
  // A bare host means the appliance's console port; an explicit :443 stays the default HTTPS port.
  const explicitPort = /^https:\/\/(\[[^\]]+\]|[^/:?#]+):\d+/i.test(s);
  if (!explicitPort) u.port = String(DEFAULT_CONSOLE_PORT);
  return u.origin;
}

/** Same scheme, host and port as the configured console. */
export function isServerOrigin(url: string, serverOrigin: string | null): boolean {
  if (!serverOrigin) return false;
  try {
    return new URL(url).origin === serverOrigin;
  } catch {
    return false;
  }
}

export function hostnameOf(origin: string): string {
  return new URL(origin).hostname.replace(/^\[|\]$/g, "");
}
