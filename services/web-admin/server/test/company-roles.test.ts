import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

suite("Company roles and recording access", () => {
  it("enforces scope, self-protection, revision checks, propagation and audit history", async () => {
    const db = await freshDatabase();
    const h = await makeApp(db);
    try {
      const root = client(h.app);
      const creds = await bootstrapAdmin(h.db);
      expect((await root.login(creds.email, creds.password)).status).toBe(200);
      async function tenant(slug: string) {
        const r = await root.post("/platform/tenants", { name:slug, slug, sip_domain:slug+".test" });
        expect(r.status).toBe(201);
        return r.body.id as string;
      }
      const tid = await tenant("retail");
      const second = await tenant("warehouse");
      const base = "/tenants/"+tid;
      const url = base+"/company-roles";
      async function user(company: string, role: string) {
        const email = role+"@"+company+".test";
        const password = randomUUID()+"aA9!";
        const r = await root.post("/tenants/"+company+"/users", {display_name:role,email,password,roles:[role]});
        expect(r.status).toBe(201);
        const api = client(h.app);
        expect((await api.login(email,password)).status).toBe(200);
        return {api,id:r.body.id as string};
      }
      const {api:admin,id} = await user(tid,"tenant_admin");
      const {api:agent,id:uid} = await user(tid,"agent");
      const {api:outside,id:external} = await user(second,"tenant_admin");
      const loose = (revision:number,roles:string[],playback=false) => ({mode:"individual",roles,revision,playback,controls:false,deletion:false});
      const preset = {name:"Review team",description:"Call reviews",roles:["quality"],playback:true,controls:false,deletion:false};
      const path = url+"/users/"+uid;
      const library = base+"/recordings/library";
      expect((await admin.get(url)).body.people).toHaveLength(2);
      expect((await agent.get(url)).status).toBe(403);
      expect((await agent.post(url,preset)).status).toBe(403);
      expect((await agent.put(path,loose(1,["tenant_admin"]))).status).toBe(403);
      expect((await outside.get(url)).status).toBe(404);
      expect((await admin.put(url+"/users/"+external,loose(1,["agent"]))).status).toBe(404);
      expect((await admin.put(url+"/users/"+id,loose(1,["agent"]))).status).toBe(422);
      for (const invalid of [{name:"Admin"},{roles:["platform_admin"]},{deletion:true},{roles:["agent","agent"]},{roles:["auditor"]},{controls:true}]) {
        expect((await admin.post(url,{...preset,...invalid})).status).toBe(422);
      }
      const r = await admin.post(url,preset);
      expect(r.status).toBe(201);
      const rid = r.body.id;
      const role = url+"/"+rid;
      const grant = {mode:"role",revision:1,role_id:rid,role_revision:1};
      expect((await admin.post(url,{...preset,name:"review team"})).status).toBe(409);
      expect((await outside.put("/tenants/"+second+"/company-roles/users/"+external,grant)).status).toBe(404);
      expect((await admin.put(path,grant)).status).toBe(200);
      expect((await admin.put(path,grant)).status).toBe(409);
      expect((await admin.get(base+"/users/"+uid)).body.access_role_name).toBe(preset.name);
      expect((await admin.patch(base+"/users/"+uid,{roles:["agent"]})).status).toBe(422);
      expect((await agent.get(library)).body.can_play).toBe(true);
      expect((await admin.del(role+"?revision=1")).status).toBe(409);
      expect((await admin.patch(role,{...preset,revision:1,members:[]})).status).toBe(409);
      expect((await admin.patch(role,{...preset,revision:1,members:[uid],playback:false})).status).toBe(200);
      expect((await agent.get(library)).body.can_play).toBe(false);
      expect((await agent.get(base+"/call-intelligence/calls/"+randomUUID())).status).toBe(403);
      expect((await agent.get(base+"/call-intelligence/calls?full_summary=1")).status).toBe(200);
      expect((await admin.put(path,{...grant,revision:3})).status).toBe(409);
      expect((await admin.put(path,loose(3,["agent"]))).status).toBe(200);
      expect((await admin.get(base+"/users/"+uid)).body.access_role_name).toBeNull();
      expect((await admin.put(path,{...grant,revision:4,role_revision:2})).status).toBe(200);
      await db.admin.query("UPDATE web_users SET roles=ARRAY['agent'] WHERE id=$1",[uid]);
      expect((await admin.get(base+"/users/"+uid)).body.access_role_name).toBeNull();
      expect((await admin.del(role+"?revision=2")).status).toBe(204);
      expect((await admin.put(url+"/users/"+id,loose(1,["tenant_admin"],true))).status).toBe(200);
      expect((await admin.get(library)).body.can_play).toBe(true);
      const high = await admin.post(url,{...preset,roles:["tenant_admin"],deletion:true});
      expect(high.status).toBe(201);
      expect((await admin.put(url+"/users/"+id,{...grant,revision:2,role_id:high.body.id})).status).toBe(200);
      expect((await admin.patch(url+"/"+high.body.id,{...preset,revision:1,members:[id]})).status).toBe(422);
      const entries = await db.admin.query("SELECT action FROM audit_log WHERE tenant_id=$1 AND action IN ('admin.role_created','admin.role_updated','admin.role_deleted','admin.user_access_updated')",[tid]);
      expect(entries.rowCount).toBe(9);
    } finally {
      await h.close();
      await db.drop();
    }
  },120_000);
});
