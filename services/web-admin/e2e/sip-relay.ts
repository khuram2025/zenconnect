/**
 * A tiny SIP-over-WebSocket registrar and relay for browser-to-browser tests (RFC 7118 framing, no
 * media). It accepts every REGISTER, then routes each request by its Request-URI user (an extension
 * or a JsSIP contact id) and each response back to the socket that sent the request. Only for tests:
 * no authentication, no Record-Route, no forking, and a transfer is only recorded, not carried out.
 */
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";

type Sock = { socket: Duplex; send(text: string): void };

function frame(text: string): Buffer {
  const body = Buffer.from(text, "utf8");
  const n = body.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : (() => {
    const b = Buffer.alloc(10);
    b[0] = 0x81;
    b[1] = 127;
    b.writeBigUInt64BE(BigInt(n), 2);
    return b;
  })();
  return Buffer.concat([head, body]);
}

/** Reads complete client frames (masked) from a buffer; returns texts and the unread rest. */
function readFrames(buf: Buffer): { texts: string[]; rest: Buffer; close: boolean } {
  const texts: string[] = [];
  let close = false;
  let partial: Buffer[] = [];
  for (;;) {
    if (buf.length < 2) break;
    const fin = (buf[0]! & 0x80) !== 0;
    const op = buf[0]! & 0x0f;
    let len = buf[1]! & 0x7f;
    let off = 2;
    if (len === 126) {
      if (buf.length < 4) break;
      len = buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (buf.length < 10) break;
      len = Number(buf.readBigUInt64BE(2));
      off = 10;
    }
    const masked = (buf[1]! & 0x80) !== 0;
    const maskOff = off;
    if (masked) off += 4;
    if (buf.length < off + len) break;
    const payload = Buffer.from(buf.subarray(off, off + len));
    if (masked) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ buf[maskOff + (i % 4)]!;
    buf = buf.subarray(off + len);
    if (op === 8) close = true;
    else if (op === 1 || op === 0) {
      partial.push(payload);
      if (fin) {
        texts.push(Buffer.concat(partial).toString("utf8"));
        partial = [];
      }
    }
  }
  return { texts, rest: buf, close };
}

const header = (msg: string, name: string) => new RegExp(`^${name}:\\s*(.*)$`, "im").exec(msg)?.[1]?.trim() ?? null;
const tag = (s: string | null) => /;tag=([^;>\s]+)/.exec(s ?? "")?.[1] ?? "";
const uriUser = (s: string | null) => (s ? /sips?:([^@;>]+)@/.exec(s)?.[1] ?? null : null);

export class SipRelay {
  private server: Server;
  /** extension or contact id -> socket */
  private byUser = new Map<string, Sock>();
  /** Call-ID + CSeq -> the socket that sent the request (to route its responses) */
  private pending = new Map<string, Sock>();
  readonly log: string[] = [];
  /** Transfers asked for (the relay plays the phone system: it takes the REFER and reports success). */
  readonly refers: Array<{ callId: string; from: string | null; referTo: string }> = [];
  /** Dialogs set up through the relay, by Call-ID: the tags of the caller and of the one who answered. */
  readonly dialogs = new Map<string, { caller: string; answerer: string }>();

  constructor() {
    this.server = createServer((_req, res) => res.writeHead(426).end());
    this.server.on("upgrade", (req, socket) => {
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "Sec-WebSocket-Protocol: sip", "", ""].join("\r\n"));
      const sock: Sock = { socket, send: (t) => socket.writable && socket.write(frame(t)) };
      let buf = Buffer.alloc(0);
      socket.on("data", (d: Buffer) => {
        const r = readFrames(Buffer.concat([buf, d]));
        buf = r.rest;
        for (const t of r.texts) this.onMessage(sock, t);
        if (r.close) socket.end();
      });
      socket.on("error", () => {});
      socket.on("close", () => {
        for (const [k, v] of this.byUser) if (v === sock) this.byUser.delete(k);
      });
    });
  }

  listen(port: number): Promise<void> {
    return new Promise((resolve) => this.server.listen(port, "127.0.0.1", () => resolve()));
  }
  close() {
    this.server.closeAllConnections();
    this.server.close();
  }

  private onMessage(from: Sock, msg: string) {
    const first = msg.slice(0, msg.indexOf("\r\n"));
    const callId = header(msg, "Call-ID") ?? header(msg, "i") ?? "";
    const cseq = header(msg, "CSeq") ?? "";
    if (first.startsWith("SIP/2.0")) {
      // response: back to whoever sent the request
      const to = this.pending.get(`${callId} ${cseq}`);
      if (/^SIP\/2\.0 200/.test(first) && cseq.endsWith("INVITE") && !this.dialogs.has(callId)) this.dialogs.set(callId, { caller: tag(header(msg, "From")), answerer: tag(header(msg, "To")) });
      if (to && to !== from) to.send(msg);
      return;
    }
    const [method, ruri] = first.split(" ");
    this.log.push(`${method} ${ruri}${method === "INVITE" && /^m=video [1-9]/m.test(msg) ? " +video" : ""}`);
    if (method === "REGISTER") {
      const user = uriUser(header(msg, "To") ?? header(msg, "t"));
      const contact = header(msg, "Contact") ?? header(msg, "m");
      if (user) this.byUser.set(user, from);
      const cid = uriUser(contact);
      if (cid) this.byUser.set(cid, from);
      const lines = ["SIP/2.0 200 OK"];
      for (const h of ["Via", "From", "Call-ID", "CSeq"]) {
        const re = new RegExp(`^${h}:.*$`, "gim");
        for (const m of msg.match(re) ?? []) lines.push(m.trim());
      }
      const to = header(msg, "To")!;
      lines.push(`To: ${to}${/;tag=/.test(to) ? "" : ";tag=relay"}`);
      if (contact) lines.push(`Contact: ${contact.replace(/;expires=\d+/, "")};expires=300`);
      lines.push("Content-Length: 0", "", "");
      from.send(lines.join("\r\n"));
      return;
    }
    if (method === "REFER") {
      this.refers.push({ callId, from: uriUser(header(msg, "From")), referTo: decodeURIComponent(header(msg, "Refer-To") ?? "") });
      this.reply(from, msg, 202, "Accepted");
      from.send([
        `NOTIFY sip:${uriUser(header(msg, "Contact"))}@relay.invalid;transport=ws SIP/2.0`, `Via: SIP/2.0/WS relay.invalid;branch=z9hG4bK${Date.now()}`, "Max-Forwards: 70",
        `From: ${header(msg, "To")}`, `To: ${header(msg, "From")}`, `Call-ID: ${callId}`, "CSeq: 900000 NOTIFY", `Event: refer;id=${cseq.split(" ")[0]}`,
        "Subscription-State: terminated;reason=noresource", "Contact: <sip:relay@relay.invalid;transport=ws>", "Content-Type: message/sipfrag", "Content-Length: 16", "", "SIP/2.0 200 OK\r\n",
      ].join("\r\n"));
      return;
    }
    const target = this.byUser.get(uriUser(ruri ?? "") ?? "");
    if (!target) {
      if (method !== "ACK") this.reply(from, msg, 404, "Not Found");
      return;
    }
    if (method !== "ACK") this.pending.set(`${callId} ${cseq}`, from);
    target.send(msg);
  }

  private reply(to: Sock, msg: string, code: number, reason: string) {
    const lines = [`SIP/2.0 ${code} ${reason}`];
    for (const h of ["Via", "From", "To", "Call-ID", "CSeq"]) {
      const re = new RegExp(`^${h}:.*$`, "gim");
      for (const m of msg.match(re) ?? []) lines.push(m.trim());
    }
    lines.push("Content-Length: 0", "", "");
    to.send(lines.join("\r\n"));
  }
}
