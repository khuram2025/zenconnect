#!/usr/bin/env node
// Resource limits of the stack file that only add up across services. Run from anywhere:   node ci/check-limits.mjs
//   database   every connection the services can open together, plus tools and the superuser reserve, fits in
//              PostgreSQL's max_connections with 10% to spare, and its memory limit fits that many connections.
//              A Go service without a pool cap, or a new service with a database login nobody counted, fails.
//   sessions   Valkey holds sign-ins only (services/web-admin/server/src/auth/sessions.ts), all with a lifetime,
//              so any eviction policy signs people out silently: it must refuse writes when full instead. Its
//              memory limit leaves room for the copy an append-only file rewrite makes.
// Reads files only; needs no packages. An optional argument names another stack file.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stackFile = process.argv[2] ? resolve(process.argv[2]) : join(root, "deploy/compose/docker-compose.yml");
const problems = [];

// --- stack file: service name -> its lines (two-space indentation, as `docker compose config` accepts it) ---
const stack = {};
let section = "", current = null;
for (const line of readFileSync(stackFile, "utf8").split(/\r?\n/)) {
  if (/^[a-z]/.test(line)) { section = line.split(":")[0]; current = null; continue; }
  const m = section === "services" && line.match(/^ {2}([a-z0-9-]+):\s*$/);
  if (m) { current = m[1]; stack[current] = []; continue; }
  if (current && !/^\s*#/.test(line)) stack[current].push(line);
}
const text = (s) => (stack[s] ?? []).join("\n");
/** "${NAME:-123}" -> "123"; anything else unchanged. */
const defaults = (v) => v.replace(/\$\{[A-Z0-9_]+:?-([^}]*)\}/g, "$1");
const setting = (s, name) => {
  const m = text(s).match(new RegExp(`^\\s+${name}:\\s*(.+?)\\s*$`, "m"));
  return m ? defaults(m[1]).replace(/^"|"$/g, "") : undefined;
};
const mb = (v) => {
  const m = String(v ?? "").trim().match(/^(\d+)\s*(k|m|g)b?$/i);
  return m ? Number(m[1]) * { k: 1 / 1024, m: 1, g: 1024 }[m[2].toLowerCase()] : NaN;
};

// --- database connections ------------------------------------------------------------------------
// Not a pool in a Go service: the most connections each can hold at once, and why.
const FIXED = {
  kamailio: [16, "one per process (SIP workers, TCP workers, timers)"],
  "pbx-control": [4, "trunk events, surveys, feature codes, SIP trace"],
  "pbx-provisioner": [2, "render and event handling"],
  freeswitch: [1, "call records (mod_cdr_pg_csv)"],
  "call-export": [1, "profile exports"],
  "cdr-recovery": [1, "only while refused call records are being loaded"],
};
const POOL_SETTING = { "web-admin": "PG_POOL_MAX", reporting: "REPORTING_DB_MAX_CONNS", "ivr-studio": "IVR_DB_POOL_SIZE" };
const TOOLS = 3;      // backup, migrations, an administrator's psql
const RESERVED = 3;   // superuser_reserved_connections (PostgreSQL's default)

function goPool(service) {
  let cap = NaN, uses = false;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.endsWith(".go") || e.name.endsWith("_test.go") || p.includes("testpg")) continue;
      const src = readFileSync(p, "utf8");
      if (/pgxpool\.New/.test(src)) uses = true;
      const m = src.match(/\.MaxConns = (\d+)/);
      if (m) cap = Number(m[1]);
    }
  };
  walk(join(root, "services", service));
  return { uses, cap };
}

let total = 0;
const rows = [];
for (const s of Object.keys(stack)) {
  if (s === "postgres" || !/DATABASE_URL:|PGHOST:|_DB_PASSWORD/.test(text(s))) continue;
  let n = NaN, why = "";
  if (FIXED[s]) [n, why] = FIXED[s];
  else if (POOL_SETTING[s]) {
    n = Number(setting(s, POOL_SETTING[s]));
    why = POOL_SETTING[s];
    if (!Number.isInteger(n)) { problems.push(`database: ${s} does not set ${why} in the stack file`); continue; }
  } else if (existsSync(join(root, "services", s, "go.mod"))) {
    const p = goPool(s);
    n = p.cap; why = "pool in the code";
    if (!Number.isInteger(n)) { problems.push(`database: ${s} opens a pool without a cap (set MaxConns)`); continue; }
  }
  if (!Number.isInteger(n)) { problems.push(`database: ${s} has a database login but its connections are not counted in ci/check-limits.mjs`); continue; }
  total += n;
  rows.push(`${s} ${n}`);
}
const need = total + TOOLS + RESERVED;
const max = Number(defaults(text("postgres").match(/max_connections=(\S+)/)?.[1] ?? "100"));
if (!(max >= Math.ceil(need * 1.1))) {
  problems.push(`database: services can open ${total} connections (${rows.join(", ")}), with tools and the superuser reserve ${need}; ` +
    `max_connections ${max} must be at least ${Math.ceil(need * 1.1)}`);
}
// Shared buffers, 64 MB for maintenance and WAL, and about 5 MB for each connection (backend and some sorting).
const shared = mb(text("postgres").match(/shared_buffers=(\S+)/)?.[1]);
const pgLimit = mb(setting("postgres", "mem_limit"));
const pgNeed = Math.round(shared + 64 + need * 5);
if (!(pgLimit >= pgNeed)) problems.push(`database: mem_limit ${pgLimit} MB is below the ${pgNeed} MB that ${need} connections can need`);

// --- session store -------------------------------------------------------------------------------
const vk = defaults(text("valkey"));
const policy = vk.match(/--maxmemory-policy (\S+)/)?.[1] ?? "noeviction";
const store = mb(vk.match(/--maxmemory (\S+)/)?.[1]);
const vkLimit = mb(setting("valkey", "mem_limit"));
if (policy !== "noeviction") problems.push(`sessions: valkey policy ${policy} removes sign-ins when it is full; use noeviction`);
if (!store) problems.push("sessions: valkey has no maxmemory, so the kernel would kill it instead of it refusing a write");
else if (!(vkLimit >= store * 1.75)) problems.push(`sessions: valkey mem_limit ${vkLimit} MB leaves no room for a rewrite of ${store} MB`);

for (const p of problems) console.log(p);
if (!problems.length) {
  console.log(`limits: services can open ${total} database connections, ${need} with tools and reserve, of ${max}; ` +
    `database memory ${pgNeed} of ${pgLimit} MB; sessions are never evicted (${store} of ${vkLimit} MB)`);
}
process.exit(problems.length ? 1 : 0);
