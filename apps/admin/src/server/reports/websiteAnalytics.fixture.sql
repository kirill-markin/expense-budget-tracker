-- Synthetic data for the admin integration test and paired report screenshots.
WITH fixture AS (
  SELECT date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC')::date - INTERVAL '1 month 2 days' AS first_day
), recorded_coverage AS (
  INSERT INTO analytics.product_event_coverage (covered_from, covered_until)
  SELECT (first_day + start_offset::interval) AT TIME ZONE 'UTC',
    (first_day + end_offset::interval) AT TIME ZONE 'UTC'
  FROM fixture
  CROSS JOIN (VALUES ('-120 days', '-119 days'), ('12 hours', '2 days'), ('3 days', '4 days 12 hours')) AS offsets(start_offset, end_offset)
), events (id, day, hour, minute, subject, kind, page, parent, link, acquisition, referrer, device, locale) AS (
  VALUES
    (1, 0,  8, 0, 'a', 'view',  'privacy',                         NULL, NULL,        'direct', NULL,     'mobile',  'en'),
    (2, 0, 13, 0, 'a', 'view',  'blog:budget-app-without-bank-linking', NULL, NULL,  'search', 'google', 'desktop', 'en'),
    (3, 0, 14, 0, 'a', 'view',  'docs:getting-started',            NULL, NULL,        'internal', NULL,   'mobile',  'fr'),
    (4, 0, 14, 0, 'b', 'view',  'home',                           NULL, NULL,        'direct', NULL,     'mobile',  'en'),
    (4, 0, 14, 0, 'b', 'view',  'home',                           NULL, NULL,        'direct', NULL,     'mobile',  'en'),
    (5, 0, 14, 1, 'b', 'view',  'home',                           NULL, NULL,        'internal', NULL,   'mobile',  'en'),
    (6, 0, 15, 0, 'h', 'view',  'pricing',                        NULL, NULL,        'social', 'reddit', 'tablet',  'es'),
    (7, 0, 15, 1, 'h', 'read',  'pricing',                        6,    NULL,        NULL, NULL, NULL, NULL),
    (8, 0, 15, 2, 'h', 'read',  'pricing',                        6,    NULL,        NULL, NULL, NULL, NULL),
    (9, 0, 16, 0, 'x', 'view',  'home',                           NULL, NULL,        'direct', NULL,     'unknown', 'en'),
    (10,0, 17, 0, NULL,'view',  'blog',                           NULL, NULL,        'direct', NULL,     'unknown', 'en'),
    (11,1,  0, 0, 'a', 'view',  'home',                           NULL, NULL,        'direct', NULL,     'desktop', 'en'),
    (12,1,  0, 1, 'a', 'click', 'docs:getting-started',            3,    'github',    NULL, NULL, NULL, NULL),
    (13,1,  0, 1, 'h', 'view',  'home',                           NULL, NULL,        'direct', NULL,     'tablet',  'es'),
    (14,1,  0, 2, 'h', 'click', 'home',                           13,   'app_entry', NULL, NULL, NULL, NULL),
    (15,1,  0, 3, 'h', 'click', 'home',                           13,   'github',    NULL, NULL, NULL, NULL),
    (16,1,  0, 4, 'h', 'click', 'home',                           13,   'github',    NULL, NULL, NULL, NULL),
    (17,2, 12, 0, 'a', 'view',  'features',                       NULL, NULL,        'direct', NULL,     'desktop', 'en'),
    (18,3, 12, 0, 'a', 'view',  'docs:getting-started',            NULL, NULL,        'internal', NULL,   'mobile',  'fr'),
    (19,3, 12, 1, 'a', 'click', 'docs:getting-started',            18,   'github',    NULL, NULL, NULL, NULL),
    (20,3, 14, 0, 'c', 'view',  'pricing',                        NULL, NULL,        'ai_assistant', 'chatgpt', 'desktop', 'en'),
    (21,3, 14, 1, 'c', 'read',  'docs:getting-started',            18,   NULL,        NULL, NULL, NULL, NULL),
    (22,4, 15, 0, 'c', 'view',  'pricing',                        NULL, NULL,        'direct', NULL,     'desktop', 'en'),
    (23,3, 14, 1, 'c', 'read',  'home',                           20,   NULL,        NULL, NULL, NULL, NULL),
    (24,3, 13, 1, 'c', 'click', 'pricing',                        20,   'github',    NULL, NULL, NULL, NULL),
    (25,-120,12,0,'a', 'view',  'home',                           NULL, NULL,        'direct', NULL,     'desktop', 'en')
)
INSERT INTO analytics.product_events (
  schema_version, event_id, occurred_at, received_at, source, trust_level, event_kind, page_id, page_view_id,
  link_id, acquisition_source, referrer_site, device_class, locale, subject_kind, subject_key, subject_day
)
SELECT 1, ('10000000-0000-4000-8000-' || lpad(id::text, 12, '0'))::uuid,
  (first_day + make_interval(days => day, hours => hour, mins => minute)) AT TIME ZONE 'UTC', statement_timestamp(),
  'marketing_site', CASE WHEN subject = 'x' THEN 'confirmed_automation' ELSE 'browser_unverified' END,
  CASE kind WHEN 'view' THEN 'site_page_viewed' WHEN 'read' THEN 'site_page_engaged' ELSE 'site_link_clicked' END,
  page, ('10000000-0000-4000-8000-' || lpad(parent::text, 12, '0'))::uuid,
  link, acquisition, referrer, device, locale,
  CASE WHEN subject = 'h' THEN 'daily_hash' WHEN subject IS NULL THEN 'none' ELSE 'browser' END,
  CASE WHEN subject = 'h' THEN repeat('a', 64) ELSE '20000000-0000-4000-8000-' || lpad(ascii(subject)::text, 12, '0') END,
  CASE WHEN subject = 'h' THEN first_day::date + day END
FROM events CROSS JOIN fixture
ON CONFLICT DO NOTHING;
