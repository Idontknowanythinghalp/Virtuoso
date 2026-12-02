-- ============================================================================
-- Virtuoso 2026 CMS — Stage 4.10: Six Concurrent Team Sessions
-- Additive migration extending Stage 3B.1 (0009) & Stage 4.5 (0014)
-- ============================================================================
-- Changes:
--   1. public.register_team_session() raises concurrent active device cap per
--      team from 4 to 6 without auto-evicting existing devices.
--   2. public.admin_list_team_session_overviews() reports max_sessions = 6.
--   3. public.admin_get_team_session_details(text) reports max_sessions = 6.
-- Security & Concurrency Invariants Preserved:
--   - Canonical lock order: contingents FOR SHARE -> team_accounts FOR UPDATE
--     -> pg_advisory_xact_lock('virtuoso_team_session:' || id) -> team_sessions.
--   - Stale/expired auth.sessions are pruned before counting active slots.
--   - assert_team_admin_actor() enforced on admin RPCs.
--   - Zero secret exposure (supabase_session_id, auth_user_id never returned).
-- ============================================================================

-- ============================================================================
-- 1. REGISTER TEAM SESSION (6 CONCURRENT ACTIVE SESSIONS PER TEAM ACCOUNT)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.register_team_session()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
  v_uid uuid;
  v_session_id uuid;
  v_now timestamptz;
  v_team_lookup record;
  v_team public.team_accounts%ROWTYPE;
  v_contingent record;
  v_existing public.team_sessions%ROWTYPE;
  v_inserted public.team_sessions%ROWTYPE;
  v_stale_pruned_count integer := 0;
  v_active_count integer := 0;
BEGIN
  v_uid := auth.uid();
  v_session_id := public.current_jwt_session_id();

  IF v_uid IS NULL OR v_session_id IS NULL THEN
    RAISE EXCEPTION 'Authenticated team session with valid JWT session_id is required';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = v_uid
  ) THEN
    RAISE EXCEPTION 'Organiser accounts cannot register team sessions';
  END IF;

  -- Resolve immutable team account & contingent identifiers, then acquire locks in the
  -- canonical global order across all Stage 3B.1 / 4.5 / 4.10 paths:
  --   1. public.contingents (FOR SHARE)
  --   2. public.team_accounts (FOR UPDATE)
  --   3. virtuoso_team_session:<team_account_id> advisory lock
  --   4. public.team_sessions rows
  SELECT ta.id, ta.contingent_id
  INTO v_team_lookup
  FROM public.team_accounts ta
  WHERE ta.auth_user_id = v_uid;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Team account does not exist for authenticated user';
  END IF;

  SELECT c.id, c.is_active
  INTO v_contingent
  FROM public.contingents c
  WHERE c.id = v_team_lookup.contingent_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Contingent associated with this team account does not exist';
  END IF;

  SELECT *
  INTO v_team
  FROM public.team_accounts ta
  WHERE ta.id = v_team_lookup.id
    AND ta.auth_user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Team account does not exist for authenticated user';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('virtuoso_team_session:' || v_team.id::text)
  );

  -- Capture timestamp AFTER acquiring locks so concurrent comparisons use post-lock time
  v_now := pg_catalog.clock_timestamp();

  IF v_contingent.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Contingent associated with this team account is inactive';
  END IF;

  IF v_team.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'This team account is inactive';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM auth.sessions a
    WHERE a.id = v_session_id
      AND a.user_id = v_uid
      AND (a.not_after IS NULL OR a.not_after > v_now)
  ) THEN
    RAISE EXCEPTION 'Supabase auth session is missing or expired';
  END IF;

  -- Clean up stale open sessions whose underlying Supabase auth session has disappeared or expired
  UPDATE public.team_sessions ts
  SET
    revoked_at = v_now,
    revoked_reason = 'auth_session_expired'
  WHERE ts.team_account_id = v_team.id
    AND ts.revoked_at IS NULL
    AND ts.supabase_session_id <> v_session_id
    AND NOT EXISTS (
      SELECT 1
      FROM auth.sessions a
      WHERE a.id = ts.supabase_session_id
        AND a.user_id = v_uid
        AND (a.not_after IS NULL OR a.not_after > v_now)
    );

  GET DIAGNOSTICS v_stale_pruned_count = ROW_COUNT;

  IF v_stale_pruned_count > 0 THEN
    INSERT INTO public.audit_logs (
      actor_user_id,
      actor_email,
      action,
      entity_type,
      entity_id,
      after_data,
      metadata
    )
    VALUES (
      NULL,
      NULL,
      'team_session.stale_pruned',
      'team_account',
      v_team.id::text,
      pg_catalog.jsonb_build_object(
        'stale_pruned_count', v_stale_pruned_count,
        'revoked_reason', 'auth_session_expired'
      ),
      pg_catalog.jsonb_build_object(
        'team_account_id', v_team.id,
        'contingent_id', v_team.contingent_id,
        'triggered_by_session_id', v_session_id,
        'timestamp', v_now
      )
    );
  END IF;

  -- Check whether this Supabase session_id already has a tracked team_sessions row
  SELECT *
  INTO v_existing
  FROM public.team_sessions ts
  WHERE ts.supabase_session_id = v_session_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.team_account_id <> v_team.id THEN
      RAISE EXCEPTION 'Session identifier belongs to another team account';
    END IF;

    IF v_existing.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'This session has been revoked. Sign in again to start a new session.';
    END IF;

    UPDATE public.team_sessions
    SET last_seen_at = GREATEST(last_seen_at, v_now)
    WHERE id = v_existing.id;

    SELECT pg_catalog.count(*)::integer
    INTO v_active_count
    FROM public.team_sessions ts
    WHERE ts.team_account_id = v_team.id
      AND ts.revoked_at IS NULL;

    RETURN pg_catalog.jsonb_build_object(
      'operation', 'refreshed',
      'contingent_id', v_team.contingent_id,
      'active_session_count', v_active_count,
      'max_sessions', 6,
      'stale_pruned_count', v_stale_pruned_count
    );
  END IF;

  -- Enforce maximum 6 concurrent active sessions without evicting existing devices
  SELECT pg_catalog.count(*)::integer
  INTO v_active_count
  FROM public.team_sessions ts
  WHERE ts.team_account_id = v_team.id
    AND ts.revoked_at IS NULL;

  IF v_active_count >= 6 THEN
    RAISE EXCEPTION 'Maximum of 6 concurrent team sessions reached. Log out from an existing device before signing in.';
  END IF;

  INSERT INTO public.team_sessions (
    team_account_id,
    contingent_id,
    supabase_session_id,
    created_at,
    last_seen_at
  )
  VALUES (
    v_team.id,
    v_team.contingent_id,
    v_session_id,
    v_now,
    v_now
  )
  RETURNING *
  INTO v_inserted;

  INSERT INTO public.audit_logs (
    actor_user_id,
    actor_email,
    action,
    entity_type,
    entity_id,
    after_data,
    metadata
  )
  VALUES (
    NULL,
    NULL,
    'team_session.registered',
    'team_session',
    v_inserted.id::text,
    pg_catalog.jsonb_build_object(
      'team_account_id', v_team.id,
      'contingent_id', v_team.contingent_id,
      'supabase_session_id', v_session_id,
      'created_at', v_inserted.created_at
    ),
    pg_catalog.jsonb_build_object(
      'team_account_id', v_team.id,
      'contingent_id', v_team.contingent_id,
      'active_session_count', v_active_count + 1,
      'max_sessions', 6,
      'stale_pruned_count', v_stale_pruned_count,
      'timestamp', v_now
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'operation', 'registered',
    'contingent_id', v_team.contingent_id,
    'active_session_count', v_active_count + 1,
    'max_sessions', 6,
    'stale_pruned_count', v_stale_pruned_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.register_team_session() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_team_session() TO authenticated;

-- ============================================================================
-- 2. SUPER ADMIN TEAM SESSION OVERVIEW (REPORTS MAX_SESSIONS = 6)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_list_team_session_overviews()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
  v_actor record;
  v_now timestamptz;
  v_teams jsonb;
BEGIN
  SELECT *
  INTO v_actor
  FROM public.assert_team_admin_actor();

  v_now := pg_catalog.clock_timestamp();

  WITH team_stats AS (
    SELECT
      c.id AS contingent_id,
      c.contingent_code,
      c.name AS contingent_name,
      c.institution_name,
      c.is_active AS contingent_is_active,
      ta.id AS team_account_id,
      (ta.id IS NOT NULL) AS has_team_account,
      COALESCE(ta.is_active, false) AS team_account_is_active,
      COALESCE(
        pg_catalog.count(ts.id) FILTER (
          WHERE ta.id IS NOT NULL
            AND ts.revoked_at IS NULL
            AND ta.is_active IS TRUE
            AND c.is_active IS TRUE
            AND a.id IS NOT NULL
            AND (a.not_after IS NULL OR a.not_after > v_now)
        ),
        0
      )::integer AS active_session_count,
      COALESCE(
        pg_catalog.count(ts.id) FILTER (
          WHERE ta.id IS NOT NULL
            AND ts.revoked_at IS NULL
            AND (a.id IS NULL OR (a.not_after IS NOT NULL AND a.not_after <= v_now))
        ),
        0
      )::integer AS expired_unpruned_count,
      COALESCE(pg_catalog.count(ts.id), 0)::integer AS total_session_count,
      pg_catalog.max(ts.last_seen_at) FILTER (
        WHERE ta.id IS NOT NULL
          AND ts.revoked_at IS NULL
          AND ta.is_active IS TRUE
          AND c.is_active IS TRUE
          AND a.id IS NOT NULL
          AND (a.not_after IS NULL OR a.not_after > v_now)
      ) AS most_recent_active_at,
      pg_catalog.max(ts.last_seen_at) AS most_recent_activity_at
    FROM public.contingents c
    LEFT JOIN public.team_accounts ta
      ON ta.contingent_id = c.id
    LEFT JOIN public.team_sessions ts
      ON ts.team_account_id = ta.id
    LEFT JOIN auth.sessions a
      ON a.id = ts.supabase_session_id
     AND a.user_id = ta.auth_user_id
    GROUP BY
      c.id,
      c.contingent_code,
      c.name,
      c.institution_name,
      c.is_active,
      ta.id,
      ta.is_active
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'contingent_id', t.contingent_id,
        'contingent_code', t.contingent_code,
        'contingent_name', t.contingent_name,
        'institution_name', t.institution_name,
        'contingent_is_active', t.contingent_is_active,
        'has_team_account', t.has_team_account,
        'team_account_is_active', t.team_account_is_active,
        'active_session_count', t.active_session_count,
        'max_sessions', 6,
        'is_logged_in', (t.active_session_count > 0),
        'expired_unpruned_count', t.expired_unpruned_count,
        'total_session_count', t.total_session_count,
        'most_recent_active_at', t.most_recent_active_at,
        'most_recent_activity_at', t.most_recent_activity_at
      )
      ORDER BY
        t.active_session_count DESC,
        t.most_recent_activity_at DESC NULLS LAST,
        t.contingent_code ASC
    ),
    '[]'::jsonb
  )
  INTO v_teams
  FROM team_stats t;

  RETURN pg_catalog.jsonb_build_object(
    'generated_at', v_now,
    'max_sessions', 6,
    'teams', v_teams
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_team_session_overviews() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_list_team_session_overviews() TO authenticated;

-- ============================================================================
-- 3. SUPER ADMIN TEAM SESSION DETAILS (REPORTS MAX_SESSIONS = 6)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.admin_get_team_session_details(
  p_contingent_code text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
  v_actor record;
  v_code text;
  v_contingent public.contingents%ROWTYPE;
  v_team public.team_accounts%ROWTYPE;
  v_now timestamptz;
  v_sessions jsonb;
  v_active_count integer := 0;
BEGIN
  SELECT *
  INTO v_actor
  FROM public.assert_team_admin_actor();

  v_code := NULLIF(
    pg_catalog.upper(pg_catalog.btrim(COALESCE(p_contingent_code, ''), E' \t\r\n')),
    ''
  );
  IF v_code IS NULL OR pg_catalog.char_length(v_code) < 2 OR pg_catalog.char_length(v_code) > 40 THEN
    RAISE EXCEPTION 'Contingent code must be between 2 and 40 characters';
  END IF;

  SELECT c.*
  INTO v_contingent
  FROM public.contingents c
  WHERE pg_catalog.lower(pg_catalog.btrim(c.contingent_code, E' \t\r\n')) = pg_catalog.lower(v_code);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Contingent "%" was not found', v_code;
  END IF;

  SELECT ta.*
  INTO v_team
  FROM public.team_accounts ta
  WHERE ta.contingent_id = v_contingent.id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No team account exists for contingent "%"', v_contingent.contingent_code;
  END IF;

  v_now := pg_catalog.clock_timestamp();

  WITH classified AS (
    SELECT
      ts.id AS session_id,
      ts.created_at,
      ts.last_seen_at,
      a.not_after AS expires_at,
      ts.revoked_at,
      ts.revoked_reason,
      (
        ts.revoked_at IS NULL
        AND v_team.is_active IS TRUE
        AND v_contingent.is_active IS TRUE
        AND a.id IS NOT NULL
        AND (a.not_after IS NULL OR a.not_after > v_now)
      ) AS is_active,
      CASE
        WHEN ts.revoked_at IS NOT NULL AND ts.revoked_reason = 'auth_session_expired' THEN 'expired'
        WHEN ts.revoked_at IS NOT NULL THEN 'revoked'
        WHEN a.id IS NULL OR (a.not_after IS NOT NULL AND a.not_after <= v_now) THEN 'expired'
        WHEN v_team.is_active IS NOT TRUE OR v_contingent.is_active IS NOT TRUE THEN 'revoked'
        ELSE 'active'
      END AS status
    FROM public.team_sessions ts
    LEFT JOIN auth.sessions a
      ON a.id = ts.supabase_session_id
     AND a.user_id = v_team.auth_user_id
    WHERE ts.team_account_id = v_team.id
  )
  SELECT
    COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'session_id', s.session_id,
          'created_at', s.created_at,
          'last_seen_at', s.last_seen_at,
          'expires_at', s.expires_at,
          'revoked_at', s.revoked_at,
          'revoked_reason', s.revoked_reason,
          'is_active', s.is_active,
          'status', s.status
        )
        ORDER BY
          (CASE s.status WHEN 'active' THEN 0 WHEN 'expired' THEN 1 ELSE 2 END) ASC,
          s.last_seen_at DESC,
          s.created_at DESC,
          s.session_id ASC
      ),
      '[]'::jsonb
    ),
    COALESCE(pg_catalog.count(*) FILTER (WHERE s.is_active IS TRUE), 0)::integer
  INTO v_sessions, v_active_count
  FROM classified s;

  RETURN pg_catalog.jsonb_build_object(
    'contingent_id', v_contingent.id,
    'contingent_code', v_contingent.contingent_code,
    'contingent_name', v_contingent.name,
    'institution_name', v_contingent.institution_name,
    'contingent_is_active', v_contingent.is_active,
    'team_account_is_active', v_team.is_active,
    'active_session_count', v_active_count,
    'max_sessions', 6,
    'sessions', v_sessions
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_team_session_details(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_team_session_details(text) TO authenticated;
