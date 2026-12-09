import type { Config } from "../config.js";
import type { Db } from "./db.js";

/** A company as the sign-in page and the console need it. */
export interface SiteCompany { id: string; slug: string; name: string; sip_domain: string | null }

/**
 * The company an on-site appliance serves (ZC_DEPLOYMENT=appliance, the default): ZC_SITE_COMPANY
 * if set and present, otherwise the oldest company. null before the setup screen has created one,
 * and always null with ZC_DEPLOYMENT=multi.
 *
 * Read through migration 022's site_list_companies() because it is needed before anyone signs in.
 * Cached briefly; setup() clears it.
 */
export class Site {
  private cached: { at: number; all: SiteCompany[] } | null = null;
  constructor(private cfg: Pick<Config, "deployment" | "siteCompany">, private db: Db, private ttlMs = 10_000) {}

  get appliance(): boolean {
    return this.cfg.deployment === "appliance";
  }

  async companies(): Promise<SiteCompany[]> {
    if (this.cached && Date.now() - this.cached.at < this.ttlMs) return this.cached.all;
    const r = await this.db.platform((c) => c.query("SELECT id, slug, name, sip_domain FROM site_list_companies()"));
    this.cached = { at: Date.now(), all: r.rows };
    return r.rows;
  }

  async company(): Promise<SiteCompany | null> {
    if (!this.appliance) return null;
    const all = await this.companies();
    if (!all.length) return null;
    return (this.cfg.siteCompany && all.find((t) => t.slug === this.cfg.siteCompany)) || all[0]!;
  }

  forget() {
    this.cached = null;
  }
}
