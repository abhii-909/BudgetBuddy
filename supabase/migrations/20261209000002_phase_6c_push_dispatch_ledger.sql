-- BudgetBuddy — Phase 6C.2: Push Notification Dispatch & Delivery Ledger
-- Prepared SQL migration for manual deployment to Supabase.
-- Not executed automatically.

CREATE TABLE IF NOT EXISTS public.expense_push_dispatches (
  expense_id UUID PRIMARY KEY REFERENCES public.expenses(id) ON DELETE CASCADE,
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  paid_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (
    status IN (
      'processing',
      'sent',
      'partial_retryable',
      'failed_retryable',
      'skipped_no_recipients',
      'failed_permanent'
    )
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  lease_token UUID NULL,
  lease_expires_at TIMESTAMPTZ NULL,
  next_retry_at TIMESTAMPTZ NULL,
  last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_expense_push_dispatches_retry
  ON public.expense_push_dispatches (status, next_retry_at)
  WHERE status IN ('processing', 'partial_retryable', 'failed_retryable');

CREATE TABLE IF NOT EXISTS public.expense_push_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_id UUID NOT NULL REFERENCES public.expense_push_dispatches(expense_id) ON DELETE CASCADE,
  recipient_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  expo_push_token TEXT NOT NULL,
  platform TEXT NULL CHECK (platform IS NULL OR platform IN ('android', 'ios')),
  status TEXT NOT NULL CHECK (
    status IN (
      'pending',
      'ticket_ok',
      'failed_retryable',
      'failed_permanent',
      'receipt_ok',
      'receipt_error'
    )
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_retry_at TIMESTAMPTZ NULL,
  expo_ticket_id TEXT NULL,
  ticket_received_at TIMESTAMPTZ NULL,
  receipt_checked_at TIMESTAMPTZ NULL,
  last_error_code TEXT NULL,
  last_error TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT expense_push_deliveries_expense_token_unique UNIQUE (expense_id, expo_push_token)
);

CREATE INDEX IF NOT EXISTS idx_expense_push_deliveries_expense_status
  ON public.expense_push_deliveries (expense_id, status, next_retry_at);

CREATE INDEX IF NOT EXISTS idx_expense_push_deliveries_pending_receipts
  ON public.expense_push_deliveries (ticket_received_at ASC)
  WHERE status = 'ticket_ok' AND expo_ticket_id IS NOT NULL;

-- Lock down both ledger tables strictly to service_role (Edge Functions only).
ALTER TABLE public.expense_push_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expense_push_deliveries ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.expense_push_dispatches FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.expense_push_deliveries FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.expense_push_dispatches TO service_role;
GRANT ALL ON TABLE public.expense_push_deliveries TO service_role;

-- Atomically claims or reclaims a time-bounded dispatch lease for a persisted expense.
-- Never creates a permanent lock: expired 'processing' leases and due retryable states are recoverable.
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
