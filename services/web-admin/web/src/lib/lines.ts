// Shared shapes and helpers for the Lines ("Voice & chat") pages. Server side: routes/trunks.ts.
import type { TrunkKind } from "@server/lib/trunk-templates";
export type { TrunkKind };

export type TrunkState = "up" | "down" | "registering" | "failed" | "unknown";
export interface Trunk {
  id: string; name: string; host: string; port: number; transport: "udp" | "tcp" | "tls"; auth_mode: "register" | "ip";
  username: string | null; register: boolean; inbound_cidrs: string[]; codecs: string[];
  caller_id_mode: "extension" | "trunk_number" | "passthrough"; caller_id_number: string | null; caller_id_name: string | null;
  failover_order: number | null; is_default_outbound: boolean; outbound_prefix: string | null; max_channels: number | null; enabled: boolean;
  has_password: boolean; status: { state: TrunkState; last_error: string | null; updated_at: string } | null; did_count: number;
  created_at: string; updated_at: string;
  // 027
  kind: TrunkKind; template_id: string | null; auth_username: string | null; sip_domain: string | null;
  outbound_proxy: string | null; outbound_proxy_port: number | null; register_expiry_s: number; tls_verify: boolean;
  srtp: "off" | "offer" | "required"; dtmf_mode: "rfc2833" | "info" | "inband" | "auto"; t38: boolean;
  allow_refer: boolean; allow_replaces: boolean; send_diversion: boolean; identity_header: "none" | "pai" | "rpid";
  privacy: boolean; public_address: string | null; allow_inbound: boolean; allow_outbound: boolean;
  max_inbound: number | null; max_outbound: number | null; max_cps: number | null; max_call_s: number | null; inbound_e164: boolean;
}
export const STATE: Record<TrunkState | "pending" | "off" | "accepting", { label: string; tone: "success" | "neutral" | "warning" | "danger"; dot: string }> = {
  up: { label: "Connected", tone: "success", dot: "bg-success" },
  registering: { label: "Registering", tone: "warning", dot: "bg-warning animate-pulse" },
  down: { label: "Down", tone: "danger", dot: "bg-danger" },
  failed: { label: "Failed", tone: "danger", dot: "bg-danger" },
  unknown: { label: "Unknown", tone: "neutral", dot: "bg-muted-fg" },
  pending: { label: "Waiting for the phone system", tone: "neutral", dot: "bg-muted-fg" },
  // IP-authenticated trunks are not pinged, so the phone system reports them as unknown by design.
  accepting: { label: "Accepting calls from the carrier's addresses", tone: "success", dot: "bg-success/60" },
  off: { label: "Off", tone: "neutral", dot: "bg-muted-fg/60" },
};
export const stateOf = (t: Trunk) => {
  if (!t.enabled) return "off";
  if (t.auth_mode === "ip" && (!t.status || t.status.state === "unknown")) return "accepting";
  return t.status?.state ?? "pending";
};


export interface LinesOverview {
  hours: Array<{ hour: string; inbound: number; outbound: number; answered: number }>;
  totals: { attempted: number; answered: number; acd_sec: number | null; inbound: number; outbound: number; asr: number | null };
  failure_causes: Array<{ cause: string; calls: number }>;
}
