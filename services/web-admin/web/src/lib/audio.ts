// Audio devices for the browser phone: the person's choice of microphone and speaker (kept in this
// browser), plain-language reasons when the microphone can't be used, and telling a real device from
// test media (Chromium's fake capture device, used by automated tests).

const KEY = "zc.audio.devices";

export interface AudioPrefs { input: string | null; output: string | null }

export function audioPrefs(): AudioPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<AudioPrefs>;
    return { input: typeof v.input === "string" ? v.input : null, output: typeof v.output === "string" ? v.output : null };
  } catch {
    return { input: null, output: null };
  }
}

export function setAudioPrefs(p: AudioPrefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* private mode */
  }
}

/** Constraints for the phone's microphone: echo control on, the chosen device if it still exists. */
export function micConstraints(prefs: AudioPrefs = audioPrefs()): MediaTrackConstraints {
  return {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    ...(prefs.input ? { deviceId: { ideal: prefs.input } } : {}),
  };
}

/** Chromium's fake capture devices ("Fake Default Audio Input", "Fake Audio Input 1"): test media, not a microphone. */
export function isTestDevice(label: string | null | undefined): boolean {
  return !!label && /^fake\b/i.test(label.trim());
}

/** Why getUserMedia failed: no input device, permission denied, device busy or off, or other. */
export type MicIssue = "missing" | "blocked" | "busy" | "other";

export function micIssue(name: string | undefined | null): MicIssue {
  switch (name) {
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return "missing";
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "blocked";
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return "busy";
    default:
      return "other";
  }
}

/** What went wrong with the microphone and what to do, from a getUserMedia error name or a MicIssue. */
export function micProblem(name: string | undefined | null): string {
  const issue = name === "missing" || name === "blocked" || name === "busy" || name === "other" ? name : micIssue(name);
  switch (issue) {
    case "missing":
      return "No microphone found. Connect a headset, or in Remote Desktop turn on microphone redirection (Local resources, Remote audio, Record from this computer), then try again.";
    case "blocked":
      return "Microphone blocked. Allow microphone access for this app or site, then try again.";
    case "busy":
      return "The microphone could not start. Another app may be using it, or Windows privacy settings (Microphone access) block it.";
    default:
      return "The microphone could not be used.";
  }
}

export interface DeviceList { inputs: MediaDeviceInfo[]; outputs: MediaDeviceInfo[]; labelled: boolean }

export async function listAudioDevices(): Promise<DeviceList> {
  if (!navigator.mediaDevices?.enumerateDevices) return { inputs: [], outputs: [], labelled: false };
  const all = await navigator.mediaDevices.enumerateDevices();
  const inputs = all.filter((d) => d.kind === "audioinput");
  const outputs = all.filter((d) => d.kind === "audiooutput");
  return { inputs, outputs, labelled: all.some((d) => !!d.label) };
}

export const canPickOutput = () => typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;

/** Sends an audio element to the chosen speaker (no-op where the browser can't). */
export async function routeOutput(el: HTMLMediaElement, deviceId: string | null) {
  const set = (el as HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> }).setSinkId;
  if (!set) return;
  try {
    await set.call(el, deviceId ?? "");
  } catch {
    /* device gone: stays on the default */
  }
}
