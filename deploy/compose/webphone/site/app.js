/* ZenConnect dev web phone. Exposes window.zen for automated tests. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const wssDefault = 'wss://' + location.hostname + ':8443';
  $('wss').value = wssDefault;
  $('wss-hint').textContent = 'https://' + location.hostname + ':8443';

  const zen = window.zen = { regState: 'idle', callState: 'idle', lastError: null, ua: null, session: null };

  function setStatus(text, cls) {
    $('status').textContent = text;
    $('status').className = cls || '';
  }

  function attachRemote(pc) {
    pc.addEventListener('track', (ev) => {
      if (ev.streams && ev.streams[0]) $('remote').srcObject = ev.streams[0];
    });
  }

  zen.stats = async function () {
    const pc = zen.session && zen.session.connection;
    if (!pc) return null;
    const r = { inboundPackets: 0, outboundPackets: 0, dtlsState: null, srtpCipher: null, codec: null, iceState: pc.iceConnectionState };
    const report = await pc.getStats();
    const codecs = {};
    report.forEach((s) => { if (s.type === 'codec') codecs[s.id] = s.mimeType; });
    report.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'audio') { r.inboundPackets += s.packetsReceived || 0; r.codec = codecs[s.codecId] || r.codec; }
      if (s.type === 'outbound-rtp' && s.kind === 'audio') r.outboundPackets += s.packetsSent || 0;
      if (s.type === 'transport') { r.dtlsState = s.dtlsState; r.srtpCipher = s.srtpCipher || null; r.tlsVersion = s.tlsVersion || null; }
    });
    return r;
  };

  $('register').onclick = function () {
    const ext = $('ext').value.trim(), domain = $('domain').value.trim(), password = $('password').value;
    if (!ext || !domain || !password) { setStatus('extension, domain and password are required', 'bad'); return; }
    if (zen.ua) zen.ua.stop();
    const socket = new JsSIP.WebSocketInterface($('wss').value.trim() || wssDefault);
    const ua = zen.ua = new JsSIP.UA({
      sockets: [socket], uri: 'sip:' + ext + '@' + domain, authorization_user: ext,
      password: password, register: true, session_timers: false, user_agent: 'ZenConnect-WebPhone'
    });
    ua.on('registered', () => { zen.regState = 'registered'; setStatus('registered as ' + ext + '@' + domain, 'ok'); $('call').disabled = false; $('unregister').disabled = false; });
    ua.on('unregistered', () => { zen.regState = 'unregistered'; setStatus('unregistered'); $('call').disabled = true; });
    ua.on('registrationFailed', (e) => { zen.regState = 'failed'; zen.lastError = e.cause; setStatus('registration failed: ' + e.cause, 'bad'); });
    ua.on('newRTCSession', (e) => {
      if (e.originator !== 'remote') return;
      // incoming call: answer automatically (dev phone)
      zen.session = e.session;
      wireSession(e.session);
      e.session.answer({ mediaConstraints: { audio: true, video: false } });
    });
    ua.start();
    setStatus('registering...');
  };

  $('unregister').onclick = function () { if (zen.ua) zen.ua.unregister(); };

  function wireSession(s) {
    zen.callState = 'progress';
    s.on('peerconnection', (e) => attachRemote(e.peerconnection));
    if (s.connection) attachRemote(s.connection);
    s.on('progress', () => { zen.callState = 'progress'; setStatus('ringing...'); });
    s.on('confirmed', () => { zen.callState = 'confirmed'; setStatus('in call', 'ok'); $('hangup').disabled = false; });
    s.on('ended', () => { zen.callState = 'ended'; setStatus('call ended'); $('hangup').disabled = true; });
    s.on('failed', (e) => { zen.callState = 'failed'; zen.lastError = e.cause; setStatus('call failed: ' + e.cause, 'bad'); $('hangup').disabled = true; });
  }

  $('call').onclick = function () {
    const dest = $('dest').value.trim();
    if (!dest || !zen.ua) return;
    const domain = $('domain').value.trim();
    const s = zen.session = zen.ua.call('sip:' + dest + '@' + domain, {
      mediaConstraints: { audio: true, video: false },
      pcConfig: { iceServers: [] },
      rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: false }
    });
    wireSession(s);
    setStatus('calling ' + dest + '...');
  };

  $('hangup').onclick = function () { if (zen.session) zen.session.terminate(); };

  setInterval(async () => {
    if (zen.callState !== 'confirmed') return;
    const s = await zen.stats();
    if (s) $('info').textContent = 'codec ' + (s.codec || '?') + ' | DTLS ' + s.dtlsState + ' | SRTP ' + (s.srtpCipher || '?') +
      '\npackets in ' + s.inboundPackets + ' / out ' + s.outboundPackets;
  }, 1000);
})();
