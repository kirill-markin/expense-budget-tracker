SET LOCAL lock_timeout = '30s';

ALTER TABLE community.monthly_category_shares
  ALTER COLUMN created_by_user_id DROP NOT NULL,
  DROP CONSTRAINT monthly_category_shares_created_by_user_id_fkey,
  ADD CONSTRAINT monthly_category_shares_created_by_user_id_fkey
    FOREIGN KEY (created_by_user_id) REFERENCES public.users(user_id) ON DELETE SET NULL;

CREATE TABLE auth.account_deletions (
  subject_hash BYTEA PRIMARY KEY,
  cognito_subject TEXT,
  session_ids TEXT[] NOT NULL,
  files_not_before TIMESTAMPTZ NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_id UUID UNIQUE,
  completed_at TIMESTAMPTZ
);

REVOKE ALL ON TABLE auth.account_deletions FROM PUBLIC, app, auth_service;

CREATE INDEX account_deletions_due_idx
  ON auth.account_deletions (next_attempt_at) WHERE completed_at IS NULL;

CREATE FUNCTION public.is_account_deleted(p_user_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM auth.account_deletions
    WHERE subject_hash = sha256(convert_to(p_user_id, 'UTF8'))
  );
$$;

-- Match the identity provisioning lock. A write that raced a deletion must
-- either commit before the purge or observe the committed deletion marker.
CREATE FUNCTION auth.lock_and_check_account_deleted(p_user_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(p_user_id, '') IS NULL THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock_shared((('x' || substr(md5(p_user_id), 1, 16))::bit(64))::bigint);
  RETURN public.is_account_deleted(p_user_id);
END;
$$;

CREATE FUNCTION auth.guard_account_write(p_user_id TEXT)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF auth.lock_and_check_account_deleted(p_user_id) THEN
    RAISE EXCEPTION 'The account has been deleted' USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE FUNCTION auth.guard_owned_row_write()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM auth.guard_account_write(NEW.user_id);
  RETURN NEW;
END;
$$;

CREATE FUNCTION auth.guard_workspace_write()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM auth.guard_account_write(current_setting('app.user_id', true));
  RETURN NULL;
END;
$$;

-- Export batches can contain spans from multiple subjects. Skip a late span
-- for a deleted subject without aborting the rest of the batch.
CREATE FUNCTION auth.guard_telemetry_span_insert()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF auth.lock_and_check_account_deleted(NEW.user_id) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER account_deletion_guard BEFORE INSERT ON public.users
  FOR EACH ROW EXECUTE FUNCTION auth.guard_owned_row_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT ON public.workspace_members
  FOR EACH ROW EXECUTE FUNCTION auth.guard_owned_row_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT ON auth.agent_api_keys
  FOR EACH ROW EXECUTE FUNCTION auth.guard_owned_row_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT ON auth.oauth_connections
  FOR EACH ROW EXECUTE FUNCTION auth.guard_owned_row_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT ON public.chat_turn_rate_events
  FOR EACH ROW EXECUTE FUNCTION auth.guard_owned_row_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT ON public.llm_telemetry_spans
  FOR EACH ROW EXECUTE FUNCTION auth.guard_telemetry_span_insert();

-- These rows have no FK to a workspace or account on which a purge can wait.
CREATE TRIGGER account_deletion_guard BEFORE INSERT OR UPDATE OR DELETE ON public.ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION auth.guard_workspace_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT OR UPDATE OR DELETE ON public.budget_lines
  FOR EACH STATEMENT EXECUTE FUNCTION auth.guard_workspace_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT OR UPDATE OR DELETE ON public.budget_adjustments
  FOR EACH STATEMENT EXECUTE FUNCTION auth.guard_workspace_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT OR UPDATE OR DELETE ON public.account_metadata
  FOR EACH STATEMENT EXECUTE FUNCTION auth.guard_workspace_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT OR UPDATE OR DELETE ON public.workspace_settings
  FOR EACH STATEMENT EXECUTE FUNCTION auth.guard_workspace_write();

-- Shared rows can outlive their creator. Fence mutations by the acting member.
CREATE TRIGGER account_deletion_guard BEFORE INSERT OR UPDATE OR DELETE ON community.monthly_category_shares
  FOR EACH STATEMENT EXECUTE FUNCTION auth.guard_workspace_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT OR UPDATE OR DELETE ON community.monthly_category_share_items
  FOR EACH STATEMENT EXECUTE FUNCTION auth.guard_workspace_write();
CREATE TRIGGER account_deletion_guard BEFORE INSERT OR UPDATE OR DELETE ON community.monthly_category_share_keys
  FOR EACH STATEMENT EXECUTE FUNCTION auth.guard_workspace_write();

CREATE OR REPLACE FUNCTION auth.sync_authenticated_user(p_user_id TEXT, p_email TEXT)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
BEGIN
  IF p_user_id IS NULL OR p_user_id = '' THEN
    RAISE EXCEPTION 'auth.sync_authenticated_user: p_user_id must be non-empty';
  END IF;

  IF p_email IS NULL OR p_email = '' THEN
    RAISE EXCEPTION 'auth.sync_authenticated_user: p_email must be non-empty';
  END IF;

  -- Terminal sign-in resolves a workspace under this exclusive lock. Acquire
  -- it before the upsert takes the shared guard lock and locks the user row.
  PERFORM pg_advisory_xact_lock((('x' || substr(md5(p_user_id), 1, 16))::bit(64))::bigint);
  PERFORM auth.mirror_authenticated_user(p_user_id, p_email, 'CONFIRMED');
END;
$$;

-- These owner policies let the purge reach personal rows across workspaces,
-- including private rows left after a membership was removed.
DO $$
DECLARE
  v_relation REGCLASS;
  v_column NAME;
BEGIN
  FOR v_relation, v_column IN
    SELECT * FROM (VALUES
      ('public.chat_sessions'::regclass, 'user_id'::name),
      ('public.llm_telemetry_spans'::regclass, 'user_id'::name),
      ('auth.agent_api_keys'::regclass, 'user_id'::name)
    ) AS owned_rows(relation, subject_column)
  LOOP
    EXECUTE format(
      'CREATE POLICY account_deletion_owner_access ON %s FOR ALL TO %I
       USING (current_user = %L::name AND %I = current_setting(''app.user_id'', true))',
      v_relation, current_user, current_user, v_column
    );
  END LOOP;

  -- Standalone transcription spans can survive a former member's departure.
  EXECUTE format(
    'CREATE POLICY account_deletion_workspace_span_visibility
       ON public.llm_telemetry_spans FOR SELECT TO %I
       USING (
         current_user = %L::name
         AND workspace_id = current_setting(''app.workspace_id'', true)
         AND public.current_app_user_has_selected_workspace_access()
       )', current_user, current_user
  );
END;
$$;

CREATE FUNCTION auth.request_current_account_deletion()
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user_id TEXT := current_setting('app.user_id', true);
  v_email TEXT;
  v_workspaces TEXT[];
  v_workspace_id TEXT;
  v_session_ids TEXT[];
BEGIN
  IF NULLIF(v_user_id, '') IS NULL OR v_user_id = 'local' THEN
    RAISE EXCEPTION 'Account deletion requires a hosted identity';
  END IF;
  PERFORM pg_advisory_xact_lock((('x' || substr(md5(v_user_id), 1, 16))::bit(64))::bigint);
  IF public.is_account_deleted(v_user_id) THEN
    RETURN 'accepted';
  END IF;

  SELECT lower(btrim(email)) INTO v_email FROM public.users
    WHERE user_id = v_user_id AND email_verified FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'identity_unavailable';
  END IF;

  -- Workspace FK checks block new memberships while the workspace is locked.
  -- Lock in one order so two departing members cannot race the member count.
  SELECT ARRAY(
    SELECT w.workspace_id
    FROM public.workspaces AS w
    JOIN public.workspace_members AS m ON m.workspace_id = w.workspace_id
    WHERE m.user_id = v_user_id
    ORDER BY w.workspace_id FOR UPDATE OF w
  ) INTO v_workspaces;

  SELECT ARRAY(
    SELECT session_id FROM public.chat_sessions WHERE user_id = v_user_id ORDER BY session_id
  ) INTO v_session_ids;

  FOREACH v_workspace_id IN ARRAY v_workspaces LOOP
    EXECUTE format('SET LOCAL app.workspace_id = %L', v_workspace_id);
    IF (SELECT count(*) FROM public.workspace_members WHERE workspace_id = v_workspace_id) = 1 THEN
      -- Former members' data can outlive removed memberships and would
      -- disappear through workspace cascades.
      IF EXISTS (
        SELECT 1 FROM public.chat_sessions
        WHERE workspace_id = v_workspace_id AND user_id <> v_user_id
      ) OR EXISTS (
        SELECT 1 FROM community.monthly_category_shares
        WHERE workspace_id = v_workspace_id AND created_by_user_id <> v_user_id
      ) OR EXISTS (
        SELECT 1 FROM public.llm_telemetry_spans
        WHERE workspace_id = v_workspace_id AND user_id <> v_user_id
      ) THEN
        RAISE EXCEPTION 'A sole-member workspace contains data owned by another account'
          USING ERRCODE = 'P0093';
      END IF;
      PERFORM public.delete_workspace_for_current_user(v_workspace_id);
    END IF;
  END LOOP;

  SET LOCAL app.workspace_id = '';
  DELETE FROM public.chat_sessions WHERE user_id = v_user_id;
  DELETE FROM public.llm_telemetry_spans WHERE user_id = v_user_id;
  DELETE FROM public.chat_turn_rate_events WHERE user_id = v_user_id;
  DELETE FROM auth.agent_api_keys WHERE user_id = v_user_id;
  DELETE FROM auth.oauth_connections WHERE user_id = v_user_id;
  DELETE FROM auth.otp_challenges WHERE normalized_email = v_email;
  DELETE FROM auth.otp_send_events WHERE normalized_email = v_email;
  DELETE FROM public.workspace_members WHERE user_id = v_user_id;
  DELETE FROM public.user_settings WHERE user_id = v_user_id;
  DELETE FROM public.users WHERE user_id = v_user_id;

  -- Existing upload URLs are valid for up to 15 minutes. Allow in-flight
  -- work to drain before sweeping the session prefixes.
  INSERT INTO auth.account_deletions (subject_hash, cognito_subject, session_ids, files_not_before)
    VALUES (sha256(convert_to(v_user_id, 'UTF8')), v_user_id, v_session_ids, clock_timestamp() + interval '30 minutes');
  RETURN 'accepted';
END;
$$;

CREATE FUNCTION auth.claim_account_deletion()
RETURNS TABLE(lease_id UUID, cognito_subject TEXT, session_id TEXT)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE auth.account_deletions AS job
  SET lease_id = gen_random_uuid(), next_attempt_at = now() + interval '5 minutes'
  WHERE subject_hash = (
    SELECT due.subject_hash FROM auth.account_deletions AS due
    WHERE due.completed_at IS NULL AND due.next_attempt_at <= now()
    ORDER BY due.next_attempt_at, due.subject_hash LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  RETURNING job.lease_id, job.cognito_subject,
    CASE WHEN job.cognito_subject IS NULL THEN job.session_ids[1] END;
$$;

CREATE FUNCTION auth.complete_account_deletion_task(p_lease_id UUID)
RETURNS VOID
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE auth.account_deletions AS job
  SET cognito_subject = NULL,
      session_ids = CASE WHEN job.cognito_subject IS NULL THEN job.session_ids[2:] ELSE job.session_ids END,
      completed_at = CASE WHEN cardinality(job.session_ids) <=
        CASE WHEN job.cognito_subject IS NULL THEN 1 ELSE 0 END THEN now() END,
      next_attempt_at = CASE WHEN job.cognito_subject IS NULL THEN now() ELSE greatest(now(), job.files_not_before) END,
      lease_id = NULL
  WHERE job.lease_id = p_lease_id;
$$;

CREATE FUNCTION auth.expire_account_deletion_markers()
RETURNS VOID
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  DELETE FROM auth.account_deletions WHERE completed_at < now() - interval '36 days';
$$;

REVOKE ALL ON FUNCTION public.is_account_deleted(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.lock_and_check_account_deleted(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.guard_account_write(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.guard_owned_row_write() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.guard_workspace_write() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.guard_telemetry_span_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.request_current_account_deletion() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.claim_account_deletion() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.complete_account_deletion_task(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.expire_account_deletion_markers() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.is_account_deleted(TEXT) TO app, admin_analytics, auth_service;
GRANT EXECUTE ON FUNCTION auth.request_current_account_deletion() TO app;
GRANT EXECUTE ON FUNCTION auth.claim_account_deletion() TO app;
GRANT EXECUTE ON FUNCTION auth.complete_account_deletion_task(UUID) TO app;
GRANT EXECUTE ON FUNCTION auth.expire_account_deletion_markers() TO app;
