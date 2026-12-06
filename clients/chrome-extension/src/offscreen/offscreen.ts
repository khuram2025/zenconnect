// The extension's phone. Manifest V3 service workers cannot hold a WebSocket open for hours or
// use WebRTC, so the SIP registration, calls and audio live in this offscreen document, which
// Chrome keeps open while the agent is signed in. The service worker sends it the SIP login and
// commands; it reports state changes and finished calls back.
import { Softphone } from "../core/softphone";
import { CollabAgent } from "./collab-agent";
import type { Msg, PhoneCommand, PhoneState, Reply } from "../core/types";
import { DEFAULT_SETTINGS } from "../core/types";

const send = (m: Msg) => chrome.runtime.sendMessage(m).catch(() => {});

// The document also runs for chat when the account has no phone (no extension). Until the
// service worker starts the phone, its idle state must not overwrite the "no phone" problem.
let phoneStarted = false;

const phone = new Softphone(
  {
    onState: (state: PhoneState) => {
      if (!phoneStarted) return;
      send({ to: "background", type: "phone-state", state });
      send({ to: "ui", type: "phone-state", state });
    },
    onCallEnded: (entry) => send({ to: "background", type: "call-ended", entry }),
    onSession: (s) => {
      // Diagnostics for the end-to-end test (and for "why is there no audio" questions).
      (globalThis as Record<string, unknown>).__zcSession = s;
    },
  },
  DEFAULT_SETTINGS,
);
(globalThis as Record<string, unknown>).__zcPhone = phone;
// Presence and team chat (live stream, idle, unread totals, message notifications).
const collab = new CollabAgent();
(globalThis as Record<string, unknown>).__zcCollab = collab;

async function micPermission(): Promise<PhoneState["mic"]> {
  try {
    const p = await navigator.permissions.query({ name: "microphone" as PermissionName });
    p.onchange = () => phone.setMic(p.state);
    return p.state;
  } catch {
    return "unknown";
  }
}

async function run(c: PhoneCommand): Promise<void> {
  switch (c.cmd) {
    case "dial": return phone.dial(c.target);
    case "answer": return phone.answer();
    case "decline": return phone.decline();
    case "hangup": return phone.hangup();
    case "mute": return phone.toggleMute();
    case "hold": return phone.toggleHold();
    case "dtmf": return phone.dtmf(c.tone);
    case "transfer": return phone.transfer(c.target);
    case "dismiss-mic": return phone.dismissMic();
  }
}

chrome.runtime.onMessage.addListener((m: Msg, _sender, reply: (r: Reply) => void) => {
  if (m.to !== "offscreen") return false;
  switch (m.type) {
    case "start":
      phoneStarted = true;
      phone.setSettings(m.settings);
      phone.start(m.login, m.socket).then(() => {
        micPermission().then((mic) => phone.setMic(mic));
        reply({ ok: true, data: phone.snapshot });
      });
      return true;
    case "stop":
      phone.stop().then(() => reply({ ok: true }));
      return true;
    case "collab-start":
      collab.start({ server: m.server, token: m.token, tenantId: m.tenantId, userId: m.userId, idle: m.idle });
      reply({ ok: true, data: collab.status });
      return false;
    case "collab-stop":
      collab.stop();
      reply({ ok: true });
      return false;
    case "collab-idle":
      collab.setIdle(m.idle);
      reply({ ok: true });
      return false;
    case "collab-settings":
      collab.setSound(m.sound);
      reply({ ok: true });
      return false;
    case "settings":
      phone.setSettings(m.settings);
      collab.setSound(m.settings.chatSound);
      reply({ ok: true });
      return false;
    case "get-state":
      reply({ ok: true, data: phone.snapshot });
      return false;
    case "diag":
      reply({ ok: true, data: phone.diag() });
      return false;
    case "command":
      run(m.command).then(
        () => reply({ ok: true, data: phone.snapshot }),
        (e: unknown) => reply({ ok: false, error: e instanceof Error ? e.message : String(e) }),
      );
      return true;
  }
  return false;
});

micPermission().then((mic) => phone.setMic(mic));
send({ to: "background", type: "offscreen-ready" });
