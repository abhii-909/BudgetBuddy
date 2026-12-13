import {
  claimPushDispatchForProcessing,
  ensureDatabaseReady,
  getDuePendingPushDispatchesForAccount,
  isAccountWriteBlockedForLogout,
  isLocalPendingId,
  isValidServerExpenseId,
  markPushDispatchCompleted,
  markPushDispatchFailedPermanent,
  markPushDispatchRetryable,
  requeueProcessingPushDispatch,
  enqueuePendingPushDispatch,
  runWithAccountWriteGuard,
  type PendingPushDispatchRow
} from "../db";
import { isNetworkError, isSessionLocallyExpired, supabase } from "../lib/supabase";

export const MAX_PUSH_DISPATCH_ATTEMPTS = 8;
export const BASE_PUSH_RETRY_DELAY_SECONDS = 15;
export const MAX_PUSH_RETRY_DELAY_SECONDS = 300;
export const DEFAULT_PUSH_BATCH_SIZE = 25;
export const DEFAULT_PUSH_SETTLEMENT_TIMEOUT_MS = 2000;

export type PushDispatchRunReason =
  | "online_create"
  | "offline_sync"
  | "startup"
  | "foreground"
  | "reconnect"
  | "auth_restored"
  | "manual";

export type PushDispatchFlushOptions = {
  reason?: PushDispatchRunReason;
  targetExpenseId?: string;
  batchSize?: number;
  shouldContinue?: () => boolean;
};

export type PushDispatchFlushResult = {
  accountId: string;
  ran: boolean;
  cancelled: boolean;
  haltedReason:
    | "completed"
    | "unauthenticated"
    | "account_mismatch"
    | "auth_error"
    | "network_error"
    | "sqlite_unavailable"
    | "cancelled";
  attempted: number;
  completedCount: number;
  retryableCount: number;
  permanentFailedCount: number;
};

type EdgeInvokeErrorKind = "auth" | "network" | "retryable" | "permanent";

type ClassifiedEdgeOutcome = {
  completed: boolean;
  errorKind?: EdgeInvokeErrorKind;
  stopBatch?: boolean;
  nextRetryAtOverride?: string | null;
  safeMessage: string;
};

const accountGenerations = new Map<string, number>();
const activeFlushPromises = new Map<
  string,
  { promise: Promise<PushDispatchFlushResult>; generation: number; targetExpenseId?: string }
>();
const activeAbortControllers = new Map<
  string,
  { controller: AbortController; generation: number }
>();

function getGeneration(accountId: string): number {
  return accountGenerations.get(accountId) ?? 0;
}

function isRunCancelled(
  accountId: string,
  runGeneration: number,
  shouldContinue?: () => boolean
): boolean {
  if (getGeneration(accountId) !== runGeneration) return true;
  if (isAccountWriteBlockedForLogout(accountId)) return true;
  if (shouldContinue && !shouldContinue()) return true;
  return false;
}

export function computeClientPushBackoffSeconds(attemptNumber: number): number {
  const safeAttempt = Math.max(1, Math.floor(attemptNumber));
  return Math.min(
    MAX_PUSH_RETRY_DELAY_SECONDS,
    BASE_PUSH_RETRY_DELAY_SECONDS * Math.pow(2, safeAttempt - 1)
  );
}

/**
 * Cancels any active push dispatch flush for `accountId` immediately without touching other accounts.
 */
export function cancelPushDispatchForAccount(accountId: string): void {
  const trimmed = accountId?.trim();
  if (!trimmed) return;

  accountGenerations.set(trimmed, getGeneration(trimmed) + 1);
  const activeCtrl = activeAbortControllers.get(trimmed);
  if (activeCtrl) {
    try {
      activeCtrl.controller.abort();
    } catch {
      // Ignore abort errors
    }
  }
}

export function isPushDispatchRunningForAccount(accountId: string): boolean {
  const trimmed = accountId?.trim();
  if (!trimmed) return false;
  return activeFlushPromises.has(trimmed);
}

/**
 * Waits for any active push dispatch flush for `accountId` to finish cleanup, up to `timeoutMs`.
 */
export async function waitForPushDispatchToSettleForAccount(
  accountId: string,
  timeoutMs = DEFAULT_PUSH_SETTLEMENT_TIMEOUT_MS
): Promise<{ settled: boolean; timedOut: boolean }> {
  const trimmed = accountId?.trim();
  if (!trimmed) return { settled: true, timedOut: false };

  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? Math.floor(timeoutMs)
      : DEFAULT_PUSH_SETTLEMENT_TIMEOUT_MS;
  const deadline = Date.now() + effectiveTimeoutMs;

  while (true) {
    const active = activeFlushPromises.get(trimmed);
    if (!active) {
      return { settled: true, timedOut: false };
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { settled: false, timedOut: true };
    }

    let timerId: ReturnType<typeof setTimeout> | null = null;
    const finished = await Promise.race([
      active.promise.then(
        () => true,
        () => true
      ),
      new Promise<boolean>((resolve) => {
        timerId = setTimeout(() => resolve(false), remainingMs);
      })
    ]).finally(() => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    });

    if (!finished) {
      return { settled: false, timedOut: true };
    }
  }
}

async function verifyActivePushSession(
  expectedAccountId: string
): Promise<
  | { ok: true; accessToken: string }
  | { ok: false; reason: "unauthenticated" | "account_mismatch" | "network_error" }
> {
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) {
      return {
        ok: false,
        reason: isNetworkError(error) ? "network_error" : "unauthenticated"
      };
    }

    const session = data?.session;
    if (!session || !session.access_token || !session.user?.id) {
      return { ok: false, reason: "unauthenticated" };
    }

    if (session.user.id !== expectedAccountId) {
      return { ok: false, reason: "account_mismatch" };
    }

    if (isSessionLocallyExpired(session)) {
      return { ok: false, reason: "unauthenticated" };
    }

    return { ok: true, accessToken: session.access_token };
  } catch (err) {
    return {
      ok: false,
      reason: isNetworkError(err) ? "network_error" : "unauthenticated"
    };
  }
}

const TERMINAL_BACKEND_STATUSES = new Set([
  "sent",
  "skipped_no_recipients",
  "failed_permanent"
]);

function extractSafeServerRetryAt(rawValue: unknown, nowMs = Date.now()): string | null {
  if (typeof rawValue !== "string") return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return null;
  // Stale/past server timestamps must not bypass minimum retry backoff
  if (parsedMs <= nowMs) return null;
  const maxAllowedMs = nowMs + MAX_PUSH_RETRY_DELAY_SECONDS * 1000;
  return new Date(Math.min(parsedMs, maxAllowedMs)).toISOString();
}

function classifySuccessPayload(data: unknown): ClassifiedEdgeOutcome {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return {
      completed: false,
      errorKind: "retryable",
      stopBatch: false,
      safeMessage: "Push endpoint returned an unexpected response payload."
    };
  }

  const body = data as {
    ok?: unknown;
    status?: unknown;
    idempotent?: unknown;
    inProgress?: unknown;
    retryDeferred?: unknown;
    nextRetryAt?: unknown;
  };

  const validRetryAt = extractSafeServerRetryAt(body.nextRetryAt);
  const statusStr = typeof body.status === "string" ? body.status.trim() : "";

  if (
    body.inProgress === true ||
    body.retryDeferred === true ||
    statusStr === "processing" ||
    statusStr === "partial_retryable" ||
    statusStr === "failed_retryable"
  ) {
    return {
      completed: false,
      errorKind: "retryable",
      stopBatch: false,
      nextRetryAtOverride: validRetryAt,
      safeMessage: "Push notification dispatch is still pending server retry."
    };
  }

  if (body.ok === true && TERMINAL_BACKEND_STATUSES.has(statusStr)) {
    return {
      completed: true,
      safeMessage: ""
    };
  }

  return {
    completed: false,
    errorKind: "retryable",
    stopBatch: false,
    nextRetryAtOverride: validRetryAt,
    safeMessage: "Push notification dispatch confirmation was incomplete."
  };
}

async function classifyInvokeFailure(error: unknown, fallbackResponse?: Response): Promise<ClassifiedEdgeOutcome> {
  const errObj =
    error && typeof error === "object"
      ? (error as { name?: unknown; message?: unknown; context?: unknown; status?: unknown })
      : null;

  const contextObj =
    errObj?.context && typeof errObj.context === "object"
      ? (errObj.context as { status?: unknown; json?: () => Promise<unknown> })
      : fallbackResponse;

  const httpStatus =
    typeof contextObj?.status === "number"
      ? contextObj.status
      : typeof errObj?.status === "number"
        ? errObj.status
        : null;

  let bodyJson: Record<string, unknown> | null = null;
  if (contextObj && typeof contextObj.json === "function") {
    try {
      const parsed = await contextObj.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        bodyJson = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore non-JSON error bodies
    }
  }

  const serverErrorMsg =
    typeof bodyJson?.error === "string"
      ? bodyJson.error
      : typeof errObj?.message === "string"
        ? errObj.message
        : "Push notification dispatch failed.";

  if (httpStatus === 401) {
    return {
      completed: false,
      errorKind: "auth",
      stopBatch: true,
      safeMessage: "Authentication session expired or invalid."
    };
  }

  if (
    httpStatus === 400 ||
    httpStatus === 403 ||
    httpStatus === 404 ||
    httpStatus === 422
  ) {
    return {
      completed: false,
      errorKind: "permanent",
      stopBatch: false,
      safeMessage: serverErrorMsg
    };
  }

  const name = typeof errObj?.name === "string" ? errObj.name : "";
  if (
    name === "FunctionsFetchError" ||
    name === "AbortError" ||
    httpStatus === 0 ||
    (httpStatus === null && isNetworkError(error))
  ) {
    return {
      completed: false,
      errorKind: "network",
      stopBatch: true,
      safeMessage: "Network unavailable while sending push dispatch."
    };
  }

  const serverRetryAt = extractSafeServerRetryAt(bodyJson?.nextRetryAt);

  if (
    name === "FunctionsRelayError" ||
    httpStatus === 408 ||
    httpStatus === 409 ||
    httpStatus === 429 ||
    (httpStatus !== null && httpStatus >= 500)
  ) {
    return {
      completed: false,
      errorKind: "retryable",
      stopBatch: false,
      nextRetryAtOverride: serverRetryAt,
      safeMessage: serverErrorMsg
    };
  }

  return {
    completed: false,
    errorKind: "retryable",
    stopBatch: false,
    nextRetryAtOverride: serverRetryAt,
    safeMessage: serverErrorMsg
  };
}

async function processSingleQueuedDispatch(
  accountId: string,
  row: PendingPushDispatchRow,
  runGeneration: number,
  abortSignal: AbortSignal,
  shouldContinue?: () => boolean
): Promise<{ outcome: "completed" | "retryable" | "permanent" | "skipped" | "cancelled"; stopBatch: boolean; haltedReason?: PushDispatchFlushResult["haltedReason"] }> {
  if (isRunCancelled(accountId, runGeneration, shouldContinue) || abortSignal.aborted) {
    return { outcome: "cancelled", stopBatch: true, haltedReason: "cancelled" };
  }

  if (!isValidServerExpenseId(row.expense_id)) {
    const claimed = await claimPushDispatchForProcessing(accountId, row.expense_id);
    if (claimed) {
      await markPushDispatchFailedPermanent(
        accountId,
        row.expense_id,
        claimed.attempt_count + 1,
        "Invalid server expense ID."
      );
    }
    return { outcome: "permanent", stopBatch: false };
  }

  const sessionCheck = await verifyActivePushSession(accountId);
  if (isRunCancelled(accountId, runGeneration, shouldContinue) || abortSignal.aborted) {
    return { outcome: "cancelled", stopBatch: true, haltedReason: "cancelled" };
  }
  if (!sessionCheck.ok) {
    return {
      outcome: "skipped",
      stopBatch: true,
      haltedReason:
        sessionCheck.reason === "account_mismatch"
          ? "account_mismatch"
          : sessionCheck.reason === "network_error"
            ? "network_error"
            : "unauthenticated"
    };
  }

  const claimed = await claimPushDispatchForProcessing(accountId, row.expense_id);
  if (!claimed) {
    return { outcome: "skipped", stopBatch: false };
  }

  if (isRunCancelled(accountId, runGeneration, shouldContinue) || abortSignal.aborted) {
    await requeueProcessingPushDispatch(accountId, claimed.expense_id).catch(() => {});
    return { outcome: "cancelled", stopBatch: true, haltedReason: "cancelled" };
  }

  try {
    const functionsClient = supabase?.functions;
    if (!functionsClient || typeof functionsClient.invoke !== "function") {
      await markPushDispatchRetryable(
        accountId,
        row.expense_id,
        claimed.attempt_count + 1,
        new Date(Date.now() + computeClientPushBackoffSeconds(claimed.attempt_count + 1) * 1000).toISOString(),
        "Supabase Edge Functions client unavailable."
      );
      return { outcome: "retryable", stopBatch: true, haltedReason: "network_error" };
    }

    let invokeData: unknown = null;
    let invokeError: unknown = null;
    let invokeResponse: Response | undefined;
    try {
      const res = await functionsClient.invoke("notify-expense-added", {
        body: { expenseId: claimed.expense_id },
        headers: {
          Authorization: `Bearer ${sessionCheck.accessToken}`
        },
        signal: abortSignal
      });
      invokeData = res?.data ?? null;
      invokeError = res?.error ?? null;
      invokeResponse = res?.response;
    } catch (thrownErr) {
      invokeError = thrownErr;
    }

    if (isRunCancelled(accountId, runGeneration, shouldContinue) || abortSignal.aborted) {
      await requeueProcessingPushDispatch(accountId, claimed.expense_id).catch(() => {});
      return { outcome: "cancelled", stopBatch: true, haltedReason: "cancelled" };
    }

    const classified = invokeError
      ? await classifyInvokeFailure(invokeError, invokeResponse)
      : classifySuccessPayload(invokeData);

    if (classified.completed) {
      await markPushDispatchCompleted(accountId, claimed.expense_id);
      return { outcome: "completed", stopBatch: false };
    }

    if (classified.errorKind === "auth") {
      await requeueProcessingPushDispatch(accountId, claimed.expense_id, classified.safeMessage);
      return { outcome: "skipped", stopBatch: true, haltedReason: "auth_error" };
    }

    const nextAttempt = claimed.attempt_count + 1;
    if (classified.errorKind === "permanent" || nextAttempt >= MAX_PUSH_DISPATCH_ATTEMPTS) {
      await markPushDispatchFailedPermanent(
        accountId,
        claimed.expense_id,
        nextAttempt,
        classified.safeMessage
      );
      return { outcome: "permanent", stopBatch: false };
    }

    const backoffSeconds = computeClientPushBackoffSeconds(nextAttempt);
    const computedRetryAtIso = new Date(Date.now() + backoffSeconds * 1000).toISOString();
    const nextRetryAtIso = classified.nextRetryAtOverride ?? computedRetryAtIso;

    await markPushDispatchRetryable(
      accountId,
      claimed.expense_id,
      nextAttempt,
      nextRetryAtIso,
      classified.safeMessage
    );

    if (classified.errorKind === "network") {
      return { outcome: "retryable", stopBatch: true, haltedReason: "network_error" };
    }

    return { outcome: "retryable", stopBatch: Boolean(classified.stopBatch) };
  } catch (unexpectedErr: any) {
    await requeueProcessingPushDispatch(
      accountId,
      claimed.expense_id,
      unexpectedErr?.message || "Unexpected push dispatch error."
    ).catch(() => {});
    return { outcome: "retryable", stopBatch: true };
  }
}

async function executePushDispatchFlushPass(
  accountId: string,
  options: PushDispatchFlushOptions | undefined,
  runGeneration: number
): Promise<PushDispatchFlushResult> {
  if (isRunCancelled(accountId, runGeneration, options?.shouldContinue)) {
    return {
      accountId,
      ran: false,
      cancelled: true,
      haltedReason: "cancelled",
      attempted: 0,
      completedCount: 0,
      retryableCount: 0,
      permanentFailedCount: 0
    };
  }

  const dbReady = await ensureDatabaseReady().catch(() => false);
  if (!dbReady) {
    return {
      accountId,
      ran: false,
      cancelled: false,
      haltedReason: "sqlite_unavailable",
      attempted: 0,
      completedCount: 0,
      retryableCount: 0,
      permanentFailedCount: 0
    };
  }

  if (isRunCancelled(accountId, runGeneration, options?.shouldContinue)) {
    return {
      accountId,
      ran: false,
      cancelled: true,
      haltedReason: "cancelled",
      attempted: 0,
      completedCount: 0,
      retryableCount: 0,
      permanentFailedCount: 0
    };
  }

  const initialSession = await verifyActivePushSession(accountId);
  if (!initialSession.ok) {
    return {
      accountId,
      ran: false,
      cancelled: isRunCancelled(accountId, runGeneration, options?.shouldContinue),
      haltedReason:
        initialSession.reason === "account_mismatch"
          ? "account_mismatch"
          : initialSession.reason === "network_error"
            ? "network_error"
            : "unauthenticated",
      attempted: 0,
      completedCount: 0,
      retryableCount: 0,
      permanentFailedCount: 0
    };
  }

  const controller = new AbortController();
  activeAbortControllers.set(accountId, { controller, generation: runGeneration });

  let attempted = 0;
  let completedCount = 0;
  let retryableCount = 0;
  let permanentFailedCount = 0;
  let haltedReason: PushDispatchFlushResult["haltedReason"] = "completed";

  try {
    const dueRows = await getDuePendingPushDispatchesForAccount(accountId, {
      limit: options?.batchSize ?? DEFAULT_PUSH_BATCH_SIZE,
      targetExpenseId: options?.targetExpenseId
    });

    for (const row of dueRows) {
      if (isRunCancelled(accountId, runGeneration, options?.shouldContinue) || controller.signal.aborted) {
        haltedReason = "cancelled";
        break;
      }

      const res = await processSingleQueuedDispatch(
        accountId,
        row,
        runGeneration,
        controller.signal,
        options?.shouldContinue
      );

      if (res.outcome !== "skipped") {
        attempted += 1;
      }
      if (res.outcome === "completed") completedCount += 1;
      else if (res.outcome === "retryable") retryableCount += 1;
      else if (res.outcome === "permanent") permanentFailedCount += 1;

      if (res.stopBatch) {
        haltedReason = res.haltedReason ?? haltedReason;
        break;
      }
    }

    return {
      accountId,
      ran: true,
      cancelled: haltedReason === "cancelled" || isRunCancelled(accountId, runGeneration, options?.shouldContinue),
      haltedReason,
      attempted,
      completedCount,
      retryableCount,
      permanentFailedCount
    };
  } finally {
    const activeCtrl = activeAbortControllers.get(accountId);
    if (activeCtrl?.controller === controller) {
      activeAbortControllers.delete(accountId);
    }
  }
}

/**
 * Processes due queued push dispatches for `accountId` sequentially with single-flight coalescing.
 */
export async function flushPendingPushDispatchesForAccount(
  accountId: string,
  options?: PushDispatchFlushOptions
): Promise<PushDispatchFlushResult> {
  const trimmedAccountId = accountId?.trim();
  if (!trimmedAccountId) {
    return {
      accountId: "",
      ran: false,
      cancelled: false,
      haltedReason: "unauthenticated",
      attempted: 0,
      completedCount: 0,
      retryableCount: 0,
      permanentFailedCount: 0
    };
  }

  const callerGeneration = getGeneration(trimmedAccountId);
  const targetExpenseId = options?.targetExpenseId?.trim() || undefined;

  while (true) {
    const existing = activeFlushPromises.get(trimmedAccountId);
    if (!existing) break;

    const existingWasCancelled = existing.generation !== getGeneration(trimmedAccountId);
    if (!existingWasCancelled && existing.targetExpenseId === targetExpenseId) {
      return existing.promise;
    }

    await existing.promise.catch(() => {});
    if (isRunCancelled(trimmedAccountId, callerGeneration, options?.shouldContinue)) {
      return {
        accountId: trimmedAccountId,
        ran: false,
        cancelled: true,
        haltedReason: "cancelled",
        attempted: 0,
        completedCount: 0,
        retryableCount: 0,
        permanentFailedCount: 0
      };
    }
  }

  if (isRunCancelled(trimmedAccountId, callerGeneration, options?.shouldContinue)) {
    return {
      accountId: trimmedAccountId,
      ran: false,
      cancelled: true,
      haltedReason: "cancelled",
      attempted: 0,
      completedCount: 0,
      retryableCount: 0,
      permanentFailedCount: 0
    };
  }

  const runPromise = executePushDispatchFlushPass(
    trimmedAccountId,
    options,
    callerGeneration
  ).finally(() => {
    if (activeFlushPromises.get(trimmedAccountId)?.promise === runPromise) {
      activeFlushPromises.delete(trimmedAccountId);
    }
  });

  activeFlushPromises.set(trimmedAccountId, {
    promise: runPromise,
    generation: callerGeneration,
    targetExpenseId
  });
  return runPromise;
}

export type EnqueuePushDispatchResult = {
  enqueued: boolean;
  flushed: boolean;
  skipped: boolean;
  reason?: "invalid_input" | "logout_blocked" | "sqlite_unavailable" | "error";
  flushResult?: PushDispatchFlushResult;
};

/**
 * Durably enqueues a server-committed expense for push notification dispatch in SQLite
 * (fenced by the account write guard so logout never clears SQLite underneath it)
 * and kicks off an immediate non-blocking flush.
 * Never throws or rejects with unhandled errors and never dispatches `local_...` IDs.
 */
export async function enqueueAndAttemptExpensePushDispatch(
  accountId: string,
  expenseId: string,
  reason: PushDispatchRunReason = "online_create"
): Promise<EnqueuePushDispatchResult> {
  const scopedAccountId = accountId?.trim();
  const trimmedExpenseId = expenseId?.trim();
  if (!scopedAccountId || !trimmedExpenseId || isLocalPendingId(trimmedExpenseId)) {
    return { enqueued: false, flushed: false, skipped: true, reason: "invalid_input" };
  }
  if (!isValidServerExpenseId(trimmedExpenseId)) {
    return { enqueued: false, flushed: false, skipped: true, reason: "invalid_input" };
  }
  if (isAccountWriteBlockedForLogout(scopedAccountId)) {
    return { enqueued: false, flushed: false, skipped: true, reason: "logout_blocked" };
  }

  try {
    const enqueueOutcome = await runWithAccountWriteGuard(
      scopedAccountId,
      async () => {
        const dbReady = await ensureDatabaseReady().catch(() => false);
        if (!dbReady) {
          return { state: "sqlite_unavailable" as const, enqueued: false };
        }
        if (isAccountWriteBlockedForLogout(scopedAccountId)) {
          return { state: "logout_blocked" as const, enqueued: false };
        }
        const res = await enqueuePendingPushDispatch(scopedAccountId, trimmedExpenseId);
        return { state: "enqueued" as const, enqueued: res.enqueued };
      },
      "Sign-out is currently in progress. Push notification dispatch skipped."
    );

    if (enqueueOutcome.state === "sqlite_unavailable") {
      return { enqueued: false, flushed: false, skipped: true, reason: "sqlite_unavailable" };
    }
    if (enqueueOutcome.state === "logout_blocked") {
      return { enqueued: false, flushed: false, skipped: true, reason: "logout_blocked" };
    }

    if (isAccountWriteBlockedForLogout(scopedAccountId)) {
      return {
        enqueued: enqueueOutcome.enqueued,
        flushed: false,
        skipped: true,
        reason: "logout_blocked"
      };
    }

    const flushResult = await flushPendingPushDispatchesForAccount(scopedAccountId, {
      reason,
      targetExpenseId: trimmedExpenseId
    });

    return {
      enqueued: enqueueOutcome.enqueued,
      flushed: flushResult.ran,
      skipped: flushResult.cancelled || !flushResult.ran,
      flushResult
    };
  } catch (err) {
    if (isAccountWriteBlockedForLogout(scopedAccountId)) {
      return { enqueued: false, flushed: false, skipped: true, reason: "logout_blocked" };
    }
    if (__DEV__) {
      console.warn("[PushDispatch] Enqueue/dispatch deferred cleanly:", err);
    }
    return { enqueued: false, flushed: false, skipped: true, reason: "error" };
  }
}
