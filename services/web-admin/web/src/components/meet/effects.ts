import type { LocalVideoTrack } from "livekit-client";

/**
 * Background effects run in the browser (MediaPipe selfie segmentation on WebGL), never on the
 * appliance. The model and the MediaPipe runtime are served by the console itself (no CDN), so
 * meetings work on networks without internet access.
 */
export type Effect = "none" | "blur-light" | "blur" | `image:${string}`;

export const BACKGROUNDS = [
  { id: "office", label: "Office", src: "/meet/bg-office.jpg" },
  { id: "calm", label: "Calm blue", src: "/meet/bg-calm.jpg" },
  { id: "sunset", label: "Sunset", src: "/meet/bg-sunset.jpg" },
  { id: "forest", label: "Forest", src: "/meet/bg-forest.jpg" },
];

const ASSETS = { tasksVisionFileSet: "/meet/mediapipe", modelAssetPath: "/meet/selfie_segmenter.tflite" };
const KEY = "zc.meet.effect";

export const savedEffect = (): Effect => {
  try {
    return (localStorage.getItem(KEY) as Effect | null) ?? "none";
  } catch {
    return "none";
  }
};
export const saveEffect = (e: Effect) => {
  try {
    localStorage.setItem(KEY, e);
  } catch {
    /* private mode */
  }
};

export async function effectsSupported(): Promise<boolean> {
  try {
    const m = await import("@livekit/track-processors");
    return m.supportsBackgroundProcessors();
  } catch {
    return false;
  }
}

/** Applies (or removes) a background effect on a camera track. */
export async function applyEffect(track: LocalVideoTrack, effect: Effect): Promise<void> {
  if (effect === "none") {
    if (track.getProcessor()) await track.stopProcessor();
    return;
  }
  const { BackgroundProcessor } = await import("@livekit/track-processors");
  const opts = effect.startsWith("image:")
    ? { mode: "virtual-background" as const, imagePath: effect.slice(6) }
    : { mode: "background-blur" as const, blurRadius: effect === "blur-light" ? 6 : 14 };
  const cur = track.getProcessor() as unknown as { switchTo?: (o: typeof opts) => Promise<void> } | undefined;
  if (cur?.switchTo) {
    await cur.switchTo(opts);
    return;
  }
  await track.setProcessor(BackgroundProcessor({ ...opts, assetPaths: ASSETS }));
}
