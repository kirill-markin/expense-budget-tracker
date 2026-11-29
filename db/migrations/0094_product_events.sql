SET LOCAL lock_timeout = '30s';

DO $$
DECLARE
  role_name NAME;
  event_role RECORD;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['product_events_writer', 'product_events_retention']::NAME[] LOOP
    SELECT oid, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls
    INTO event_role
    FROM pg_catalog.pg_roles
    WHERE rolname = role_name;

    IF NOT FOUND THEN
      EXECUTE format('CREATE ROLE %I WITH NOLOGIN NOINHERIT', role_name);
    ELSIF event_role.rolcanlogin OR event_role.rolsuper OR event_role.rolcreatedb OR event_role.rolcreaterole
      OR event_role.rolinherit OR event_role.rolreplication OR event_role.rolbypassrls
      OR EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = event_role.oid)
      OR EXISTS (
        SELECT FROM pg_catalog.pg_shdepend
        WHERE refclassid = 'pg_catalog.pg_authid'::regclass AND refobjid = event_role.oid
      )
    THEN
      RAISE EXCEPTION 'Role % must be an unused NOLOGIN role before installing product events', role_name;
    END IF;

  END LOOP;

  -- A PostgreSQL role creator can hold an ADMIN-only membership.
  SELECT roleid::regrole::NAME INTO role_name
  FROM pg_catalog.pg_auth_members
  WHERE roleid IN ('product_events_writer'::regrole, 'product_events_retention'::regrole, 'admin_analytics'::regrole)
    AND (inherit_option OR set_option)
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'Revoke memberships that inherit or SET ROLE % before installing product events', role_name;
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO product_events_writer, product_events_retention', current_database());
END;
$$;

CREATE TABLE analytics.product_events (
  schema_version SMALLINT NOT NULL CHECK (schema_version = 1),
  event_id UUID PRIMARY KEY CHECK (uuid_extract_version(event_id) IS NOT DISTINCT FROM 4),
  occurred_at TIMESTAMPTZ NOT NULL CHECK (isfinite(occurred_at)),
  received_at TIMESTAMPTZ NOT NULL CHECK (isfinite(received_at)),
  source TEXT NOT NULL CHECK (source = 'marketing_site'),
  trust_level TEXT NOT NULL CHECK (trust_level IN ('browser_unverified', 'confirmed_automation')),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('site_page_viewed', 'site_page_engaged', 'site_link_clicked')),
  page_id TEXT NOT NULL CHECK (
    length(page_id) <= 160 AND page_id COLLATE "C" ~ '^[a-z][a-z0-9_-]*(:[a-z0-9][a-z0-9_-]*)?$'
  ),
  page_view_id UUID CHECK (
    page_view_id IS NULL OR (uuid_extract_version(page_view_id) IS NOT DISTINCT FROM 4 AND page_view_id <> event_id)
  ),
  link_id TEXT CHECK (link_id COLLATE "C" ~ '^[a-z][a-z0-9_-]{0,63}$'),
  acquisition_source TEXT CHECK (acquisition_source IN ('direct', 'search', 'social', 'ai_assistant', 'referral', 'internal', 'other')),
  referrer_site TEXT CHECK (referrer_site IN (
    'baidu', 'bing', 'brave', 'chatgpt', 'claude', 'duckduckgo', 'facebook', 'gemini', 'github', 'google',
    'instagram', 'linkedin', 'perplexity', 'reddit', 'x', 'yahoo', 'yandex', 'youtube'
  )),
  device_class TEXT CHECK (device_class IN ('desktop', 'mobile', 'tablet', 'unknown')),
  locale TEXT CHECK (locale COLLATE "C" ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$'),
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('browser', 'daily_hash', 'none')),
  subject_key TEXT,
  subject_day DATE,

  CONSTRAINT product_events_clock_skew CHECK (occurred_at <= received_at + INTERVAL '5 minutes'),
  CONSTRAINT product_events_subject_shape CHECK (
    CASE subject_kind
      WHEN 'browser' THEN subject_key IS NOT NULL AND subject_day IS NULL
        AND subject_key COLLATE "C" ~ '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'
      WHEN 'daily_hash' THEN subject_key IS NOT NULL AND subject_day IS NOT NULL
        AND subject_key COLLATE "C" ~ '^[a-f0-9]{64}$' AND subject_day = (occurred_at AT TIME ZONE 'UTC')::DATE
      WHEN 'none' THEN subject_key IS NULL AND subject_day IS NULL
      ELSE false
    END
  ),
  CONSTRAINT product_events_kind_shape CHECK (
    CASE WHEN event_kind = 'site_page_viewed' THEN
      page_view_id IS NULL AND acquisition_source IS NOT NULL AND device_class IS NOT NULL AND locale IS NOT NULL
    ELSE
      (page_view_id IS NULL) = (subject_kind = 'none')
        AND acquisition_source IS NULL AND referrer_site IS NULL AND device_class IS NULL AND locale IS NULL
    END
    AND (link_id IS NOT NULL) = (event_kind = 'site_link_clicked')
  )
);

CREATE FUNCTION analytics.validate_product_event_time()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF greatest(NEW.occurred_at, NEW.received_at) > statement_timestamp() + INTERVAL '5 minutes' THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'Product event occurrence or receipt is more than five minutes ahead of the database clock';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER product_events_validate_time
  BEFORE INSERT ON analytics.product_events
  FOR EACH ROW EXECUTE FUNCTION analytics.validate_product_event_time();

CREATE INDEX product_events_occurred_at_idx ON analytics.product_events (occurred_at, event_id);

-- Delivery can be out of order. The report matches the parent ID, page, and subject to the page view.
CREATE UNIQUE INDEX product_events_engagement_idx
  ON analytics.product_events (page_view_id, page_id, subject_kind, subject_key, subject_day) NULLS NOT DISTINCT
  WHERE event_kind = 'site_page_engaged' AND page_view_id IS NOT NULL;

-- The rollout operator records measured intervals independently of traffic. Close the current interval
-- at the start of a known outage and open a new one when collection resumes.
CREATE TABLE analytics.product_event_coverage (
  covered_from TIMESTAMPTZ PRIMARY KEY CHECK (isfinite(covered_from)),
  covered_until TIMESTAMPTZ CHECK (isfinite(covered_until) AND covered_until > covered_from),
  EXCLUDE USING gist (tstzrange(covered_from, covered_until, '[)') WITH &&)
);

CREATE FUNCTION analytics.product_events_retained_from()
RETURNS TIMESTAMPTZ
LANGUAGE sql
STABLE
RETURN statement_timestamp() - INTERVAL '2160 hours';

CREATE VIEW analytics.product_event_report_coverage AS
SELECT greatest(covered_from, analytics.product_events_retained_from()) AS covered_from,
       least(covered_until, statement_timestamp()) AS covered_until
FROM analytics.product_event_coverage
WHERE covered_from < statement_timestamp()
  AND least(covered_until, statement_timestamp()) > analytics.product_events_retained_from();

CREATE FUNCTION analytics.purge_expired_product_events()
RETURNS INTEGER
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH expired AS (
    SELECT event_id
    FROM analytics.product_events
    WHERE occurred_at < analytics.product_events_retained_from()
    ORDER BY occurred_at, event_id
    LIMIT 1000
    FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM analytics.product_events AS event
    USING expired
    WHERE event.event_id = expired.event_id
    RETURNING 1
  )
  SELECT count(*)::INTEGER FROM removed;
$$;

CREATE FUNCTION analytics.assert_product_event_role_access()
RETURNS VOID
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  event_role RECORD;
  exposed_object TEXT;
BEGIN
  FOR event_role IN
    SELECT * FROM pg_catalog.pg_roles
    WHERE rolname IN ('product_events_writer', 'product_events_retention')
  LOOP
    IF event_role.rolsuper OR event_role.rolcreatedb OR event_role.rolcreaterole
      OR event_role.rolinherit OR event_role.rolreplication OR event_role.rolbypassrls
      OR has_database_privilege(event_role.oid, current_database(), 'CREATE')
      OR EXISTS (
        SELECT FROM pg_catalog.pg_auth_members
        WHERE member = event_role.oid OR (roleid = event_role.oid AND (inherit_option OR set_option))
      )
      OR EXISTS (
        SELECT FROM pg_catalog.pg_shdepend
        WHERE refclassid = 'pg_catalog.pg_authid'::regclass AND refobjid = event_role.oid AND deptype = 'o'
      )
    THEN
      RAISE EXCEPTION 'Remove elevated privileges, memberships or ownership from role %', event_role.rolname;
    END IF;

    SELECT object_name INTO exposed_object
    FROM (
      SELECT relation.oid::regclass::TEXT AS object_name
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND NOT starts_with(namespace.nspname, 'pg_toast')
        AND CASE
          WHEN relation.relkind = 'S' THEN
            has_sequence_privilege(event_role.oid, relation.oid, 'USAGE, SELECT, UPDATE')
          WHEN relation.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
            has_table_privilege(event_role.oid, relation.oid, 'INSERT, DELETE, TRUNCATE, TRIGGER, MAINTAIN')
            OR has_any_column_privilege(event_role.oid, relation.oid, 'SELECT, UPDATE, REFERENCES')
            OR (
              (event_role.rolname <> 'product_events_writer' OR relation.oid <> 'analytics.product_events'::regclass)
              AND has_any_column_privilege(event_role.oid, relation.oid, 'INSERT')
            )
          ELSE false
        END

      UNION ALL

      SELECT namespace.nspname::TEXT
      FROM pg_catalog.pg_namespace AS namespace
      WHERE has_schema_privilege(event_role.oid, namespace.oid, 'CREATE')

      UNION ALL

      SELECT routine.oid::regprocedure::TEXT
      FROM pg_catalog.pg_proc AS routine
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = routine.pronamespace
      WHERE routine.prosecdef
        AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
        AND has_schema_privilege(event_role.oid, namespace.oid, 'USAGE')
        AND has_function_privilege(event_role.oid, routine.oid, 'EXECUTE')
        AND (event_role.rolname <> 'product_events_retention'
          OR routine.oid <> 'analytics.purge_expired_product_events()'::regprocedure)
    ) AS effective_access
    LIMIT 1;

    IF FOUND THEN
      RAISE EXCEPTION 'Revoke unexpected access to % from role %', exposed_object, event_role.rolname;
    END IF;
  END LOOP;
END;
$$;

REVOKE ALL ON TABLE analytics.product_events, analytics.product_event_coverage, analytics.product_event_report_coverage FROM PUBLIC;
REVOKE ALL ON FUNCTION
  analytics.validate_product_event_time(), analytics.product_events_retained_from(),
  analytics.purge_expired_product_events(), analytics.assert_product_event_role_access()
FROM PUBLIC;

-- Refuse database defaults that silently grant access to newly created objects.
DO $$
DECLARE
  exposed_object TEXT;
BEGIN
  SELECT name INTO exposed_object
  FROM (
    SELECT relation.oid::regclass::TEXT AS name
    FROM pg_catalog.pg_class AS relation
    CROSS JOIN LATERAL aclexplode(relation.relacl) AS grant_entry
    WHERE relation.oid IN (
      'analytics.product_events'::regclass, 'analytics.product_event_coverage'::regclass,
      'analytics.product_event_report_coverage'::regclass
    ) AND grant_entry.grantee <> relation.relowner

    UNION ALL

    SELECT routine.oid::regprocedure::TEXT
    FROM pg_catalog.pg_proc AS routine
    CROSS JOIN LATERAL aclexplode(coalesce(routine.proacl, acldefault('f', routine.proowner))) AS grant_entry
    WHERE routine.oid IN (
      'analytics.validate_product_event_time()'::regprocedure, 'analytics.product_events_retained_from()'::regprocedure,
      'analytics.purge_expired_product_events()'::regprocedure, 'analytics.assert_product_event_role_access()'::regprocedure
    ) AND grant_entry.grantee <> routine.proowner
  ) AS default_grants
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'Remove default privileges granting access to % before installing product events', exposed_object;
  END IF;
END;
$$;

GRANT USAGE ON SCHEMA analytics TO product_events_writer, product_events_retention;

-- Use ON CONFLICT DO NOTHING without a conflict target to avoid requiring SELECT on the writer.
GRANT INSERT (
  schema_version, event_id, occurred_at, received_at, source, trust_level, event_kind, page_id, page_view_id,
  link_id, acquisition_source, referrer_site, device_class, locale, subject_kind, subject_key, subject_day
) ON analytics.product_events TO product_events_writer;

GRANT EXECUTE ON FUNCTION analytics.purge_expired_product_events() TO product_events_retention;

GRANT SELECT (
  event_id, occurred_at, source, trust_level, event_kind, page_id, page_view_id,
  link_id, acquisition_source, referrer_site, device_class, locale, subject_kind, subject_key, subject_day
) ON analytics.product_events TO admin_analytics;
GRANT SELECT ON analytics.product_event_report_coverage TO admin_analytics;
GRANT EXECUTE ON FUNCTION analytics.product_events_retained_from() TO admin_analytics;

SELECT analytics.assert_product_event_role_access();
