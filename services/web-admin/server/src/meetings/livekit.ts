import { SignJWT, jwtVerify } from "jose";
import { createHash } from "node:crypto";

/**
 * A small client for the appliance's LiveKit server (Apache-2.0 SFU): access tokens for the browser,
 * the room service API (Twirp over HTTP with JSON) for host controls, and webhook verification.
 * We sign tokens with jose (HS256 with the API secret), the format LiveKit expects, so no SDK is needed.
 */
export interface LiveKitConfig {
  /** Internal HTTP address of the LiveKit server, e.g. http://livekit:7880. */
  url: string;
  apiKey: string;
  apiSecret: string;
  /** WebSocket URL browsers connect to; null = wss://<console host>/lk (nginx proxies it). */
  publicUrl: string | null;
}

export interface VideoGrant {
  room?: string;
  roomJoin?: boolean;
  roomAdmin?: boolean;
  roomCreate?: boolean;
  roomList?: boolean;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
  canPublishSources?: string[];
  canUpdateOwnMetadata?: boolean;
  hidden?: boolean;
}

export interface ParticipantInfo {
  sid: string;
  identity: string;
  name?: string;
  metadata?: string;
  attributes?: Record<string, string>;
  state?: string | number;
  joined_at?: string | number;
  permission?: Record<string, unknown>;
  tracks?: Array<{ sid: string; type?: string | number; source?: string | number; muted?: boolean; name?: string }>;
}

export class LiveKit {
  constructor(readonly cfg: LiveKitConfig) {}

  private key() {
    return new TextEncoder().encode(this.cfg.apiSecret);
  }

  /** An access token: identity + display name + grants, at most `ttlSeconds` to start the connection. */
  async token(opts: { identity: string; name: string; video: VideoGrant; metadata?: string; attributes?: Record<string, string>; ttlSeconds?: number }): Promise<string> {
    return new SignJWT({
      video: opts.video,
      name: opts.name,
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
      ...(opts.attributes ? { attributes: opts.attributes } : {}),
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(this.cfg.apiKey)
      .setSubject(opts.identity)
      .setNotBefore(Math.floor(Date.now() / 1000) - 5)
      .setIssuedAt()
      .setExpirationTime(`${opts.ttlSeconds ?? 600}s`)
      .setJti(crypto.randomUUID())
      .sign(this.key());
  }

  private async call<T>(method: string, room: string | null, body: Record<string, unknown>): Promise<T> {
    const video: VideoGrant = room ? { room, roomAdmin: true } : { roomCreate: true, roomList: true };
    const token = await new SignJWT({ video })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(this.cfg.apiKey)
      .setNotBefore(Math.floor(Date.now() / 1000) - 5)
      .setExpirationTime("60s")
      .sign(this.key());
    const res = await fetch(`${this.cfg.url.replace(/\/$/, "")}/twirp/livekit.RoomService/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`livekit ${method}: ${res.status} ${text.slice(0, 200)}`) as Error & { status: number; code?: string };
      err.status = res.status;
      try {
        err.code = (JSON.parse(text) as { code?: string }).code;
      } catch {
        /* not JSON */
      }
      throw err;
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Creates the room (idempotent); empty rooms close after `emptyTimeout` seconds. */
  createRoom(name: string, opts: { emptyTimeout?: number; departureTimeout?: number; maxParticipants?: number; metadata?: string } = {}) {
    return this.call<{ sid: string; name: string }>("CreateRoom", null, {
      name,
      empty_timeout: opts.emptyTimeout ?? 300,
      departure_timeout: opts.departureTimeout ?? 30,
      max_participants: opts.maxParticipants ?? 0,
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
    });
  }

  async deleteRoom(name: string): Promise<void> {
    try {
      await this.call("DeleteRoom", name, { room: name });
    } catch (e) {
      if ((e as { status?: number }).status !== 404) throw e;
    }
  }

  async listParticipants(room: string): Promise<ParticipantInfo[]> {
    try {
      return (await this.call<{ participants?: ParticipantInfo[] }>("ListParticipants", room, { room })).participants ?? [];
    } catch (e) {
      if ((e as { status?: number }).status === 404) return [];
      throw e;
    }
  }

  removeParticipant(room: string, identity: string) {
    return this.call("RemoveParticipant", room, { room, identity });
  }

  mutePublishedTrack(room: string, identity: string, trackSid: string, muted: boolean) {
    return this.call("MutePublishedTrack", room, { room, identity, track_sid: trackSid, muted });
  }

  updateParticipant(room: string, identity: string, opts: { metadata?: string; attributes?: Record<string, string>; permission?: Record<string, unknown>; name?: string }) {
    return this.call<ParticipantInfo>("UpdateParticipant", room, { room, identity, ...opts });
  }

  /** Sends a reliable data message to everyone (or to the given identities) on `topic`. */
  sendData(room: string, payload: unknown, opts: { topic: string; destinationIdentities?: string[] }) {
    return this.call("SendData", room, {
      room,
      data: Buffer.from(JSON.stringify(payload)).toString("base64"),
      kind: "RELIABLE",
      topic: opts.topic,
      destination_identities: opts.destinationIdentities ?? [],
    });
  }

  /**
   * Checks a webhook: the Authorization header is a JWT signed with our secret whose sha256 claim is
   * the base64 SHA-256 of the raw body. Returns the parsed event, or null when it does not verify.
   */
  async verifyWebhook(rawBody: string, authorization: string | undefined): Promise<Record<string, any> | null> {
    if (!authorization) return null;
    const token = authorization.replace(/^Bearer\s+/i, "");
    try {
      const { payload } = await jwtVerify(token, this.key(), { issuer: this.cfg.apiKey, algorithms: ["HS256"] });
      const want = createHash("sha256").update(rawBody).digest("base64");
      if (payload.sha256 !== want) return null;
      return JSON.parse(rawBody) as Record<string, any>;
    } catch {
      return null;
    }
  }
}
