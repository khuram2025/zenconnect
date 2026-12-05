// Offscreen documents cannot show Chrome's permission prompt, so the microphone is granted to the
// extension once from this tab. The grant covers the whole extension, including the offscreen phone.
const statusEl = document.getElementById("status")!;
const button = document.getElementById("allow") as HTMLButtonElement;

async function ask() {
  statusEl.textContent = "Waiting for Chrome…";
  statusEl.className = "muted";
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop());
    statusEl.textContent = "Microphone allowed. You can close this tab.";
    statusEl.className = "ok-text";
    button.textContent = "Close tab";
    button.onclick = () => window.close();
    setTimeout(() => window.close(), 2500);
  } catch (e) {
    const denied = e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "SecurityError");
    statusEl.textContent = denied
      ? "The microphone is blocked. Click the camera/microphone icon in the address bar, allow it, then try again."
      : `No microphone found (${e instanceof Error ? e.message : String(e)}). Plug in a headset and try again.`;
    statusEl.className = "alert";
  }
}

button.onclick = ask;
navigator.permissions.query({ name: "microphone" as PermissionName }).then((p) => {
  if (p.state === "granted") {
    statusEl.textContent = "The microphone is already allowed. You can close this tab.";
    statusEl.className = "ok-text";
  } else ask();
}).catch(ask);
export {};
