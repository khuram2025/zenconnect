-- 050: dedicated carrier interface for SIP trunks (docs/carrier-interface.md).
-- A trunk may be bound to a local IPv4 address on a provider-facing interface (for example the
-- appliance's end of a /30 to the carrier). Its signalling (REGISTER, calls, OPTIONS checks) and its
-- RTP then use only that address; Contact, Via, Record-Route and SDP name it. The carrier's servers
-- are given as static addresses (the registrar's A records), so nothing is looked up in DNS, and the
-- edge accepts traffic on that interface only from these peers.
-- Every column is NULL or empty by default, which keeps today's behaviour (SIP_IP, DNS, public_address).
-- The appliance decides which local addresses are carrier interfaces (ZC_CARRIER_IPS, compose overlay
-- deploy/compose/carrier-interface.yml); a trunk bound to any other address is never used.
-- Depends on 014 (sip_trunks) and 027 (public_address, outbound_proxy).

-- Static carrier server addresses: 1 to 4 single IPv4 hosts, nothing local, unspecified or multicast.
CREATE FUNCTION zc_carrier_peers_ok(a inet[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT cardinality(a) <= 4
     AND NOT EXISTS (SELECT 1 FROM unnest(a) AS p
                      WHERE family(p) <> 4 OR masklen(p) <> 32
                         OR p << inet '0.0.0.0/8' OR p << inet '127.0.0.0/8'
                         OR p << inet '169.254.0.0/16' OR p << inet '224.0.0.0/3')
     AND cardinality(a) = (SELECT count(DISTINCT p) FROM unnest(a) AS p)
$$;

-- Networks the carrier sends media from (or the peers when empty): IPv4, /24 or narrower, at most 8.
-- The same rule holds for inbound_cidrs of a bound trunk: no wildcard or wide public exposure.
CREATE FUNCTION zc_carrier_cidrs_ok(a cidr[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT cardinality(a) <= 8
     AND NOT EXISTS (SELECT 1 FROM unnest(a) AS c
                      WHERE family(c) <> 4 OR masklen(c) < 24
                         OR c << cidr '127.0.0.0/8' OR c && cidr '0.0.0.0/8')
$$;

ALTER TABLE sip_trunks
  -- Local IPv4 address (a carrier interface of this appliance) for the trunk's signalling and RTP.
  -- NULL = the phone system address (SIP_IP), as before.
  ADD COLUMN local_bind inet
    CONSTRAINT sip_trunks_local_bind_ipv4 CHECK (local_bind IS NULL OR (family(local_bind) = 4
      AND masklen(local_bind) = 32 AND NOT local_bind << inet '127.0.0.0/8'
      AND NOT local_bind << inet '0.0.0.0/8' AND NOT local_bind << inet '224.0.0.0/3')),
  -- The carrier's SIP servers as static addresses, tried in order (the first, then the next when it
  -- does not answer). Required with local_bind; the host column stays the name used in the
  -- Request-URI, To and From and for the TLS certificate (SNI), and is never resolved.
  ADD COLUMN peer_addresses inet[] NOT NULL DEFAULT '{}'
    CONSTRAINT sip_trunks_peer_addresses_valid CHECK (zc_carrier_peers_ok(peer_addresses)),
  -- Where the carrier's media may come from; empty = the peer addresses.
  ADD COLUMN media_cidrs cidr[] NOT NULL DEFAULT '{}'
    CONSTRAINT sip_trunks_media_cidrs_valid CHECK (zc_carrier_cidrs_ok(media_cidrs)),
  ADD CONSTRAINT sip_trunks_local_bind_needs_peers
    CHECK (local_bind IS NULL OR cardinality(peer_addresses) >= 1),
  ADD CONSTRAINT sip_trunks_peers_need_local_bind
    CHECK (local_bind IS NOT NULL OR (cardinality(peer_addresses) = 0 AND cardinality(media_cidrs) = 0)),
  ADD CONSTRAINT sip_trunks_local_bind_not_peer
    CHECK (local_bind IS NULL OR NOT (local_bind = ANY (peer_addresses))),
  -- the bound address is what the carrier sees: no NAT address, and no outbound proxy (a name to look up)
  ADD CONSTRAINT sip_trunks_local_bind_no_public_address
    CHECK (local_bind IS NULL OR public_address IS NULL),
  ADD CONSTRAINT sip_trunks_local_bind_no_outbound_proxy
    CHECK (local_bind IS NULL OR outbound_proxy IS NULL),
  ADD CONSTRAINT sip_trunks_local_bind_narrow_cidrs
    CHECK (local_bind IS NULL OR zc_carrier_cidrs_ok(inbound_cidrs));

COMMENT ON COLUMN sip_trunks.local_bind IS
  'Carrier interface address for this trunk''s signalling and RTP (050); NULL = SIP_IP';
COMMENT ON COLUMN sip_trunks.peer_addresses IS
  'Static carrier server addresses used instead of DNS with local_bind (050)';
COMMENT ON COLUMN sip_trunks.media_cidrs IS
  'Networks the carrier sends media from with local_bind (050); empty = peer_addresses';

-- Kamailio's address table (015) gets a second group: grp 1 = signalling sources (as before),
-- grp 2 = carrier media networks of bound trunks (SDP connection addresses the edge accepts).
COMMENT ON TABLE kamailio_trunk_address IS
  'Written by pbx-provisioner: grp 1 carrier signalling sources (tag <id>[|flags][@bind]), grp 2 media networks of bound trunks (tag <id>)';
