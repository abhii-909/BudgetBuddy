-- BudgetBuddy — Phase 6C.2A: Atomic Dispatch Finalization, Receipt Requeue & Lease Hardening
-- Prepared SQL migration for manual deployment to Supabase after 20261209000002_phase_6c_push_dispatch_ledger.sql.
-- Not executed automatically.

-- 1. Harden claim_expense_push_dispatch to clear stale next_retry_at when reclaiming a dispatch lease.
CREATE OR REPLACE FUNCTION public.claim_expense_push_dispatch(
  p_expense_id UUID,
  p_group_id UUID,
  p_paid_by UUID,
  p_lease_seconds INTEGER DEFAULT 60
)
RETURNS TABLE (
  claimed BOOLEAN,
  claim_reason TEXT,
  status TEXT,
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  next_retry_at TIMESTAMPTZ,
  attempt_count INTEGER
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_lease_seconds INTEGER := GREATEST(10, LEAST(COALESCE(p_lease_seconds, 60), 300));
  v_new_lease_token UUID := pg_catalog.gen_random_uuid();
  v_new_lease_expires TIMESTAMPTZ := v_now + pg_catalog.make_interval(secs => v_lease_seconds);
  v_inserted BOOLEAN := FALSE;
  v_row public.expense_push_dispatches%ROWTYPE;
BEGIN
  IF p_expense_id IS NULL OR p_group_id IS NULL OR p_paid_by IS NULL THEN
    RAISE EXCEPTION 'expense_id, group_id, and paid_by are required'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.expense_push_dispatches AS d (
    expense_id,
    group_id,
    paid_by,
    status,
    attempt_count,
    lease_token,
    lease_expires_at,
    next_retry_at,
    last_attempt_at,
    created_at,
    updated_at
  )
  VALUES (
    p_expense_id,
    p_group_id,
    p_paid_by,
    'processing',
    1,
    v_new_lease_token,
    v_new_lease_expires,
    NULL,
    v_now,
    v_now,
    v_now
  )
  ON CONFLICT (expense_id) DO NOTHING
  RETURNING TRUE INTO v_inserted;

  IF COALESCE(v_inserted, FALSE) THEN
    RETURN QUERY
    SELECT
      TRUE,
      'fresh_claim'::TEXT,
      'processing'::TEXT,
      v_new_lease_token,
      v_new_lease_expires,
      NULL::TIMESTAMPTZ,
      1;
    RETURN;
  END IF;

  SELECT *
  INTO v_row
  FROM public.expense_push_dispatches d
  WHERE d.expense_id = p_expense_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dispatch ledger row disappeared during claim'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_row.status IN ('sent', 'skipped_no_recipients', 'failed_permanent') THEN
    RETURN QUERY
    SELECT
      FALSE,
      'already_completed'::TEXT,
      v_row.status,
      NULL::UUID,
      NULL::TIMESTAMPTZ,
      NULL::TIMESTAMPTZ,
      v_row.attempt_count;
    RETURN;
  END IF;

  IF v_row.status = 'processing'
    AND v_row.lease_expires_at IS NOT NULL
    AND v_row.lease_expires_at > v_now THEN
    RETURN QUERY
    SELECT
      FALSE,
      'lease_active'::TEXT,
      v_row.status,
      NULL::UUID,
      v_row.lease_expires_at,
      NULL::TIMESTAMPTZ,
      v_row.attempt_count;
    RETURN;
  END IF;

  IF v_row.status IN ('partial_retryable', 'failed_retryable')
    AND v_row.next_retry_at IS NOT NULL
    AND v_row.next_retry_at > v_now THEN
    RETURN QUERY
    SELECT
      FALSE,
      'backoff_active'::TEXT,
      v_row.status,
      NULL::UUID,
      NULL::TIMESTAMPTZ,
      v_row.next_retry_at,
      v_row.attempt_count;
    RETURN;
  END IF;

  UPDATE public.expense_push_dispatches AS d
  SET
    status = 'processing',
    attempt_count = v_row.attempt_count + 1,
    lease_token = v_new_lease_token,
    lease_expires_at = v_new_lease_expires,
    next_retry_at = NULL,
    last_attempt_at = v_now,
    updated_at = v_now
  WHERE d.expense_id = p_expense_id;

  RETURN QUERY
  SELECT
    TRUE,
    CASE
      WHEN v_row.status = 'processing' THEN 'expired_lease_reclaimed'::TEXT
      ELSE 'retry_claimed'::TEXT
    END,
    'processing'::TEXT,
    v_new_lease_token,
    v_new_lease_expires,
    NULL::TIMESTAMPTZ,
    v_row.attempt_count + 1;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_expense_push_dispatch(UUID, UUID, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_expense_push_dispatch(UUID, UUID, UUID, INTEGER) TO service_role;

-- 2. Atomically finalizes an expense dispatch under a parent-first FOR UPDATE row lock.
-- Re-queries public.expense_push_deliveries inside the same transaction so concurrent
-- receipt requeues cannot be overwritten by a stale 'sent' status.
CREATE OR REPLACE FUNCTION public.finalize_expense_push_dispatch(
  p_expense_id UUID,
  p_lease_token UUID,
  p_last_error TEXT DEFAULT NULL,
  p_force_retryable BOOLEAN DEFAULT FALSE,
  p_force_retry_at TIMESTAMPTZ DEFAULT NULL,
  p_max_delivery_attempts INTEGER DEFAULT 5
)
RETURNS TABLE (
  finalized BOOLEAN,
  stale_lease BOOLEAN,
  status TEXT,
  ticketed_count INTEGER,
  retryable_count INTEGER,
  permanent_failed_count INTEGER,
  next_retry_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_max_attempts INTEGER := GREATEST(1, COALESCE(p_max_delivery_attempts, 5));
  v_dispatch public.expense_push_dispatches%ROWTYPE;
  v_total_count INTEGER := 0;
  v_ticketed_count INTEGER := 0;
  v_retryable_count INTEGER := 0;
  v_permanent_failed_count INTEGER := 0;
  v_earliest_retry_at TIMESTAMPTZ := NULL;
  v_final_status TEXT;
  v_final_next_retry TIMESTAMPTZ := NULL;
  v_final_sent_at TIMESTAMPTZ := NULL;
  v_final_error TEXT := NULL;
BEGIN
  IF p_expense_id IS NULL OR p_lease_token IS NULL THEN
    RAISE EXCEPTION 'expense_id and lease_token are required'
      USING ERRCODE = '22023';
  END IF;

  -- Parent-first row lock consistent with claim_expense_push_dispatch and requeue_push_delivery_from_receipt
  SELECT *
  INTO v_dispatch
  FROM public.expense_push_dispatches d
  WHERE d.expense_id = p_expense_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT FALSE, TRUE, 'missing'::TEXT, 0, 0, 0, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_dispatch.status <> 'processing' OR v_dispatch.lease_token IS DISTINCT FROM p_lease_token THEN
    RETURN QUERY
    SELECT FALSE, TRUE, v_dispatch.status, 0, 0, 0, v_dispatch.next_retry_at;
    RETURN;
  END IF;

  SELECT
    pg_catalog.count(*)::INTEGER,
    pg_catalog.count(*) FILTER (WHERE del.status IN ('ticket_ok', 'receipt_ok'))::INTEGER,
    pg_catalog.count(*) FILTER (
      WHERE del.status = 'pending'
        OR (del.status = 'failed_retryable' AND del.attempt_count < v_max_attempts)
    )::INTEGER,
    pg_catalog.count(*) FILTER (
      WHERE del.status IN ('failed_permanent', 'receipt_error')
        OR (del.status = 'failed_retryable' AND del.attempt_count >= v_max_attempts)
    )::INTEGER,
    pg_catalog.min(COALESCE(del.next_retry_at, v_now)) FILTER (
      WHERE del.status = 'pending'
        OR (del.status = 'failed_retryable' AND del.attempt_count < v_max_attempts)
    )
  INTO
    v_total_count,
    v_ticketed_count,
    v_retryable_count,
    v_permanent_failed_count,
    v_earliest_retry_at
  FROM public.expense_push_deliveries del
  WHERE del.expense_id = p_expense_id;

  IF COALESCE(p_force_retryable, FALSE) THEN
    v_final_status := CASE
      WHEN v_ticketed_count > 0 THEN 'partial_retryable'
      ELSE 'failed_retryable'
    END;
    v_final_next_retry := COALESCE(
      v_earliest_retry_at,
      p_force_retry_at,
      v_now + pg_catalog.make_interval(secs => 15)
    );
    v_final_sent_at := NULL;
    v_final_error := COALESCE(NULLIF(pg_catalog.btrim(p_last_error), ''), 'Dispatch failed and will retry.');
  ELSIF v_retryable_count > 0 THEN
    v_final_status := CASE
      WHEN v_ticketed_count > 0 THEN 'partial_retryable'
      ELSE 'failed_retryable'
    END;
    v_final_next_retry := COALESCE(v_earliest_retry_at, v_now);
    v_final_sent_at := NULL;
    v_final_error := COALESCE(
      NULLIF(pg_catalog.btrim(p_last_error), ''),
      pg_catalog.format('%s delivery(ies) pending retry.', v_retryable_count)
    );
  ELSIF v_ticketed_count > 0 THEN
    v_final_status := 'sent';
    v_final_next_retry := NULL;
    v_final_sent_at := COALESCE(v_dispatch.sent_at, v_now);
    IF v_permanent_failed_count > 0 THEN
      v_final_error := pg_catalog.format(
        '%s delivery(ies) accepted; %s delivery(ies) failed permanently or exhausted retries.',
        v_ticketed_count,
        v_permanent_failed_count
      );
    ELSE
      v_final_error := NULL;
    END IF;
  ELSIF v_permanent_failed_count > 0 THEN
    v_final_status := 'failed_permanent';
    v_final_next_retry := NULL;
    v_final_sent_at := NULL;
    v_final_error := COALESCE(
      NULLIF(pg_catalog.btrim(p_last_error), ''),
      'All candidate device deliveries failed permanently.'
    );
  ELSE
    v_final_status := 'skipped_no_recipients';
    v_final_next_retry := NULL;
    v_final_sent_at := v_now;
    v_final_error := NULL;
  END IF;

  UPDATE public.expense_push_dispatches AS d
  SET
    status = v_final_status,
    lease_token = NULL,
    lease_expires_at = NULL,
    next_retry_at = v_final_next_retry,
    sent_at = v_final_sent_at,
    last_error = v_final_error,
    updated_at = v_now
  WHERE d.expense_id = p_expense_id;

  RETURN QUERY
  SELECT
    TRUE,
    FALSE,
    v_final_status,
    v_ticketed_count,
    v_retryable_count,
    v_permanent_failed_count,
    v_final_next_retry;
END;
$$;

REVOKE ALL ON FUNCTION public.finalize_expense_push_dispatch(UUID, UUID, TEXT, BOOLEAN, TIMESTAMPTZ, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_expense_push_dispatch(UUID, UUID, TEXT, BOOLEAN, TIMESTAMPTZ, INTEGER) TO service_role;

-- 3. Atomically requeues a transient receipt error under a parent-first FOR UPDATE row lock.
-- Preserves any active processing lease so the active worker sees the requeued row on finalization,
-- and transitions completed/idle dispatches to partial_retryable using LEAST(next_retry_at).
CREATE OR REPLACE FUNCTION public.requeue_push_delivery_from_receipt(
  p_delivery_id UUID,
  p_expense_id UUID,
  p_checked_at TIMESTAMPTZ,
  p_next_retry_at TIMESTAMPTZ,
  p_error_code TEXT,
  p_error_message TEXT,
  p_max_delivery_attempts INTEGER DEFAULT 5
)
RETURNS TABLE (
  updated BOOLEAN,
  delivery_status TEXT,
  dispatch_status TEXT,
  dispatch_next_retry_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_now TIMESTAMPTZ := COALESCE(p_checked_at, pg_catalog.now());
  v_max_attempts INTEGER := GREATEST(1, COALESCE(p_max_delivery_attempts, 5));
  v_dispatch public.expense_push_dispatches%ROWTYPE;
  v_delivery public.expense_push_deliveries%ROWTYPE;
  v_active_lease BOOLEAN := FALSE;
  v_has_other_delivered BOOLEAN := FALSE;
  v_target_dispatch_status TEXT;
  v_target_next_retry TIMESTAMPTZ;
BEGIN
  IF p_delivery_id IS NULL OR p_expense_id IS NULL THEN
    RAISE EXCEPTION 'delivery_id and expense_id are required'
      USING ERRCODE = '22023';
  END IF;

  -- Parent-first lock order prevents deadlocks with claim_expense_push_dispatch & finalize_expense_push_dispatch
  SELECT *
  INTO v_dispatch
  FROM public.expense_push_dispatches d
  WHERE d.expense_id = p_expense_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent dispatch row % not found', p_expense_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT *
  INTO v_delivery
  FROM public.expense_push_deliveries del
  WHERE del.id = p_delivery_id
    AND del.expense_id = p_expense_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery row % not found for expense %', p_delivery_id, p_expense_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_delivery.attempt_count >= v_max_attempts THEN
    UPDATE public.expense_push_deliveries AS del
    SET
      status = 'receipt_error',
      receipt_checked_at = v_now,
      last_error_code = p_error_code,
      last_error = p_error_message,
      updated_at = v_now
    WHERE del.id = p_delivery_id;

    RETURN QUERY
    SELECT TRUE, 'receipt_error'::TEXT, v_dispatch.status, v_dispatch.next_retry_at;
    RETURN;
  END IF;

  UPDATE public.expense_push_deliveries AS del
  SET
    status = 'failed_retryable',
    expo_ticket_id = NULL,
    next_retry_at = p_next_retry_at,
    receipt_checked_at = v_now,
    last_error_code = p_error_code,
    last_error = p_error_message,
    updated_at = v_now
  WHERE del.id = p_delivery_id;

  v_active_lease := (
    v_dispatch.status = 'processing'
    AND v_dispatch.lease_expires_at IS NOT NULL
    AND v_dispatch.lease_expires_at > pg_catalog.now()
  );

  IF v_active_lease THEN
    -- Preserve active worker lease; finalize_expense_push_dispatch will observe failed_retryable under lock
    RETURN QUERY
    SELECT TRUE, 'failed_retryable'::TEXT, v_dispatch.status, v_dispatch.next_retry_at;
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.expense_push_deliveries del
    WHERE del.expense_id = p_expense_id
      AND del.id <> p_delivery_id
      AND del.status IN ('ticket_ok', 'receipt_ok')
  )
  INTO v_has_other_delivered;

  v_target_dispatch_status := CASE
    WHEN v_dispatch.status = 'sent' OR v_has_other_delivered THEN 'partial_retryable'
    ELSE 'failed_retryable'
  END;

  v_target_next_retry := CASE
    WHEN v_dispatch.next_retry_at IS NULL THEN p_next_retry_at
    ELSE LEAST(v_dispatch.next_retry_at, p_next_retry_at)
  END;

  UPDATE public.expense_push_dispatches AS d
  SET
    status = v_target_dispatch_status,
    lease_token = NULL,
    lease_expires_at = NULL,
    next_retry_at = v_target_next_retry,
    last_error = COALESCE(NULLIF(pg_catalog.btrim(p_error_message), ''), d.last_error),
    updated_at = v_now
  WHERE d.expense_id = p_expense_id;

  RETURN QUERY
  SELECT TRUE, 'failed_retryable'::TEXT, v_target_dispatch_status, v_target_next_retry;
END;
$$;

REVOKE ALL ON FUNCTION public.requeue_push_delivery_from_receipt(UUID, UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.requeue_push_delivery_from_receipt(UUID, UUID, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, INTEGER) TO service_role;
