import type { Vendor } from "./model.js";
import type { Result } from "./apply.js";

/** The move-over checklist: what an import can't do, in the order to do it. Ticks are kept with the import. */
export interface Step { id: string; title: string; detail: string; to?: string }

const NAME: Record<Vendor, string> = { "3cx": "3CX", genesys: "Genesys" };

export function checklist(vendor: Vendor, results: Result[], numbers: string[]): Step[] {
  const old = NAME[vendor];
  const has = (k: Result["kind"]) => results.some((r) => r.kind === k && r.ok);
  const steps: Array<Step | false> = [
    has("person") && { id: "passwords", title: "Give people their sign-in", detail: "Send each person their first password in private, or set a new one in Users. They choose their own afterwards.", to: "users" },
    has("person") && { id: "roles", title: "Choose administrators and supervisors", detail: "Everyone was added as an agent.", to: "users" },
    has("person") && { id: "phones", title: "Connect the phones", detail: `Set up each desk phone here, or show people the QR code for the phone app. A phone leaves ${old} when it signs in here.`, to: "phones" },
    has("queue") && { id: "queues", title: "Check each queue", detail: "Members, ring order, longest wait, and where a call goes when nobody answers. Upload greetings and hold music.", to: "queues" },
    has("menu") && { id: "menus", title: "Listen to each phone menu", detail: "Dial its number from a phone here, press every key once, and upload your own recordings.", to: "ivr" },
    { id: "hours", title: "Set business hours and holidays", detail: `Opening hours were not moved from ${old}.`, to: "hours" },
    { id: "lines", title: "Connect your phone lines", detail: `Add the carrier's SIP trunk here and test a call in and a call out while ${old} still answers your main numbers.`, to: "lines" },
    { id: "numbers", title: "Point your phone numbers", detail: numbers.length ? `Numbers found in the files: ${numbers.slice(0, 20).join(", ")}${numbers.length > 20 ? ` and ${numbers.length - 20} more` : ""}. Send each one to its menu, queue or person.` : "List the numbers customers call and send each one to its menu, queue or person.", to: "lines" },
    { id: "emergency", title: "Check emergency calls", detail: "Confirm the emergency numbers and the line they use. Agree a test with your carrier: never test by calling an emergency service unannounced.", to: "lines" },
    { id: "recording", title: "Check call recording", detail: "Decide who is recorded and what callers are told before customers call in.", to: "recording" },
    { id: "pilot", title: "Try it with a few people for a day", detail: "Include one queue and one phone menu. Ask what is missing before everyone moves." },
    { id: "switch", title: "Move the main numbers", detail: `Do it at a quiet hour, call each number yourself, and keep ${old} running for two weeks so you can go back.` },
  ];
  return steps.filter((s): s is Step => !!s);
}
export const STEP_IDS = ["passwords", "roles", "phones", "queues", "menus", "hours", "lines", "numbers", "emergency", "recording", "pilot", "switch"];
