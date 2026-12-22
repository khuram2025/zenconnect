import { isServerOrigin } from "./server-url";

/** A screen as Electron's desktopCapturer lists it. */
export interface ScreenSource { id: string; name: string }
export interface ShareRequest { frame: { parent: unknown } | null; securityOrigin: string; videoRequested: boolean; userGesture: boolean }

/** Only the console's own page may ask, and only right after somebody pressed a button there. */
export function mayAskForScreen(r: ShareRequest, serverUrl: string | null): boolean {
  return !!r.frame && !r.frame.parent && r.videoRequested && r.userGesture && isServerOrigin(r.securityOrigin, serverUrl);
}

/** The app's own question. The last button is always "Don't share". */
export function shareQuestion(sources: ScreenSource[], server: string): { message: string; detail: string; buttons: string[] } {
  return {
    message: sources.length > 1 ? "Which screen do you want to share?" : "Share your screen?",
    detail: `ZenConnect on ${server} records it while you are on a recorded call. You can stop at any time with the screen button at the top of the console.`,
    buttons: [...(sources.length > 1 ? sources.map((s, i) => s.name || `Screen ${i + 1}`) : ["Share my screen"]), "Don't share"],
  };
}
