-- 056: conference access number (3CX: 7000), a feature code of 048 plus PIN-protected rooms.
--   * feature conference_access (kind exact): ZenConnect set off, 3CX set 7000. The caller dials it, keys
--     the room number and #, then a PIN and #. pbx-control checks the PIN against the room:
--       organizer PIN (required for every room)  -> joins as moderator; the room starts with the organizer
--       participant PIN, or # alone when the room has none -> joins and waits (music) for the organizer
--     5 wrong PINs for a room in 15 minutes lock that room's PIN entry for 15 minutes.
--   * no dial-out: the access path never sets conference_auto_outcall, the conference profile's keypad has
--     no dial or transfer action, and allow_dial_out below can only be false.
--   * collision safety: 048's checks apply to the new code like to any digit code (extensions, groups,
--     queues, IVR numbers, system numbers incl. the 70xx park orbits while park_auto (*70) is on, emergency
--     numbers). The 3CX slot codes *0/*1 never overlap a digit-only code. Existing 3CX-profile companies
--     whose 7000 is taken get conference_access turned off (an override) instead of a failed migration.
-- PINs are stored as scrypt hashes (N=16384, r=8, p=1, 16-byte salt, 32-byte key), written by web-admin
-- and checked by pbx-control; no service can read a PIN back.
-- Contract: services/pbx-provisioner/docs/feature-codes.md. Depends on 002, 048.

-- ---------------------------------------------------------------------------------- feature code
CREATE OR REPLACE FUNCTION pbx_feature_catalogue()
RETURNS TABLE (key text, kind text, zenconnect text, threecx text, label text)
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  VALUES
    ('voicemail_access',  'exact',     '*98',  '6666', 'Listen to your own voicemail'),
    ('voicemail_deposit', 'ext',       '*99',  '*4',   'Leave a voicemail for an extension: code + extension'),
    ('operator',          'exact',     '0',    '0',    'Operator: your department receptionist, else the company operator'),
    ('pickup_group',      'exact',     '*8',   '*8',   'Pick up a call ringing in your department'),
    ('pickup_directed',   'ext',       '**',   '*20*', 'Pick up a call ringing at an extension: code + extension'),
    ('park_auto',         'exact',     '*70',  NULL,   'Park in the next free orbit 7001-7099 (retrieve by dialling the orbit)'),
    ('park_slot',         'slot',      NULL,   '*0',   'Park the call in a slot: code + slot 0-9'),
    ('unpark_slot',       'slot',      NULL,   '*1',   'Take a parked call back: code + slot 0-9'),
    ('status',            'status',    NULL,   '*3',   'Change your status: code + status digit'),
    ('acd_login',         'exact',     NULL,   '*62',  'Log in to your queues'),
    ('acd_logout',        'exact',     NULL,   '*63',  'Log out of your queues'),
    ('hide_caller_id',    'number',    NULL,   '*5',   'Call without showing your number: code + number'),
    ('billing_code',      'separator', NULL,   '**',   'Bill a call to a code: number + code + billing code'),
    ('hotdesk',           'hotdesk',   NULL,   '*77*', 'Hot desking: code + extension to log in (asks for the voicemail PIN), code alone to log out'),
    ('conference_access', 'exact',     NULL,   '7000', 'Conference rooms: dial, then the room number and #, then the PIN and #')
$$;

CREATE OR REPLACE FUNCTION pbx_feature_code_format_ok(p_key text, p_kind text, p_code text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN p_kind = 'separator' THEN p_code ~ '^\*{1,3}$'
    WHEN p_key IN ('voicemail_access', 'operator', 'conference_access') THEN p_code ~ '^(\*[0-9*]{1,7}|[0-9]{1,6})$'
    ELSE p_code ~ '^\*[0-9*]{1,7}$'
  END
$$;

-- Companies already on the 3CX set get 7000 now. Where that number is taken (an extension 7000, or the
-- 70xx orbits because they turned park_auto back on), switch the new code off for them.
DO $$
DECLARE
  s record;
BEGIN
  FOR s IN SELECT * FROM pbx_feature_settings WHERE profile = '3cx' AND NOT (codes ? 'conference_access') LOOP
    IF EXISTS (SELECT 1 FROM pbx_feature_codes_check(s.tenant_id, s.profile, s.codes, s.operator_extension, s.status_map) c
                WHERE c.key = 'conference_access') THEN
      UPDATE pbx_feature_settings SET codes = codes || '{"conference_access": null}'::jsonb WHERE tenant_id = s.tenant_id;
      RAISE NOTICE 'tenant %: conference_access (7000) is taken, turned off', s.tenant_id;
    END IF;
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------------- rooms
CREATE TABLE pbx_conference_rooms (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- keyed after the access number; not a dialable number, so it can't collide with one
  room                 text NOT NULL CHECK (room ~ '^[0-9]{3,8}$'),
  name                 text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  -- required: nobody starts the room without it
  organizer_pin_hash   text NOT NULL
    CHECK (organizer_pin_hash ~ '^scrypt\$16384\$8\$1\$[A-Za-z0-9+/]{22}={0,2}\$[A-Za-z0-9+/]{43}=?$'),
  -- NULL: participants press # alone
  participant_pin_hash text
    CHECK (participant_pin_hash IS NULL OR participant_pin_hash ~ '^scrypt\$16384\$8\$1\$[A-Za-z0-9+/]{22}={0,2}\$[A-Za-z0-9+/]{43}=?$'),
  max_members          integer NOT NULL DEFAULT 25 CHECK (max_members BETWEEN 2 AND 100),
  -- everyone is hung up when the organizer leaves
  end_with_organizer   boolean NOT NULL DEFAULT false,
  -- rooms never call out (no dial-out); kept as a column so the contract is visible and enforced
  allow_dial_out       boolean NOT NULL DEFAULT false CHECK (NOT allow_dial_out),
  enabled              boolean NOT NULL DEFAULT true,
  version              integer NOT NULL DEFAULT 1,
  created_by           uuid,
  updated_by           uuid,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, room),
  CHECK (participant_pin_hash IS NULL OR participant_pin_hash <> organizer_pin_hash)
);
ALTER TABLE pbx_conference_rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE pbx_conference_rooms FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pbx_conference_rooms FOR ALL
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- pbx-control checks PINs for every company
CREATE POLICY pbx_provisioner_read ON pbx_conference_rooms FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON pbx_conference_rooms TO zen_app;
GRANT SELECT ON pbx_conference_rooms TO zen_pbx_provisioner;
