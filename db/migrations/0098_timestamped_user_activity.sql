SET LOCAL lock_timeout = '3s';

-- Live writes acquire locks on these tables in different orders. Release every
-- partial attempt before retrying so a running request can finish.
DO $$
DECLARE
  v_deadline TIMESTAMPTZ := pg_catalog.clock_timestamp() + INTERVAL '30 seconds';
BEGIN
  LOOP
    BEGIN
      LOCK TABLE analytics.user_open_days IN ACCESS EXCLUSIVE MODE NOWAIT;
      LOCK TABLE public.users, public.chat_items, public.ledger_entries
        IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF pg_catalog.clock_timestamp() >= v_deadline THEN
        RAISE EXCEPTION 'migration 0098: live requests prevented acquiring activity locks for 30 seconds; rerun the migration';
      END IF;
      PERFORM pg_catalog.pg_sleep(0.1);
    END;
  END LOOP;
END
$$;

ALTER TABLE analytics.user_open_days ADD COLUMN recorded_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION analytics.record_user_open_day(p_surface TEXT)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, analytics, pg_temp
AS $$
DECLARE
  v_user TEXT := current_setting('app.user_id', true);
  v_recorded_at TIMESTAMPTZ := clock_timestamp();
BEGIN
  IF v_user IS NULL OR v_user = '' THEN
    RAISE EXCEPTION 'analytics.record_user_open_day: app.user_id must be set by the caller''s user context';
  END IF;

  INSERT INTO analytics.user_open_days (user_id, activity_date, surface, recorded_at)
  VALUES (v_user, (v_recorded_at AT TIME ZONE 'UTC')::date, p_surface, v_recorded_at)
  ON CONFLICT DO NOTHING;
END;
$$;

CREATE TABLE analytics.user_activity_events (
  user_id     TEXT NOT NULL REFERENCES public.users(user_id) ON DELETE CASCADE,
  event_name  TEXT NOT NULL CHECK (event_name IN ('chat_message_sent', 'ledger_transaction_saved')),
  occurred_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_user_activity_events_user_name_time
  ON analytics.user_activity_events (user_id, event_name, occurred_at);

CREATE TABLE analytics.user_activity_coverage (
  recording_started_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX idx_user_activity_coverage_singleton
  ON analytics.user_activity_coverage ((true));

REVOKE ALL ON TABLE analytics.user_activity_events, analytics.user_activity_coverage FROM PUBLIC;
GRANT SELECT ON TABLE analytics.user_activity_events, analytics.user_activity_coverage TO admin_analytics;

CREATE FUNCTION analytics.record_user_activity_event()
RETURNS TRIGGER
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, analytics, pg_temp
AS $$
DECLARE
  v_user TEXT := NULLIF(current_setting('app.user_id', true), '');
BEGIN
  IF v_user IS NOT NULL THEN
    INSERT INTO analytics.user_activity_events (user_id, event_name, occurred_at)
    VALUES (v_user, TG_ARGV[0], statement_timestamp());
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION analytics.record_user_activity_event() FROM PUBLIC;

CREATE TRIGGER chat_items_record_user_message
AFTER INSERT ON public.chat_items
FOR EACH ROW WHEN (NEW.item_kind = 'message' AND NEW.payload->>'role' = 'user')
EXECUTE FUNCTION analytics.record_user_activity_event('chat_message_sent');

CREATE TRIGGER ledger_entries_record_transaction_insert
AFTER INSERT ON public.ledger_entries
FOR EACH ROW WHEN (NEW.amount <> 0)
EXECUTE FUNCTION analytics.record_user_activity_event('ledger_transaction_saved');

CREATE TRIGGER ledger_entries_record_transaction_update
AFTER UPDATE ON public.ledger_entries
FOR EACH ROW WHEN (OLD.amount = 0 AND NEW.amount <> 0)
EXECUTE FUNCTION analytics.record_user_activity_event('ledger_transaction_saved');

INSERT INTO analytics.user_activity_coverage (recording_started_at) VALUES (clock_timestamp());
