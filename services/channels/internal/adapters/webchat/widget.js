/*
 * ZenConnect web chat widget.
 *
 *   <script src="https://<appliance>/widget.js" data-key="<widget public key>" async></script>
 *
 * Optional attributes: data-base (API origin, default: where this script came from),
 * data-lang ("ar" or "en"; default: the page's language), data-open ("true" opens at load).
 * Everything renders inside a shadow root, so the host page's CSS cannot break it and
 * it cannot break the host page. Message text is only ever set with textContent.
 */
(function () {
  "use strict";
  var script = document.currentScript;
  if (!script || window.__zenconnectChat) return;
  window.__zenconnectChat = true;
  var key = script.getAttribute("data-key");
  if (!key) { console.warn("ZenConnect chat: data-key is missing"); return; }
  var base = (script.getAttribute("data-base") || new URL(script.src).origin).replace(/\/$/, "");
  var api = base + "/public/v1/widgets/" + encodeURIComponent(key);
  var pageLang = (script.getAttribute("data-lang") || document.documentElement.lang || navigator.language || "en").toLowerCase();
  var ar = pageLang.indexOf("ar") === 0;
  var T = ar ? {
    open: "تحدث معنا", send: "إرسال", placeholder: "اكتب رسالتك…", name: "الاسم", email: "البريد الإلكتروني (اختياري)",
    start: "ابدأ المحادثة", waiting: "في انتظار أحد الموظفين…", connected: "متصل بموظف", bot: "المساعد الآلي",
    ended: "انتهت المحادثة", end: "إنهاء", newChat: "محادثة جديدة", typing: "يكتب…", error: "تعذر الإرسال، حاول مرة أخرى",
    you: "أنت", agent: "الموظف", close: "إغلاق"
  } : {
    open: "Chat with us", send: "Send", placeholder: "Type your message…", name: "Name", email: "Email (optional)",
    start: "Start chat", waiting: "Waiting for an agent…", connected: "You are chatting with an agent", bot: "Virtual assistant",
    ended: "This chat has ended", end: "End chat", newChat: "New chat", typing: "typing…", error: "Could not send, please try again",
    you: "You", agent: "Agent", close: "Close"
  };
  var store = {
    get: function (k) { try { return localStorage.getItem("zc_chat_" + key + "_" + k); } catch (e) { return null; } },
    set: function (k, v) { try { if (v == null) localStorage.removeItem("zc_chat_" + key + "_" + k); else localStorage.setItem("zc_chat_" + key + "_" + k, v); } catch (e) {} }
  };
  var state = { token: store.get("token"), conv: null, cfg: null, seen: {}, es: null, status: null, lastTyping: 0, typingTimer: null };

  function req(method, path, body) {
    var h = { "Content-Type": "application/json" };
    if (state.token) h.Authorization = "Bearer " + state.token;
    return fetch(api + path, { method: method, headers: h, body: body ? JSON.stringify(body) : undefined, mode: "cors", credentials: "omit" })
      .then(function (r) {
        if (r.status === 204) return {};
        return r.json().then(function (j) { if (!r.ok) { var e = new Error(j.message || r.statusText); e.status = r.status; throw e; } return j; });
      });
  }

  // ---- DOM ----
  var host = document.createElement("div");
  host.setAttribute("data-zenconnect-chat", "");
  var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  var style = el("style");
  style.textContent = [
    ":host{all:initial}",
    "*{box-sizing:border-box;font-family:system-ui,-apple-system,'Segoe UI',Tahoma,'Noto Sans Arabic',sans-serif}",
    ".launch{position:fixed;bottom:20px;z-index:2147483000;border:0;border-radius:28px;padding:14px 20px;color:#fff;font-size:15px;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.25)}",
    ".panel{position:fixed;bottom:84px;z-index:2147483000;width:360px;max-width:calc(100vw - 24px);height:520px;max-height:calc(100vh - 110px);background:#fff;color:#111;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.25);display:none;flex-direction:column;overflow:hidden}",
    ".panel.open{display:flex}",
    ".head{padding:14px 16px;color:#fff;display:flex;align-items:center;gap:8px}",
    ".head .t{font-weight:600;font-size:16px}.head .s{font-size:12px;opacity:.9}.head .grow{flex:1}",
    ".head button{background:rgba(255,255,255,.2);border:0;color:#fff;border-radius:8px;padding:6px 10px;cursor:pointer;font-size:12px}",
    ".status{font-size:12px;padding:6px 16px;background:#f3f4f6;color:#374151}",
    ".msgs{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px;background:#fafafa}",
    ".m{max-width:80%;padding:8px 12px;border-radius:12px;font-size:14px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word}",
    ".m.customer{align-self:flex-end;color:#fff;border-end-end-radius:4px}",
    ".m.agent,.m.bot{align-self:flex-start;background:#e5e7eb;border-end-start-radius:4px}",
    ".m.system{align-self:center;background:transparent;color:#6b7280;font-size:12px;text-align:center}",
    ".typing{font-size:12px;color:#6b7280;padding:0 16px 4px;min-height:16px}",
    ".form{padding:16px;display:flex;flex-direction:column;gap:8px}",
    "input,textarea{width:100%;border:1px solid #d1d5db;border-radius:8px;padding:9px 10px;font-size:14px;color:#111;background:#fff}",
    "textarea{resize:none;height:42px}",
    ".compose{display:flex;gap:8px;padding:10px;border-top:1px solid #e5e7eb;background:#fff}",
    ".btn{border:0;border-radius:8px;color:#fff;padding:0 14px;cursor:pointer;font-size:14px;min-height:40px}",
    ".err{color:#b91c1c;font-size:12px;padding:0 16px 6px}"
  ].join("");
  root.appendChild(style);
  var launch = el("button", "launch", T.open);
  var panel = el("div", "panel");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", T.open);
  panel.dir = ar ? "rtl" : "ltr";
  var head = el("div", "head");
  var titles = el("div", "grow");
  var title = el("div", "t"); var sub = el("div", "s");
  titles.appendChild(title); titles.appendChild(sub);
  var endBtn = el("button", null, T.end);
  var closeBtn = el("button", null, "✕");
  closeBtn.setAttribute("aria-label", T.close);
  head.appendChild(titles); head.appendChild(endBtn); head.appendChild(closeBtn);
  var statusBar = el("div", "status"); statusBar.style.display = "none";
  var msgs = el("div", "msgs"); msgs.setAttribute("aria-live", "polite");
  var typingBar = el("div", "typing");
  var errBar = el("div", "err");
  var form = el("div", "form");
  var nameIn = el("input"); nameIn.placeholder = T.name; nameIn.maxLength = 100; nameIn.dir = "auto";
  var emailIn = el("input"); emailIn.placeholder = T.email; emailIn.type = "email"; emailIn.maxLength = 254;
  var compose = el("div", "compose");
  var input = el("textarea"); input.placeholder = T.placeholder; input.maxLength = 4000; input.dir = "auto";
  var sendBtn = el("button", "btn", T.send);
  compose.appendChild(input); compose.appendChild(sendBtn);
  panel.appendChild(head); panel.appendChild(statusBar); panel.appendChild(msgs); panel.appendChild(typingBar);
  panel.appendChild(errBar); panel.appendChild(form); panel.appendChild(compose);
  root.appendChild(launch); root.appendChild(panel);

  function applyConfig(c) {
    state.cfg = c;
    title.textContent = c.title || "Chat"; sub.textContent = c.subtitle || "";
    [launch, head, sendBtn].forEach(function (e) { e.style.background = c.color; });
    var side = c.position === "left" ? "left" : "right";
    launch.style[side] = "20px"; panel.style[side] = "20px";
    form.textContent = "";
    if (c.ask_name) form.appendChild(nameIn);
    if (c.ask_email) form.appendChild(emailIn);
    form.style.display = "none";
  }
  function setStatus(s) {
    state.status = s;
    var text = { waiting: T.waiting, connected: T.connected, bot: T.bot, closed: T.ended }[s] || "";
    statusBar.textContent = text; statusBar.style.display = text ? "block" : "none";
    var ended = s === "closed";
    endBtn.textContent = ended ? T.newChat : T.end;
    endBtn.style.display = state.conv ? "inline-block" : "none";
    input.disabled = ended; sendBtn.disabled = ended;
  }
  function showForm() {
    var need = !state.conv && state.cfg && (state.cfg.ask_name || state.cfg.ask_email) && !store.get("named");
    form.style.display = need ? "flex" : "none";
  }
  function addMessage(m) {
    if (!m || state.seen[m.id]) return;
    state.seen[m.id] = true;
    var b = el("div", "m " + (m.author || "system"), m.text || "");
    b.dir = "auto";
    if (m.author === "customer") b.style.background = state.cfg ? state.cfg.color : "#2563eb";
    msgs.appendChild(b);
    msgs.scrollTop = msgs.scrollHeight;
    if (m.author !== "customer") typingBar.textContent = "";
  }
  function loadMessages() {
    if (!state.conv) return Promise.resolve();
    return req("GET", "/conversations/" + state.conv + "/messages").then(function (r) {
      (r.items || []).forEach(addMessage); setStatus(r.status);
    }).catch(function (e) { if (e.status === 404 || e.status === 401) resetConversation(); });
  }
  function openStream() {
    if (!state.conv || !window.EventSource) return;
    if (state.es) state.es.close();
    var es = new EventSource(api + "/conversations/" + state.conv + "/stream?token=" + encodeURIComponent(state.token));
    state.es = es;
    es.onopen = function () { loadMessages(); };
    es.onmessage = function (ev) {
      var d; try { d = JSON.parse(ev.data); } catch (e) { return; }
      if (d.type === "message") addMessage(d.message);
      else if (d.type === "status") setStatus(d.status);
      else if (d.type === "ended") { setStatus("closed"); es.close(); }
      else if (d.type === "typing") {
        typingBar.textContent = T.agent + " " + T.typing;
        clearTimeout(state.typingTimer);
        state.typingTimer = setTimeout(function () { typingBar.textContent = ""; }, 4000);
      }
    };
  }
  function resetConversation() {
    if (state.es) state.es.close();
    state.conv = null; state.seen = {}; msgs.textContent = ""; store.set("conv", null);
    setStatus(null); showForm();
    if (state.cfg && state.cfg.greeting_text) addMessage({ id: "greeting", author: "system", text: state.cfg.greeting_text });
  }
  function send() {
    var text = input.value.trim();
    if (!text || sendBtn.disabled) return;
    var body = { text: text, conversation_id: state.conv || undefined, language: pageLang, page: location.href.slice(0, 500) };
    if (!state.conv) { body.name = nameIn.value.trim() || undefined; body.email = emailIn.value.trim() || undefined; }
    sendBtn.disabled = true; errBar.textContent = "";
    req("POST", "/messages", body).then(function (r) {
      input.value = "";
      var first = !state.conv;
      state.conv = r.conversation_id; store.set("conv", state.conv); store.set("named", "1");
      form.style.display = "none";
      addMessage(r.message); setStatus(r.status);
      if (first) openStream();
    }).catch(function (e) {
      if (e.status === 401) { state.token = null; return session().then(send); }
      if (e.status === 404) { resetConversation(); }
      errBar.textContent = T.error;
    }).then(function () { sendBtn.disabled = state.status === "closed"; });
  }
  function session() {
    return req("POST", "/sessions", { token: state.token || undefined }).then(function (r) {
      state.token = r.token; store.set("token", r.token);
      if (r.conversation_id) { state.conv = r.conversation_id; setStatus(r.status); return loadMessages().then(openStream); }
      resetConversation();
    });
  }

  launch.addEventListener("click", function () { panel.classList.toggle("open"); if (panel.classList.contains("open")) input.focus(); });
  closeBtn.addEventListener("click", function () { panel.classList.remove("open"); });
  endBtn.addEventListener("click", function () {
    if (state.status === "closed") { resetConversation(); return; }
    if (!state.conv) return;
    req("POST", "/conversations/" + state.conv + "/close").then(function () { setStatus("closed"); }).catch(function () {});
  });
  sendBtn.addEventListener("click", send);
  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); return; }
    var now = Date.now();
    if (state.conv && now - state.lastTyping > 3000) {
      state.lastTyping = now;
      req("POST", "/conversations/" + state.conv + "/typing").catch(function () {});
    }
  });

  function start() {
    document.body.appendChild(host);
    req("GET", "/config").then(function (c) {
      if (!c.enabled) return;
      applyConfig(c);
      return session();
    }).then(function () {
      if (script.getAttribute("data-open") === "true") panel.classList.add("open");
    }).catch(function (e) { console.warn("ZenConnect chat unavailable:", e.message); host.remove(); });
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
