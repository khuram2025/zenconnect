import { createHmac } from "node:crypto";

export interface TurnConfig { urls: string[]; secret: string }
export interface IceServer { urls: string[]; username: string; credential: string }

/** How long a relay login works. The browser phone asks for a new one well before that (web/src/lib/softphone.ts). */
export const TURN_SECONDS = 3600;

/** The media relay from TURN_URLS (comma separated) and TURN_SECRET; null unless both are set. */
export function turnConfig(urls: string | undefined, secret: string | undefined): TurnConfig | null {
  const list = (urls ?? "").split(",").map((u) => u.trim()).filter(Boolean);
  return list.length && secret ? { urls: list, secret } : null;
}

/**
 * A short login for the relay (coturn's "REST API" scheme): the name holds its end and the user, the credential
 * is its HMAC-SHA1 with the shared secret. Neither the secret nor the credential may be logged.
 */
export function iceServers(turn: TurnConfig, userId: string, now = Date.now()): IceServer[] {
  const username = `${Math.floor(now / 1000) + TURN_SECONDS}:${userId}`;
  return [{ urls: turn.urls, username, credential: createHmac("sha1", turn.secret).update(username).digest("base64") }];
}
