import AsyncStorage from "@react-native-async-storage/async-storage";
import { isNetworkError, isSessionLocallyExpired, supabase } from "../lib/supabase";
import {
  getExpoPushTokenSafely,
  isPushNotificationDeviceSupported
} from "./pushNotificationClient";

export const PUSH_TOKEN_REGISTRATION_STORAGE_KEY = "@budgetbuddy_push_token_registration";

type CachedPushRegistration = {
  accountId: string;
  token: string;
  platform: "android" | "ios";
};

export type PushTokenRegistrationStatus =
  | "registered"
  | "already_registered"
  | "skipped_unsupported"
  | "skipped_permission"
  | "skipped_unauthenticated"
  | "skipped_stale"
  | "unavailable"
  | "token_error"
  | "network_error"
  | "failed";

export type PushTokenRegistrationResult = {
  ok: boolean;
  registered: boolean;
  status: PushTokenRegistrationStatus;
  error: string | null;
};

export type PushTokenUnregisterStatus =
  | "deleted"
  | "no_token"
  | "unauthenticated"
  | "network_error"
  | "failed";

export type PushTokenUnregisterResult = {
  ok: boolean;
  removed: boolean;
  status: PushTokenUnregisterStatus;
  residualRisk: boolean;
  error: string | null;
};

const registeredTokenByAccount = new Map<string, { token: string; platform: "android" | "ios" }>();
const activeRegistrationPromises = new Map<
  string,
  { promise: Promise<PushTokenRegistrationResult>; generation: number }
>();
const accountTokenGenerations = new Map<string, number>();

function getTokenGeneration(accountId: string): number {
  return accountTokenGenerations.get(accountId) ?? 0;
}

function bumpTokenGeneration(accountId: string): number {
  const next = getTokenGeneration(accountId) + 1;
  accountTokenGenerations.set(accountId, next);
  return next;
}

async function readPersistedRegistration(): Promise<CachedPushRegistration | null> {
  try {
    const raw = await AsyncStorage.getItem(PUSH_TOKEN_REGISTRATION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedPushRegistration> | null;
    if (
      !parsed ||
      typeof parsed.accountId !== "string" ||
      typeof parsed.token !== "string" ||
      (parsed.platform !== "android" && parsed.platform !== "ios")
    ) {
      return null;
    }
    return {
      accountId: parsed.accountId,
      token: parsed.token,
      platform: parsed.platform
    };
  } catch {
    return null;
  }
}

async function persistRegistration(entry: CachedPushRegistration): Promise<void> {
  try {
    await AsyncStorage.setItem(PUSH_TOKEN_REGISTRATION_STORAGE_KEY, JSON.stringify(entry));
  } catch {
    // Non-fatal; in-memory map still prevents duplicate RPC calls in this session
  }
}

async function clearPersistedRegistrationIfAccount(accountId: string): Promise<void> {
  try {
    const persisted = await readPersistedRegistration();
    if (persisted && persisted.accountId === accountId) {
      await AsyncStorage.removeItem(PUSH_TOKEN_REGISTRATION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage cleanup error
  }
}

export function clearInMemoryPushTokenCache(accountId?: string): void {
  if (accountId?.trim()) {
    const scopedId = accountId.trim();
    registeredTokenByAccount.delete(scopedId);
    bumpTokenGeneration(scopedId);
    return;
  }
  registeredTokenByAccount.clear();
  for (const key of accountTokenGenerations.keys()) {
    bumpTokenGeneration(key);
  }
}

async function hasMatchingActiveSession(expectedAccountId: string): Promise<boolean> {
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error || !data?.session) return false;
    const session = data.session;
    if (!session.access_token || session.user?.id !== expectedAccountId) {
      return false;
    }
    if (isSessionLocallyExpired(session)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Registers the current device's Expo push token for the verified authenticated `accountId`.
 * Coalesces concurrent calls, avoids duplicate RPC calls when unchanged, and never logs tokens.
 */
export async function registerDevicePushTokenForAccount(
  accountId: string,
  options?: {
    requestPermission?: boolean;
    force?: boolean;
    shouldCommit?: () => boolean;
  }
): Promise<PushTokenRegistrationResult> {
  const scopedId = accountId?.trim();
  if (!scopedId) {
    return {
      ok: false,
      registered: false,
      status: "skipped_unauthenticated",
      error: "Account ID is required to register a push token."
    };
  }

  while (true) {
    const existingEntry = activeRegistrationPromises.get(scopedId);
    if (!existingEntry) break;
    if (existingEntry.generation === getTokenGeneration(scopedId) && !options?.force) {
      return existingEntry.promise;
    }
    await existingEntry.promise.catch(() => {});
    if (activeRegistrationPromises.get(scopedId)?.promise === existingEntry.promise) {
      activeRegistrationPromises.delete(scopedId);
    }
  }

  const startGeneration = getTokenGeneration(scopedId);
  const isStillCurrent = (): boolean =>
    getTokenGeneration(scopedId) === startGeneration &&
    (options?.shouldCommit ? options.shouldCommit() : true);

  const rawPromise = (async (): Promise<PushTokenRegistrationResult> => {
    try {
      const support = isPushNotificationDeviceSupported();
      if (!support.supported || (support.platform !== "android" && support.platform !== "ios")) {
        return {
          ok: true,
          registered: false,
          status: "skipped_unsupported",
          error: null
        };
      }

      if (!isStillCurrent() || !(await hasMatchingActiveSession(scopedId))) {
        return {
          ok: false,
          registered: false,
          status: isStillCurrent() ? "skipped_unauthenticated" : "skipped_stale",
          error: null
        };
      }

      const tokenResult = await getExpoPushTokenSafely({
        requestPermission: Boolean(options?.requestPermission)
      });

      if (!isStillCurrent()) {
        return {
          ok: false,
          registered: false,
          status: "skipped_stale",
          error: null
        };
      }

      if (!tokenResult.ok || !tokenResult.token) {
        const mappedStatus: PushTokenRegistrationStatus =
          tokenResult.status === "unsupported_device"
            ? "skipped_unsupported"
            : tokenResult.status === "permission_denied" ||
                tokenResult.status === "permission_undetermined"
              ? "skipped_permission"
              : tokenResult.status === "unavailable"
                ? "unavailable"
                : "token_error";
        return {
          ok: mappedStatus === "skipped_unsupported" || mappedStatus === "skipped_permission",
          registered: false,
          status: mappedStatus,
          error: tokenResult.message
        };
      }

      const platform = support.platform;
      const token = tokenResult.token;

      if (!options?.force) {
        const inMemory = registeredTokenByAccount.get(scopedId);
        if (inMemory && inMemory.token === token && inMemory.platform === platform) {
          return {
            ok: true,
            registered: true,
            status: "already_registered",
            error: null
          };
        }

        const persisted = await readPersistedRegistration();
        if (!isStillCurrent()) {
          return {
            ok: false,
            registered: false,
            status: "skipped_stale",
            error: null
          };
        }
        if (
          persisted &&
          persisted.accountId === scopedId &&
          persisted.token === token &&
          persisted.platform === platform
        ) {
          registeredTokenByAccount.set(scopedId, { token, platform });
          return {
            ok: true,
            registered: true,
            status: "already_registered",
            error: null
          };
        }
      }

      if (!isStillCurrent() || !(await hasMatchingActiveSession(scopedId))) {
        return {
          ok: false,
          registered: false,
          status: isStillCurrent() ? "skipped_unauthenticated" : "skipped_stale",
          error: null
        };
      }

      const { error } = await supabase.rpc("upsert_device_push_token", {
        p_token: token,
        p_platform: platform
      });

      if (error) {
        return {
          ok: false,
          registered: false,
          status: isNetworkError(error) ? "network_error" : "failed",
          error: error.message || "Failed to register device push token."
        };
      }

      if (!isStillCurrent()) {
        // Stale after RPC completed; do not cache locally under stale state
        return {
          ok: false,
          registered: false,
          status: "skipped_stale",
          error: null
        };
      }

      registeredTokenByAccount.set(scopedId, { token, platform });
      await persistRegistration({ accountId: scopedId, token, platform });

      return {
        ok: true,
        registered: true,
        status: "registered",
        error: null
      };
    } catch (err: any) {
      return {
        ok: false,
        registered: false,
        status: isNetworkError(err) ? "network_error" : "failed",
        error: err?.message || "Failed to register device push token."
      };
    }
  })();

  const promise = rawPromise.finally(() => {
    if (activeRegistrationPromises.get(scopedId)?.promise === promise) {
      activeRegistrationPromises.delete(scopedId);
    }
  });

  activeRegistrationPromises.set(scopedId, { promise, generation: startGeneration });
  return promise;
}

/**
 * Unregisters only the current device's push token for `accountId` while the Supabase session is still active.
 * Honest reporting: never reports `removed: true` if offline, unauthenticated, or the RPC fails.
 */
export async function unregisterCurrentDevicePushTokenForAccount(
  accountId: string
): Promise<PushTokenUnregisterResult> {
  const scopedId = accountId?.trim();
  if (!scopedId) {
    return {
      ok: true,
      removed: false,
      status: "no_token",
      residualRisk: false,
      error: null
    };
  }

  bumpTokenGeneration(scopedId);

  const candidateTokens = new Set<string>();
  const inMemory = registeredTokenByAccount.get(scopedId);
  if (inMemory?.token) {
    candidateTokens.add(inMemory.token);
  }

  const persisted = await readPersistedRegistration();
  if (persisted && persisted.accountId === scopedId && persisted.token) {
    candidateTokens.add(persisted.token);
  }

  if (candidateTokens.size === 0) {
    const liveToken = await getExpoPushTokenSafely({ requestPermission: false });
    if (liveToken.ok && liveToken.token) {
      candidateTokens.add(liveToken.token);
    }
  }

  if (candidateTokens.size === 0) {
    registeredTokenByAccount.delete(scopedId);
    return {
      ok: true,
      removed: false,
      status: "no_token",
      residualRisk: false,
      error: null
    };
  }

  if (!(await hasMatchingActiveSession(scopedId))) {
    return {
      ok: false,
      removed: false,
      status: "unauthenticated",
      residualRisk: true,
      error: "No active session is available to remove the device push token remotely."
    };
  }

  let removedAny = false;
  for (const token of candidateTokens) {
    try {
      const { data, error } = await supabase.rpc("delete_device_push_token", {
        p_token: token
      });
      if (error) {
        return {
          ok: false,
          removed: false,
          status: isNetworkError(error) ? "network_error" : "failed",
          residualRisk: true,
          error: error.message || "Failed to remove device push token remotely."
        };
      }
      if (data === true) {
        removedAny = true;
      }
    } catch (err: any) {
      return {
        ok: false,
        removed: false,
        status: isNetworkError(err) ? "network_error" : "failed",
        residualRisk: true,
        error: err?.message || "Failed to remove device push token remotely."
      };
    }
  }

  registeredTokenByAccount.delete(scopedId);
  await clearPersistedRegistrationIfAccount(scopedId);

  return {
    ok: true,
    removed: removedAny,
    status: "deleted",
    residualRisk: false,
    error: null
  };
}
