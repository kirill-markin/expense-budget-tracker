SET LOCAL lock_timeout = '30s';

CREATE ROLE product_events_coverage WITH NOLOGIN NOINHERIT;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO product_events_coverage', current_database());
END;
$$;

CREATE FUNCTION analytics.control_product_event_coverage(
  action TEXT, starts_at TIMESTAMPTZ, ends_at TIMESTAMPTZ
)
RETURNS TABLE (covered_from TIMESTAMPTZ, covered_until TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  latest analytics.product_event_coverage%ROWTYPE;
BEGIN
  IF action = 'status' AND starts_at IS NULL AND ends_at IS NULL THEN
    RETURN QUERY SELECT c.covered_from, c.covered_until
      FROM analytics.product_event_coverage AS c ORDER BY c.covered_from DESC LIMIT 1;
    RETURN;
  END IF;

  IF starts_at IS NULL OR NOT isfinite(starts_at) OR starts_at > statement_timestamp()
    OR action IS NULL OR action NOT IN ('open', 'close')
    OR (action = 'open' AND ends_at IS NOT NULL)
    OR (action = 'close' AND (ends_at IS NULL OR NOT isfinite(ends_at)
          OR ends_at <= starts_at OR ends_at > statement_timestamp()))
  THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_coverage_interval';
  END IF;

  -- Serialize open/close and use the supplied start as a compare-and-set key.
  LOCK TABLE analytics.product_event_coverage IN SHARE ROW EXCLUSIVE MODE;
  SELECT c.* INTO latest FROM analytics.product_event_coverage AS c ORDER BY c.covered_from DESC LIMIT 1;

  IF action = 'open' THEN
    IF latest.covered_from = starts_at AND latest.covered_until IS NULL THEN
      RETURN QUERY SELECT starts_at, NULL::TIMESTAMPTZ;
      RETURN;
    END IF;
    IF (latest.covered_from IS NOT NULL AND (latest.covered_until IS NULL OR starts_at < latest.covered_until))
      OR starts_at < analytics.product_events_retained_from()
    THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'coverage_cannot_open_at_requested_time';
    END IF;
    INSERT INTO analytics.product_event_coverage VALUES (starts_at, NULL);
    RETURN QUERY SELECT starts_at, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF latest.covered_from IS DISTINCT FROM starts_at
    OR (latest.covered_until IS NOT NULL AND latest.covered_until <> ends_at)
  THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'coverage_does_not_match_current_interval';
  END IF;
  IF latest.covered_until IS NULL THEN
    UPDATE analytics.product_event_coverage AS c SET covered_until = ends_at WHERE c.covered_from = starts_at;
  END IF;
  RETURN QUERY SELECT starts_at, ends_at;
END;
$$;

REVOKE ALL ON FUNCTION analytics.control_product_event_coverage(TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_proc AS routine
    CROSS JOIN LATERAL aclexplode(routine.proacl) AS grant_entry
    WHERE routine.oid = 'analytics.control_product_event_coverage(TEXT, TIMESTAMPTZ, TIMESTAMPTZ)'::regprocedure
      AND grant_entry.grantee <> routine.proowner
  ) THEN
    RAISE EXCEPTION 'Remove default grants on analytics.control_product_event_coverage before applying this migration';
  END IF;
END;
$$;

GRANT USAGE ON SCHEMA analytics TO product_events_coverage;
GRANT EXECUTE ON FUNCTION analytics.control_product_event_coverage(TEXT, TIMESTAMPTZ, TIMESTAMPTZ) TO product_events_coverage;
