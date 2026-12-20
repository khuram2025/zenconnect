// ZenConnect IVR Studio: visual builder for zenconnect.ivr/v1 flows.
// Plain ES module, no build step. All flow text is user-authored, so it is
// only ever inserted with textContent / attributes, never as HTML.

const SVGNS = "http://www.w3.org/2000/svg";
const NODE_W = 190;
const NODE_H = 58;
const DEV_TENANT = "00000000-0000-4000-8000-000000000001";

const TYPES = {
  answer: "Answer",
  play: "Play",
  collect_dtmf: "Collect digits",
  condition: "Condition",
  route: "Route to queue / ext",
  ai_agent: "AI agent",
  http_tool: "HTTP tool",
  transfer: "Transfer",
  hangup: "Hang up",
};

// ---------------------------------------------------------------- state
const params = new URLSearchParams(location.search);
const devAuth = document.body.dataset.devAuth === "true";
const tenant = params.get("tenant") || safeStorage("get", "zc.ivr.tenant") || (devAuth ? DEV_TENANT : "");
if (params.get("tenant")) safeStorage("set", "zc.ivr.tenant", params.get("tenant"));
const apiBase = (window.ZC_IVR_API_BASE || "").replace(/\/$/, "");

const state = {
  flow: blankFlow(),
  selected: null,
  flowId: null,
  flowRecord: null,
  validation: null,
  path: new Set(),
  pathEdges: new Set(),
  uncovered: new Set(),
  zoom: 1,
  pan: { x: 40, y: 40 },
};

const $ = (id) => document.getElementById(id);

function safeStorage(op, key, value) {
  try {
    return op === "get" ? localStorage.getItem(key) : localStorage.setItem(key, value);
  } catch {
    return null;
  }
}

function blankFlow() {
  return {
    schema_version: "zenconnect.ivr/v1",
    name: "New IVR",
    languages: ["en"],
    default_language: "en",
    start: "answer",
    emergency: { pack: "default", numbers: ["112", "911", "999"], destination: "112" },
    nodes: [
      { id: "answer", type: "answer", next: "welcome", ui: { x: 0, y: 0 } },
      { id: "welcome", type: "play", prompt: { say: { en: "Thank you for calling." } }, next: "hangup", ui: { x: 240, y: 0 } },
      { id: "hangup", type: "hangup", ui: { x: 480, y: 0 } },
    ],
    tests: [],
  };
}

// ---------------------------------------------------------------- API
async function api(method, path, body) {
  if (!tenant) throw new Error("No tenant selected. Open the studio with ?tenant=<tenant uuid>.");
  const res = await fetch(`${apiBase}/api/v1/tenants/${encodeURIComponent(tenant)}/ivr${path}`, {
    method,
    headers: { "content-type": "application/json", "x-requested-with": "zenconnect" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.detail || `${res.status} ${res.statusText}`);
    err.data = data;
    throw err;
  }
  return data;
}

function setStatus(text, kind = "") {
  const s = $("status");
  s.textContent = text;
  s.className = `status ${kind}`;
}

async function busy(btn, fn) {
  btn.disabled = true;
  try {
    return await fn();
  } catch (e) {
    setStatus(e.message, "bad");
    if (e.data?.validation) showIssues(e.data.validation);
    if (e.data?.test_run) showTests(e.data.test_run);
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- graph helpers
function edgesOf(n) {
  const out = [];
  const add = (port, to) => typeof to === "string" && to && out.push({ from: n.id, to, port });
  switch (n.type) {
    case "answer":
    case "play":
      add("next", n.next);
      break;
    case "collect_dtmf":
      for (const [d, o] of Object.entries(n.options || {})) add(`option:${d}`, o && o.next);
      add("next", n.next);
      add("on_failure", n.on_failure);
      add("on_timeout", n.on_timeout);
      break;
    case "condition":
      (n.branches || []).forEach((b, i) => add(`branch:${i}`, b && b.next));
      add("else", n.else);
      break;
    case "route":
    case "transfer":
      add("on_failure", n.on_failure);
      break;
    case "ai_agent":
      for (const [k, to] of Object.entries(n.outcomes || {})) add(`outcome:${k}`, to);
      add("on_error", n.on_error);
      break;
    case "http_tool":
      add("next", n.next);
      add("on_error", n.on_error);
      break;
  }
  return out;
}
const edgeKey = (e) => `${e.from}|${e.port}|${e.to}`;
const byId = (id) => state.flow.nodes.find((n) => n.id === id);

function autoLayout(force = false) {
  const nodes = state.flow.nodes;
  if (!force && nodes.every((n) => n.ui)) return;
  const level = new Map();
  const q = [];
  if (byId(state.flow.start)) (level.set(state.flow.start, 0), q.push(state.flow.start));
  while (q.length) {
    const id = q.shift();
    const n = byId(id);
    if (!n) continue;
    for (const e of edgesOf(n)) if (!level.has(e.to) && byId(e.to)) (level.set(e.to, level.get(id) + 1), q.push(e.to));
  }
  const maxL = Math.max(0, ...level.values());
  const rows = new Map();
  for (const n of nodes) {
    const l = level.has(n.id) ? level.get(n.id) : maxL + 1;
    if (!rows.has(l)) rows.set(l, []);
    rows.get(l).push(n);
  }
  const widest = Math.max(...[...rows.values()].map((r) => r.length));
  for (const [l, row] of rows) {
    const offset = ((widest - row.length) * (NODE_W + 40)) / 2;
    row.forEach((n, i) => {
      if (force || !n.ui) n.ui = { x: Math.round(offset + i * (NODE_W + 40)), y: l * (NODE_H + 70) };
    });
  }
}

// ---------------------------------------------------------------- canvas
function svg(tag, attrs = {}, parent) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (parent) parent.appendChild(el);
  return el;
}

function nodeTitle(n) {
  if (n.label) return n.label;
  if (n.type === "route" && n.target) return n.target.kind === "queue" ? `Queue ${n.target.queue}` : n.target.kind === "voicemail" ? `Voicemail ${n.target.extension}` : `Ext ${n.target.extension}`;
  if (n.type === "transfer") return `To ${n.to || "?"}`;
  if (n.type === "ai_agent") return n.agent || n.id;
  return n.id;
}

function render() {
  autoLayout();
  const edgesG = $("edges");
  const nodesG = $("nodes");
  edgesG.replaceChildren();
  nodesG.replaceChildren();
  $("viewport").setAttribute("transform", `translate(${state.pan.x},${state.pan.y}) scale(${state.zoom})`);

  const problems = new Map();
  for (const i of state.validation?.issues || []) if (i.node_id) {
    const prev = problems.get(i.node_id);
    if (prev !== "error") problems.set(i.node_id, i.severity);
  }

  for (const n of state.flow.nodes) {
    for (const e of edgesOf(n)) {
      const t = byId(e.to);
      if (!t || !n.ui || !t.ui) continue;
      let x1 = n.ui.x + NODE_W / 2, y1 = n.ui.y + NODE_H;
      let x2 = t.ui.x + NODE_W / 2, y2 = t.ui.y;
      let d;
      const forward = y2 > y1 + 10;
      if (forward) {
        const my = (y1 + y2) / 2;
        d = `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
      } else {
        // Back or sideways edge: leave and enter on the right-hand side.
        x1 = n.ui.x + NODE_W;
        y1 = n.ui.y + NODE_H / 2;
        x2 = t.ui.x + NODE_W;
        y2 = t.ui.y + NODE_H / 2;
        const out = Math.max(x1, x2) + 70;
        d = `M${x1},${y1} C${out},${y1} ${out},${y2} ${x2 + 2},${y2}`;
      }
      const cls = ["edge"];
      if (state.pathEdges.has(edgeKey(e))) cls.push("on-path");
      if (state.uncovered.has(edgeKey(e))) cls.push("uncovered");
      svg("path", { d, class: cls.join(" "), "marker-end": "url(#arrow)" }, edgesG);
      const label = e.port === "next" ? "" : e.port.replace(/^option:/, "").replace(/^outcome:/, "").replace("on_failure", "fail").replace("on_error", "error").replace(/^branch:(\d+)/, "if $1");
      if (label) {
        const tx = svg("text", forward ? { x: x1 + (x2 - x1) * 0.25 + 4, y: y1 + (y2 - y1) * 0.3, class: "edge-label" } : { x: x1 + 8, y: y1 - 4, class: "edge-label" }, edgesG);
        tx.textContent = label;
      }
    }
  }

  for (const n of state.flow.nodes) {
    const cls = ["node"];
    if (state.selected === n.id) cls.push("selected");
    if (state.path.has(n.id)) cls.push("on-path");
    if (problems.get(n.id) === "error") cls.push("has-error");
    else if (problems.get(n.id) === "warning") cls.push("has-warning");
    const g = svg("g", { class: cls.join(" "), transform: `translate(${n.ui.x},${n.ui.y})`, "data-id": n.id, tabindex: 0 }, nodesG);
    svg("rect", { width: NODE_W, height: NODE_H, rx: 8 }, g);
    svg("rect", { width: 6, height: NODE_H, rx: 3, class: `band ${n.type}` }, g);
    const t1 = svg("text", { x: 16, y: 21, class: "type" }, g);
    t1.textContent = (state.flow.start === n.id ? "▶ " : "") + (TYPES[n.type] || n.type);
    const t2 = svg("text", { x: 16, y: 42, class: "title" }, g);
    const title = nodeTitle(n);
    t2.textContent = title.length > 24 ? title.slice(0, 23) + "…" : title;
    const tip = svg("title", {}, g);
    tip.textContent = `${n.id} (${n.type})`;
  }

  const v = $("validity");
  if (state.validation) {
    v.textContent = state.validation.ok ? `Valid · ${state.validation.warnings} warning(s)` : `${state.validation.errors} error(s)`;
    v.className = `pill ${state.validation.ok ? "ok" : "bad"}`;
  }
  $("flow-name").value = state.flow.name || "";
  if (document.activeElement !== $("json")) $("json").value = JSON.stringify(state.flow, null, 2);
  const langSel = $("sim-lang");
  const langs = state.flow.languages || [];
  if (langSel.options.length !== langs.length || [...langSel.options].some((o, i) => o.value !== langs[i])) {
    langSel.replaceChildren(...langs.map((l) => new Option(l, l)));
  }
}

// Drag nodes, pan the canvas, wheel to zoom.
function wireCanvas() {
  const canvas = $("canvas");
  let drag = null;
  const pt = (ev) => {
    const r = canvas.getBoundingClientRect();
    return { x: (ev.clientX - r.left - state.pan.x) / state.zoom, y: (ev.clientY - r.top - state.pan.y) / state.zoom };
  };
  canvas.addEventListener("pointerdown", (ev) => {
    const g = ev.target.closest(".node");
    canvas.setPointerCapture(ev.pointerId);
    if (g) {
      const n = byId(g.dataset.id);
      const p = pt(ev);
      drag = { kind: "node", n, dx: p.x - n.ui.x, dy: p.y - n.ui.y, moved: false };
    } else drag = { kind: "pan", x: ev.clientX - state.pan.x, y: ev.clientY - state.pan.y, moved: false };
  });
  canvas.addEventListener("pointermove", (ev) => {
    if (!drag) return;
    drag.moved = true;
    if (drag.kind === "node") {
      const p = pt(ev);
      drag.n.ui = { x: Math.round(p.x - drag.dx), y: Math.round(p.y - drag.dy) };
    } else state.pan = { x: ev.clientX - drag.x, y: ev.clientY - drag.y };
    render();
  });
  canvas.addEventListener("pointerup", (ev) => {
    if (drag && drag.kind === "node" && !drag.moved) select(drag.n.id);
    else if (drag && drag.kind === "pan" && !drag.moved) select(null);
    drag = null;
    canvas.releasePointerCapture(ev.pointerId);
  });
  canvas.addEventListener("keydown", (ev) => {
    const g = ev.target.closest?.(".node");
    if (g && (ev.key === "Enter" || ev.key === " ")) select(g.dataset.id);
  });
  // Wheel scrolls the canvas; Ctrl/Cmd + wheel (and pinch) zooms.
  canvas.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    if (ev.ctrlKey || ev.metaKey) return zoom(ev.deltaY < 0 ? 1.1 : 1 / 1.1);
    state.pan = { x: state.pan.x - ev.deltaX, y: state.pan.y - ev.deltaY };
    render();
  }, { passive: false });
  $("btn-zoom-in").onclick = () => zoom(1.2);
  $("btn-zoom-out").onclick = () => zoom(1 / 1.2);
  $("btn-layout").onclick = () => (autoLayout(true), fitView());
  $("btn-fit").onclick = fitView;
}
function fitView() {
  const nodes = state.flow.nodes.filter((n) => n.ui);
  const wrap = $("canvas-wrap").getBoundingClientRect();
  if (!nodes.length || !wrap.width) return;
  const minX = Math.min(...nodes.map((n) => n.ui.x)), maxX = Math.max(...nodes.map((n) => n.ui.x + NODE_W));
  const minY = Math.min(...nodes.map((n) => n.ui.y)), maxY = Math.max(...nodes.map((n) => n.ui.y + NODE_H + 40));
  const pad = 30;
  state.zoom = Math.max(0.6, Math.min(1, (wrap.width - 2 * pad) / (maxX - minX), (wrap.height - 2 * pad) / (maxY - minY)));
  const contentW = (maxX - minX) * state.zoom;
  state.pan = { x: contentW < wrap.width ? (wrap.width - contentW) / 2 - minX * state.zoom : pad - minX * state.zoom, y: pad - minY * state.zoom };
  render();
}

function zoom(f) {
  state.zoom = Math.min(2.5, Math.max(0.3, state.zoom * f));
  render();
}

// ---------------------------------------------------------------- inspector
function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "on") for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
    else if (k === "text") e.textContent = v;
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

function changed(rerenderInspector = false) {
  render();
  if (rerenderInspector) renderInspector();
  scheduleValidate();
}

function field(label, value, onChange, opts = {}) {
  let input;
  if (opts.options) {
    input = el("select", {}, ...opts.options.map(([v, t]) => {
      const o = new Option(t, v);
      if (String(v) === String(value ?? "")) o.selected = true;
      return o;
    }));
  } else if (opts.textarea) input = el("textarea", { rows: opts.rows || 3, dir: opts.dir });
  else input = el("input", { type: opts.type || "text", placeholder: opts.placeholder, dir: opts.dir });
  if (opts.type === "checkbox") input.checked = !!value;
  else if (!opts.options) input.value = value ?? "";
  input.addEventListener(opts.options || opts.type === "checkbox" ? "change" : "input", () => {
    const raw = opts.type === "checkbox" ? input.checked : input.value;
    onChange(opts.type === "number" ? (raw === "" ? undefined : Number(raw)) : raw);
  });
  return el("label", { class: "field" }, label, input);
}

const nodeOptions = (allowEmpty = true) => [...(allowEmpty ? [["", "— not connected —"]] : []), ...state.flow.nodes.map((n) => [n.id, `${n.id} (${TYPES[n.type] || n.type})`])];
const portField = (n, key, label) => field(label, n[key], (v) => ((n[key] = v || undefined), changed()), { options: nodeOptions() });
const isRtl = (l) => /^(ar|ur|fa|he)\b/.test(l);

function promptFields(n, key, label) {
  // Do not create the prompt until something is typed: an empty optional
  // prompt (e.g. retry_prompt) would otherwise fail the translation check.
  const wrap = el("div");
  for (const l of state.flow.languages) {
    wrap.append(field(`${label} (${l})`, n[key]?.say?.[l], (v) => {
      if (v) {
        n[key] = n[key] || {};
        n[key].say = n[key].say || {};
        n[key].say[l] = v;
      } else if (n[key]?.say) {
        delete n[key].say[l];
        if (!Object.keys(n[key].say).length && !n[key].audio && key === "retry_prompt") delete n[key];
      }
      changed();
    }, { textarea: true, rows: 2, dir: isRtl(l) ? "rtl" : "ltr" }));
  }
  return wrap;
}

function renameNode(n, newId) {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(newId) || byId(newId)) return false;
  const old = n.id;
  n.id = newId;
  if (state.flow.start === old) state.flow.start = newId;
  for (const m of state.flow.nodes) {
    for (const k of ["next", "on_failure", "on_timeout", "on_error", "else"]) if (m[k] === old) m[k] = newId;
    for (const o of Object.values(m.options || {})) if (o.next === old) o.next = newId;
    for (const b of m.branches || []) if (b.next === old) b.next = newId;
    for (const k of Object.keys(m.outcomes || {})) if (m.outcomes[k] === old) m.outcomes[k] = newId;
  }
  state.selected = newId;
  return true;
}

function renderInspector() {
  const box = $("inspector");
  box.replaceChildren();
  const n = state.selected && byId(state.selected);
  if (!n) return renderFlowSettings(box);

  box.append(el("h2", { text: `${TYPES[n.type] || n.type} node` }));
  const idInput = field("Id", n.id, () => {});
  idInput.querySelector("input").addEventListener("change", (ev) => {
    if (!renameNode(n, ev.target.value.trim())) {
      ev.target.value = n.id;
      setStatus("Ids must be unique and start with a letter.", "bad");
    }
    changed(true);
  });
  box.append(idInput, field("Label", n.label, (v) => ((n.label = v || undefined), changed())));

  const num = (key, label) => field(label, n[key], (v) => ((n[key] = v), changed()), { type: "number" });
  switch (n.type) {
    case "answer":
      box.append(portField(n, "next", "Next"));
      break;
    case "play":
      box.append(promptFields(n, "prompt", "Say"), portField(n, "next", "Next"));
      break;
    case "collect_dtmf": {
      box.append(
        field("Mode", n.mode, (v) => ((n.mode = v), changed(true)), { options: [["menu", "Menu (choose an option)"], ["input", "Input (store digits)"]] }),
        promptFields(n, "prompt", "Prompt"),
        num("min_digits", "Min digits"),
        num("max_digits", "Max digits"),
        num("timeout_ms", "Timeout (ms)"),
        num("max_attempts", "Attempts"),
        field("Terminator", n.terminator, (v) => ((n.terminator = v || undefined), changed()), { options: [["", "none"], ["#", "#"], ["*", "*"]] }),
        portField(n, "on_failure", "After failed attempts"),
        portField(n, "on_timeout", "No digits on final try (optional)"),
      );
      if (n.mode === "menu") {
        n.options = n.options || {};
        const list = el("div");
        for (const [digits, o] of Object.entries(n.options)) {
          const row = el("div", { class: "row" });
          const d = el("input", { value: digits, size: 3, "aria-label": "Digits" });
          d.addEventListener("change", () => {
            const nd = d.value.trim();
            if (!nd || n.options[nd]) return (d.value = digits);
            n.options[nd] = n.options[digits];
            delete n.options[digits];
            changed(true);
          });
          const sel = field("", o.next, (v) => ((o.next = v), changed()), { options: nodeOptions() });
          const lang = field("", o.set?.language, (v) => {
            if (v) o.set = { ...(o.set || {}), language: v };
            else if (o.set) delete o.set.language;
            changed();
          }, { options: [["", "keep language"], ...state.flow.languages.map((l) => [l, `→ ${l}`])] });
          row.append(d, sel, lang, el("button", { type: "button", class: "danger", text: "✕", "aria-label": "Remove option", on: { click: () => (delete n.options[digits], changed(true)) } }));
          list.append(row);
        }
        const free = "1234567890*#".split("").find((c) => !n.options[c]);
        box.append(el("h2", { text: "Options" }), list, el("button", { type: "button", text: "Add option", on: { click: () => free && ((n.options[free] = { next: "" }), changed(true)) } }));
      } else {
        box.append(
          field("Save as variable", n.save_as, (v) => ((n.save_as = v || undefined), changed())),
          field("Pattern (regex)", n.pattern, (v) => ((n.pattern = v || undefined), changed())),
          field("Sensitive (card, PIN)", n.sensitive, (v) => ((n.sensitive = v || undefined), changed()), { type: "checkbox" }),
          portField(n, "next", "Next"),
        );
      }
      box.append(promptFields(n, "retry_prompt", "Retry prompt"));
      break;
    }
    case "condition": {
      n.branches = n.branches || [];
      n.branches.forEach((b, i) => {
        const when = field(`If (branch ${i})`, JSON.stringify(b.when), () => {}, { textarea: true, rows: 2 });
        when.querySelector("textarea").addEventListener("change", (ev) => {
          try {
            b.when = JSON.parse(ev.target.value);
            changed();
          } catch {
            setStatus("Condition must be JSON, e.g. {\"var\": \"customer.tier\", \"op\": \"eq\", \"value\": \"vip\"}", "bad");
          }
        });
        box.append(when, field(`Then (branch ${i})`, b.next, (v) => ((b.next = v), changed()), { options: nodeOptions() }),
          el("button", { type: "button", class: "danger", text: `Remove branch ${i}`, on: { click: () => (n.branches.splice(i, 1), changed(true)) } }));
      });
      box.append(
        el("button", { type: "button", text: "Add branch", on: { click: () => (n.branches.push({ when: { var: "caller_number", op: "exists" }, next: "" }), changed(true)) } }),
        portField(n, "else", "Else"),
      );
      break;
    }
    case "route":
      n.target = n.target || { kind: "queue", queue: "" };
      box.append(
        field("Target", n.target.kind, (v) => ((n.target = v === "queue" ? { kind: "queue", queue: "" } : { kind: v, extension: "" }), changed(true)), { options: [["queue", "Queue"], ["extension", "Extension"], ["voicemail", "Voicemail box"]] }),
        n.target.kind === "queue"
          ? field("Queue", n.target.queue, (v) => ((n.target.queue = v), changed()))
          : field(n.target.kind === "voicemail" ? "Mailbox (extension)" : "Extension", n.target.extension, (v) => ((n.target.extension = v), changed())),
        num("timeout_s", "Timeout (s)"),
        num("priority", "Priority (0-9)"),
        ...(n.target.kind === "queue" ? [field("Required skills (comma separated)", (n.required_skills || []).join(", "), (v) => ((n.required_skills = splitList(v)), changed()))] : []),
        field("Intent", n.intent, (v) => ((n.intent = v || undefined), changed())),
        portField(n, "on_failure", "If nobody answers"),
      );
      break;
    case "ai_agent": {
      n.outcomes = n.outcomes || {};
      box.append(
        field("Agent profile", n.agent, (v) => ((n.agent = v), changed())),
        field("Instructions", n.instructions, (v) => ((n.instructions = v || undefined), changed()), { textarea: true, rows: 4 }),
        field("Language", n.language, (v) => ((n.language = v || undefined), changed()), { options: [["caller", "Caller's language"], ...state.flow.languages.map((l) => [l, l])] }),
        num("max_turns", "Max turns"),
        num("timeout_s", "Timeout (s)"),
        field("Reads variables (comma separated)", (n.inputs || []).join(", "), (v) => ((n.inputs = splitList(v)), changed())),
        field("Sets variables (comma separated)", (n.outputs || []).join(", "), (v) => ((n.outputs = splitList(v)), changed())),
        el("h2", { text: "Outcomes" }),
      );
      for (const [name, to] of Object.entries(n.outcomes)) {
        box.append(el("div", { class: "row" }, el("span", { text: name }), field("", to, (v) => ((n.outcomes[name] = v), changed()), { options: nodeOptions() }),
          el("button", { type: "button", class: "danger", text: "✕", "aria-label": `Remove outcome ${name}`, on: { click: () => (delete n.outcomes[name], changed(true)) } })));
      }
      const newName = el("input", { placeholder: "new outcome", "aria-label": "New outcome name" });
      box.append(el("div", { class: "row" }, newName, el("button", { type: "button", text: "Add", on: { click: () => /^[a-zA-Z_]\w*$/.test(newName.value) && ((n.outcomes[newName.value] = ""), changed(true)) } })), portField(n, "on_error", "On error"));
      break;
    }
    case "http_tool": {
      box.append(
        field("Method", n.method, (v) => ((n.method = v), changed()), { options: ["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => [m, m]) }),
        field("URL", n.url, (v) => ((n.url = v), changed())),
        jsonField("Headers (JSON)", n, "headers"),
        jsonField("Body (JSON)", n, "body"),
        num("timeout_ms", "Timeout (ms)"),
        field("Save response as", n.save_as, (v) => ((n.save_as = v || undefined), changed())),
        portField(n, "next", "On success"),
        portField(n, "on_error", "On error"),
      );
      break;
    }
    case "transfer":
      box.append(field("Number or SIP URI", n.to, (v) => ((n.to = v), changed())), num("timeout_s", "Timeout (s)"), portField(n, "on_failure", "If it fails"));
      break;
    case "hangup":
      box.append(field("Reason", n.reason, (v) => ((n.reason = v || undefined), changed())));
      break;
  }

  box.append(el("div", { class: "inspector-actions" },
    el("button", { type: "button", text: "Set as start", on: { click: () => ((state.flow.start = n.id), changed()) } }),
    el("button", { type: "button", class: "danger", text: "Delete node", on: { click: () => deleteNode(n.id) } })));
}

function jsonField(label, n, key) {
  const f = field(label, n[key] === undefined ? "" : JSON.stringify(n[key], null, 1), () => {}, { textarea: true, rows: 3 });
  f.querySelector("textarea").addEventListener("change", (ev) => {
    const t = ev.target.value.trim();
    try {
      n[key] = t ? JSON.parse(t) : undefined;
      changed();
    } catch {
      setStatus(`${label} is not valid JSON.`, "bad");
    }
  });
  return f;
}

const splitList = (v) => {
  const a = v.split(",").map((s) => s.trim()).filter(Boolean);
  return a.length ? a : undefined;
};

function renderFlowSettings(box) {
  const f = state.flow;
  box.append(el("h2", { text: "Flow settings" }),
    field("Languages (comma separated)", f.languages.join(", "), (v) => {
      const langs = splitList(v) || ["en"];
      f.languages = langs;
      if (!langs.includes(f.default_language)) f.default_language = langs[0];
      changed();
    }),
    field("Default language", f.default_language, (v) => ((f.default_language = v), changed()), { options: f.languages.map((l) => [l, l]) }),
    field("Start node", f.start, (v) => ((f.start = v), changed()), { options: nodeOptions(false) }),
    el("h2", { text: "Emergency bypass" }),
    field("Rules pack", f.emergency?.pack, (v) => ((f.emergency = { ...f.emergency, pack: v }), changed())),
    field("Emergency numbers", (f.emergency?.numbers || []).join(", "), (v) => ((f.emergency = { ...f.emergency, numbers: splitList(v) || [] }), changed())),
    field("Send emergency calls to", f.emergency?.destination, (v) => ((f.emergency = { ...f.emergency, destination: v }), changed())),
    jsonField("Schedules (JSON)", f, "schedules"),
    el("p", { class: "hint", text: "Select a node on the canvas to edit it." }));
}

function deleteNode(id) {
  state.flow.nodes = state.flow.nodes.filter((n) => n.id !== id);
  state.selected = null;
  changed(true);
}

function select(id, center = false) {
  state.selected = id;
  const n = id && byId(id);
  if (center && n?.ui) {
    const wrap = $("canvas-wrap").getBoundingClientRect();
    state.pan = { x: wrap.width / 2 - (n.ui.x + NODE_W / 2) * state.zoom, y: wrap.height / 2 - (n.ui.y + NODE_H / 2) * state.zoom };
  }
  render();
  renderInspector();
}

const DEFAULTS = {
  answer: () => ({ next: "" }),
  play: () => ({ prompt: { say: {} }, next: "" }),
  collect_dtmf: () => ({ mode: "menu", prompt: { say: {} }, min_digits: 1, max_digits: 1, timeout_ms: 5000, max_attempts: 3, on_failure: "", options: { 1: { next: "" } } }),
  condition: () => ({ branches: [{ when: { schedule: "business_hours", is: "open" }, next: "" }], else: "" }),
  route: () => ({ target: { kind: "queue", queue: "general" }, timeout_s: 300, on_failure: "" }),
  ai_agent: () => ({ agent: "", instructions: "", language: "caller", max_turns: 20, timeout_s: 300, outcomes: { resolved: "", escalate: "" }, on_error: "" }),
  http_tool: () => ({ method: "GET", url: "https://", timeout_ms: 3000, next: "", on_error: "" }),
  transfer: () => ({ to: "", timeout_s: 60, on_failure: "" }),
  hangup: () => ({}),
};

function addNode(type) {
  let i = 1;
  while (byId(`${type}_${i}`)) i++;
  const wrap = $("canvas-wrap").getBoundingClientRect();
  const ui = { x: Math.round((wrap.width / 2 - state.pan.x) / state.zoom - NODE_W / 2), y: Math.round((wrap.height / 2 - state.pan.y) / state.zoom - NODE_H / 2) };
  state.flow.nodes.push({ id: `${type}_${i}`, type, ...DEFAULTS[type](), ui });
  select(`${type}_${i}`);
  scheduleValidate();
}

// ---------------------------------------------------------------- validation, simulation, tests
let vTimer;
function scheduleValidate() {
  clearTimeout(vTimer);
  vTimer = setTimeout(validate, 350);
}
async function validate() {
  try {
    state.validation = await api("POST", "/validate", { flow: state.flow });
    showIssues(state.validation);
    render();
  } catch (e) {
    setStatus(e.message, "bad");
  }
}

function showIssues(v) {
  const ul = $("issues");
  ul.replaceChildren();
  if (!v.issues.length) ul.append(el("li", { class: "pass", text: "No problems found." }));
  for (const i of v.issues) {
    const li = el("li", { class: i.severity }, i.message, el("span", { class: "sub", text: [i.code, i.path].filter(Boolean).join(" · ") }));
    if (i.node_id) li.addEventListener("click", () => select(i.node_id, true));
    ul.append(li);
  }
}

function parseEvents(text) {
  const out = [];
  for (const [n, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [cmd, ...rest] = line.split(/\s+/);
    const arg = rest.join(" ");
    switch (cmd.toLowerCase()) {
      case "dtmf": out.push({ dtmf: arg }); break;
      case "no_input": case "silence": out.push({ no_input: true }); break;
      case "agent": out.push({ agent_outcome: rest[0] }); break;
      case "agent_error": out.push({ agent_error: true }); break;
      case "http": {
        const [status, ...body] = rest;
        out.push({ http_status: Number(status), ...(body.length ? { body: JSON.parse(body.join(" ")) } : {}) });
        break;
      }
      case "http_error": out.push({ http_error: rest[0] || "timeout" }); break;
      case "route": out.push({ route_result: rest[0] === "failed" ? "failed" : "answered" }); break;
      default: throw new Error(`Line ${n + 1}: unknown step "${cmd}".`);
    }
  }
  return out;
}

async function runSimulation() {
  const events = parseEvents($("sim-events").value);
  const nowLocal = $("sim-now").value;
  const scenario = { events, language: $("sim-lang").value || undefined, ...(nowLocal ? { now: new Date(nowLocal).toISOString() } : {}) };
  const r = await api("POST", "/simulate", { flow: state.flow, scenario });
  state.path = new Set(r.visited_nodes);
  state.pathEdges = new Set(r.visited_edges);
  state.uncovered = new Set();
  const ol = $("sim-out");
  ol.replaceChildren();
  for (const s of r.steps) {
    const li = el("li", {}, `${s.node_id}${s.input ? ` ← ${s.input}` : ""}${s.port ? ` → ${s.port}` : ""}${s.note ? ` (${s.note})` : ""}`);
    if (s.say) li.append(el("span", { class: "say", dir: isRtl(r.language) ? "rtl" : "ltr", text: `“${s.say}”` }));
    li.addEventListener("click", () => select(s.node_id, true));
    ol.append(li);
  }
  ol.append(el("li", { class: "end", text: `Call ended: ${r.outcome}${r.target ? ` → ${r.target}` : ""}${r.error ? ` (${r.error})` : ""}${r.unused_events ? ` · ${r.unused_events} unused step(s)` : ""}` }));
  render();
}

function showTests(run, highlight = true) {
  const ul = $("test-out");
  ul.replaceChildren();
  for (const t of run.results) {
    ul.append(el("li", { class: t.ok ? "pass" : "fail" }, t.name, el("span", { class: "sub", text: t.ok ? `${t.result.outcome}${t.result.target ? ` → ${t.result.target}` : ""}` : t.failures.join("; ") })));
  }
  if (!run.results.length) ul.append(el("li", { class: "warning", text: "This flow has no tests. Generated flows include them; add more in the JSON tab." }));
  $("coverage").textContent = `${run.passed}/${run.results.length} passed · ${run.coverage.percent}% of paths covered`;
  $("coverage").className = `pill ${run.failed ? "bad" : "ok"}`;
  state.uncovered = highlight ? new Set(run.coverage.uncovered_edges.map(edgeKey)) : new Set();
  state.path = new Set();
  state.pathEdges = new Set();
  render();
}

// ---------------------------------------------------------------- storage
async function refreshFlowList() {
  try {
    const page = await api("GET", "/flows?limit=200");
    const pick = $("flow-picker");
    pick.replaceChildren(new Option("Unsaved draft", ""), ...page.items.map((f) => new Option(`${f.name}${f.published_version ? ` (live v${f.published_version})` : ""}`, f.id)));
    pick.value = state.flowId || "";
  } catch (e) {
    setStatus(e.message, "bad");
  }
}

async function loadFlow(id) {
  if (!id) return;
  const f = await api("GET", `/flows/${id}`);
  state.flowId = id;
  state.flowRecord = f;
  if (f.latest_version) {
    const v = await api("GET", `/flows/${id}/versions/${f.latest_version}`);
    setFlow(v.definition);
  }
  await refreshVersions();
  setStatus(`Loaded ${f.name} v${f.latest_version}`);
}

async function refreshVersions() {
  const ul = $("versions");
  ul.replaceChildren();
  if (!state.flowId) return ul.append(el("li", { class: "warning", text: "Save the flow to start its version history." }));
  const f = (state.flowRecord = await api("GET", `/flows/${state.flowId}`));
  const { items } = await api("GET", `/flows/${state.flowId}/versions`);
  for (const v of items) {
    const live = f.published_version === v.version;
    const li = el("li", { class: v.validation_ok ? "pass" : "fail" },
      `v${v.version}${live ? " · LIVE" : ""} · ${v.change_summary || "first version"}`,
      el("span", { class: "sub", text: `${v.errors} error(s), ${v.warnings} warning(s) · ${v.created_by} · ${new Date(v.created_at).toLocaleString()}` }),
      el("div", { class: "row" },
        el("button", { type: "button", text: "Open", on: { click: async () => setFlow((await api("GET", `/flows/${state.flowId}/versions/${v.version}`)).definition) } }),
        !live && el("button", { type: "button", text: f.published_version && v.version < f.published_version ? "Roll back to this" : "Publish this", on: { click: (ev) => publish(v.version, ev.target) } })));
    ul.append(li);
  }
}

async function save() {
  const name = $("flow-name").value.trim() || state.flow.name;
  state.flow.name = name;
  if (!state.flowId) {
    const f = await api("POST", "/flows", { name, definition: state.flow });
    state.flowId = f.id;
    setStatus(`Saved ${name} v1${f.version?.validation.ok ? "" : " (has errors; cannot publish yet)"}`);
  } else {
    const v = await api("POST", `/flows/${state.flowId}/versions`, { definition: state.flow });
    setStatus(`Saved v${v.version}: ${v.change_summary || "no changes"}${v.validation_ok ? "" : " (has errors; cannot publish yet)"}`);
  }
  await refreshFlowList();
  await refreshVersions();
}

async function publish(version, btn) {
  if (!state.flowId) return setStatus("Save the flow first.", "bad");
  const target = version ?? state.flowRecord?.latest_version;
  if (!window.confirm(`Publish version ${target}? New calls will use it; calls in progress finish on the current version.`)) return;
  await busy(btn || $("btn-publish"), async () => {
    const r = await api("POST", `/flows/${state.flowId}/publish`, { version: target });
    setStatus(`Version ${r.published_version} is live · tests ${r.test_run.passed}/${r.test_run.passed + r.test_run.failed} · ${r.test_run.coverage}% coverage`, "ok");
    await refreshFlowList();
    await refreshVersions();
  });
}

function setFlow(flow) {
  state.flow = flow;
  state.selected = null;
  state.path = new Set();
  state.pathEdges = new Set();
  state.uncovered = new Set();
  autoLayout();
  fitView();
  render();
  renderInspector();
  scheduleValidate();
}

// ---------------------------------------------------------------- wiring
function wire() {
  wireCanvas();
  const pal = $("palette");
  for (const [type, label] of Object.entries(TYPES)) pal.append(el("button", { type: "button", text: label, on: { click: () => addNode(type) } }));

  document.querySelectorAll(".tabs button").forEach((b) =>
    b.addEventListener("click", () => {
      document.querySelectorAll(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
      document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${b.dataset.tab}`));
      if (b.dataset.tab === "versions") refreshVersions().catch((e) => setStatus(e.message, "bad"));
    }));

  $("btn-generate").onclick = (ev) =>
    busy(ev.target, async () => {
      const prompt = $("prompt").value.trim();
      if (!prompt) return setStatus("Describe the call flow first.", "bad");
      setStatus("Generating…");
      const langs = splitList($("prompt-langs").value);
      const r = await api("POST", "/generate", { prompt, ...(langs ? { languages: langs } : {}) });
      state.flowId = null;
      $("flow-picker").value = "";
      setFlow(r.flow);
      const notes = $("gen-notes");
      notes.replaceChildren(...r.notes.map((n) => el("li", { text: n })));
      if (r.test_run) showTests(r.test_run, false);
      setStatus(`Draft from ${r.generator}: ${r.validation.ok ? "valid" : `${r.validation.errors} error(s)`}${r.test_run ? `, ${r.test_run.passed}/${r.test_run.results.length} tests pass` : ""}`, r.validation.ok ? "ok" : "bad");
    });
  $("btn-simulate").onclick = (ev) => busy(ev.target, runSimulation);
  $("btn-tests").onclick = (ev) => busy(ev.target, async () => showTests(await api("POST", "/test", { flow: state.flow })));
  $("btn-save").onclick = (ev) => busy(ev.target, save);
  $("btn-publish").onclick = () => publish();
  $("btn-new").onclick = () => {
    state.flowId = null;
    $("flow-picker").value = "";
    setFlow(blankFlow());
  };
  $("flow-picker").onchange = (ev) => (ev.target.value ? loadFlow(ev.target.value).catch((e) => setStatus(e.message, "bad")) : $("btn-new").click());
  $("flow-name").addEventListener("input", (ev) => (state.flow.name = ev.target.value));
  $("btn-json-apply").onclick = () => {
    try {
      setFlow(JSON.parse($("json").value));
      setStatus("JSON applied.");
    } catch {
      setStatus("That is not valid JSON.", "bad");
    }
  };
}

wire();
setFlow(state.flow);
const openFlowId = params.get("flow");
Promise.resolve(refreshFlowList())
  .then(() => (openFlowId && /^[0-9a-f-]{36}$/i.test(openFlowId) ? loadFlow(openFlowId).then(() => ($("flow-picker").value = openFlowId)) : null))
  .catch((e) => setStatus(e.message, "bad"));
if (!tenant) setStatus("Open the studio with ?tenant=<tenant uuid>.", "bad");
