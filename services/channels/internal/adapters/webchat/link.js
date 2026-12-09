/*
 * ZenConnect hosted chat link page (/l/<alias>, migration 053).
 *
 * Same file for every link: branding comes from /public/v1/links/<alias>/config and the
 * page talks only to its own origin. Text from the server is only ever set with
 * textContent, colours only through the CSSOM (the page's CSP forbids inline styles).
 */
(function () {
  "use strict";
  var alias = (location.pathname.split("/")[2] || "").toLowerCase();
  var api = "/public/v1/links/" + encodeURIComponent(alias);
  var $ = function (id) { return document.getElementById(id); };
  var key = "zc_link_" + alias;
  var state = { token: null, conv: null, seen: {}, es: null, cfg: null };
  try { state.token = sessionStorage.getItem(key); } catch (e) {}

  var ar = (navigator.language || "").toLowerCase().indexOf("ar") === 0;
  var T = ar ? {
    name: "الاسم", email: "البريد الإلكتروني", msg: "كيف يمكننا مساعدتك؟", start: "ابدأ المحادثة", send: "إرسال", end: "إنهاء المحادثة",
    note: "نستخدم اسمك وبريدك الإلكتروني فقط للرد على هذه المحادثة.", waiting: "في انتظار أحد الموظفين…",
    connected: "أنت تتحدث مع موظف", bot: "المساعد الآلي", ended: "انتهت المحادثة", gone: "هذه المحادثة غير متاحة.",
    needName: "يرجى إدخال اسمك", needEmail: "يرجى إدخال بريد إلكتروني صحيح", needMsg: "يرجى كتابة رسالتك", error: "تعذر الإرسال، حاول مرة أخرى"
  } : {
    name: "Your name", email: "E-mail", msg: "How can we help?", start: "Start chat", send: "Send", end: "End chat",
    note: "We use your name and e-mail only to answer this chat.", waiting: "Waiting for an agent…",
    connected: "You are chatting with an agent", bot: "Virtual assistant", ended: "This chat has ended", gone: "This chat is not available.",
    needName: "Please enter your name", needEmail: "Please enter a valid e-mail address", needMsg: "Please type your message", error: "Could not send, please try again"
  };
  if (ar) document.documentElement.setAttribute("dir", "rtl");
  [["l-name", T.name], ["l-email", T.email], ["l-msg", T.msg], ["start-btn", T.start], ["send", T.send], ["end", T.end], ["note", T.note], ["gone", T.gone]]
    .forEach(function (p) { $(p[0]).textContent = p[1]; });

  function req(method, path, body) {
    var h = { "Content-Type": "application/json" };
    if (state.token) h.Authorization = "Bearer " + state.token;
    return fetch(api + path, { method: method, headers: h, body: body ? JSON.stringify(body) : undefined, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" })
      .then(function (r) {
        if (r.status === 204) return {};
        return r.json().then(function (j) { if (!r.ok) { var e = new Error(j.message || r.statusText); e.status = r.status; e.code = j.error; throw e; } return j; });
      });
  }
  function gone() { $("start").hidden = true; $("chat").hidden = true; $("gone").hidden = false; }
  function saveToken(t) { state.token = t; try { sessionStorage.setItem(key, t); } catch (e) {} }

  function add(m) {
    if (m.id && state.seen[m.id]) return;
    if (m.id) state.seen[m.id] = true;
    var li = document.createElement("li");
    li.className = m.author === "customer" ? "me" : (m.author === "system" ? "sys" : "");
    li.textContent = m.text || "";
    $("log").appendChild(li);
    $("log").scrollTop = $("log").scrollHeight;
  }
  function status(s) {
    $("status").textContent = s === "connected" ? T.connected : s === "bot" ? T.bot : s === "closed" ? T.ended : T.waiting;
    var closed = s === "closed";
    $("text").disabled = closed; $("send").disabled = closed; $("end").hidden = closed;
  }
  function openChat(convID, st) {
    state.conv = convID;
    $("start").hidden = true; $("greeting").hidden = true; $("chat").hidden = false;
    status(st);
    req("GET", "/conversations/" + convID + "/messages").then(function (r) { r.items.forEach(add); status(r.status); }).catch(function () {});
    if (state.es) state.es.close();
    state.es = new EventSource(api + "/conversations/" + convID + "/stream?token=" + encodeURIComponent(state.token));
    state.es.onmessage = function (ev) {
      var d; try { d = JSON.parse(ev.data); } catch (e) { return; }
      if (d.type === "message") add(d.message);
      else if (d.type === "status") status(d.status);
      else if (d.type === "ended") { status("closed"); state.es.close(); }
    };
  }

  $("start").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var name = $("name").value.trim(), email = $("email").value.trim(), text = $("first").value.trim();
    var err = !name ? T.needName : !/^[^@\s<>"]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email) ? T.needEmail : !text ? T.needMsg : "";
    $("start-err").textContent = err;
    if (err) return;
    $("start-btn").disabled = true;
    req("POST", "/messages", { text: text, name: name, email: email, language: (navigator.language || "en").slice(0, 2).toLowerCase() })
      .then(function (r) { add(r.message); openChat(r.conversation_id, r.status); })
      .catch(function (e) { if (e.status === 404) gone(); else $("start-err").textContent = e.message || T.error; })
      .then(function () { $("start-btn").disabled = false; });
  });
  $("compose").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var text = $("text").value.trim();
    if (!text || !state.conv) return;
    $("send").disabled = true;
    req("POST", "/messages", { conversation_id: state.conv, text: text })
      .then(function (r) { $("text").value = ""; add(r.message); })
      .catch(function () { add({ author: "system", text: T.error }); })
      .then(function () { $("send").disabled = false; });
  });
  $("text").addEventListener("keydown", function (ev) {
    if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); $("compose").requestSubmit(); }
  });
  $("end").addEventListener("click", function () {
    if (state.conv) req("POST", "/conversations/" + state.conv + "/close").then(function () { status("closed"); }).catch(function () {});
  });

  req("GET", "/config").then(function (c) {
    state.cfg = c;
    if (!c.enabled) return gone();
    document.title = c.title;
    $("title").textContent = c.title;
    $("subtitle").textContent = c.subtitle || "";
    if (/^#[0-9a-fA-F]{6}$/.test(c.color)) {
      $("head").style.backgroundColor = c.color;
      ["start-btn", "send"].forEach(function (id) { $(id).style.backgroundColor = c.color; });
    }
    if (c.greeting_text) { $("greeting").textContent = c.greeting_text; $("greeting").hidden = false; }
    return req("POST", "/sessions", state.token ? { token: state.token } : {}).then(function (s) {
      saveToken(s.token);
      if (s.conversation_id) openChat(s.conversation_id, s.status); else $("start").hidden = false;
    });
  }).catch(function () { gone(); });
})();
