/**
 * Renders the developer portal (GET /api/public/docs) from the public API's OpenAPI document, so the
 * page always matches the file that CI lints and the tests check (build plan P3-13). Plain HTML and
 * CSS, no scripts and nothing from the internet, so it works on an appliance without internet access
 * and under the console's Content-Security-Policy.
 */
type Json = Record<string, any>;

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function inline(s: string): string {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

/** The small part of Markdown the spec uses: paragraphs, bullet lists, fenced code, `code`, **bold**. */
export function markdown(src: string | undefined): string {
  if (!src) return "";
  const out: string[] = [];
  const lines = src.replace(/\r/g, "").split("\n");
  let para: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(" "))}</p>`);
    if (list.length) out.push(`<ul>${list.map((l) => `<li>${inline(l)}</li>`).join("")}</ul>`);
    para = [];
    list = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.startsWith("```")) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i]!.startsWith("```"); i++) code.push(lines[i]!);
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
    } else if (/^\s*-\s+/.test(l)) {
      if (para.length) { out.push(`<p>${inline(para.join(" "))}</p>`); para = []; }
      list.push(l.replace(/^\s*-\s+/, ""));
    } else if (!l.trim()) flush();
    else para.push(l.trim());
  }
  flush();
  return out.join("\n");
}

function deref(spec: Json, s: Json | undefined): Json {
  let x = s ?? {};
  for (let n = 0; x.$ref && n < 10; n++) {
    x = x.$ref.replace(/^#\//, "").split("/").reduce((o: Json, k: string) => o?.[k], spec) ?? {};
  }
  return x;
}

function typeOf(spec: Json, s: Json): string {
  const x = deref(spec, s);
  if (s?.$ref) return s.$ref.split("/").pop();
  if (x.enum) return x.enum.map((v: unknown) => JSON.stringify(v)).join(" | ");
  if (x.const !== undefined) return JSON.stringify(x.const);
  const t = Array.isArray(x.type) ? x.type.join(" | ") : x.type ?? (x.allOf ? "object" : "any");
  if (t === "array") return `array of ${typeOf(spec, x.items ?? {})}`;
  return x.format ? `${t} (${x.format})` : t;
}

/** Properties of a schema, following $ref and allOf. */
function props(spec: Json, s: Json): { props: Json; required: string[] } {
  const x = deref(spec, s);
  let p: Json = { ...(x.properties ?? {}) };
  let r: string[] = [...(x.required ?? [])];
  for (const part of x.allOf ?? []) {
    const sub = props(spec, part);
    for (const [k, v] of Object.entries(sub.props)) {
      const prev = deref(spec, p[k]);
      // A later allOf part that narrows an object property (CallbackEvent.data) merges into it.
      p[k] = prev.type === "object" && (v as Json).properties ? { ...prev, properties: { ...(prev.properties ?? {}), ...(v as Json).properties } } : v;
    }
    r = [...r, ...sub.required];
  }
  return { props: p, required: r };
}

function schemaTable(spec: Json, s: Json, depth = 0): string {
  const { props: p, required } = props(spec, s);
  const names = Object.keys(p);
  if (!names.length) return `<p class="muted">${esc(typeOf(spec, s))}</p>`;
  const rows = names.map((n) => {
    const v = p[n] as Json;
    const d = deref(spec, v);
    const nested = depth < 1 && d.type === "object" && d.properties ? schemaTable(spec, d, depth + 1) : "";
    const extra = [d.pattern ? `pattern <code>${esc(d.pattern)}</code>` : "", d.maxLength ? `at most ${d.maxLength} characters` : "",
      d.minimum !== undefined ? `minimum ${d.minimum}` : "", d.maximum !== undefined ? `maximum ${d.maximum}` : ""].filter(Boolean).join(", ");
    return `<tr><td><code>${esc(n)}</code>${required.includes(n) ? ' <span class="req">required</span>' : ""}</td>` +
      `<td>${esc(typeOf(spec, v))}</td><td>${markdown(d.description ?? v.description)}${extra ? `<p class="muted">${extra}</p>` : ""}${nested}</td></tr>`;
  });
  return `<table><thead><tr><th scope="col">Field</th><th scope="col">Type</th><th scope="col">Notes</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function operation(spec: Json, base: string, method: string, path: string, op: Json, isHook = false): string {
  const id = slug(op.operationId ?? `${method}-${path}`);
  const params = (op.parameters ?? []).map((x: Json) => deref(spec, x));
  const body = op.requestBody?.content?.["application/json"];
  const parts: string[] = [];
  parts.push(`<section class="op" id="${id}" aria-labelledby="${id}-h">`);
  parts.push(isHook
    ? `<h3 id="${id}-h"><span class="m post">event</span> <code>${esc(path)}</code> <span class="sum">${esc(op.summary)}</span></h3>`
    : `<h3 id="${id}-h"><span class="m ${method}">${method.toUpperCase()}</span> <code>${esc(path)}</code> <span class="sum">${esc(op.summary)}</span></h3>`);
  parts.push(markdown(op.description));
  if (params.length) {
    parts.push("<h4>Parameters</h4><table><thead><tr><th scope=\"col\">Name</th><th scope=\"col\">In</th><th scope=\"col\">Type</th><th scope=\"col\">Notes</th></tr></thead><tbody>");
    for (const p of params) {
      parts.push(`<tr><td><code>${esc(p.name)}</code>${p.required ? ' <span class="req">required</span>' : ""}</td><td>${esc(p.in)}</td><td>${esc(typeOf(spec, p.schema ?? {}))}</td><td>${markdown(p.description)}</td></tr>`);
    }
    parts.push("</tbody></table>");
  }
  if (body?.schema) {
    parts.push(`<h4>${isHook ? "Payload" : "Request body"}</h4>`);
    parts.push(schemaTable(spec, body.schema));
  }
  if (!isHook) {
    const ex = body?.example ? ` \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(body.example)}'` : "";
    const url = `${base}${path.replace(/\{([^}]+)\}/g, (_m, n) => `<${n}>`)}`;
    parts.push(`<h4>Example</h4><pre><code>${esc(`curl -X ${method.toUpperCase()} "https://<your-server>${url}" \\\n  -H "Authorization: Bearer $ZENCONNECT_API_KEY"${ex}`)}</code></pre>`);
    parts.push("<h4>Responses</h4><table><thead><tr><th scope=\"col\">Status</th><th scope=\"col\">Meaning</th><th scope=\"col\">Body</th></tr></thead><tbody>");
    for (const [code, r0] of Object.entries(op.responses ?? {})) {
      const r = deref(spec, r0 as Json);
      const ct = r.content ? Object.keys(r.content)[0]! : "";
      const sch = ct ? r.content[ct].schema : null;
      parts.push(`<tr><td><code>${esc(code)}</code></td><td>${markdown(r.description)}</td><td>${sch ? esc(typeOf(spec, sch)) : ""}</td></tr>`);
    }
    parts.push("</tbody></table>");
  }
  parts.push("</section>");
  return parts.join("\n");
}

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#14161a;--muted:#5b6270;--line:#e3e6ea;--code:#f4f5f7;--accent:#2457d6}
@media (prefers-color-scheme:dark){:root{--bg:#111317;--fg:#e8eaee;--muted:#a4abb7;--line:#2a2e36;--code:#1b1e24;--accent:#8fb0ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--accent)}main{max-width:980px;margin:0 auto;padding:24px 16px 64px}
header{border-bottom:1px solid var(--line);padding-bottom:12px;margin-bottom:16px}
h1{font-size:1.6rem;margin:.2em 0}h2{font-size:1.25rem;margin-top:2em;border-bottom:1px solid var(--line);padding-bottom:4px}
h3{font-size:1.05rem;margin:1.6em 0 .4em;display:flex;flex-wrap:wrap;gap:8px;align-items:center}h4{margin:1em 0 .3em;font-size:.95rem}
code{font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);padding:1px 4px;border-radius:4px;overflow-wrap:anywhere}
pre{background:var(--code);padding:12px;border-radius:6px;overflow-x:auto}pre code{padding:0;background:none}
table{border-collapse:collapse;width:100%;margin:.4em 0;display:block;overflow-x:auto}th,td{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
td p{margin:.2em 0}.muted{color:var(--muted)}.req{color:#b3261e;font-size:.8em}@media (prefers-color-scheme:dark){.req{color:#ffb4a9}}
.m{font:600 12px ui-monospace,monospace;padding:2px 6px;border-radius:4px;color:#fff;background:#4b5563}.m.get{background:#1f6f43}.m.post{background:#2457d6}
.sum{font-weight:400;color:var(--muted)}nav ul{padding-left:1.2em}.op{border-top:1px solid var(--line)}
`;

export function renderDocs(spec: Json): string {
  const base = (spec.servers?.[0]?.url ?? "") as string;
  const ops: string[] = [];
  const toc: string[] = [];
  const tags: Json[] = spec.tags ?? [];
  for (const tag of tags) {
    ops.push(`<h2 id="${slug(tag.name)}">${esc(tag.name)}</h2>${markdown(tag.description)}`);
    toc.push(`<li><a href="#${slug(tag.name)}">${esc(tag.name)}</a><ul>`);
    for (const [path, item] of Object.entries(spec.paths ?? {}) as [string, Json][]) {
      for (const method of ["get", "post", "put", "patch", "delete"]) {
        const op = item[method];
        if (!op || !(op.tags ?? []).includes(tag.name)) continue;
        ops.push(operation(spec, base, method, path, op));
        toc.push(`<li><a href="#${slug(op.operationId)}">${esc(op.summary)}</a></li>`);
      }
    }
    toc.push("</ul></li>");
  }
  const hooks = Object.entries(spec.webhooks ?? {}) as [string, Json][];
  if (hooks.length) {
    ops.push('<h2 id="webhooks">Webhooks</h2><p>Events your subscribed URL receives. Subscribe and see delivery statistics in the console under Integrations, Webhooks.</p>');
    toc.push('<li><a href="#webhooks">Webhooks</a><ul>');
    for (const [name, item] of hooks) {
      ops.push(operation(spec, base, "post", name, item.post, true));
      toc.push(`<li><a href="#${slug(item.post.operationId)}">${esc(name)}</a></li>`);
    }
    toc.push("</ul></li>");
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(spec.info?.title)} ${esc(spec.info?.version)}</title><style>${CSS}</style></head>
<body><main>
<header><h1>${esc(spec.info?.title)}</h1><p class="muted">Version ${esc(spec.info?.version)} · <a href="${esc(base)}/openapi.json">OpenAPI document</a></p><p>${esc(spec.info?.summary)}</p></header>
<nav aria-label="Contents"><h2>Contents</h2><ul><li><a href="#overview">Overview</a></li>${toc.join("")}</ul></nav>
<h2 id="overview">Overview</h2>
${markdown(spec.info?.description)}
${ops.join("\n")}
</main></body></html>`;
}
