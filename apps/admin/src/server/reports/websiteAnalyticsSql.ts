import { buildReportBucketsCteSql, type ReportPeriod } from "./period";

const buildCohortSql = (period: ReportPeriod): string => `WITH
${buildReportBucketsCteSql(period)},
report_window AS (
  SELECT $2::date::timestamp AT TIME ZONE 'UTC' AS starts_at,
    LEAST(($3::date + 1)::timestamp AT TIME ZONE 'UTC', statement_timestamp()) AS ends_at
),
coverage AS MATERIALIZED (
  SELECT GREATEST(covered_from, starts_at) AS starts_at,
    LEAST(covered_until, ends_at) AS ends_at
  FROM analytics.product_event_report_coverage
  CROSS JOIN report_window
  WHERE covered_from < ends_at AND covered_until > starts_at
),
measured_events AS MATERIALIZED (
  SELECT event.event_id, event.occurred_at, event.event_kind, event.page_id, event.page_view_id,
    event.link_id, event.acquisition_source, event.referrer_site, event.device_class, event.locale,
    event.subject_kind, event.subject_key, event.subject_day,
    (event.occurred_at AT TIME ZONE 'UTC')::date AS utc_day
  FROM coverage
  JOIN analytics.product_events AS event
    ON event.occurred_at >= coverage.starts_at AND event.occurred_at < coverage.ends_at
  WHERE event.source = $1::text AND event.trust_level = 'browser_unverified'
    AND event.subject_kind IN ('browser', 'daily_hash')
),
page_views AS MATERIALIZED (
  SELECT * FROM measured_events WHERE event_kind = 'site_page_viewed'
),
landing_pages AS (
  SELECT DISTINCT ON (utc_day, subject_kind, subject_key)
    utc_day, subject_kind, subject_key, page_id, acquisition_source, referrer_site, device_class, locale,
    occurred_at AS first_view_at, event_id AS first_view_id
  FROM page_views
  ORDER BY utc_day, subject_kind, subject_key, occurred_at, event_id
),
day_pages AS (
  SELECT utc_day, subject_kind, subject_key, count(DISTINCT page_id)::int AS distinct_pages
  FROM page_views
  GROUP BY utc_day, subject_kind, subject_key
),
-- Linked actions can arrive out of order but must belong to the same measured UTC day.
day_actions AS (
  SELECT view.utc_day, view.subject_kind, view.subject_key,
    bool_or(action.event_kind = 'site_page_engaged') AS read_page,
    array_agg(DISTINCT action.link_id ORDER BY action.link_id)
      FILTER (WHERE action.event_kind = 'site_link_clicked') AS clicked_links
  FROM page_views AS view
  JOIN measured_events AS action ON action.page_view_id = view.event_id
    AND action.page_id = view.page_id
    AND action.subject_kind = view.subject_kind AND action.subject_key = view.subject_key
    AND action.subject_day IS NOT DISTINCT FROM view.subject_day
    AND action.utc_day = view.utc_day AND action.occurred_at >= view.occurred_at
  GROUP BY view.utc_day, view.subject_kind, view.subject_key
),
visitor_days AS MATERIALIZED (
  SELECT landing.*, day_pages.distinct_pages, COALESCE(read_page, false) AS read_page,
    COALESCE(clicked_links, ARRAY[]::text[]) AS clicked_links,
    (distinct_pages > 1 OR COALESCE(read_page, false) OR clicked_links IS NOT NULL) AS engaged
  FROM landing_pages AS landing
  JOIN day_pages USING (utc_day, subject_kind, subject_key)
  LEFT JOIN day_actions USING (utc_day, subject_kind, subject_key)
),
bucket_windows AS (
  SELECT bucket.*,
    selected_from::timestamp AT TIME ZONE 'UTC' AS starts_at,
    LEAST((selected_to + 1)::timestamp AT TIME ZONE 'UTC', report_window.ends_at) AS ends_at
  FROM report_buckets AS bucket
  CROSS JOIN report_window
),
-- Persistent browsers collapse across the bucket. Daily hashes can link only within a day.
bucket_units AS (
  SELECT bucket.bucket_start, bool_or(day.engaged) AS engaged
  FROM report_buckets AS bucket
  JOIN visitor_days AS day ON day.utc_day BETWEEN bucket.selected_from AND bucket.selected_to
  GROUP BY bucket.bucket_start, day.subject_kind, day.subject_key,
    CASE WHEN day.subject_kind = 'daily_hash' THEN day.utc_day END
),
bucket_counts AS (
  SELECT bucket_start, count(*) FILTER (WHERE engaged)::int AS engaged,
    count(*) FILTER (WHERE NOT engaged)::int AS not_engaged
  FROM bucket_units
  GROUP BY bucket_start
),
web_buckets AS (
  SELECT to_char(bucket.bucket_start, 'YYYY-MM-DD') AS bucket_start,
    to_char(bucket.selected_from, 'YYYY-MM-DD') AS selected_from,
    to_char(bucket.selected_to, 'YYYY-MM-DD') AS selected_to,
    (statement_timestamp() AT TIME ZONE 'UTC')::date BETWEEN bucket.bucket_start AND bucket.bucket_end AS in_progress,
    CASE
      WHEN measured.duration IS NULL THEN 'none'
      WHEN measured.duration = bucket.ends_at - bucket.starts_at THEN 'full'
      ELSE 'partial'
    END AS coverage,
    CASE WHEN measured.duration IS NOT NULL THEN COALESCE(counts.engaged, 0) END AS engaged,
    CASE WHEN measured.duration IS NOT NULL THEN COALESCE(counts.not_engaged, 0) END AS not_engaged
  FROM bucket_windows AS bucket
  LEFT JOIN bucket_counts AS counts USING (bucket_start)
  CROSS JOIN LATERAL (
    SELECT sum(LEAST(coverage.ends_at, bucket.ends_at) - GREATEST(coverage.starts_at, bucket.starts_at)) AS duration
    FROM coverage
    WHERE coverage.starts_at < bucket.ends_at AND coverage.ends_at > bucket.starts_at
  ) AS measured
)`;

export const buildWebsiteBucketsSql = (period: ReportPeriod): string =>
  `${buildCohortSql(period)}
SELECT * FROM web_buckets ORDER BY bucket_start`;

export const buildWebsiteDetailsSql = (period: ReportPeriod): string => `${buildCohortSql(period)},
visitor_dimensions AS MATERIALIZED (
  SELECT day.*,
    CASE $4::text
      WHEN 'landing' THEN ARRAY[day.page_id]
      WHEN 'link' THEN CASE WHEN cardinality(day.clicked_links) = 0 THEN ARRAY[''] ELSE day.clicked_links END
      WHEN 'source' THEN ARRAY[day.acquisition_source]
      WHEN 'referrer' THEN ARRAY[COALESCE(day.referrer_site, '')]
      WHEN 'device' THEN ARRAY[day.device_class]
      WHEN 'locale' THEN ARRAY[day.locale]
    END AS dimension_values
  FROM visitor_days AS day
),
comparison AS (
  SELECT value, count(*) FILTER (WHERE engaged)::int AS engaged,
    count(*) FILTER (WHERE NOT engaged)::int AS not_engaged
  FROM visitor_dimensions
  CROSS JOIN LATERAL unnest(dimension_values) AS value
  GROUP BY value
  ORDER BY count(*) DESC, value
  LIMIT $5::int
),
filtered_days AS MATERIALIZED (
  SELECT utc_day, first_view_at, first_view_id, subject_kind, engaged, page_id, distinct_pages, read_page,
    clicked_links, acquisition_source, referrer_site, device_class, locale
  FROM visitor_dimensions
  WHERE ($6::text IS NULL OR $6 = ANY(dimension_values))
    AND ($7::boolean IS NULL OR engaged = $7)
)
SELECT
  ARRAY(SELECT to_jsonb(bucket) FROM web_buckets AS bucket ORDER BY bucket_start) AS buckets,
  ARRAY(SELECT to_jsonb(row) FROM comparison AS row ORDER BY engaged + not_engaged DESC, value) AS comparison,
  ARRAY(
    SELECT jsonb_build_object(
      'utc_day', to_char(utc_day, 'YYYY-MM-DD'), 'subject_kind', subject_kind, 'engaged', engaged,
      'page_id', page_id, 'distinct_pages', distinct_pages, 'read_page', read_page, 'clicked_links', clicked_links,
      'acquisition_source', acquisition_source, 'referrer_site', referrer_site, 'device_class', device_class, 'locale', locale
    )
    FROM filtered_days
    ORDER BY utc_day DESC, first_view_at DESC, first_view_id DESC
    LIMIT $8::int OFFSET $9::int
  ) AS visitor_days,
  (SELECT count(*)::int FROM visitor_days WHERE engaged) AS engaged_days,
  (SELECT count(*)::int FROM visitor_days WHERE NOT engaged) AS not_engaged_days,
  (SELECT count(*)::int FROM filtered_days) AS matching_days`;
