import type { ExpenseSyncStatus } from "../db";
import type { SyncRunResult } from "../services/syncService";

export const SAFE_GENERIC_SYNC_ERROR =
  "Could not sync this expense yet. Check your connection or group access and try again.";

const MAX_DISPLAY_ERROR_LENGTH = 180;

const KNOWN_SAFE_ERRORS = new Set([
  "Sync conflict: this offline expense conflicts with an existing synced record.",
  "Expense details failed server validation and could not be synced.",
  "This group no longer exists or is inaccessible to your account.",
  "One or more split participants are no longer members of this group.",
  "Group or participant membership could not be verified on the server.",
  "Session expired. Sign in again to synchronize pending expenses.",
  "You no longer have permission to add or sync expenses in this group.",
  "Synchronization was blocked by server permissions.",
  "Synchronization was blocked by server authorization.",
  "Server is temporarily unavailable. Sync will retry automatically.",
  "Synchronization failed due to a server error.",
  "Network connection unavailable. Pending expenses remain queued on this device.",
  "Sync request timed out. It will retry automatically when connection stabilizes.",
  "Expense synced to server, but local cache update failed. Will finish automatically on next sync.",
  "Pending expense creator does not match the signed-in account.",
  "Pending expense is missing a local client identifier.",
  "Pending expense is missing a group identifier.",
  "Expense title cannot be empty.",
  "Expense amount must be a positive number.",
  "Expense amount must be greater than zero.",
  "At least one participant split is required.",
  "Participant splits contain invalid or duplicate users.",
  "Participant split amounts must be non-negative.",
  "Expense split total does not equal the normalized expense amount."
]);

const SENSITIVE_OR_RAW_PATTERN =
  /(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|bearer\s+\S+|\bat\s+\S+\(|\bnode_modules\b|\.tsx?:\d+|sqlstate|pgrst\d*|sqlite_|cached_expenses|cached_expense_splits|\bselect\s+.+\bfrom\b|\binsert\s+into\b|\bupdate\s+\S+\s+set\b|\bdelete\s+from\b|row-level security|violates\s+\S+\s+constraint|\bhttps?:\/\/|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\bdetail:\s|\bhint:\s)/i;

/**
 * Produces a concise, safe user-facing sync error without altering the raw SQLite value.
 * Filters out raw SQL, stack traces, URLs, UUIDs, and tokens.
 */
export function formatUserSyncError(rawError?: string | null): string {
  if (!rawError || typeof rawError !== "string") {
    return SAFE_GENERIC_SYNC_ERROR;
  }

  const collapsed = rawError.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return SAFE_GENERIC_SYNC_ERROR;
  }

  if (KNOWN_SAFE_ERRORS.has(collapsed)) {
    return collapsed;
  }

  const lower = collapsed.toLowerCase();

  if (SENSITIVE_OR_RAW_PATTERN.test(collapsed) || lower.startsWith("error:")) {
    if (lower.includes("jwt") || lower.includes("session") || lower.includes("not authenticated")) {
      return "Session expired. Sign in again to synchronize this expense.";
    }
    if (lower.includes("row-level security") || lower.includes("permission") || lower.includes("not a member")) {
      return "You no longer have permission to sync expenses in this group.";
    }
    if (lower.includes("idempotency")) {
      return "Sync conflict: this offline expense conflicts with an existing synced record.";
    }
    if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("abort")) {
      return "Sync request timed out. Check your connection and try again.";
    }
    if (lower.includes("network") || lower.includes("fetch")) {
      return "Network connection unavailable. Check your connection and try again.";
    }
    if (lower.includes("constraint") || lower.includes("validation")) {
      return "Expense details failed validation and could not be synced.";
    }
    return SAFE_GENERIC_SYNC_ERROR;
  }

  if (collapsed.length > MAX_DISPLAY_ERROR_LENGTH) {
    return `${collapsed.slice(0, MAX_DISPLAY_ERROR_LENGTH - 3)}...`;
  }

  return collapsed;
}

export type RetryEligibilityResult =
  | { allowed: true }
  | { allowed: false; title: string; message: string };

export function validateManualRetryEligibility(params: {
  accountId?: string | null;
  paidBy?: string | null;
  syncStatus?: ExpenseSyncStatus | null;
  isLoggingOut?: boolean;
  isSessionExpiredOffline?: boolean;
  isOffline?: boolean;
}): RetryEligibilityResult {
  const { accountId, paidBy, syncStatus, isLoggingOut, isSessionExpiredOffline, isOffline } = params;

  if (!accountId?.trim()) {
    return {
      allowed: false,
      title: "Sign In Required",
      message: "You must be signed in to retry syncing an expense."
    };
  }
  if (!paidBy || paidBy !== accountId) {
    return {
      allowed: false,
      title: "Permission Denied",
      message: "Only the expense creator can manually retry syncing this expense."
    };
  }
  if (syncStatus === "syncing") {
    return {
      allowed: false,
      title: "Sync in Progress",
      message: "This expense is currently syncing. Please wait a moment."
    };
  }
  if (syncStatus === "synced") {
    return {
      allowed: false,
      title: "Already Synced",
      message: "This expense has already been synchronized."
    };
  }
  if (syncStatus !== "failed") {
    return {
      allowed: false,
      title: "Pending Sync",
      message: "Pending expenses synchronize automatically when you are online."
    };
  }
  if (isLoggingOut) {
    return {
      allowed: false,
      title: "Sign-Out in Progress",
      message: "Please wait for sign-out to finish before retrying sync."
    };
  }
  if (isSessionExpiredOffline) {
    return {
      allowed: false,
      title: "Session Expired Offline",
      message: "Connect to the internet and tap Retry or Sign In Again before syncing."
    };
  }
  if (isOffline) {
    return {
      allowed: false,
      title: "Offline Mode",
      message: "Connect to the internet to retry syncing this expense."
    };
  }

  return { allowed: true };
}

export type ManualRetryFeedback = {
  status:
    | "synced"
    | "already_synced"
    | "failed"
    | "requeued"
    | "auth_required"
    | "cancelled"
    | "busy"
    | "error";
  title?: string;
  message?: string;
  needsRefreshFromCache: boolean;
};

export function getManualRetryFeedback(
  result: SyncRunResult | null | undefined,
  thrownMessage?: string | null
): ManualRetryFeedback {
  if (!result || thrownMessage) {
    return {
      status: "error",
      title: "Retry Failed",
      message: formatUserSyncError(thrownMessage),
      needsRefreshFromCache: true
    };
  }

  const item = Array.isArray(result.results) && result.results.length > 0 ? result.results[0] : undefined;

  if (item?.outcome === "synced") {
    return {
      status: "synced",
      needsRefreshFromCache: false
    };
  }

  if (item?.outcome === "already_synced") {
    return {
      status: "already_synced",
      needsRefreshFromCache: true
    };
  }

  if (item?.outcome === "failed" || result.failedCount > 0) {
    return {
      status: "failed",
      title: "Sync Failed",
      message: formatUserSyncError(item?.message),
      needsRefreshFromCache: false
    };
  }

  if (item?.outcome === "requeued" || result.requeuedCount > 0) {
    if (item?.failureKind === "sqlite_completion_error") {
      return {
        status: "requeued",
        title: "Finishing Sync",
        message: formatUserSyncError(item.message),
        needsRefreshFromCache: false
      };
    }
    if (item?.failureKind === "auth_expired") {
      return {
        status: "auth_required",
        title: "Session Expired",
        message: "Your session expired. Sign in again to synchronize this expense.",
        needsRefreshFromCache: false
      };
    }
    return {
      status: "requeued",
      title: "Could Not Sync Yet",
      message: formatUserSyncError(
        item?.message ?? "Network connection unavailable. This expense remains saved on this device."
      ),
      needsRefreshFromCache: false
    };
  }

  if (result.cancelled || result.haltedReason === "cancelled" || item?.outcome === "cancelled") {
    return {
      status: "cancelled",
      title: "Sync Cancelled",
      message: "Synchronization was cancelled. Your expense remains saved on this device.",
      needsRefreshFromCache: true
    };
  }

  if (result.haltedReason === "already_running") {
    return {
      status: "busy",
      title: "Sync in Progress",
      message: "Synchronization is already running for this account. Please wait a moment.",
      needsRefreshFromCache: true
    };
  }

  if (
    result.haltedReason === "unauthenticated" ||
    result.haltedReason === "auth_error" ||
    result.haltedReason === "account_mismatch"
  ) {
    return {
      status: "auth_required",
      title: "Sign In Required",
      message: "Could not verify your session. Check your connection or sign in again before retrying.",
      needsRefreshFromCache: false
    };
  }

  if (result.haltedReason === "transient_error") {
    return {
      status: "requeued",
      title: "Connection Unavailable",
      message: "Could not reach the server. Check your internet connection and try again.",
      needsRefreshFromCache: true
    };
  }

  return {
    status: "already_synced",
    needsRefreshFromCache: true
  };
}
