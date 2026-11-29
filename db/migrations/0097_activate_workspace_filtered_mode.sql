SET LOCAL lock_timeout = '30s';

LOCK TABLE public.workspace_settings IN ACCESS EXCLUSIVE MODE;

-- Backfill as the table owner in a migration without an acting account.
ALTER TABLE public.workspace_settings NO FORCE ROW LEVEL SECURITY;
SET LOCAL app.user_id = '';

UPDATE public.workspace_settings
SET filtered_mode_enabled = EXISTS (
  SELECT 1 FROM unnest(filtered_categories) AS selection(category)
  WHERE category ~ '[^[:space:]]'
)
WHERE filtered_mode_enabled IS NULL;

ALTER TABLE public.workspace_settings
  ALTER COLUMN filtered_mode_enabled SET DEFAULT false,
  ALTER COLUMN filtered_mode_enabled SET NOT NULL,
  FORCE ROW LEVEL SECURITY;
