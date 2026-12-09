-- 027: trunk model v2 (Lines rebuild). Connection kinds, carrier templates and advanced SIP options.
-- Outbound/inbound rules and caller ID rewrite rules belong to the call rules module (030-032). Every new column is NULL or defaults to today's
-- behaviour, so the phone system keeps working until it reads them (contract with the phone-system
-- thread: docs/adr/0014 + the Lines gap plan). Depends on 014 (sip_trunks) and 020.

ALTER TABLE sip_trunks
  -- What sits at the other end. carrier = a SIP provider; pbx = another phone system (Cisco, Avaya,
  -- another ZenConnect); gateway = FXO/E1/GSM box; sbc = a session border controller in front of
  -- carriers; teams = Microsoft Teams Direct Routing; byoc = Zoom/Genesys/other cloud "bring your
  -- own carrier" link.
  ADD COLUMN kind text NOT NULL DEFAULT 'carrier'
    CHECK (kind IN ('carrier', 'pbx', 'gateway', 'sbc', 'teams', 'byoc')),
  -- Carrier template the trunk was made from (id in web-admin's catalogue); NULL = typed by hand.
  ADD COLUMN template_id text CHECK (template_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  -- Digest auth ID, only when it differs from username (the REGISTER user); NULL = username.
  ADD COLUMN auth_username text CHECK (length(auth_username) BETWEEN 1 AND 128),
  -- SIP domain / realm put in From and Request-URI when it differs from host.
  ADD COLUMN sip_domain text CHECK (sip_domain ~ '^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$'),
  ADD COLUMN outbound_proxy text CHECK (outbound_proxy ~ '^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$'),
  ADD COLUMN outbound_proxy_port integer CHECK (outbound_proxy_port BETWEEN 1 AND 65535),
  ADD COLUMN register_expiry_s integer NOT NULL DEFAULT 300 CHECK (register_expiry_s BETWEEN 60 AND 86400),
  -- TLS: check the carrier's certificate (name + chain). Off only for lab carriers.
  ADD COLUMN tls_verify boolean NOT NULL DEFAULT true,
  -- off = RTP; offer = SRTP if the carrier accepts it; required = refuse calls without SRTP.
  ADD COLUMN srtp text NOT NULL DEFAULT 'off' CHECK (srtp IN ('off', 'offer', 'required')),
  ADD COLUMN dtmf_mode text NOT NULL DEFAULT 'rfc2833' CHECK (dtmf_mode IN ('rfc2833', 'info', 'inband', 'auto')),
  ADD COLUMN t38 boolean NOT NULL DEFAULT false,
  -- Let the carrier transfer calls itself (SIP REFER), accept Replaces, send Diversion on forwards.
  ADD COLUMN allow_refer boolean NOT NULL DEFAULT false,
  ADD COLUMN allow_replaces boolean NOT NULL DEFAULT true,
  ADD COLUMN send_diversion boolean NOT NULL DEFAULT true,
  -- Which header carries the caller's identity to the carrier.
  ADD COLUMN identity_header text NOT NULL DEFAULT 'pai' CHECK (identity_header IN ('none', 'pai', 'rpid')),
  -- Map caller-requested privacy (withheld numbers) to Privacy: id.
  ADD COLUMN privacy boolean NOT NULL DEFAULT true,
  -- Public address to put in Contact/SDP for this trunk when the edge can't work it out (NAT).
  ADD COLUMN public_address text CHECK (public_address ~ '^[A-Za-z0-9]([A-Za-z0-9.:-]{0,251}[A-Za-z0-9])?$'),
  ADD COLUMN allow_inbound boolean NOT NULL DEFAULT true,
  ADD COLUMN allow_outbound boolean NOT NULL DEFAULT true,
  -- Extra caps next to max_channels (the total); all that are set must hold. NULL = no cap.
  ADD COLUMN max_inbound integer CHECK (max_inbound BETWEEN 1 AND 10000),
  ADD COLUMN max_outbound integer CHECK (max_outbound BETWEEN 1 AND 10000),
  -- New calls per second sent to the carrier; NULL = no limit.
  ADD COLUMN max_cps integer CHECK (max_cps BETWEEN 1 AND 1000),
  -- Longest call allowed on the trunk in seconds; NULL = no limit.
  ADD COLUMN max_call_s integer CHECK (max_call_s BETWEEN 60 AND 86400),
  -- Rewrite inbound caller numbers to +E.164 using tenant_dialing.
  ADD COLUMN inbound_e164 boolean NOT NULL DEFAULT true;

-- SRTP required only makes sense when signalling is encrypted too (keys travel in the SDP).
ALTER TABLE sip_trunks ADD CONSTRAINT sip_trunks_srtp_needs_tls CHECK (srtp <> 'required' OR transport = 'tls');
