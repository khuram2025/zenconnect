export type Role = "platform_admin" | "tenant_admin" | "supervisor" | "agent" | "developer";

export interface Me {
  user: { id: string; tenant_id: string | null; email: string; display_name: string; roles: Role[]; sip_subscriber_id: string | null; extension: string | null };
  tenants: Array<{ id: string; slug: string; name: string; sip_domain: string | null }>;
  /**
   * appliance (default): one company per install; its pages have no company in the URL (/phone).
   * company_id is that company (the person's own for company accounts), null before setup.
   * multi: several companies, URLs are /<short name>/<page>. Missing from older servers = multi.
   */
  site?: { deployment: "appliance" | "multi"; company_id: string | null; setup_needed: boolean };
}

/** Shortest password the server accepts (web sign-in and custom SIP passwords). */
export const MIN_PASSWORD = 5;

export interface Extension {
  id: string; extension: string; domain: string; display_name: string | null; record_calls: boolean; created_at: string;
  user_id: string | null; user_name: string | null; user_email: string | null; sip_password?: string; custom_password?: boolean;
}

export interface WebUser {
  id: string; email: string; display_name: string; roles: Role[]; disabled: boolean; last_login_at: string | null; created_at: string;
  sip_subscriber_id: string | null; extension: string | null; initial_password?: string;
  first_name?: string | null; last_name?: string | null; mobile?: string | null; language?: string | null; time_zone?: string | null;
}

export interface Cdr {
  id: string; call_uuid: string; caller_id_number: string | null; destination_number: string | null; context: string | null;
  start_stamp: string; answer_stamp: string | null; end_stamp: string; duration: number; billsec: number; hangup_cause: string | null;
  route_tag: string | null; recorded: boolean;
}

export interface Page<T> { items: T[]; next_cursor: string | null }

export interface PlatformTenant { id: string; slug: string; name: string; sip_domain: string | null; created_at: string; extension_count: number; user_count: number }

export const ROLE_LABEL: Record<Role, string> = {
  platform_admin: "System admin",
  tenant_admin: "Admin",
  supervisor: "Supervisor",
  agent: "Agent",
  developer: "Developer",
};
