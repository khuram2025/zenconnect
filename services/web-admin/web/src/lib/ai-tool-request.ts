/**
 * The page an AI tool opens for its sign-in (ADR 0175), and what it asked for in the address. The request is kept in
 * this browser tab while the person signs in to the console, and forgotten once it is answered.
 */
export const CONNECT_AI_TOOL = "/connect-ai-tool";
const KEY = "zc.ai-tool-request";

export function keepAiToolRequest(search: string) {
  if (new URLSearchParams(search).has("client_id")) sessionStorage.setItem(KEY, search);
}
export function aiToolRequest(): Record<string, string> | null {
  const kept = sessionStorage.getItem(KEY);
  return kept ? Object.fromEntries(new URLSearchParams(kept)) : null;
}
export const forgetAiToolRequest = () => sessionStorage.removeItem(KEY);
