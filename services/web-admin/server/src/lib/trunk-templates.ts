// Connection templates for the Lines "Add connection" picker (027 sip_trunks.template_id).
// A template fills in what is the same for every customer of that carrier or system; the admin
// types what is theirs (marked in `ask`). Shared by the API (GET /trunk-templates) and the web app.
//
// Only settings that are publicly documented are filled in. None of these has been tested against
// a live account yet: `verified` says so, and the picker shows it.

export type TrunkKind = "carrier" | "pbx" | "gateway" | "sbc" | "teams" | "byoc";

export interface TrunkDefaults {
  host?: string;
  port?: number;
  transport?: "udp" | "tcp" | "tls";
  auth_mode?: "register" | "ip";
  register?: boolean;
  codecs?: string[];
  srtp?: "off" | "offer" | "required";
  dtmf_mode?: "rfc2833" | "info" | "inband" | "auto";
  identity_header?: "none" | "pai" | "rpid";
  tls_verify?: boolean;
  allow_refer?: boolean;
  inbound_cidrs?: string[];
}

export interface TrunkTemplate {
  id: string;
  name: string;
  kind: TrunkKind;
  /** ISO country codes the template is offered for; ["*"] = everywhere. */
  countries: string[];
  description: string;
  /** Fields the admin must fill in, in the order the form asks for them. */
  ask: Array<"host" | "username" | "password" | "inbound_cidrs" | "caller_id_number" | "sip_domain">;
  /** Placeholder for the host when the carrier gives each customer their own. */
  host_hint?: string;
  defaults: TrunkDefaults;
  /** Shown under the form: what to set up on the other side. */
  notes: string[];
  docs_url?: string;
  verified: boolean;
  /** Not usable yet, with the reason (e.g. Teams needs a public certificate). */
  unavailable?: string;
}

const G711 = ["PCMA", "PCMU"];

export const TRUNK_TEMPLATES: TrunkTemplate[] = [
  {
    id: "generic-register", name: "Any SIP carrier (username and password)", kind: "carrier", countries: ["*"],
    description: "The carrier gave you a server address, a username and a password.",
    ask: ["host", "username", "password", "caller_id_number"],
    defaults: { port: 5060, transport: "udp", auth_mode: "register", register: true, codecs: G711 },
    notes: ["If the carrier gave an authentication ID that differs from the username, enter it under Advanced."],
    verified: true,
  },
  {
    id: "generic-ip", name: "Any SIP carrier (IP address based)", kind: "carrier", countries: ["*"],
    description: "The carrier trusts this appliance's public address; no password.",
    ask: ["host", "inbound_cidrs", "caller_id_number"],
    defaults: { port: 5060, transport: "udp", auth_mode: "ip", register: false, codecs: G711 },
    notes: ["Give the carrier this appliance's public IP address so they accept its calls."],
    verified: true,
  },
  {
    id: "twilio", name: "Twilio Elastic SIP Trunking", kind: "carrier", countries: ["*"],
    description: "Outbound to your Twilio termination URI; inbound from Twilio's signalling addresses.",
    ask: ["host", "username", "password", "inbound_cidrs", "caller_id_number"],
    host_hint: "yourtrunk.pstn.twilio.com",
    defaults: { port: 5060, transport: "udp", auth_mode: "register", register: false, codecs: ["PCMU", "PCMA"] },
    notes: [
      "Twilio does not accept REGISTER: calls in arrive on the Origination URI you set in Twilio (this appliance's address).",
      "Create a credential list in Twilio for the username and password, and add Twilio's signalling ranges for your edge region as carrier addresses.",
    ],
    docs_url: "https://www.twilio.com/docs/sip-trunking",
    verified: false,
  },
  {
    id: "telnyx", name: "Telnyx", kind: "carrier", countries: ["*"],
    description: "Credential connection with registration.",
    ask: ["username", "password", "caller_id_number"],
    defaults: { host: "sip.telnyx.com", port: 5060, transport: "udp", auth_mode: "register", register: true, codecs: G711 },
    notes: ["In the Telnyx portal create a credentials SIP connection and assign your numbers to it."],
    docs_url: "https://developers.telnyx.com/docs/voice/sip-trunking",
    verified: false,
  },
  {
    id: "uae-carrier", name: "UAE carrier SIP trunk (etisalat by e&, du)", kind: "carrier", countries: ["AE"],
    description: "Business SIP trunk from a licensed UAE operator, usually on a private link with IP authentication.",
    ask: ["host", "inbound_cidrs", "caller_id_number"],
    defaults: { port: 5060, transport: "udp", auth_mode: "ip", register: false, codecs: ["PCMA"], dtmf_mode: "rfc2833", identity_header: "pai" },
    notes: ["The operator gives you the SBC address and the addresses it calls from; ask them for the number format they expect (usually national, without +971)."],
    verified: false,
  },
  {
    id: "teams-direct-routing", name: "Microsoft Teams Direct Routing", kind: "teams", countries: ["*"],
    description: "Teams users call through this appliance's trunks, and Teams numbers ring here.",
    ask: ["sip_domain"],
    defaults: { host: "sip.pstnhub.microsoft.com", port: 5061, transport: "tls", auth_mode: "ip", register: false, codecs: ["PCMU", "PCMA", "G722"], srtp: "required", tls_verify: true, identity_header: "pai" },
    notes: [
      "Teams connects to a public name with a certificate from a public CA, set as an online PSTN gateway in Teams admin.",
      "Microsoft also sends calls from sip2 and sip3.pstnhub.microsoft.com.",
    ],
    docs_url: "https://learn.microsoft.com/en-us/microsoftteams/direct-routing-plan",
    verified: false,
    unavailable: "Needs a public name and certificate on the appliance's edge, which isn't set up yet.",
  },
  {
    id: "byoc", name: "Zoom Phone or Genesys Cloud BYOC", kind: "byoc", countries: ["*"],
    description: "Link a cloud phone system's bring-your-own-carrier trunk to this appliance.",
    ask: ["host", "inbound_cidrs"],
    host_hint: "the address the cloud service gives you",
    defaults: { port: 5061, transport: "tls", auth_mode: "ip", register: false, codecs: G711, srtp: "offer" },
    notes: ["Both sides allow each other's addresses; the cloud service lists its signalling addresses for your region."],
    verified: false,
  },
  {
    id: "pbx-cisco", name: "Cisco CUCM or CME", kind: "pbx", countries: ["*"],
    description: "SIP trunk to a Cisco phone system so extensions can call each other.",
    ask: ["host", "inbound_cidrs"],
    defaults: { port: 5060, transport: "tcp", auth_mode: "ip", register: false, codecs: G711, allow_refer: false },
    notes: ["On the Cisco side add a SIP trunk pointing to this appliance, with early offer enabled."],
    verified: false,
  },
  {
    id: "pbx-avaya", name: "Avaya Aura or IP Office", kind: "pbx", countries: ["*"],
    description: "SIP trunk to an Avaya system.",
    ask: ["host", "inbound_cidrs"],
    defaults: { port: 5060, transport: "tcp", auth_mode: "ip", register: false, codecs: G711 },
    notes: ["On the Avaya side add a SIP entity and entity link (Aura) or a SIP line (IP Office) for this appliance."],
    verified: false,
  },
  {
    id: "pbx-generic", name: "Another phone system (3CX, Asterisk, FreePBX, another ZenConnect)", kind: "pbx", countries: ["*"],
    description: "Peer trunk between two phone systems.",
    ask: ["host", "inbound_cidrs"],
    defaults: { port: 5060, transport: "udp", auth_mode: "ip", register: false, codecs: G711 },
    notes: ["Make the matching trunk on the other system, pointing to this appliance."],
    verified: false,
  },
  {
    id: "gateway", name: "VoIP gateway (FXO, E1/T1 or GSM)", kind: "gateway", countries: ["*"],
    description: "A box that connects analogue lines, ISDN/E1 or SIM cards (e.g. Grandstream, AudioCodes, Patton, Yeastar).",
    ask: ["host", "inbound_cidrs"],
    defaults: { port: 5060, transport: "udp", auth_mode: "ip", register: false, codecs: ["PCMA", "PCMU"], dtmf_mode: "rfc2833" },
    notes: ["Point the gateway's SIP server at this appliance and send all ports to it."],
    verified: false,
  },
  {
    id: "sbc", name: "Session border controller", kind: "sbc", countries: ["*"],
    description: "An SBC in front of your carriers (AudioCodes, Ribbon, Oracle, etc.).",
    ask: ["host", "inbound_cidrs"],
    defaults: { port: 5060, transport: "tcp", auth_mode: "ip", register: false, codecs: G711 },
    notes: ["Route the SBC's trunk to this appliance; carriers' settings stay on the SBC."],
    verified: false,
  },
];

export const KIND_LABEL: Record<TrunkKind, string> = {
  carrier: "SIP carrier",
  pbx: "Phone system link",
  gateway: "VoIP gateway",
  sbc: "SBC",
  teams: "Microsoft Teams",
  byoc: "Cloud BYOC",
};

/** Phone-side features that aren't available yet (the phone system thread, 2026-12-06). */
export const PHONE_SIDE_LIMITS = {
  t38: "Fax (T.38) needs an extra phone-system module that isn't installed yet.",
  inband: "In-band DTMF needs an extra phone-system module that isn't installed yet.",
  teams: "Teams Direct Routing needs a public name and certificate on the edge, not set up yet.",
} as const;

export function templateById(id: string | null | undefined): TrunkTemplate | undefined {
  return id ? TRUNK_TEMPLATES.find((t) => t.id === id) : undefined;
}
