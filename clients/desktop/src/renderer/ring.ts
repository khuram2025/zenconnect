import { $, desktop } from "./common";

interface Call { peer: string; peerName: string | null; state: string; direction: string }

function render(c: Call | null) {
  if (!c) return;
  const name = c.peerName || c.peer;
  $("name").textContent = name;
  $("num").textContent = c.peerName ? c.peer : "";
  // Initials for a named caller, a phone icon for a bare number.
  const initials = c.peerName ? c.peerName.replace(/[^\p{L} ]/gu, "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") : "";
  const avatar = $("avatar");
  if (initials) avatar.textContent = initials;
  else avatar.replaceChildren(Object.assign(document.createElement("img"), { src: "phone.svg", alt: "", width: 20, height: 20 }));
}

async function act(action: "answer" | "decline") {
  for (const id of ["answer", "decline"]) ($(id) as HTMLButtonElement).disabled = true;
  await desktop.invoke("zc:ui:ring-action", action);
}

$("answer").addEventListener("click", () => void act("answer"));
$("decline").addEventListener("click", () => void act("decline"));
$("open").addEventListener("click", () => void desktop.invoke("zc:ui:ring-open"));
desktop.onRing((c) => render(c as Call));
void desktop.invoke<Call | null>("zc:ui:ring-state").then(render);
