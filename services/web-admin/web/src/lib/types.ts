export type Role = "platform_admin" | "tenant_admin" | "supervisor" | "agent" | "developer" | "quality" | "integration_admin" | "auditor";
/** Company roles in the order the console offers them (migration 116 added the last three). */
export const COMPANY_ROLES: Role[] = ["agent", "supervisor", "tenant_admin", "developer", "quality", "integration_admin", "auditor"];

export interface Me {
  user: { id: string; tenant_id: string | null; email: string; display_name: string; roles: Role[]; sip_subscriber_id: string | null; extension: string | null; recording_playback_allowed?: boolean; recording_delete_allowed?: boolean };
  /**
   * demo: a made-up demo company (tenants.demo, migration 066); the console labels its pages "Demo data".
   * time_zone: the company's own zone (reports setting or business hours), null without one (lib/zone.ts).
   */
  tenants: Array<{ id: string; slug: string; name: string; sip_domain: string | null; demo?: boolean; time_zone?: string | null }>;
  /**
   * appliance (default): one company per install; its pages have no company in the URL (/phone).
   * company_id is that company (the person's own for company accounts), null before setup.
   * multi: several companies, URLs are /<short name>/<page>. Missing from older servers = multi.
   */
  site?: { deployment: "appliance" | "multi"; company_id: string | null; setup_needed: boolean };
}

/** Shortest password the server accepts (web sign-in and custom SIP passwords). */
export const MIN_PASSWORD = 5;
/** Shortest password in a new company (server/src/auth/policy.ts NEW_COMPANY_RULES). */
export const NEW_COMPANY_MIN_PASSWORD = 10;

export interface Extension {
  id: string; extension: string; domain: string; display_name: string | null; record_calls: boolean; created_at: string;
  user_id: string | null; user_name: string | null; user_email: string | null; sip_password?: string; custom_password?: boolean;
}

export interface WebUser {
  access_role_name?: string | null;
  recording_playback_allowed?: boolean; recording_delete_allowed?: boolean; recording_controls_allowed?: boolean;
  id: string; email: string; display_name: string; roles: Role[]; disabled: boolean; last_login_at: string | null; created_at: string;
  sip_subscriber_id: string | null; extension: string | null; initial_password?: string;
  first_name?: string | null; last_name?: string | null; mobile?: string | null; language?: string | null; time_zone?: string | null;
  /** Two-step sign-in is on (migration 111). */
  mfa_enabled?: boolean;
  /** Locked after too many wrong passwords until then (migration 113), or null. */
  locked_until?: string | null;
}

export interface Cdr {
  id: string; call_uuid: string; caller_id_number: string | null; destination_number: string | null; context: string | null;
  start_stamp: string; answer_stamp: string | null; end_stamp: string; duration: number; billsec: number; hangup_cause: string | null;
  route_tag: string | null; recorded: boolean;
  /** A person or an AI agent took the call; menu_only: the caller reached only the phone menu (server lib/call-outcome.ts). */
  answered: boolean; menu_only: boolean; talk_seconds: number;
}

export interface Page<T> { items: T[]; next_cursor: string | null }

export interface PlatformTenant { id: string; slug: string; name: string; sip_domain: string | null; created_at: string; extension_count: number; user_count: number }

export const ROLE_LABEL: Record<Role, string> = {
  platform_admin: "System admin",
  tenant_admin: "Admin",
  supervisor: "Supervisor",
  agent: "Agent",
  developer: "Developer",
  quality: "Quality reviewer",
  integration_admin: "Integration admin",
  auditor: "Auditor",
};
