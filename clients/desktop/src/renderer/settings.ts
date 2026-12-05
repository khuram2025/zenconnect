import { $, desktop, el, show } from "./common";

type Action = "answer" | "hangup" | "mute" | "hold" | "dialClipboard" | "showWindow";
interface Info {
  settings: { serverUrl: string | null; hotkeys: Record<Action, string>; openAtLogin: boolean; startHidden: boolean; closeToTray: boolean; registerLinks: boolean; showWindowOnAnswer: boolean; updateUrl: string };
  cas: Array<{ subject: string; sha256: string; validTo: string }>;
  pins: string[];
  locked: string[];
  labels: Record<Action, string>;
  defaults: Record<Action, string>;
  hotkeyFailures: string[];
  version: string;
  platform: string;
  update: { state: string; version?: string; percent?: number; message?: string; reason?: string };
}

const SWITCHES = ["openAtLogin", "closeToTray", "startHidden", "showWindowOnAnswer", "registerLinks"] as const;
let info: Info;

const pretty = (acc: string, platform: string) => acc.replace(/CommandOrControl|CmdOrCtrl/g, platform === "darwin" ? "Cmd" : "Ctrl");

function updateText(u: Info["update"]): string {
  switch (u.state) {
    case "disabled": return u.reason ?? "Automatic updates are off.";
    case "checking": return "Checking for updates…";
    case "downloading": return `Downloading ${u.version ?? "an update"} (${u.percent ?? 0}%)…`;
    case "ready": return `Version ${u.version} is ready. It installs when you quit, or restart now.`;
    case "current": return "You have the latest version.";
    case "error": return `Last check failed: ${u.message}`;
    default: return "Checks every few hours.";
  }
}

async function load() {
  info = await desktop.invoke<Info>("zc:ui:settings-get");
  const s = info.settings;
  const locked = new Set(info.locked);
  $("version").textContent = `ZenConnect desktop ${info.version}`;
  $("server").textContent = s.serverUrl ?? "Not connected";
  ($("change") as HTMLButtonElement).disabled = locked.has("serverUrl");

  const certs = $("certs");
  certs.replaceChildren();
  for (const c of info.cas) certs.append(el("div", { className: "hint" }, `Trusted certificate authority: ${c.subject}`), el("div", { className: "fp" }, c.sha256));
  for (const p of info.pins) certs.append(el("div", { className: "hint" }, "Trusted server certificate"), el("div", { className: "fp" }, p.toUpperCase().match(/.{2}/g)!.join(":")));
  show("forget", info.cas.length + info.pins.length > 0);

  for (const k of SWITCHES) {
    const i = $(k) as HTMLInputElement;
    i.checked = s[k];
    i.disabled = locked.has(k);
  }

  const keys = $("keys");
  keys.replaceChildren();
  for (const a of Object.keys(info.labels) as Action[]) {
    const input = el("input", { type: "text", id: `key-${a}`, value: s.hotkeys[a], placeholder: "Off", spellcheck: false, disabled: locked.has(`hotkeys.${a}`), title: pretty(s.hotkeys[a], info.platform) });
    keys.append(el("label", { htmlFor: `key-${a}` }, info.labels[a]), input);
  }
  if (info.hotkeyFailures.length) {
    $("keys-error").textContent = info.hotkeyFailures.join("\n");
    show("keys-error", true);
  }

  ($("updateUrl") as HTMLInputElement).value = s.updateUrl;
  ($("updateUrl") as HTMLInputElement).disabled = locked.has("updateUrl");
  $("update-status").textContent = updateText(info.update);
  show("restart", info.update.state === "ready");
}

async function save(patch: Record<string, unknown>, errorId: string) {
  const r = await desktop.invoke<{ ok: boolean; errors: string[] }>("zc:ui:settings-set", patch);
  $(errorId).textContent = r.errors.join("\n");
  show(errorId, r.errors.length > 0);
  return r;
}

for (const k of SWITCHES) $(k).addEventListener("change", (e) => void save({ [k]: (e.target as HTMLInputElement).checked }, "keys-error"));

$("keys-save").addEventListener("click", async () => {
  const hotkeys: Record<string, string> = {};
  for (const a of Object.keys(info.labels)) hotkeys[a] = ($(`key-${a}`) as HTMLInputElement).value.trim();
  const r = await save({ hotkeys }, "keys-error");
  if (!r.errors.length) await load();
});
$("keys-reset").addEventListener("click", () => {
  for (const a of Object.keys(info.defaults) as Action[]) {
    const i = $(`key-${a}`) as HTMLInputElement;
    if (!i.disabled) i.value = info.defaults[a];
  }
});
$("update-save").addEventListener("click", () => void save({ updateUrl: ($("updateUrl") as HTMLInputElement).value }, "update-error"));
$("check").addEventListener("click", async () => {
  await desktop.invoke("zc:ui:check-updates");
  setTimeout(() => void load(), 1500);
});
$("restart").addEventListener("click", async () => {
  const r = await desktop.invoke<{ error?: string } | undefined>("zc:ui:restart-update");
  if (r?.error) {
    $("update-error").textContent = r.error;
    show("update-error", true);
  }
});
$("change").addEventListener("click", () => void desktop.invoke("zc:ui:change-server"));
$("forget").addEventListener("click", async () => {
  await desktop.invoke("zc:ui:forget-trust");
  await load();
});
$("logs").addEventListener("click", (e) => {
  e.preventDefault();
  void desktop.invoke("zc:ui:open-logs");
});

void load();
setInterval(() => void desktop.invoke<Info["update"]>("zc:ui:settings-get").then((i) => {
  const u = (i as unknown as Info).update;
  $("update-status").textContent = updateText(u);
  show("restart", u.state === "ready");
}), 5000);
