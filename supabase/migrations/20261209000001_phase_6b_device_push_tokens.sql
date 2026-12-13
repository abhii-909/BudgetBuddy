-- BudgetBuddy — Phase 6B: Secure Device Push Token Management
-- Prepared SQL migration for manual deployment to Supabase.
-- Not executed automatically.

CREATE TABLE IF NOT EXISTS public.device_push_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  expo_push_token TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT device_push_tokens_token_unique UNIQUE (expo_push_token),
  CONSTRAINT device_push_tokens_token_format_check
    CHECK (
      char_length(expo_push_token) BETWEEN 16 AND 512
      AND expo_push_token ~ '^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9._:+/=-]+\]$'
    )
);

-- If public.device_push_tokens already existed before this hardening, safely add
-- device_push_tokens_token_format_check once while failing loudly with details if invalid rows exist.
DO $$
DECLARE
  v_constraint_exists BOOLEAN := FALSE;
  v_invalid_count BIGINT := 0;
  v_sample_invalid_ids TEXT := NULL;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class rel
      ON rel.oid = c.conrelid
    JOIN pg_catalog.pg_namespace ns
      ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public'
      AND rel.relname = 'device_push_tokens'
      AND c.conname = 'device_push_tokens_token_format_check'
      AND c.contype = 'c'
  ) INTO v_constraint_exists;

  IF NOT v_constraint_exists THEN
    SELECT pg_catalog.count(*)
    INTO v_invalid_count
    FROM public.device_push_tokens
    WHERE NOT (
      char_length(expo_push_token) BETWEEN 16 AND 512
      AND expo_push_token ~ '^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9._:+/=-]+\]$'
    );

    IF v_invalid_count > 0 THEN
      SELECT pg_catalog.string_agg(sub.id_text, ', ')
      INTO v_sample_invalid_ids
      FROM (
        SELECT id::TEXT AS id_text
        FROM public.device_push_tokens
        WHERE NOT (
          char_length(expo_push_token) BETWEEN 16 AND 512
          AND expo_push_token ~ '^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9._:+/=-]+\]$'
        )
        ORDER BY created_at ASC, id ASC
        LIMIT 10
      ) sub;

      RAISE EXCEPTION
        'Cannot add device_push_tokens_token_format_check: % existing row(s) contain invalid expo_push_token values (up to 10 sample row id(s): %). Clean up invalid rows and rerun the migration.',
        v_invalid_count,
        COALESCE(v_sample_invalid_ids, 'unknown')
        USING ERRCODE = '23514';
    END IF;

    ALTER TABLE public.device_push_tokens
      ADD CONSTRAINT device_push_tokens_token_format_check
      CHECK (
        char_length(expo_push_token) BETWEEN 16 AND 512
        AND expo_push_token ~ '^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9._:+/=-]+\]$'
      );
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_device_push_tokens_user_id
  ON public.device_push_tokens (user_id);

CREATE INDEX IF NOT EXISTS idx_device_push_tokens_user_updated_at
  ON public.device_push_tokens (user_id, updated_at DESC);

ALTER TABLE public.device_push_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can read their own device push tokens" ON public.device_push_tokens;
CREATE POLICY "Users can read their own device push tokens"
  ON public.device_push_tokens
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS "Users can insert their own device push tokens" ON public.device_push_tokens;
CREATE POLICY "Users can insert their own device push tokens"
  ON public.device_push_tokens
  FOR INSERT
  TO authenticated
  WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS "Users can update their own device push tokens" ON public.device_push_tokens;
CREATE POLICY "Users can update their own device push tokens"
  ON public.device_push_tokens
  FOR UPDATE
  TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS "Users can delete their own device push tokens" ON public.device_push_tokens;
CREATE POLICY "Users can delete their own device push tokens"
  ON public.device_push_tokens
  FOR DELETE
  TO authenticated
  USING (user_id = auth.uid());

-- Securely registers or reassigns an installation's Expo push token to the authenticated caller.
-- Uses SECURITY DEFINER only so account switches on the same device can atomically reassign
-- `expo_push_token` from the previous account to `auth.uid()` without exposing cross-account reads.
CREATE OR REPLACE FUNCTION public.upsert_device_push_token(
  p_token TEXT,
  p_platform TEXT
)
RETURNS TABLE (
  id UUID,
  platform TEXT,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_token TEXT := pg_catalog.btrim(COALESCE(p_token, ''));
  v_platform TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_platform, '')));
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE = '42501';
  END IF;

  IF pg_catalog.char_length(v_token) < 16 OR pg_catalog.char_length(v_token) > 512 THEN
    RAISE EXCEPTION 'Invalid Expo push token length'
      USING ERRCODE = '22023';
  END IF;

  IF v_token !~ '^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9._:+/=-]+\]$' THEN
    RAISE EXCEPTION 'Invalid Expo push token format'
      USING ERRCODE = '22023';
  END IF;

  IF v_platform NOT IN ('android', 'ios') THEN
    RAISE EXCEPTION 'Unsupported push platform'
      USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  INSERT INTO public.device_push_tokens AS dpt (
    user_id,
    expo_push_token,
    platform,
    created_at,
    updated_at
  )
  VALUES (
    v_user_id,
    v_token,
    v_platform,
    pg_catalog.now(),
    pg_catalog.now()
  )
  ON CONFLICT (expo_push_token) DO UPDATE SET
    user_id = v_user_id,
    platform = EXCLUDED.platform,
    updated_at = pg_catalog.now()
  RETURNING dpt.id, dpt.platform, dpt.updated_at;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_device_push_token(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_device_push_token(TEXT, TEXT) TO authenticated;

-- Safely removes the current installation's Expo push token only if it belongs to `auth.uid()`.
CREATE OR REPLACE FUNCTION public.delete_device_push_token(
  p_token TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_token TEXT := pg_catalog.btrim(COALESCE(p_token, ''));
  v_deleted_id UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE = '42501';
  END IF;

  IF v_token = '' THEN
    RETURN FALSE;
  END IF;

  DELETE FROM public.device_push_tokens
  WHERE user_id = v_user_id
    AND expo_push_token = v_token
  RETURNING id INTO v_deleted_id;

  RETURN v_deleted_id IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_device_push_token(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_device_push_token(TEXT) TO authenticated;
