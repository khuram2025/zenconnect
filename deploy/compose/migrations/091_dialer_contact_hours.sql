-- 091: best time to call (build plan P4-11; ADR 0012 section 11).
--
-- For every number a company's campaigns have dialled, how many dials and how many live answers (a person or
-- an unknown AMD result, never a machine) fell in each hour of the day, in UTC. The dialer adds to it when an
-- attempt ends and reads it before it dials: a record whose number has answered before is called in the hour
-- that answered best (smoothed answer rate), inside the calling window; numbers without an answer yet keep the
-- default order. UTC hours stay right for a number whose time zone does not change; a daylight-saving shift
-- moves the best hour by one, which the smoothing absorbs.
--
-- Personal data (phone numbers): FORCE RLS, zen_app only, nothing for reporting. Rows for a number go when the
-- number goes (the dialer deletes them with the company's other dialer data on request); the table holds counts
-- only, at most 24 rows per number.

CREATE TABLE dialer_contact_hours (
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  phone_e164  text NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  hour_utc    smallint NOT NULL CHECK (hour_utc BETWEEN 0 AND 23),
  dials       integer NOT NULL DEFAULT 0 CHECK (dials >= 0),
  answers     integer NOT NULL DEFAULT 0 CHECK (answers >= 0 AND answers <= dials),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, phone_e164, hour_utc)
);

ALTER TABLE dialer_contact_hours ENABLE ROW LEVEL SECURITY;
ALTER TABLE dialer_contact_hours FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dialer_contact_hours
  FOR ALL USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON dialer_contact_hours TO zen_app;

-- History so far: every dial that reached the network (not previews, skips or compliance refusals).
INSERT INTO dialer_contact_hours (tenant_id, phone_e164, hour_utc, dials, answers)
SELECT tenant_id, phone_e164, extract(hour FROM dialed_at AT TIME ZONE 'UTC')::smallint,
       count(*),
       count(*) FILTER (WHERE answered_at IS NOT NULL AND coalesce(amd_result, '') <> 'machine'
                          AND coalesce(outcome, '') <> 'machine')
  FROM dialer_attempts
 WHERE dialed_at IS NOT NULL AND mode <> 'preview' AND coalesce(outcome, '') NOT IN ('skipped', 'blocked', 'no_route')
   AND phone_e164 ~ '^\+[1-9][0-9]{6,14}$'
 GROUP BY 1, 2, 3;
