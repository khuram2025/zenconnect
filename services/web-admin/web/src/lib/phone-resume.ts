import * as JsSIP from "jssip";
import type { RTCSession } from "jssip/lib/RTCSession";
import Dialog from "jssip/lib/Dialog";
import SessionClass from "jssip/lib/RTCSession";
import { PlainError } from "@/lib/api";
import type { SavedCall } from "./phone-calls";

/**
 * Keeping a call over a page refresh. The phone system does not notice the refresh: the page leaves
 * without a BYE and keeps the SIP dialog (Call-ID, tags, route) in this tab's sessionStorage. The new page
 * rebuilds the session in JsSIP and sends a re-INVITE from a new peer connection on the same dialog, so
 * it stays one call for history, recordings, reports and the queue.
 *
 * JsSIP has no public way to do this, so this module (and only this one) reaches into its internals. The
 * version is pinned by package-lock.json and e2e/multi-call.e2e.ts refreshes a page during a call.
 */

interface DialogState {
  _id: { call_id: string; local_tag: string; remote_tag: string };
  _local_seqnum: number | null;
  _remote_seqnum: number | null;
  _local_uri: { toString(): string };
  _remote_uri: { toString(): string };
  _remote_target: { toString(): string };
  _route_set: string[];
}
const dialogOf = (s: RTCSession) => (s as unknown as { _dialog?: DialogState | null })._dialog ?? null;

/** The SIP Call-ID of a session (the phone system finds the leg by it). */
export const sipCallId = (s: RTCSession): string | null =>
  dialogOf(s)?._id.call_id ?? (s as unknown as { _request?: { call_id?: string } })._request?.call_id ?? null;

/** The SIP side of an answered call, or null when it has no confirmed dialog. */
export function snapshot(s: RTCSession): Pick<SavedCall, "call_id" | "local_tag" | "remote_tag" | "local_seq" | "remote_seq" | "local_uri" | "remote_uri" | "remote_target" | "route_set"> | null {
  const d = dialogOf(s);
  if (!d || !s.isEstablished()) return null;
  return {
    call_id: d._id.call_id,
    local_tag: d._id.local_tag,
    remote_tag: d._id.remote_tag,
    local_seq: d._local_seqnum ?? null,
    remote_seq: d._remote_seqnum ?? null,
    local_uri: d._local_uri.toString(),
    remote_uri: d._remote_uri.toString(),
    remote_target: d._remote_target.toString(),
    route_set: [...d._route_set],
  };
}

/** What JsSIP's refer() reads to write Replaces: the tags as the phone system names them, whoever called whom. */
export function replacesOf(s: RTCSession) {
  const d = dialogOf(s);
  if (!d) throw new PlainError("The other call is not connected yet");
  return { _request: { call_id: d._id.call_id }, _to_tag: d._id.remote_tag, _from_tag: d._id.local_tag };
}

/** Builds the session of a saved call again. No signalling happens until reconnect(). */
export function rebuild(ua: JsSIP.UA, c: SavedCall): RTCSession {
  const uri = (v: string) => {
    const u = JsSIP.URI.parse(v);
    if (!u) throw new PlainError("bad saved call");
    return u;
  };
  const Session = SessionClass as unknown as { new (ua: JsSIP.UA): RTCSession; C: { STATUS_CONFIRMED: number } };
  const s = new Session(ua);
  const inner = ua as unknown as { _sessions: Record<string, RTCSession>; contact: { toString(o: object): string }; newDialog(d: unknown): void };
  const call_id = c.call_id;
  const id = {
    call_id, local_tag: c.local_tag, remote_tag: c.remote_tag,
    toString() { return call_id + c.local_tag + c.remote_tag; },
  };
  const D = Dialog as unknown as { prototype: object; C: { STATUS_CONFIRMED: number } };
  const dialog = Object.assign(Object.create(D.prototype) as object, {
    _owner: s, _ua: ua, _uac_pending_reply: false, _uas_pending_reply: false, _state: D.C.STATUS_CONFIRMED, _id: id,
    _local_seqnum: c.local_seq, _remote_seqnum: c.remote_seq, _local_uri: uri(c.local_uri), _remote_uri: uri(c.remote_uri),
    _remote_target: uri(c.remote_target), _route_set: c.route_set, _incoming_ack_seqnum: null, _outgoing_ack_seqnum: null,
  });
  const out = c.direction === "outgoing";
  Object.assign(s, {
    _id: c.id, _status: Session.C.STATUS_CONFIRMED, _is_confirmed: true, _dialog: dialog, _direction: c.direction,
    _contact: inner.contact.toString({ outbound: true }), _request: { call_id },
    _from_tag: out ? c.local_tag : c.remote_tag, _to_tag: out ? c.remote_tag : c.local_tag,
    _local_identity: new JsSIP.NameAddrHeader(uri(c.local_uri), undefined as never, {} as never),
    _remote_identity: new JsSIP.NameAddrHeader(uri(c.remote_uri), c.peerName ?? (undefined as never), {} as never),
    _start_time: new Date(c.answeredAt), _localHold: c.held, _audioMuted: c.muted,
  });
  inner.newDialog(dialog);
  inner._sessions[c.id] = s;
  return s;
}

const RECONNECT_TRIES = 4;

/** Sends the rebuilt call's media offer. Resolves when the phone system has taken it. */
export function reconnect(s: RTCSession, stream: MediaStream, pcConfig: RTCConfiguration, videoLine: boolean): Promise<void> {
  const inner = s as unknown as {
    _createRTCConnection(c: RTCConfiguration): void;
    _setLocalMediaStatus(): void;
    _localMediaStream: MediaStream;
    _localMediaStreamLocallyGenerated: boolean;
    _sendReinvite(o: { eventHandlers: { succeeded(): void; failed(r?: { status_code?: number }): void }; rtcOfferConstraints: object }): void;
  };
  return new Promise((resolve, reject) => {
    inner._createRTCConnection(pcConfig);
    inner._localMediaStream = stream;
    inner._localMediaStreamLocallyGenerated = true;
    for (const t of stream.getAudioTracks()) s.connection.addTrack(t, stream);
    inner._setLocalMediaStatus();
    // JsSIP ends the call by itself on a timeout, a lost connection or 481 (the call is gone).
    s.once("ended", () => reject(new PlainError("The call ended while the page was loading")));
    s.once("failed", () => reject(new PlainError("The call ended while the page was loading")));
    // The other end may still be finishing what the old page had started (an answer or a hold), and then
    // refuses a new offer for a moment.
    let tries = 0;
    const offer = () => inner._sendReinvite({
      eventHandlers: {
        succeeded: resolve,
        failed: (r) => {
          if (r?.status_code && ++tries < RECONNECT_TRIES && !s.isEnded()) setTimeout(() => { if (!s.isEnded()) offer(); }, 1000 * tries);
          else reject(new PlainError("The phone system could not reconnect the call"));
        },
      },
      // An offer keeps every media line the call had, so a call that had video keeps a (receive-only) one.
      rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: videoLine },
    });
    offer();
  });
}
