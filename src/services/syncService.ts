import {
  claimPendingExpenseForSync,
  completeOfflineExpenseSync,
  getSyncQueueExpensesForAccount,
  markOfflineExpenseSyncFailed,
  requeueClaimedExpenseToPending,
  resetStaleSyncingExpenses,
  type CachedExpenseRow,
  type CachedExpenseSplitRow,
  type CompleteOfflineExpenseSyncInput
} from "../db";
import { isNetworkError, isSessionLocallyExpired, supabase } from "../lib/supabase";
import { enqueueAndAttemptExpensePushDispatch } from "./pushDispatchService";

export const DEFAULT_SYNC_BATCH_SIZE = 25;
export const DEFAULT_SYNC_SETTLEMENT_TIMEOUT_MS = 3000;
const MAX_SYNC_BATCH_SIZE = 100;

export type SyncEventType =
  | "started"
  | "item_syncing"
  | "item_synced"
  | "item_failed"
  | "item_requeued"
  | "finished"
  | "cancelled";

export type SyncFailureKind =
  | "network"
  | "timeout"
  | "server_transient"
  | "auth_expired"
  | "validation"
  | "missing_group_or_membership"
  | "idempotency_conflict"
  | "sqlite_completion_error"
  | "unknown_permanent";

export type ClassifiedSyncError = {
  kind: SyncFailureKind;
  isTransient: boolean;
  shouldStopBatch: boolean;
  safeMessage: string;
  sqlstate: string | null;
  httpStatus: number | null;
};

export type SyncStateEvent = {
  type: SyncEventType;
  accountId: string;
  localExpenseId?: string;
  serverExpenseId?: string;
  isSyncing: boolean;
  failureKind?: SyncFailureKind;
  message?: string;
};

export type SyncExpenseOutcome = {
  localExpenseId: string;
  serverExpenseId?: string;
  outcome: "synced" | "already_synced" | "requeued" | "failed" | "skipped" | "cancelled";
  failureKind?: SyncFailureKind;
  message?: string;
};

export type SyncRunOptions = {
  includeFailed?: boolean;
  batchSize?: number;
  reason?: "manual" | "startup" | "foreground" | "reconnect" | "auth_restored" | "post_create";
};

export type SyncRunResult = {
  accountId: string;
  ran: boolean;
  cancelled: boolean;
  haltedReason:
    | "completed"
    | "transient_error"
    | "auth_error"
    | "sqlite_error"
    | "cancelled"
    | "account_mismatch"
    | "already_running"
    | "unauthenticated";
  attempted: number;
  syncedCount: number;
  failedCount: number;
  requeuedCount: number;
  skippedCount: number;
  hasMorePending: boolean;
  results: SyncExpenseOutcome[];
};

export type WaitForSyncSettlementResult = {
  settled: boolean;
  timedOut: boolean;
  hadActiveRun: boolean;
  settledGeneration: number | null;
};

type RpcSyncSplit = {
  id: string;
  expense_id: string;
  user_id: string;
  amount_owed: number | string;
};

type RpcSyncResponse = {
  expense_id: string;
  created: boolean;
  created_at: string;
  splits: RpcSyncSplit[];
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

function parseStrictFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || !/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

const activeSyncPromises = new Map<
  string,
  { promise: Promise<SyncRunResult>; includeFailed: boolean; generation: number }
>();
const accountGenerations = new Map<string, number>();
const activeClaimedByAccount = new Map<string, Set<string>>();
const activeControllersByAccount = new Map<
  string,
  { controller: AbortController; generation: number }
>();
const syncListeners = new Set<(event: SyncStateEvent) => void>();

function getAccountGeneration(accountId: string): number {
  return accountGenerations.get(accountId) ?? 0;
}

function isRunCancelled(accountId: string, runGeneration: number): boolean {
  return getAccountGeneration(accountId) !== runGeneration;
}

function addActiveClaim(accountId: string, expenseId: string): void {
  let set = activeClaimedByAccount.get(accountId);
  if (!set) {
    set = new Set<string>();
    activeClaimedByAccount.set(accountId, set);
  }
  set.add(expenseId);
}

function removeActiveClaim(accountId: string, expenseId: string): void {
  const set = activeClaimedByAccount.get(accountId);
  if (!set) return;
  set.delete(expenseId);
  if (set.size === 0) {
    activeClaimedByAccount.delete(accountId);
  }
}

function emitSyncEvent(event: SyncStateEvent): void {
  for (const listener of syncListeners) {
    try {
      listener(event);
    } catch (err) {
      if (__DEV__) {
        console.warn("[SyncService] Listener error:", err);
      }
    }
  }
}

/**
 * Subscribes to sync engine state transition events.
 * Returns an unsubscribe callback.
 */
export function subscribeToSyncEvents(
  listener: (event: SyncStateEvent) => void
): () => void {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
}

/**
 * Reports whether a sync run is currently active for the given account.
 */
export function isSyncRunningForAccount(accountId: string): boolean {
  const trimmed = accountId?.trim();
  if (!trimmed) return false;
  return activeSyncPromises.has(trimmed);
}

/**
 * Signals cancellation for any in-flight sync pass on the given account.
 * Aborts any active HTTP request controller, prevents subsequent queue claims,
 * and preserves account isolation cleanly. Safe to call repeatedly (idempotent).
 */
export function cancelSyncForAccount(accountId: string): void {
  const trimmed = accountId?.trim();
  if (!trimmed) return;

  const nextGeneration = getAccountGeneration(trimmed) + 1;
  accountGenerations.set(trimmed, nextGeneration);

  const activeCtrl = activeControllersByAccount.get(trimmed);
  if (activeCtrl && !activeCtrl.controller.signal.aborted) {
    try {
      activeCtrl.controller.abort();
    } catch {
      // Ignore abort errors on non-standard runtimes
    }
  }

  emitSyncEvent({
    type: "cancelled",
    accountId: trimmed,
    isSyncing: false
  });
}

/**
 * Awaits full settlement of any active sync run (including SQLite requeue/completion and
 * active-claim/controller cleanup) up to `timeoutMs` (default: 3000ms).
 * A `timedOut: true` result means an active run has NOT yet settled and local data must not be cleared.
 */
export async function waitForSyncToSettleForAccount(
  accountId: string,
  timeoutMs: number = DEFAULT_SYNC_SETTLEMENT_TIMEOUT_MS
): Promise<WaitForSyncSettlementResult> {
  const trimmed = accountId?.trim();
  if (!trimmed) {
    return {
      settled: true,
      timedOut: false,
      hadActiveRun: false,
      settledGeneration: null
    };
  }

  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? Math.floor(timeoutMs)
      : DEFAULT_SYNC_SETTLEMENT_TIMEOUT_MS;

  const initialActive = activeSyncPromises.get(trimmed);
  if (!initialActive) {
    return {
      settled: true,
      timedOut: false,
      hadActiveRun: false,
      settledGeneration: null
    };
  }

  const deadline = Date.now() + effectiveTimeoutMs;
  let lastGeneration: number | null = initialActive.generation;

  while (true) {
    const active = activeSyncPromises.get(trimmed);
    if (!active) {
      return {
        settled: true,
        timedOut: false,
        hadActiveRun: true,
        settledGeneration: lastGeneration
      };
    }

    lastGeneration = active.generation;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return {
        settled: false,
        timedOut: true,
        hadActiveRun: true,
        settledGeneration: lastGeneration
      };
    }

    let timerId: ReturnType<typeof setTimeout> | null = null;
    const settledThisWait = await Promise.race([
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

    if (!settledThisWait) {
      return {
        settled: false,
        timedOut: true,
        hadActiveRun: true,
        settledGeneration: lastGeneration
      };
    }
  }
}

function roundToTwoDecimals(value: number): number {
  return parseFloat(value.toFixed(2));
}

function normalizeErrorField(error: unknown): {
  code: string | null;
  status: number | null;
  message: string;
} {
  if (!error || typeof error !== "object") {
    return {
      code: null,
      status: null,
      message: typeof error === "string" ? error : ""
    };
  }

  const errObj = error as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };
  const code = typeof errObj.code === "string" && errObj.code.trim() ? errObj.code.trim() : null;
  const rawStatus =
    typeof errObj.status === "number"
      ? errObj.status
      : typeof errObj.statusCode === "number"
        ? errObj.statusCode
        : null;
  const message = typeof errObj.message === "string" ? errObj.message : "";
  return { code, status: rawStatus, message };
}

/**
 * Classifies an RPC, HTTP, or transport failure into a deterministic transient vs permanent policy.
 * Never embeds tokens, raw SQL, or user expense notes in `safeMessage`.
 */
export function classifySyncError(
  error: unknown,
  responseHttpStatus?: number | null
): ClassifiedSyncError {
  const parsed = normalizeErrorField(error);
  const httpStatus = responseHttpStatus ?? parsed.status;
  const sqlstate = parsed.code;
  const msgLower = parsed.message.toLowerCase();
  const errorName =
    error && typeof error === "object" && typeof (error as { name?: unknown }).name === "string"
      ? (error as { name: string }).name
      : "";

  const isExplicitTransportError =
    errorName === "AbortError" ||
    errorName === "AuthRetryableFetchError" ||
    httpStatus === 0 ||
    (sqlstate === null && (httpStatus === null || httpStatus === 0) && isNetworkError(error));

  if (isExplicitTransportError) {
    const isTimeout =
      errorName === "AbortError" ||
      msgLower.includes("abort") ||
      msgLower.includes("timed out") ||
      msgLower.includes("timeout");

    return {
      kind: isTimeout ? "timeout" : "network",
      isTransient: true,
      shouldStopBatch: true,
      safeMessage: isTimeout
        ? "Sync request timed out. It will retry automatically when connection stabilizes."
        : "Network connection unavailable. Pending expenses remain queued on this device.",
      sqlstate,
      httpStatus
    };
  }

  // Postgres SQLSTATE classification anchored to Phase 5.1 sync_offline_expense RPC
  if (sqlstate === "P0001" && msgLower.includes("idempotency conflict")) {
    return {
      kind: "idempotency_conflict",
      isTransient: false,
      shouldStopBatch: false,
      safeMessage: "Sync conflict: this offline expense conflicts with an existing synced record.",
      sqlstate,
      httpStatus
    };
  }

  if (sqlstate === "22023" || sqlstate === "22P02" || sqlstate === "23514") {
    return {
      kind: "validation",
      isTransient: false,
      shouldStopBatch: false,
      safeMessage: "Expense details failed server validation and could not be synced.",
      sqlstate,
      httpStatus
    };
  }

  if (sqlstate === "23503") {
    let safeMessage = "Group or participant membership could not be verified on the server.";
    if (msgLower.includes("group not found")) {
      safeMessage = "This group no longer exists or is inaccessible to your account.";
    } else if (msgLower.includes("split participants")) {
      safeMessage = "One or more split participants are no longer members of this group.";
    }
    return {
      kind: "missing_group_or_membership",
      isTransient: false,
      shouldStopBatch: false,
      safeMessage,
      sqlstate,
      httpStatus
    };
  }

  if (sqlstate === "42501") {
    if (
      msgLower.includes("authentication required") ||
      msgLower.includes("not authenticated") ||
      msgLower.includes("jwt")
    ) {
      return {
        kind: "auth_expired",
        isTransient: true,
        shouldStopBatch: true,
        safeMessage: "Session expired. Sign in again to synchronize pending expenses.",
        sqlstate,
        httpStatus
      };
    }

    if (
      msgLower.includes("payer is not a member of this group") ||
      msgLower.includes("no longer has group access") ||
      msgLower.includes("row-level security")
    ) {
      return {
        kind: "missing_group_or_membership",
        isTransient: false,
        shouldStopBatch: false,
        safeMessage: "You no longer have permission to add or sync expenses in this group.",
        sqlstate,
        httpStatus
      };
    }

    return {
      kind: "unknown_permanent",
      isTransient: false,
      shouldStopBatch: false,
      safeMessage: "Synchronization was blocked by server permissions.",
      sqlstate,
      httpStatus
    };
  }

  if (
    sqlstate === "PGRST301" ||
    sqlstate === "PGRST302" ||
    httpStatus === 401 ||
    msgLower.includes("jwt expired") ||
    msgLower.includes("invalid jwt") ||
    msgLower.includes("token is expired")
  ) {
    return {
      kind: "auth_expired",
      isTransient: true,
      shouldStopBatch: true,
      safeMessage: "Session expired. Sign in again to synchronize pending expenses.",
      sqlstate,
      httpStatus
    };
  }

  if (httpStatus === 408 || httpStatus === 429 || (httpStatus !== null && httpStatus >= 500)) {
    return {
      kind: "server_transient",
      isTransient: true,
      shouldStopBatch: true,
      safeMessage: "Server is temporarily unavailable. Sync will retry automatically.",
      sqlstate,
      httpStatus
    };
  }

  if (httpStatus === 403) {
    if (
      msgLower.includes("payer is not a member of this group") ||
      msgLower.includes("no longer has group access") ||
      msgLower.includes("row-level security")
    ) {
      return {
        kind: "missing_group_or_membership",
        isTransient: false,
        shouldStopBatch: false,
        safeMessage: "You no longer have permission to add or sync expenses in this group.",
        sqlstate,
        httpStatus
      };
    }

    return {
      kind: "unknown_permanent",
      isTransient: false,
      shouldStopBatch: false,
      safeMessage: "Synchronization was blocked by server authorization.",
      sqlstate,
      httpStatus
    };
  }

  return {
    kind: "unknown_permanent",
    isTransient: false,
    shouldStopBatch: false,
    safeMessage: "Synchronization failed due to a server error.",
    sqlstate,
    httpStatus
  };
}

function validateLocalExpenseForRpc(
  accountId: string,
  expense: CachedExpenseRow,
  splits: CachedExpenseSplitRow[]
): { valid: true } | { valid: false; message: string } {
  if (expense.paid_by !== accountId) {
    return {
      valid: false,
      message: "Pending expense creator does not match the signed-in account."
    };
  }

  const clientId = (expense.local_id ?? expense.id)?.trim();
  if (!clientId) {
    return { valid: false, message: "Pending expense is missing a local client identifier." };
  }
  if (!expense.group_id?.trim()) {
    return { valid: false, message: "Pending expense is missing a group identifier." };
  }
  if (!expense.title?.trim()) {
    return { valid: false, message: "Expense title cannot be empty." };
  }
  if (!Number.isFinite(expense.amount) || expense.amount <= 0) {
    return { valid: false, message: "Expense amount must be a positive number." };
  }
  const normalizedAmount = roundToTwoDecimals(expense.amount);
  if (normalizedAmount <= 0) {
    return { valid: false, message: "Expense amount must be greater than zero." };
  }
  if (!splits || splits.length === 0) {
    return { valid: false, message: "At least one participant split is required." };
  }

  const seenUsers = new Set<string>();
  let splitSum = 0;
  for (const s of splits) {
    if (!s.user_id?.trim() || seenUsers.has(s.user_id)) {
      return { valid: false, message: "Participant splits contain invalid or duplicate users." };
    }
    if (!Number.isFinite(s.amount_owed) || s.amount_owed < 0) {
      return { valid: false, message: "Participant split amounts must be non-negative." };
    }
    seenUsers.add(s.user_id);
    splitSum += roundToTwoDecimals(s.amount_owed);
  }

  if (roundToTwoDecimals(splitSum) !== normalizedAmount) {
    return {
      valid: false,
      message: "Expense split total does not equal the normalized expense amount."
    };
  }

  return { valid: true };
}

function parseAndValidateRpcResponse(
  rawData: unknown,
  localExpense: CachedExpenseRow,
  submittedSplits: CachedExpenseSplitRow[]
): { valid: true; data: RpcSyncResponse } | { valid: false; message: string } {
  if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) {
    return { valid: false, message: "Server returned an unexpected sync response format." };
  }

  const obj = rawData as Record<string, unknown>;
  const expenseId = typeof obj.expense_id === "string" ? obj.expense_id.trim() : "";
  const createdAt = typeof obj.created_at === "string" ? obj.created_at.trim() : "";
  const rawSplits = obj.splits;

  if (!expenseId || !isValidUuid(expenseId)) {
    return { valid: false, message: "Server sync response returned an invalid expense ID." };
  }
  if (typeof obj.created !== "boolean") {
    return { valid: false, message: "Server sync response is missing creation indicator." };
  }
  if (
    !createdAt ||
    !/^\d{4}-\d{2}-\d{2}/.test(createdAt) ||
    Number.isNaN(Date.parse(createdAt))
  ) {
    return { valid: false, message: "Server sync response contains an invalid timestamp." };
  }
  if (!Array.isArray(rawSplits) || rawSplits.length === 0) {
    return { valid: false, message: "Server sync response returned no participant splits." };
  }

  const expectedByUser = new Map<string, number>();
  for (const s of submittedSplits) {
    expectedByUser.set(s.user_id, roundToTwoDecimals(s.amount_owed));
  }

  const seenSplitIds = new Set<string>();
  const seenSplitUsers = new Set<string>();
  const normalizedSplits: RpcSyncSplit[] = [];
  let sumOwed = 0;

  for (const entry of rawSplits) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { valid: false, message: "Server sync response contained a malformed split entry." };
    }
    const split = entry as Record<string, unknown>;
    const splitId = typeof split.id === "string" ? split.id.trim() : "";
    const splitExpenseId =
      typeof split.expense_id === "string" ? split.expense_id.trim() : "";
    const splitUserId = typeof split.user_id === "string" ? split.user_id.trim() : "";
    const numericAmount = parseStrictFiniteNumber(split.amount_owed);

    if (
      !splitId ||
      !isValidUuid(splitId) ||
      !splitUserId ||
      !isValidUuid(splitUserId) ||
      !splitExpenseId ||
      !isValidUuid(splitExpenseId) ||
      splitExpenseId !== expenseId
    ) {
      return { valid: false, message: "Server sync response contained invalid split identifiers." };
    }
    if (seenSplitIds.has(splitId) || seenSplitUsers.has(splitUserId)) {
      return { valid: false, message: "Server sync response contained duplicate splits." };
    }
    if (numericAmount === null || numericAmount < 0) {
      return { valid: false, message: "Server sync response contained an invalid split amount." };
    }

    const expectedUserAmount = expectedByUser.get(splitUserId);
    if (expectedUserAmount === undefined) {
      return { valid: false, message: "Server sync response included an unexpected participant." };
    }

    const roundedOwed = roundToTwoDecimals(numericAmount);
    if (roundedOwed !== expectedUserAmount) {
      return {
        valid: false,
        message: "Server sync split allocation did not match submitted participant amounts."
      };
    }

    seenSplitIds.add(splitId);
    seenSplitUsers.add(splitUserId);
    sumOwed += roundedOwed;
    normalizedSplits.push({
      id: splitId,
      expense_id: expenseId,
      user_id: splitUserId,
      amount_owed: roundedOwed
    });
  }

  if (seenSplitUsers.size !== expectedByUser.size) {
    return { valid: false, message: "Server sync response was missing submitted participants." };
  }

  const expectedAmount = roundToTwoDecimals(localExpense.amount);
  if (roundToTwoDecimals(sumOwed) !== expectedAmount) {
    return { valid: false, message: "Server sync split amounts do not match expense total." };
  }

  return {
    valid: true,
    data: {
      expense_id: expenseId,
      created: obj.created,
      created_at: createdAt,
      splits: normalizedSplits
    }
  };
}

function isAuthVerificationTransportError(error: unknown): boolean {
  if (!error) return false;

  if (typeof error === "object") {
    const errObj = error as {
      name?: unknown;
      status?: unknown;
      code?: unknown;
      message?: unknown;
      __isAuthError?: unknown;
    };

    const name = typeof errObj.name === "string" ? errObj.name : "";
    const status = typeof errObj.status === "number" ? errObj.status : null;
    const code = typeof errObj.code === "string" ? errObj.code : "";
    const msgLower = typeof errObj.message === "string" ? errObj.message.toLowerCase() : "";
    const isAuthError = Boolean(errObj.__isAuthError);

    if (status === 0 || name === "AbortError" || name === "AuthRetryableFetchError") {
      return true;
    }

    if (
      status === 400 ||
      status === 401 ||
      status === 403 ||
      status === 404 ||
      name === "AuthSessionMissingError" ||
      name === "AuthInvalidJwtError" ||
      name === "AuthInvalidCredentialsError" ||
      code === "PGRST301" ||
      code === "PGRST302" ||
      code === "42501"
    ) {
      return false;
    }

    if (status === 408 || status === 429 || (status !== null && status >= 500)) {
      return true;
    }

    if (name === "AuthApiError" || isAuthError) {
      return false;
    }

    if (
      msgLower.includes("jwt") ||
      msgLower.includes("session missing") ||
      msgLower.includes("invalid refresh token") ||
      msgLower.includes("refresh token not found") ||
      msgLower.includes("invalid token")
    ) {
      return false;
    }
  }

  return isNetworkError(error);
}

async function verifyAuthenticatedAccountSession(
  expectedAccountId: string,
  options?: { skipRemoteUserCheck?: boolean }
): Promise<
  | { authenticated: true }
  | { authenticated: false; reason: "unauthenticated" | "account_mismatch" | "network" }
> {
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) {
      if (isAuthVerificationTransportError(error)) {
        return { authenticated: false, reason: "network" };
      }
      return { authenticated: false, reason: "unauthenticated" };
    }

    const activeSession = data?.session;
    if (!activeSession || !activeSession.access_token || !activeSession.user?.id) {
      return { authenticated: false, reason: "unauthenticated" };
    }

    if (activeSession.user.id !== expectedAccountId) {
      return { authenticated: false, reason: "account_mismatch" };
    }

    if (isSessionLocallyExpired(activeSession)) {
      return { authenticated: false, reason: "unauthenticated" };
    }

    if (!options?.skipRemoteUserCheck) {
      const { data: userData, error: userError } = await supabase.auth.getUser(
        activeSession.access_token
      );
      if (userError) {
        if (isAuthVerificationTransportError(userError)) {
          return { authenticated: false, reason: "network" };
        }
        return { authenticated: false, reason: "unauthenticated" };
      }

      const verifiedUser = userData?.user;
      if (!verifiedUser?.id) {
        return { authenticated: false, reason: "unauthenticated" };
      }

      if (verifiedUser.id !== activeSession.user.id || verifiedUser.id !== expectedAccountId) {
        return { authenticated: false, reason: "account_mismatch" };
      }
    }

    return { authenticated: true };
  } catch (err) {
    if (isAuthVerificationTransportError(err)) {
      return { authenticated: false, reason: "network" };
    }
    return { authenticated: false, reason: "unauthenticated" };
  }
}

async function safeRequeueClaimedExpense(
  accountId: string,
  expenseId: string,
  note?: string
): Promise<boolean> {
  try {
    const res = await requeueClaimedExpenseToPending(accountId, expenseId, note);
    return res.requeued;
  } catch (err) {
    if (__DEV__) {
      console.warn("[SyncService] Failed to requeue claimed expense:", err);
    }
    return false;
  }
}

async function processSingleQueuedExpense(
  accountId: string,
  localExpenseId: string,
  runGeneration: number,
  allowFailedRetry: boolean,
  abortSignal: AbortSignal
): Promise<{
  outcome: SyncExpenseOutcome;
  stopReason?: "transient_error" | "auth_error" | "sqlite_error" | "cancelled" | "account_mismatch";
}> {
  if (abortSignal.aborted || isRunCancelled(accountId, runGeneration)) {
    return {
      outcome: { localExpenseId, outcome: "cancelled" },
      stopReason: "cancelled"
    };
  }

  const sessionCheck = await verifyAuthenticatedAccountSession(accountId, {
    skipRemoteUserCheck: true
  });
  if (!sessionCheck.authenticated) {
    const isNet = sessionCheck.reason === "network";
    return {
      outcome: {
        localExpenseId,
        outcome: "skipped",
        failureKind: isNet ? "network" : "auth_expired"
      },
      stopReason:
        sessionCheck.reason === "account_mismatch"
          ? "account_mismatch"
          : isNet
            ? "transient_error"
            : "auth_error"
    };
  }

  if (abortSignal.aborted || isRunCancelled(accountId, runGeneration)) {
    return {
      outcome: { localExpenseId, outcome: "cancelled" },
      stopReason: "cancelled"
    };
  }

  const claimResult = await claimPendingExpenseForSync(accountId, localExpenseId, {
    allowFailedRetry
  });

  if (!claimResult.claimed) {
    return {
      outcome: {
        localExpenseId,
        outcome: claimResult.reason === "ALREADY_SYNCED" ? "already_synced" : "skipped"
      }
    };
  }

  addActiveClaim(accountId, claimResult.expense.id);

  try {
    const localValidation = validateLocalExpenseForRpc(
      accountId,
      claimResult.expense,
      claimResult.splits
    );
    if (!localValidation.valid) {
      await markOfflineExpenseSyncFailed(
        accountId,
        claimResult.expense.id,
        localValidation.message
      );
      if (!isRunCancelled(accountId, runGeneration)) {
        emitSyncEvent({
          type: "item_failed",
          accountId,
          localExpenseId: claimResult.expense.id,
          isSyncing: true,
          failureKind: "validation",
          message: localValidation.message
        });
      }
      return {
        outcome: {
          localExpenseId: claimResult.expense.id,
          outcome: "failed",
          failureKind: "validation",
          message: localValidation.message
        }
      };
    }

    if (abortSignal.aborted || isRunCancelled(accountId, runGeneration)) {
      await safeRequeueClaimedExpense(accountId, claimResult.expense.id);
      return {
        outcome: { localExpenseId: claimResult.expense.id, outcome: "cancelled" },
        stopReason: "cancelled"
      };
    }

    if (!isRunCancelled(accountId, runGeneration)) {
      emitSyncEvent({
        type: "item_syncing",
        accountId,
        localExpenseId: claimResult.expense.id,
        isSyncing: true
      });
    }

    const clientId = (claimResult.expense.local_id ?? claimResult.expense.id).trim();
    const createdAt = claimResult.expense.created_offline_at ?? claimResult.expense.created_at;
    const normalizedAmount = roundToTwoDecimals(claimResult.expense.amount);
    const rpcPayload = {
      p_client_id: clientId,
      p_group_id: claimResult.expense.group_id,
      p_title: claimResult.expense.title.trim(),
      p_amount: normalizedAmount,
      p_notes: claimResult.expense.notes?.trim() || null,
      p_created_at: createdAt,
      p_splits: claimResult.splits.map((s) => ({
        user_id: s.user_id,
        amount_owed: roundToTwoDecimals(s.amount_owed)
      }))
    };

    let rpcData: unknown = null;
    let rpcError: unknown = null;
    let rpcHttpStatus: number | null = null;

    try {
      const rpcQuery = supabase.rpc("sync_offline_expense", rpcPayload) as unknown as {
        abortSignal?: (signal: AbortSignal) => unknown;
      };
      const awaitedQuery =
        rpcQuery && typeof rpcQuery.abortSignal === "function"
          ? rpcQuery.abortSignal(abortSignal)
          : rpcQuery;
      const response = (await awaitedQuery) as {
        data?: unknown;
        error?: unknown;
        status?: number;
      };
      rpcData = response?.data ?? null;
      rpcError = response?.error ?? null;
      rpcHttpStatus = typeof response?.status === "number" ? response.status : null;
    } catch (thrownErr) {
      rpcError = thrownErr;
    }

    if (rpcError) {
      if (abortSignal.aborted || isRunCancelled(accountId, runGeneration)) {
        await safeRequeueClaimedExpense(accountId, claimResult.expense.id);
        return {
          outcome: { localExpenseId: claimResult.expense.id, outcome: "cancelled" },
          stopReason: "cancelled"
        };
      }

      const classified = classifySyncError(rpcError, rpcHttpStatus);

      if (classified.isTransient) {
        await safeRequeueClaimedExpense(accountId, claimResult.expense.id);
        if (!isRunCancelled(accountId, runGeneration)) {
          emitSyncEvent({
            type: "item_requeued",
            accountId,
            localExpenseId: claimResult.expense.id,
            isSyncing: !classified.shouldStopBatch,
            failureKind: classified.kind,
            message: classified.safeMessage
          });
        }
        return {
          outcome: {
            localExpenseId: claimResult.expense.id,
            outcome: isRunCancelled(accountId, runGeneration) ? "cancelled" : "requeued",
            failureKind: classified.kind,
            message: classified.safeMessage
          },
          stopReason: isRunCancelled(accountId, runGeneration)
            ? "cancelled"
            : classified.kind === "auth_expired"
              ? "auth_error"
              : "transient_error"
        };
      }

      await markOfflineExpenseSyncFailed(
        accountId,
        claimResult.expense.id,
        classified.safeMessage
      );
      emitSyncEvent({
        type: "item_failed",
        accountId,
        localExpenseId: claimResult.expense.id,
        isSyncing: true,
        failureKind: classified.kind,
        message: classified.safeMessage
      });
      return {
        outcome: {
          localExpenseId: claimResult.expense.id,
          outcome: "failed",
          failureKind: classified.kind,
          message: classified.safeMessage
        }
      };
    }

    // Validate RPC payload before local SQLite replacement
    const parsedResponse = parseAndValidateRpcResponse(
      rpcData,
      claimResult.expense,
      claimResult.splits
    );
    if (!parsedResponse.valid) {
      if (isRunCancelled(accountId, runGeneration)) {
        await safeRequeueClaimedExpense(accountId, claimResult.expense.id);
        return {
          outcome: { localExpenseId: claimResult.expense.id, outcome: "cancelled" },
          stopReason: "cancelled"
        };
      }

      await markOfflineExpenseSyncFailed(
        accountId,
        claimResult.expense.id,
        parsedResponse.message
      );
      emitSyncEvent({
        type: "item_failed",
        accountId,
        localExpenseId: claimResult.expense.id,
        isSyncing: true,
        failureKind: "validation",
        message: parsedResponse.message
      });
      return {
        outcome: {
          localExpenseId: claimResult.expense.id,
          outcome: "failed",
          failureKind: "validation",
          message: parsedResponse.message
        }
      };
    }

    // Abort local completion + UI notifications if account switched or sync was cancelled mid-RPC.
    // The server commit stays intact and idempotent under (paid_by, p_client_id).
    if (isRunCancelled(accountId, runGeneration)) {
      await safeRequeueClaimedExpense(accountId, claimResult.expense.id);
      return {
        outcome: {
          localExpenseId: claimResult.expense.id,
          serverExpenseId: parsedResponse.data.expense_id,
          outcome: "cancelled"
        },
        stopReason: "cancelled"
      };
    }

    const completionInput: CompleteOfflineExpenseSyncInput = {
      localExpenseId: claimResult.expense.id,
      serverExpense: {
        id: parsedResponse.data.expense_id,
        group_id: claimResult.expense.group_id,
        title: claimResult.expense.title.trim(),
        amount: normalizedAmount,
        paid_by: claimResult.expense.paid_by,
        notes: claimResult.expense.notes?.trim() || null,
        created_at: parsedResponse.data.created_at
      },
      serverSplits: parsedResponse.data.splits.map((s) => ({
        id: s.id,
        user_id: s.user_id,
        amount_owed:
          typeof s.amount_owed === "number" ? s.amount_owed : parseFloat(String(s.amount_owed))
      }))
    };

    try {
      const completed = await completeOfflineExpenseSync(accountId, completionInput);
      if (!completed.completed || !completed.expense) {
        throw new Error("Local completion returned an incomplete result.");
      }

      if (!isRunCancelled(accountId, runGeneration)) {
        emitSyncEvent({
          type: "item_synced",
          accountId,
          localExpenseId: claimResult.expense.id,
          serverExpenseId: completed.expense.id,
          isSyncing: true
        });
        void enqueueAndAttemptExpensePushDispatch(
          accountId,
          completed.expense.id,
          "offline_sync"
        ).catch(() => {});
      }

      return {
        outcome: {
          localExpenseId: claimResult.expense.id,
          serverExpenseId: completed.expense.id,
          outcome: completed.alreadySynced ? "already_synced" : "synced"
        }
      };
    } catch (sqliteErr) {
      if (__DEV__) {
        console.warn("[SyncService] Local completion failed after RPC commit:", sqliteErr);
      }
      const sqliteMsg =
        "Expense synced to server, but local cache update failed. Will finish automatically on next sync.";
      await safeRequeueClaimedExpense(accountId, claimResult.expense.id);
      if (!isRunCancelled(accountId, runGeneration)) {
        emitSyncEvent({
          type: "item_requeued",
          accountId,
          localExpenseId: claimResult.expense.id,
          serverExpenseId: parsedResponse.data.expense_id,
          isSyncing: false,
          failureKind: "sqlite_completion_error",
          message: sqliteMsg
        });
      }
      return {
        outcome: {
          localExpenseId: claimResult.expense.id,
          serverExpenseId: parsedResponse.data.expense_id,
          outcome: "requeued",
          failureKind: "sqlite_completion_error",
          message: sqliteMsg
        },
        stopReason: "sqlite_error"
      };
    }
  } finally {
    removeActiveClaim(accountId, claimResult.expense.id);
  }
}

async function executeSyncQueuePass(
  accountId: string,
  options: {
    includeFailed: boolean;
    batchSize: number;
    targetExpenseId?: string;
    allowFailedRetryForTarget?: boolean;
  },
  runGeneration: number
): Promise<SyncRunResult> {
  const results: SyncExpenseOutcome[] = [];
  let haltedReason: SyncRunResult["haltedReason"] = "completed";
  let syncedCount = 0;
  let failedCount = 0;
  let requeuedCount = 0;
  let skippedCount = 0;
  let hasMorePending = false;

  if (isRunCancelled(accountId, runGeneration)) {
    return makeCancelledRunResult(accountId);
  }

  const runController = new AbortController();
  activeControllersByAccount.set(accountId, {
    controller: runController,
    generation: runGeneration
  });

  try {
    if (isRunCancelled(accountId, runGeneration)) {
      runController.abort();
      return makeCancelledRunResult(accountId);
    }

    const initialSessionCheck = await verifyAuthenticatedAccountSession(accountId);
    if (isRunCancelled(accountId, runGeneration)) {
      return makeCancelledRunResult(accountId);
    }

    if (!initialSessionCheck.authenticated) {
      return {
        accountId,
        ran: false,
        cancelled: isRunCancelled(accountId, runGeneration),
        haltedReason:
          initialSessionCheck.reason === "account_mismatch"
            ? "account_mismatch"
            : initialSessionCheck.reason === "network"
              ? "transient_error"
              : "unauthenticated",
        attempted: 0,
        syncedCount: 0,
        failedCount: 0,
        requeuedCount: 0,
        skippedCount: 0,
        hasMorePending: false,
        results: []
      };
    }

    emitSyncEvent({
      type: "started",
      accountId,
      isSyncing: true
    });

    // Recover any stale syncing rows for this account left by an aborted session
    // while excluding any claims tracked active in-process.
    const activeIds = Array.from(activeClaimedByAccount.get(accountId) ?? []);
    await resetStaleSyncingExpenses(accountId, activeIds);

    let queueIds: string[] = [];
    if (options.targetExpenseId) {
      queueIds = [options.targetExpenseId];
    } else {
      const queuedItems = await getSyncQueueExpensesForAccount(accountId, {
        includeFailed: options.includeFailed
      });
      hasMorePending = queuedItems.length > options.batchSize;
      queueIds = queuedItems.slice(0, options.batchSize).map((item) => item.expense.id);
    }

    for (const expenseId of queueIds) {
      const { outcome, stopReason } = await processSingleQueuedExpense(
        accountId,
        expenseId,
        runGeneration,
        options.targetExpenseId ? Boolean(options.allowFailedRetryForTarget) : options.includeFailed,
        runController.signal
      );
      results.push(outcome);

      if (outcome.outcome === "synced" || outcome.outcome === "already_synced") {
        syncedCount += 1;
      } else if (outcome.outcome === "failed") {
        failedCount += 1;
      } else if (outcome.outcome === "requeued") {
        requeuedCount += 1;
      } else if (outcome.outcome === "skipped") {
        skippedCount += 1;
      }

      if (stopReason) {
        haltedReason = stopReason;
        hasMorePending = true;
        break;
      }
    }

    return {
      accountId,
      ran: true,
      cancelled: haltedReason === "cancelled" || isRunCancelled(accountId, runGeneration),
      haltedReason,
      attempted: results.length,
      syncedCount,
      failedCount,
      requeuedCount,
      skippedCount,
      hasMorePending,
      results
    };
  } finally {
    const activeCtrl = activeControllersByAccount.get(accountId);
    if (activeCtrl?.controller === runController) {
      activeControllersByAccount.delete(accountId);
    }
    if (!isRunCancelled(accountId, runGeneration)) {
      emitSyncEvent({
        type: "finished",
        accountId,
        isSyncing: false
      });
    }
  }
}

function makeCancelledRunResult(accountId: string): SyncRunResult {
  return {
    accountId,
    ran: false,
    cancelled: true,
    haltedReason: "cancelled",
    attempted: 0,
    syncedCount: 0,
    failedCount: 0,
    requeuedCount: 0,
    skippedCount: 0,
    hasMorePending: false,
    results: []
  };
}

/**
 * Synchronizes queued offline expenses for an account sequentially in FIFO order.
 * Enforces single-flight execution per account within the same cancellation generation.
 */
export async function syncPendingExpensesForAccount(
  accountId: string,
  options?: SyncRunOptions
): Promise<SyncRunResult> {
  const trimmedAccountId = accountId?.trim();
  if (!trimmedAccountId) {
    return {
      accountId: "",
      ran: false,
      cancelled: false,
      haltedReason: "unauthenticated",
      attempted: 0,
      syncedCount: 0,
      failedCount: 0,
      requeuedCount: 0,
      skippedCount: 0,
      hasMorePending: false,
      results: []
    };
  }

  const callerGeneration = getAccountGeneration(trimmedAccountId);
  const includeFailed = Boolean(options?.includeFailed);

  while (true) {
    const existing = activeSyncPromises.get(trimmedAccountId);
    if (!existing) break;

    const existingWasCancelled = existing.generation !== getAccountGeneration(trimmedAccountId);
    const needsEscalatedRetry = includeFailed && !existing.includeFailed;

    if (!existingWasCancelled && !needsEscalatedRetry) {
      return existing.promise;
    }

    await existing.promise.catch(() => {});
    if (isRunCancelled(trimmedAccountId, callerGeneration)) {
      return makeCancelledRunResult(trimmedAccountId);
    }
  }

  if (isRunCancelled(trimmedAccountId, callerGeneration)) {
    return makeCancelledRunResult(trimmedAccountId);
  }

  const requestedBatchSize =
    typeof options?.batchSize === "number" && Number.isFinite(options.batchSize)
      ? Math.max(1, Math.min(MAX_SYNC_BATCH_SIZE, Math.floor(options.batchSize)))
      : DEFAULT_SYNC_BATCH_SIZE;

  const runPromise = executeSyncQueuePass(
    trimmedAccountId,
    {
      includeFailed,
      batchSize: requestedBatchSize
    },
    callerGeneration
  ).finally(() => {
    if (activeSyncPromises.get(trimmedAccountId)?.promise === runPromise) {
      activeSyncPromises.delete(trimmedAccountId);
    }
  });

  activeSyncPromises.set(trimmedAccountId, {
    promise: runPromise,
    includeFailed,
    generation: callerGeneration
  });
  return runPromise;
}

/**
 * Explicitly synchronizes (or retries) a single offline expense by ID.
 * If another sync pass is currently running for the account, waits for it to settle first.
 */
export async function syncExpenseById(
  accountId: string,
  expenseId: string,
  options?: { allowFailedRetry?: boolean }
): Promise<SyncRunResult> {
  const trimmedAccountId = accountId?.trim();
  const trimmedExpenseId = expenseId?.trim();
  if (!trimmedAccountId || !trimmedExpenseId) {
    return {
      accountId: trimmedAccountId || "",
      ran: false,
      cancelled: false,
      haltedReason: "unauthenticated",
      attempted: 0,
      syncedCount: 0,
      failedCount: 0,
      requeuedCount: 0,
      skippedCount: 0,
      hasMorePending: false,
      results: []
    };
  }

  const callerGeneration = getAccountGeneration(trimmedAccountId);

  while (true) {
    const existing = activeSyncPromises.get(trimmedAccountId);
    if (!existing) break;

    await existing.promise.catch(() => {});
    if (isRunCancelled(trimmedAccountId, callerGeneration)) {
      return makeCancelledRunResult(trimmedAccountId);
    }
  }

  if (isRunCancelled(trimmedAccountId, callerGeneration)) {
    return makeCancelledRunResult(trimmedAccountId);
  }

  const singleRun = executeSyncQueuePass(
    trimmedAccountId,
    {
      includeFailed: Boolean(options?.allowFailedRetry ?? true),
      batchSize: 1,
      targetExpenseId: trimmedExpenseId,
      allowFailedRetryForTarget: options?.allowFailedRetry ?? true
    },
    callerGeneration
  ).finally(() => {
    if (activeSyncPromises.get(trimmedAccountId)?.promise === singleRun) {
      activeSyncPromises.delete(trimmedAccountId);
    }
  });

  activeSyncPromises.set(trimmedAccountId, {
    promise: singleRun,
    includeFailed: true,
    generation: callerGeneration
  });
  return singleRun;
}
