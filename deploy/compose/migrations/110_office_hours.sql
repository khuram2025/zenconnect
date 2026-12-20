-- 110: office hours in reports (build plan P7-01, journey 5 "After hours").
--
-- Reports can now say whether a call or conversation started inside the company's office hours: dimension
-- office_hours (open, closed, holiday or no_schedule) and metrics such as calls answered outside office hours.
-- Office hours are one of the company's shared business-hours schedules (ivr_schedules, 018), the same ones
-- the IVR checks on live calls, read with the same rules as pbx-control's schedule_state (ivr.py):
--   * a holiday that covers the local date comes first (first one in the list wins); on a holiday the
--     company is open only within that holiday's hours, otherwise the state is "holiday";
--   * a yearly holiday matches by month and day, and a yearly range may cross the new year;
--   * otherwise the weekly windows for that weekday apply, open <= minute < close;
--   * a bad time zone counts as UTC; a bad window or holiday entry is skipped.
-- The live override switch (ivr_schedules.override) is not history, so reports ignore it.
--
-- Which schedule: rpt_settings.office_hours_schedule_id when set; else the company's only schedule; else the
-- first one named "Business hours" or "Office hours". Without one the dimension says no_schedule and the
-- outside-hours metrics count nothing.
--
-- rpt_office_hours() turns the schedule into ranges once per report (minutes of the week, holiday dates for
-- 2000-2100), so the per-call check (rpt_office_hours_state) is a few range lookups.

ALTER TABLE rpt_settings ADD COLUMN IF NOT EXISTS office_hours_schedule_id uuid;
ALTER TABLE rpt_settings ADD CONSTRAINT rpt_settings_office_hours_fk
  FOREIGN KEY (tenant_id, office_hours_schedule_id) REFERENCES ivr_schedules (tenant_id, id)
  ON DELETE SET NULL (office_hours_schedule_id);

-- One holiday: the local dates it covers and the minutes of the day it is open (empty = closed all day).
CREATE TYPE rpt_oh_holiday AS (days datemultirange, hours int4multirange);

-- A schedule ready for per-call checks.
CREATE TYPE rpt_oh_schedule AS (
  schedule_id   uuid,
  schedule_name text,
  tz            text,
  weekly        int4multirange,   -- minutes of the week, Monday 00:00 = 0
  holiday_days  datemultirange,   -- every date any holiday covers (quick test before the holiday list)
  holidays      rpt_oh_holiday[]  -- in the schedule's order (first match wins)
);

-- "HH:MM" (or "H") as minutes; NULL when it is not a time.
CREATE FUNCTION rpt_oh_minutes(p text) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN p ~ '^\s*\d{1,4}(:\d{1,2})?\s*$'
              THEN split_part(btrim(p), ':', 1)::int * 60 + coalesce(nullif(split_part(btrim(p), ':', 2), '')::int, 0) END
$$;

-- Windows [{open, close}] as minutes of one day, shifted by p_offset (day * 1440).
CREATE FUNCTION rpt_oh_windows(p_windows jsonb, p_offset integer) RETURNS int4multirange
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $$
  SELECT coalesce(range_agg(int4range(p_offset + greatest(o, 0), p_offset + least(c, 1440))), '{}'::int4multirange)
    FROM (SELECT public.rpt_oh_minutes(w->>'open') AS o, public.rpt_oh_minutes(w->>'close') AS c
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_windows) = 'array' THEN p_windows ELSE '[]' END) w
           WHERE jsonb_typeof(w) = 'object') x
   WHERE o IS NOT NULL AND c IS NOT NULL AND greatest(o, 0) < least(c, 1440)
$$;

-- A date "YYYY-MM-DD..." (first 10 characters), NULL when it is not a real date.
CREATE FUNCTION rpt_oh_date(p text) RETURNS date
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $$
BEGIN
  IF p IS NULL OR left(p, 10) !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RETURN NULL;
  END IF;
  RETURN to_date(left(p, 10), 'YYYY-MM-DD')
         -- to_date accepts 2026-02-30 as March 2; a real date reads back the same
         + CASE WHEN to_char(to_date(left(p, 10), 'YYYY-MM-DD'), 'YYYY-MM-DD') = left(p, 10) THEN 0 END;
EXCEPTION WHEN others THEN
  RETURN NULL;
END
$$;

-- The dates one holiday entry covers. A yearly entry repeats every year by month and day (a range may cross
-- the new year; 29 February in other years falls between 28 February and 1 March, as in ivr.py).
CREATE FUNCTION rpt_oh_holiday_days(h jsonb) RETURNS datemultirange
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $$
DECLARE
  s date := public.rpt_oh_date(h->>'date');
  e date := coalesce(public.rpt_oh_date(nullif(h->>'end_date', '')), s);
  sm int; sd int; em int; ed int;
BEGIN
  IF s IS NULL OR (nullif(h->>'end_date', '') IS NOT NULL AND public.rpt_oh_date(h->>'end_date') IS NULL) THEN
    RETURN '{}'::datemultirange;                       -- ivr.py skips an entry it cannot read
  END IF;
  IF h->>'recurring' IS DISTINCT FROM 'yearly' THEN
    RETURN CASE WHEN s <= e THEN datemultirange(daterange(s, e, '[]')) ELSE '{}'::datemultirange END;
  END IF;
  sm := extract(month FROM s); sd := extract(day FROM s); em := extract(month FROM e); ed := extract(day FROM e);
  RETURN (SELECT coalesce(range_agg(daterange(make_date(y, sm, 1) + (sd - 1),
                                              least(m + ed, (m + interval '1 month')::date))),
                          '{}'::datemultirange)
            FROM generate_series(1999, 2100) y,
                 LATERAL (SELECT make_date(y + CASE WHEN (sm, sd) <= (em, ed) THEN 0 ELSE 1 END, em, 1) AS m) yr);
END
$$;

-- The company's office-hours schedule, ready for rpt_office_hours_state(); no row when it has none.
CREATE FUNCTION rpt_office_hours(p_tid uuid) RETURNS SETOF rpt_oh_schedule
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public
AS $$
DECLARE
  sch record;
  v_tz text;
  v_weekly int4multirange := '{}';
  v_days datemultirange := '{}';
  v_hols rpt_oh_holiday[] := '{}';
  w jsonb; h jsonb; d text; v_hd datemultirange;
  v_dow constant text[] := ARRAY['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
BEGIN
  SELECT s.id, s.name, s.timezone, s.weekly, s.holidays INTO sch
    FROM ivr_schedules s
   WHERE s.tenant_id = p_tid
     AND s.id = coalesce((SELECT st.office_hours_schedule_id FROM rpt_settings st WHERE st.tenant_id = p_tid),
                         (SELECT min(x.id::text)::uuid FROM ivr_schedules x WHERE x.tenant_id = p_tid
                           HAVING count(*) = 1),
                         (SELECT x.id FROM ivr_schedules x WHERE x.tenant_id = p_tid
                             AND lower(btrim(x.name)) IN ('business hours', 'office hours') ORDER BY x.name, x.id LIMIT 1));
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_tz := coalesce(nullif(sch.timezone, ''), 'UTC');
  BEGIN
    PERFORM now() AT TIME ZONE v_tz;
  EXCEPTION WHEN others THEN
    v_tz := 'UTC';                                     -- as ivr.py: an unknown time zone counts as UTC
  END;
  FOR w IN SELECT x FROM jsonb_array_elements(CASE WHEN jsonb_typeof(sch.weekly) = 'array' THEN sch.weekly ELSE '[]' END) x
  LOOP
    CONTINUE WHEN jsonb_typeof(w) <> 'object' OR jsonb_typeof(w->'days') IS DISTINCT FROM 'array';
    FOR d IN SELECT jsonb_array_elements_text(w->'days') LOOP
      CONTINUE WHEN array_position(v_dow, d) IS NULL;
      v_weekly := v_weekly + rpt_oh_windows(jsonb_build_array(w), (array_position(v_dow, d) - 1) * 1440);
    END LOOP;
  END LOOP;
  FOR h IN SELECT x FROM jsonb_array_elements(CASE WHEN jsonb_typeof(sch.holidays) = 'array' THEN sch.holidays ELSE '[]' END) x
  LOOP
    CONTINUE WHEN jsonb_typeof(h) <> 'object';
    v_hd := rpt_oh_holiday_days(h);
    CONTINUE WHEN isempty(v_hd);
    v_days := v_days + v_hd;
    v_hols := v_hols || ROW(v_hd, rpt_oh_windows(h->'hours', 0))::rpt_oh_holiday;
  END LOOP;
  RETURN NEXT ROW(sch.id, sch.name, v_tz, v_weekly, v_days, v_hols)::rpt_oh_schedule;
END
$$;

-- open | closed | holiday at p_at, or NULL without a schedule (or time). plpgsql: about 2 us a call, four times
-- faster than the same rules as an SQL function (which Postgres cannot inline here).
CREATE FUNCTION rpt_office_hours_state(p_tz text, p_weekly int4multirange, p_days datemultirange,
                                       p_holidays rpt_oh_holiday[], p_at timestamptz) RETURNS text
LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path = pg_catalog, public
AS $$
DECLARE
  l timestamp; d date; m integer; hd rpt_oh_holiday;
BEGIN
  IF p_tz IS NULL OR p_at IS NULL THEN
    RETURN NULL;
  END IF;
  l := p_at AT TIME ZONE p_tz;
  d := l::date;
  m := extract(hour FROM l)::int * 60 + extract(minute FROM l)::int;
  IF d <@ p_days THEN
    FOREACH hd IN ARRAY p_holidays LOOP                -- first holiday that covers the date wins
      IF d <@ hd.days THEN
        RETURN CASE WHEN hd.hours @> m THEN 'open' ELSE 'holiday' END;
      END IF;
    END LOOP;
  END IF;
  RETURN CASE WHEN p_weekly @> ((extract(isodow FROM l)::int - 1) * 1440 + m) THEN 'open' ELSE 'closed' END;
END
$$;

-- Report queries run as zen_report_reader: the schedule's hours, not who made it.
GRANT SELECT (id, tenant_id, name, timezone, weekly, holidays) ON ivr_schedules TO zen_report_reader;
GRANT SELECT (tenant_id, office_hours_schedule_id) ON rpt_settings TO zen_report_reader;
