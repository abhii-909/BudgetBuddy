import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo, { type NetInfoState } from "@react-native-community/netinfo";
import * as Linking from "expo-linking";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { AppState, Platform } from "react-native";
import { router } from "expo-router";

if (__DEV__ && typeof global !== "undefined" && !(global as any).startupStartTime) {
  (global as any).startupStartTime = Date.now();
  console.log("[BudgetBuddy] App Startup Timer Started");
}
import type { Session, User } from "@supabase/supabase-js";
import {
  beginBlockedAccountLogout,
  clearAccountDataSafely,
  endBlockedAccountLogout,
  ensureDatabaseReady,
  getProfileById,
  getSyncQueueExpensesForAccount,
  getUnsyncedExpenseSummaryForAccount,
  upsertProfile,
  waitForActiveAccountWritesToSettle,
  type UnsyncedExpenseSummary
} from "../db";
import {
  checkSupabaseReachable,
  isNetworkError,
  isSessionLocallyExpired,
  readLocalPersistedSession,
  supabase,
  SUPABASE_AUTH_STORAGE_KEY
} from "../lib/supabase";
import {
  signIn,
  signOut,
  signUp
} from "../services/authService";
import {
  cancelSyncForAccount,
  isSyncRunningForAccount,
  syncPendingExpensesForAccount,
  waitForSyncToSettleForAccount,
  type SyncRunOptions
} from "../services/syncService";
import {
  clearInMemoryPushTokenCache,
  registerDevicePushTokenForAccount,
  unregisterCurrentDevicePushTokenForAccount,
  type PushTokenUnregisterStatus
} from "../services/pushTokenService";
import {
  cancelPushDispatchForAccount,
  flushPendingPushDispatchesForAccount,
  waitForPushDispatchToSettleForAccount,
  type PushDispatchRunReason
} from "../services/pushDispatchService";

export type AuthStatus =
  | "loading"
  | "unauthenticated"
  | "local"
  | "expired_offline"
  | "authenticated";

type ProfileData = {
  full_name: string;
  email: string;
  avatar_url: string | null;
} | null;

export type LogoutBlockReason =
  | "sync_settlement_timeout"
  | "push_settlement_timeout"
  | "storage_check_failed"
  | "unsynced_expenses"
  | "local_write_in_progress"
  | "signout_failed";

export type LogoutResult = {
  error: string | null;
  blocked?: boolean;
  reason?: LogoutBlockReason;
  unsyncedCount?: number;
  pendingCount?: number;
  failedCount?: number;
  pushTokenCleanup?: PushTokenUnregisterStatus | "skipped_offline" | "timeout";
  pushTokenResidualRisk?: boolean;
};

type AuthContextValue = {
  user: User | null;
  profile: ProfileData;
  session: Session | null;
  loading: boolean;
  authStatus: AuthStatus;
  isOffline: boolean;
  isLoggingOut: boolean;
  isSessionVerified: boolean;
  isSessionExpiredOffline: boolean;
  isReadOnlyOffline: boolean;
  canCreateOfflineExpense: boolean;
  isPasswordRecovery: boolean;
  login: (email: string, password: string) => Promise<{ error: string | null }>;
  signup: (
    fullName: string,
    email: string,
    password: string
  ) => Promise<{
    error: string | null;
    isDuplicate?: boolean;
    needsConfirmation?: boolean;
  }>;
  logout: () => Promise<LogoutResult>;
  updateDisplayName: (name: string) => Promise<{ error: string | null }>;
  refreshProfile: () => Promise<void>;
  retryAuth: () => Promise<boolean>;
  markOffline: (offline: boolean) => void;
  clearPasswordRecovery: () => void;
};

type AuthProviderProps = {
  children: ReactNode;
};

const EXPIRED_REFRESH_GRACE_MS = 1500;
const FOREGROUND_SYNC_COOLDOWN_MS = 3000;
const RECONNECT_SYNC_COOLDOWN_MS = 2500;
const TOKEN_REFRESH_SYNC_COOLDOWN_MS = 10_000;
const PUSH_UNREGISTER_LOGOUT_TIMEOUT_MS = 2500;

export type NetInfoConnectivityKind = "offline" | "online_confirmed" | "unknown";

type AuthVerificationFailureKind = "network" | "invalid_credentials";

type RemoteSessionVerificationResult =
  | { verified: true; session: Session; user: User }
  | { verified: false; reason: "network" | "missing" | "invalid_credentials" };

/**
 * Distinguishes genuine transport/transient server availability issues from
 * credential/session rejections without letting "offline"/"abort" substrings
 * inside 401/403/AuthApiError/AuthSessionMissingError messages mimic network loss.
 */
function classifyAuthVerificationError(error: unknown): AuthVerificationFailureKind {
  if (!error) return "invalid_credentials";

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

    if (status === 0 || name === "AbortError") {
      return "network";
    }

    if (name === "AuthRetryableFetchError") {
      return "network";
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
      return "invalid_credentials";
    }

    if (status === 408 || status === 429 || (status !== null && status >= 500)) {
      return "network";
    }

    if (name === "AuthApiError" || isAuthError) {
      return "invalid_credentials";
    }

    if (
      msgLower.includes("jwt") ||
      msgLower.includes("session missing") ||
      msgLower.includes("invalid refresh token") ||
      msgLower.includes("refresh token not found") ||
      msgLower.includes("invalid token")
    ) {
      return "invalid_credentials";
    }
  }

  return isNetworkError(error) ? "network" : "invalid_credentials";
}

export function classifyNetInfoConnectivity(
  state: Pick<NetInfoState, "isConnected" | "isInternetReachable">
): NetInfoConnectivityKind {
  if (state.isConnected === false || state.isInternetReachable === false) {
    return "offline";
  }
  if (state.isConnected === true && state.isInternetReachable === true) {
    return "online_confirmed";
  }
  return "unknown";
}

export const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: AuthProviderProps) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<ProfileData>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [authStatus, setAuthStatus] = useState<AuthStatus>("loading");
  const [isOffline, setIsOffline] = useState(
    Platform.OS === "web" && typeof navigator !== "undefined" ? !navigator.onLine : false
  );
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState(false);

  const isMountedRef = useRef(true);
  const initialAuthDoneRef = useRef(false);
  const authStatusRef = useRef<AuthStatus>("loading");
  const isOfflineRef = useRef(isOffline);
  const currentUserRef = useRef<User | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const logoutInProgressRef = useRef(false);
  const logoutInFlightRef = useRef<Promise<LogoutResult> | null>(null);
  const activeLogoutTokenRef = useRef<symbol | null>(null);
  const inFlightProfileUserIdRef = useRef<string | null>(null);
  const syncedProfileUserIdRef = useRef<string | null>(null);
  const retryInFlightRef = useRef<Promise<boolean> | null>(null);
  const authTransitionEpochRef = useRef(0);
  const prevAuthEligibilityKeyRef = useRef<string>("");
  const prevPushRegistrationKeyRef = useRef<string>("");
  const pendingPushPermissionPromptUserIdRef = useRef<string | null>(null);
  const lastSyncCheckByAccountRef = useRef<Record<string, number>>({});
  const reconnectedWhileBackgroundedRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const updateAuthStatus = useCallback((nextStatus: AuthStatus) => {
    authStatusRef.current = nextStatus;
    if (isMountedRef.current) {
      setAuthStatus(nextStatus);
    }
  }, []);

  const markOffline = useCallback((offline: boolean) => {
    isOfflineRef.current = offline;
    if (!isMountedRef.current) return;

    setIsOffline(offline);
  }, []);

  const advanceAuthTransitionEpoch = useCallback((): number => {
    authTransitionEpochRef.current += 1;
    retryInFlightRef.current = null;
    return authTransitionEpochRef.current;
  }, []);

  const applyAuthSession = useCallback((nextSession: Session | null, nextUserOverride?: User | null) => {
    if (!isMountedRef.current) return;

    const prevUserId = currentUserRef.current?.id ?? null;
    const prevAccessToken = sessionRef.current?.access_token ?? null;
    const nextUser = nextSession?.user ?? nextUserOverride ?? null;
    const nextUserId = nextUser?.id ?? null;
    const nextAccessToken = nextSession?.access_token ?? null;

    if (prevUserId !== nextUserId || (prevAccessToken !== null && nextAccessToken === null)) {
      advanceAuthTransitionEpoch();
    }

    sessionRef.current = nextSession;
    currentUserRef.current = nextUser;

    setSession((prev) => {
      if (
        prev?.access_token === nextSession?.access_token &&
        prev?.user?.id === nextSession?.user?.id
      ) {
        return prev;
      }
      return nextSession;
    });

    setUser((prev) => {
      if (prev?.id === nextUser?.id && prev?.updated_at === nextUser?.updated_at) {
        return prev;
      }
      return nextUser;
    });

    if (!nextUser || prevUserId !== nextUser.id) {
      syncedProfileUserIdRef.current = null;
      inFlightProfileUserIdRef.current = null;
      setProfile(null);
    }
  }, [advanceAuthTransitionEpoch]);

  const isEligibleStateForAutoSync = useCallback((expectedAccountId?: string): boolean => {
    if (!isMountedRef.current || logoutInProgressRef.current) {
      return false;
    }
    if (authStatusRef.current !== "authenticated" || isOfflineRef.current) {
      return false;
    }
    if (Platform.OS !== "web" && AppState.currentState && AppState.currentState !== "active") {
      return false;
    }

    const activeUser = currentUserRef.current;
    const activeSession = sessionRef.current;
    if (!activeUser?.id || !activeSession?.access_token || activeSession.user?.id !== activeUser.id) {
      return false;
    }
    if (expectedAccountId && activeUser.id !== expectedAccountId) {
      return false;
    }

    return true;
  }, []);

  const triggerPendingSyncIfEligible = useCallback(
    async (
      reason: NonNullable<SyncRunOptions["reason"]>,
      options?: { minCooldownMs?: number; onlyIfPending?: boolean }
    ): Promise<void> => {
      if (!isEligibleStateForAutoSync()) {
        return;
      }

      const targetAccountId = currentUserRef.current?.id;
      if (!targetAccountId) {
        return;
      }

      if (isSyncRunningForAccount(targetAccountId)) {
        return;
      }

      const cooldownMs = options?.minCooldownMs ?? 0;
      const now = Date.now();
      const lastAttemptAt = lastSyncCheckByAccountRef.current[targetAccountId] ?? 0;
      if (cooldownMs > 0 && now - lastAttemptAt < cooldownMs) {
        return;
      }
      if (cooldownMs > 0) {
        lastSyncCheckByAccountRef.current[targetAccountId] = now;
      }

      const dbReady = await ensureDatabaseReady().catch(() => false);
      if (!dbReady || !isEligibleStateForAutoSync(targetAccountId)) {
        return;
      }

      if (options?.onlyIfPending) {
        const queued = await getSyncQueueExpensesForAccount(targetAccountId, {
          includeFailed: false
        }).catch(() => []);
        if (queued.length === 0 || !isEligibleStateForAutoSync(targetAccountId)) {
          return;
        }
      }

      await syncPendingExpensesForAccount(targetAccountId, {
        includeFailed: false,
        reason
      }).catch((err) => {
        if (__DEV__) {
          console.warn("[AuthContext] Auto-sync failed cleanly:", err);
        }
      });
    },
    [isEligibleStateForAutoSync]
  );

  const triggerPendingPushDispatchIfEligible = useCallback(
    async (reason: PushDispatchRunReason): Promise<void> => {
      if (!isEligibleStateForAutoSync()) {
        return;
      }

      const targetAccountId = currentUserRef.current?.id;
      if (!targetAccountId) {
        return;
      }

      const triggerEpoch = authTransitionEpochRef.current;
      const dbReady = await ensureDatabaseReady().catch(() => false);
      if (!dbReady || !isEligibleStateForAutoSync(targetAccountId)) {
        return;
      }

      await flushPendingPushDispatchesForAccount(targetAccountId, {
        reason,
        shouldContinue: () =>
          isMountedRef.current &&
          !logoutInProgressRef.current &&
          authTransitionEpochRef.current === triggerEpoch &&
          authStatusRef.current === "authenticated" &&
          !isOfflineRef.current &&
          currentUserRef.current?.id === targetAccountId
      }).catch((err) => {
        if (__DEV__) {
          console.warn("[AuthContext] Push dispatch retry failed cleanly:", err);
        }
      });
    },
    [isEligibleStateForAutoSync]
  );

  const clearInvalidLocalAuthCredentials = useCallback(async (expectedEpoch?: number) => {
    const targetEpoch = expectedEpoch ?? authTransitionEpochRef.current;
    const localSignOutResult = await supabase.auth
      .signOut({ scope: "local" })
      .catch((err) => ({ error: err ?? new Error("Local sign-out failed") }));

    if (!isMountedRef.current || authTransitionEpochRef.current !== targetEpoch) {
      return;
    }

    if (localSignOutResult?.error) {
      await AsyncStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY).catch(() => {});
      await AsyncStorage.removeItem(`${SUPABASE_AUTH_STORAGE_KEY}-user`).catch(() => {});
    }

    if (!isMountedRef.current || authTransitionEpochRef.current !== targetEpoch) {
      return;
    }

    updateAuthStatus("unauthenticated");
    applyAuthSession(null);
  }, [applyAuthSession, updateAuthStatus]);

  const verifySessionRemotely = useCallback(
    async (expectedAccountId?: string): Promise<RemoteSessionVerificationResult> => {
      try {
        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        if (sessionError) {
          return {
            verified: false,
            reason:
              classifyAuthVerificationError(sessionError) === "network"
                ? "network"
                : "invalid_credentials"
          };
        }

        const activeSession = sessionData?.session;
        if (!activeSession) {
          return { verified: false, reason: "missing" };
        }
        if (!activeSession.access_token || !activeSession.user?.id) {
          return { verified: false, reason: "invalid_credentials" };
        }
        if (expectedAccountId && activeSession.user.id !== expectedAccountId) {
          return { verified: false, reason: "invalid_credentials" };
        }

        const { data: userData, error: userError } = await supabase.auth.getUser(
          activeSession.access_token
        );
        if (userError) {
          return {
            verified: false,
            reason:
              classifyAuthVerificationError(userError) === "network"
                ? "network"
                : "invalid_credentials"
          };
        }

        const verifiedUser = userData?.user ?? null;
        if (!verifiedUser?.id) {
          return { verified: false, reason: "invalid_credentials" };
        }
        if (verifiedUser.id !== activeSession.user.id) {
          return { verified: false, reason: "invalid_credentials" };
        }
        if (expectedAccountId && verifiedUser.id !== expectedAccountId) {
          return { verified: false, reason: "invalid_credentials" };
        }

        return { verified: true, session: activeSession, user: verifiedUser };
      } catch (err) {
        return {
          verified: false,
          reason:
            classifyAuthVerificationError(err) === "network"
              ? "network"
              : "invalid_credentials"
        };
      }
    },
    []
  );

  /**
   * Ensures a user has a corresponding row in the public.profiles table,
   * caching it in SQLite and falling back to SQLite when offline.
   */
  const ensureProfile = useCallback(async (targetUser: User): Promise<ProfileData> => {
    const startEpoch = authTransitionEpochRef.current;
    const isStaleProfileOp = () =>
      !isMountedRef.current ||
      logoutInProgressRef.current ||
      authTransitionEpochRef.current !== startEpoch ||
      currentUserRef.current?.id !== targetUser.id;

    const readCachedProfile = async (): Promise<ProfileData> => {
      try {
        const cached = await getProfileById(targetUser.id, targetUser.id);
        if (!cached) return null;
        return {
          full_name: cached.full_name,
          email: cached.email,
          avatar_url: cached.avatar_url
        };
      } catch {
        return null;
      }
    };

    try {
      const { data: existing, error: selectError } = await supabase
        .from("profiles")
        .select("full_name, email, avatar_url")
        .eq("id", targetUser.id)
        .maybeSingle();

      if (isStaleProfileOp()) return null;

      if (selectError) {
        if (classifyAuthVerificationError(selectError) === "network") {
          markOffline(true);
          return readCachedProfile();
        }
        console.error("[AuthContext] Error checking profile row:", selectError.message);
        return null;
      }

      markOffline(false);
      if (authStatusRef.current === "local" && currentUserRef.current?.id === targetUser.id) {
        updateAuthStatus("authenticated");
      }

      if (existing) {
        await upsertProfile(targetUser.id, {
          id: targetUser.id,
          full_name: existing.full_name,
          email: existing.email,
          avatar_url: existing.avatar_url
        }).catch(() => {});
        return existing;
      }

      // Profile does not exist yet: create it securely as the authenticated user
      const fullName =
        targetUser.user_metadata?.full_name ||
        targetUser.email?.split("@")[0] ||
        "User";
      const email = targetUser.email || "";

      const { data: inserted, error: insertError } = await supabase
        .from("profiles")
        .insert({
          id: targetUser.id,
          full_name: fullName,
          email: email,
          avatar_url: null
        })
        .select("full_name, email, avatar_url")
        .maybeSingle();

      if (isStaleProfileOp()) return null;

      if (insertError) {
        if (classifyAuthVerificationError(insertError) === "network") {
          markOffline(true);
          return readCachedProfile();
        }
        console.error("[AuthContext] Failed to insert profile row:", insertError.message);
        return null;
      }

      if (inserted) {
        await upsertProfile(targetUser.id, {
          id: targetUser.id,
          full_name: inserted.full_name,
          email: inserted.email,
          avatar_url: inserted.avatar_url
        }).catch(() => {});
      }

      if (__DEV__) {
        console.log("[AuthContext] Profile row created for authenticated user:", targetUser.id);
      }
      return inserted;
    } catch (err) {
      if (isStaleProfileOp()) return null;
      if (classifyAuthVerificationError(err) === "network") {
        markOffline(true);
        return readCachedProfile();
      }
      console.error("[AuthContext] Unexpected error in ensureProfile:", err);
      return null;
    }
  }, [markOffline, updateAuthStatus]);

  const refreshProfile = useCallback(async (userId?: string) => {
    const targetId = userId || currentUserRef.current?.id;
    if (!targetId || logoutInProgressRef.current) return;

    const startEpoch = authTransitionEpochRef.current;
    const isStaleRefresh = () =>
      !isMountedRef.current ||
      logoutInProgressRef.current ||
      authTransitionEpochRef.current !== startEpoch ||
      currentUserRef.current?.id !== targetId;

    if (authStatusRef.current === "expired_offline") {
      try {
        const cached = await getProfileById(targetId, targetId);
        if (!isStaleRefresh() && cached) {
          setProfile({
            full_name: cached.full_name,
            email: cached.email,
            avatar_url: cached.avatar_url
          });
        }
      } catch {
        // ignore
      }
      return;
    }

    try {
      const { data, error } = await supabase
        .from("profiles")
        .select("full_name, email, avatar_url")
        .eq("id", targetId)
        .maybeSingle();

      if (isStaleRefresh()) return;
      if (error) throw error;
      markOffline(false);
      if (data) {
        if (authStatusRef.current === "local") {
          updateAuthStatus("authenticated");
        }
        syncedProfileUserIdRef.current = targetId;
        setProfile(data);
        await upsertProfile(targetId, {
          id: targetId,
          full_name: data.full_name,
          email: data.email,
          avatar_url: data.avatar_url
        }).catch(() => {});
      }
    } catch (err) {
      if (isStaleRefresh()) return;
      if (classifyAuthVerificationError(err) === "network") {
        markOffline(true);
        try {
          const cached = await getProfileById(targetId, targetId);
          if (!isStaleRefresh() && cached) {
            setProfile({
              full_name: cached.full_name,
              email: cached.email,
              avatar_url: cached.avatar_url
            });
          }
        } catch {
          // ignore
        }
      } else {
        console.error("[AuthContext] Error refreshing profile:", err);
      }
    }
  }, [markOffline, updateAuthStatus]);

  /**
   * Parses and exchanges tokens or PKCE auth codes from incoming deep links
   */
  const handleDeepLinkUrl = useCallback(async (url: string | null) => {
    if (!url || !isMountedRef.current) return;

    if (logoutInFlightRef.current) {
      await logoutInFlightRef.current.catch(() => {});
    }
    if (!isMountedRef.current || logoutInProgressRef.current) return;

    if (__DEV__) {
      console.log("[AuthContext] Received incoming deep link:", url);
    }

    try {
      // 1. Check for PKCE code in query string (e.g. ?code=...)
      if (url.includes("code=")) {
        const { data, error } = await supabase.auth.exchangeCodeForSession(url);
        if (!isMountedRef.current || logoutInProgressRef.current) return;
        if (error) {
          if (isNetworkError(error)) markOffline(true);
          console.error("[AuthContext] exchangeCodeForSession failed:", error.message);
        } else if (data.session) {
          if (__DEV__) {
            console.log("[AuthContext] Exchanged code for session");
          }
          initialAuthDoneRef.current = true;
          advanceAuthTransitionEpoch();
          markOffline(false);
          updateAuthStatus("authenticated");
          applyAuthSession(data.session);
          setLoading(false);
        }
        return;
      }

      // 2. Check for hash fragment tokens (access_token & refresh_token)
      if (url.includes("access_token=") && url.includes("refresh_token=")) {
        const fragment = url.includes("#") ? url.split("#")[1] : url.split("?")[1];
        const params = new URLSearchParams(fragment);
        const accessToken = params.get("access_token");
        const refreshToken = params.get("refresh_token");
        const type = params.get("type");

        if (accessToken && refreshToken) {
          if (type === "recovery") {
            setIsPasswordRecovery(true);
          }

          const { data, error } = await supabase.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken
          });

          if (!isMountedRef.current || logoutInProgressRef.current) return;

          if (error) {
            if (isNetworkError(error)) markOffline(true);
            if (type === "recovery") {
              setIsPasswordRecovery(false);
            }
            console.error("[AuthContext] setSession from deep link failed:", error.message);
          } else if (data.session) {
            if (__DEV__) {
              console.log("[AuthContext] Set session from deep link. Type:", type);
            }
            initialAuthDoneRef.current = true;
            advanceAuthTransitionEpoch();
            markOffline(false);
            updateAuthStatus("authenticated");
            applyAuthSession(data.session);
            setLoading(false);

            if (type === "recovery") {
              router.replace("/reset-password");
              return;
            }

            router.replace("/(tabs)/dashboard");
          }
        }
      }
    } catch (err) {
      if (isNetworkError(err)) markOffline(true);
      console.error("[AuthContext] Error processing deep link URL:", err);
    }
  }, [advanceAuthTransitionEpoch, applyAuthSession, markOffline, updateAuthStatus]);

  useEffect(() => {
    let isActive = true;

    const handleSettledGetSession = (
      localUser: User,
      result: Awaited<ReturnType<typeof supabase.auth.getSession>>
    ) => {
      if (!isActive || !isMountedRef.current) return;

      const { data, error } = result;
      if (data.session) {
        markOffline(false);
        updateAuthStatus("authenticated");
        applyAuthSession(data.session);
        return;
      }

      if (error && classifyAuthVerificationError(error) === "network") {
        markOffline(true);
        updateAuthStatus("expired_offline");
        applyAuthSession(null, localUser);
        return;
      }

      // Non-retryable error (e.g. revoked refresh token) or missing session
      updateAuthStatus("unauthenticated");
      applyAuthSession(null);
    };

    const loadSession = async () => {
      const sessionStart = Date.now();
      const loadStartEpoch = authTransitionEpochRef.current;
      try {
        // 1. Read persisted session directly from AsyncStorage (pure local, zero network)
        const localSession = await readLocalPersistedSession();

        if (!isActive || !isMountedRef.current || authTransitionEpochRef.current !== loadStartEpoch) return;

        if (__DEV__) {
          console.log(`[BudgetBuddy] Local session check took: ${Date.now() - sessionStart}ms`);
        }

        if (!localSession) {
          initialAuthDoneRef.current = true;
          updateAuthStatus("unauthenticated");
          applyAuthSession(null);
          setLoading(false);
          return;
        }

        const locallyExpired = isSessionLocallyExpired(localSession);

        if (!locallyExpired) {
          // Valid local session: render app shell immediately without waiting for network
          initialAuthDoneRef.current = true;
          updateAuthStatus("local");
          applyAuthSession(localSession);
          const postLocalEpoch = authTransitionEpochRef.current;
          setLoading(false);

          // Sync with GoTrueClient in background; preserve local user if offline
          supabase.auth
            .getSession()
            .then(({ data, error }) => {
              if (!isActive || !isMountedRef.current || authTransitionEpochRef.current !== postLocalEpoch) {
                return;
              }
              if (data.session) {
                if (data.session.user?.id === localSession.user.id) {
                  applyAuthSession(data.session);
                }
              } else if (error && classifyAuthVerificationError(error) === "network") {
                markOffline(true);
                updateAuthStatus("expired_offline");
                applyAuthSession(null, localSession.user);
              } else if (error || (!error && !data.session)) {
                updateAuthStatus("unauthenticated");
                applyAuthSession(null);
              }
            })
            .catch((err) => {
              if (!isActive || !isMountedRef.current || authTransitionEpochRef.current !== postLocalEpoch) {
                return;
              }
              if (classifyAuthVerificationError(err) === "network") {
                markOffline(true);
              }
            });
          return;
        }

        // Locally expired session: allow a short grace window for fast online refresh,
        // otherwise enter controlled offline/expired state without blocking indefinitely.
        const refreshPromise = supabase.auth.getSession();
        let settledWithinGrace = false;

        const graceResult = await Promise.race([
          refreshPromise.then((res) => {
            settledWithinGrace = true;
            return res;
          }),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), EXPIRED_REFRESH_GRACE_MS))
        ]);

        if (!isActive || !isMountedRef.current || authTransitionEpochRef.current !== loadStartEpoch) {
          return;
        }

        initialAuthDoneRef.current = true;

        if (settledWithinGrace && graceResult) {
          handleSettledGetSession(localSession.user, graceResult);
          setLoading(false);
          return;
        }

        // Timed out waiting on network refresh: enter controlled expired_offline state
        markOffline(true);
        updateAuthStatus("expired_offline");
        applyAuthSession(null, localSession.user);
        const expiredOfflineEpoch = authTransitionEpochRef.current;
        setLoading(false);

        // If the in-flight refresh completes online shortly after, promote only if state has not transitioned
        refreshPromise
          .then((res) => {
            if (
              !isActive ||
              !isMountedRef.current ||
              logoutInProgressRef.current ||
              authTransitionEpochRef.current !== expiredOfflineEpoch ||
              authStatusRef.current !== "expired_offline" ||
              currentUserRef.current?.id !== localSession.user.id
            ) {
              return;
            }
            if (res.data.session && res.data.session.user?.id === localSession.user.id) {
              handleSettledGetSession(localSession.user, res);
            }
          })
          .catch(() => {});
      } catch (err) {
        console.error("[AuthContext] Error restoring session:", err);
        if (isActive && isMountedRef.current && !initialAuthDoneRef.current) {
          initialAuthDoneRef.current = true;
          updateAuthStatus("unauthenticated");
          applyAuthSession(null);
        }
      } finally {
        if (isActive && isMountedRef.current) {
          setLoading(false);
        }
      }
    };

    void loadSession();

    // Check if app was opened via deep link
    Linking.getInitialURL()
      .then((initialUrl) => {
        if (initialUrl && isActive && isMountedRef.current) {
          void handleDeepLinkUrl(initialUrl);
        }
      })
      .catch((err) => {
        console.error("[AuthContext] Error reading initial URL:", err);
      });

    // Listen for incoming deep links while app is open / foregrounded
    const linkingSub = Linking.addEventListener("url", (event) => {
      if (isActive && isMountedRef.current) {
        void handleDeepLinkUrl(event.url);
      }
    });

    // Strictly synchronous Supabase auth state listener (no awaited DB/network calls)
    const {
      data: { subscription }
    } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (!isActive || !isMountedRef.current) return;

      if (__DEV__) {
        console.log("[AuthContext] onAuthStateChange event:", event);
      }

      if (event === "PASSWORD_RECOVERY") {
        initialAuthDoneRef.current = true;
        setIsPasswordRecovery(true);
        advanceAuthTransitionEpoch();
        markOffline(false);
        updateAuthStatus("authenticated");
        applyAuthSession(newSession);
        setLoading(false);
        router.replace("/reset-password");
        return;
      }

      if (event === "INITIAL_SESSION") {
        // GoTrueClient emits INITIAL_SESSION(null) when offline refresh fails;
        // do not clear locally preserved offline/expired user state.
        if (!newSession && (authStatusRef.current === "expired_offline" || authStatusRef.current === "local")) {
          setLoading(false);
          return;
        }
        if (initialAuthDoneRef.current) {
          setLoading(false);
          return;
        }
        initialAuthDoneRef.current = true;
        if (newSession) {
          updateAuthStatus("local");
          applyAuthSession(newSession);
        } else {
          updateAuthStatus("unauthenticated");
          applyAuthSession(null);
        }
        setLoading(false);
        return;
      }

      if (event === "SIGNED_OUT") {
        initialAuthDoneRef.current = true;
        advanceAuthTransitionEpoch();
        if (!logoutInProgressRef.current) {
          updateAuthStatus("unauthenticated");
          applyAuthSession(null);
          setLoading(false);
        }
        return;
      }

      // SIGNED_IN, TOKEN_REFRESHED, USER_UPDATED
      initialAuthDoneRef.current = true;
      if (newSession) {
        const wasAlreadyEligible =
          authStatusRef.current === "authenticated" &&
          !isOfflineRef.current &&
          currentUserRef.current?.id === newSession.user?.id &&
          Boolean(sessionRef.current?.access_token);

        if (event === "TOKEN_REFRESHED" || event === "USER_UPDATED") {
          markOffline(false);
          updateAuthStatus("authenticated");
        } else if (authStatusRef.current === "loading" || authStatusRef.current === "unauthenticated") {
          updateAuthStatus("local");
        }
        applyAuthSession(newSession);

        if (event === "TOKEN_REFRESHED" && wasAlreadyEligible) {
          void triggerPendingSyncIfEligible("auth_restored", {
            onlyIfPending: true,
            minCooldownMs: TOKEN_REFRESH_SYNC_COOLDOWN_MS
          });
          void triggerPendingPushDispatchIfEligible("auth_restored");
        }
      }
      setLoading(false);
    });

    return () => {
      isActive = false;
      linkingSub.remove();
      subscription.unsubscribe();
    };
  }, [
    advanceAuthTransitionEpoch,
    applyAuthSession,
    handleDeepLinkUrl,
    markOffline,
    triggerPendingPushDispatchIfEligible,
    triggerPendingSyncIfEligible,
    updateAuthStatus
  ]);

  useEffect(() => {
    const userId = user?.id;
    const targetUser = currentUserRef.current;

    if (!userId || !targetUser) {
      return;
    }

    // Expired offline mode: load cached profile strictly from SQLite without server queries
    if (!session) {
      if (authStatus !== "expired_offline") return;
      let cancelled = false;
      getProfileById(userId, userId)
        .then((cached) => {
          if (
            !cancelled &&
            cached &&
            isMountedRef.current &&
            currentUserRef.current?.id === userId
          ) {
            setProfile({
              full_name: cached.full_name,
              email: cached.email,
              avatar_url: cached.avatar_url
            });
          }
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }

    if (
      syncedProfileUserIdRef.current === userId ||
      inFlightProfileUserIdRef.current === userId
    ) {
      return;
    }

    let isCancelled = false;
    inFlightProfileUserIdRef.current = userId;

    const syncProfile = async () => {
      const profileStart = Date.now();
      try {
        const fetchedProfile = await ensureProfile(targetUser);
        if (
          !isCancelled &&
          isMountedRef.current &&
          currentUserRef.current?.id === userId &&
          fetchedProfile
        ) {
          if (!isOfflineRef.current) {
            syncedProfileUserIdRef.current = userId;
          }
          setProfile(fetchedProfile);
        }
        if (__DEV__) {
          console.log(`[BudgetBuddy] Profile fetch took: ${Date.now() - profileStart}ms`);
        }
      } finally {
        if (!isCancelled && inFlightProfileUserIdRef.current === userId) {
          inFlightProfileUserIdRef.current = null;
        }
      }
    };

    void syncProfile();

    return () => {
      isCancelled = true;
      if (inFlightProfileUserIdRef.current === userId) {
        inFlightProfileUserIdRef.current = null;
      }
    };
  }, [user?.id, session?.access_token, authStatus, ensureProfile]);

  const retryAuth = useCallback(async (): Promise<boolean> => {
    if (logoutInProgressRef.current) {
      return false;
    }

    if (retryInFlightRef.current) {
      return retryInFlightRef.current;
    }

    const startEpoch = authTransitionEpochRef.current;
    const startUserId = currentUserRef.current?.id ?? null;
    const startAuthStatus = authStatusRef.current;
    const wasAlreadyEligible =
      authStatusRef.current === "authenticated" &&
      !isOfflineRef.current &&
      Boolean(sessionRef.current?.access_token && currentUserRef.current?.id);
    const expectedAccountId = startUserId ?? undefined;

    const isRetryStale = (): boolean => {
      if (!isMountedRef.current || logoutInProgressRef.current) {
        return true;
      }
      if (authTransitionEpochRef.current !== startEpoch) {
        return true;
      }
      if ((currentUserRef.current?.id ?? null) !== startUserId) {
        return true;
      }
      if (startAuthStatus !== "unauthenticated" && authStatusRef.current === "unauthenticated") {
        return true;
      }
      return false;
    };

    let promise: Promise<boolean> | null = null;
    promise = (async () => {
      try {
        const reachable = await checkSupabaseReachable();
        if (isRetryStale()) {
          return false;
        }
        if (!reachable) {
          markOffline(true);
          return false;
        }

        if (authStatusRef.current === "expired_offline" || !sessionRef.current) {
          const localSession = await readLocalPersistedSession();
          if (isRetryStale()) {
            return false;
          }
          if (!localSession) {
            markOffline(false);
            updateAuthStatus("unauthenticated");
            applyAuthSession(null);
            return false;
          }
        }

        const verification = await verifySessionRemotely(expectedAccountId);
        if (isRetryStale()) {
          return false;
        }

        if (!verification.verified) {
          if (verification.reason === "network") {
            markOffline(true);
            return false;
          }

          if (isRetryStale()) {
            return false;
          }
          markOffline(false);
          if (verification.reason === "invalid_credentials") {
            await clearInvalidLocalAuthCredentials(startEpoch);
          } else {
            updateAuthStatus("unauthenticated");
            applyAuthSession(null);
          }
          return false;
        }

        if (isRetryStale()) {
          return false;
        }

        markOffline(false);
        updateAuthStatus("authenticated");
        applyAuthSession(verification.session);

        if (wasAlreadyEligible) {
          void triggerPendingSyncIfEligible("reconnect", {
            onlyIfPending: true,
            minCooldownMs: RECONNECT_SYNC_COOLDOWN_MS
          });
          void triggerPendingPushDispatchIfEligible("reconnect");
        }
        return true;
      } catch (err) {
        if (!isRetryStale() && classifyAuthVerificationError(err) === "network") {
          markOffline(true);
        }
        return false;
      } finally {
        if (retryInFlightRef.current === promise) {
          retryInFlightRef.current = null;
        }
      }
    })();

    retryInFlightRef.current = promise;
    return promise;
  }, [
    applyAuthSession,
    clearInvalidLocalAuthCredentials,
    markOffline,
    triggerPendingSyncIfEligible,
    updateAuthStatus,
    verifySessionRemotely
  ]);

  // Trigger automatic pending sync once per verified online authenticated session transition
  useEffect(() => {
    const userId = user?.id ?? "";
    const hasMatchingSession = Boolean(
      userId && sessionRef.current?.access_token && sessionRef.current.user?.id === userId
    );
    const eligible = authStatus === "authenticated" && !isOffline && hasMatchingSession;
    const nextKey = eligible
      ? `eligible:${userId}`
      : `ineligible:${authStatus}:${isOffline}:${userId}`;
    const prevKey = prevAuthEligibilityKeyRef.current;
    prevAuthEligibilityKeyRef.current = nextKey;

    if (eligible && nextKey !== prevKey) {
      const reason: NonNullable<SyncRunOptions["reason"]> =
        prevKey.includes(":local:") || prevKey.includes("unauthenticated")
          ? "auth_restored"
          : prevKey.includes("expired_offline") || prevKey.includes(":true:")
            ? "reconnect"
            : "startup";
      void triggerPendingSyncIfEligible(reason);
      void triggerPendingPushDispatchIfEligible(
        reason === "auth_restored"
          ? "auth_restored"
          : reason === "reconnect"
            ? "reconnect"
            : "startup"
      );
    }
  }, [authStatus, isOffline, user?.id, triggerPendingPushDispatchIfEligible, triggerPendingSyncIfEligible]);

  // Register device push token once per verified online authenticated session transition
  useEffect(() => {
    const userId = user?.id ?? "";
    const hasMatchingSession = Boolean(
      userId && sessionRef.current?.access_token && sessionRef.current.user?.id === userId
    );
    const eligible =
      authStatus === "authenticated" &&
      !isOffline &&
      !logoutInProgressRef.current &&
      hasMatchingSession;
    const nextKey = eligible
      ? `push_eligible:${userId}`
      : `push_ineligible:${authStatus}:${isOffline}:${isLoggingOut}:${userId}`;
    const prevKey = prevPushRegistrationKeyRef.current;
    prevPushRegistrationKeyRef.current = nextKey;

    if (eligible && nextKey !== prevKey) {
      const effectEpoch = authTransitionEpochRef.current;
      const shouldRequestPermission = pendingPushPermissionPromptUserIdRef.current === userId;
      if (shouldRequestPermission) {
        pendingPushPermissionPromptUserIdRef.current = null;
      }

      void registerDevicePushTokenForAccount(userId, {
        requestPermission: shouldRequestPermission,
        shouldCommit: () =>
          isMountedRef.current &&
          !logoutInProgressRef.current &&
          authTransitionEpochRef.current === effectEpoch &&
          authStatusRef.current === "authenticated" &&
          !isOfflineRef.current &&
          currentUserRef.current?.id === userId
      }).catch(() => {});
    }
  }, [authStatus, isOffline, isLoggingOut, user?.id]);

  // Single application-level connectivity (NetInfo / web online-offline) and AppState lifecycle owner
  useEffect(() => {
    if (Platform.OS === "web" && typeof window !== "undefined") {
      const onOnline = () => {
        if (logoutInProgressRef.current) return;
        if (isOfflineRef.current || authStatusRef.current === "expired_offline" || authStatusRef.current === "local") {
          void retryAuth();
        } else {
          markOffline(false);
          void triggerPendingSyncIfEligible("reconnect", {
            onlyIfPending: true,
            minCooldownMs: RECONNECT_SYNC_COOLDOWN_MS
          });
          void triggerPendingPushDispatchIfEligible("reconnect");
        }
      };
      const onOffline = () => {
        markOffline(true);
      };

      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      return () => {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      };
    }

    let isActive = true;
    let previousState = AppState.currentState;
    let lastNetKind: NetInfoConnectivityKind | null = null;
    let reconnectProbeTimer: ReturnType<typeof setTimeout> | null = null;

    const clearReconnectProbeTimer = () => {
      if (reconnectProbeTimer !== null) {
        clearTimeout(reconnectProbeTimer);
        reconnectProbeTimer = null;
      }
    };

    const handleNetInfoState = (state: NetInfoState) => {
      if (!isActive || !isMountedRef.current) return;

      const kind = classifyNetInfoConnectivity(state);
      if (kind === lastNetKind) {
        return;
      }

      const prevKind = lastNetKind;
      lastNetKind = kind;

      if (kind === "offline") {
        clearReconnectProbeTimer();
        reconnectedWhileBackgroundedRef.current = false;
        markOffline(true);
        return;
      }

      if (kind === "unknown") {
        // Never treat unknown reachability (`null`) as confirmed internet connectivity
        return;
      }

      // kind === "online_confirmed" (isConnected === true && isInternetReachable === true)
      if (AppState.currentState && AppState.currentState !== "active") {
        reconnectedWhileBackgroundedRef.current = true;
        return;
      }

      // Skip cold-start initial NetInfo emission when not recovering from offline/unknown
      if (
        prevKind === null &&
        !isOfflineRef.current &&
        authStatusRef.current !== "expired_offline" &&
        authStatusRef.current !== "local"
      ) {
        return;
      }

      clearReconnectProbeTimer();
      reconnectProbeTimer = setTimeout(() => {
        reconnectProbeTimer = null;
        if (!isActive || !isMountedRef.current || logoutInProgressRef.current) return;
        if (AppState.currentState && AppState.currentState !== "active") {
          reconnectedWhileBackgroundedRef.current = true;
          return;
        }

        if (
          isOfflineRef.current ||
          authStatusRef.current === "expired_offline" ||
          authStatusRef.current === "local"
        ) {
          void retryAuth();
          return;
        }

        if (authStatusRef.current === "authenticated") {
          const probeEpoch = authTransitionEpochRef.current;
          const probeUserId = currentUserRef.current?.id ?? null;
          void checkSupabaseReachable()
            .then((reachable) => {
              if (
                !isActive ||
                !isMountedRef.current ||
                logoutInProgressRef.current ||
                authTransitionEpochRef.current !== probeEpoch ||
                (currentUserRef.current?.id ?? null) !== probeUserId
              ) {
                return;
              }
              if (!reachable) {
                markOffline(true);
                return;
              }
              void triggerPendingSyncIfEligible("reconnect", {
                onlyIfPending: true,
                minCooldownMs: RECONNECT_SYNC_COOLDOWN_MS
              });
              void triggerPendingPushDispatchIfEligible("reconnect");
            })
            .catch(() => {});
        }
      }, 250);
    };

    const netInfoUnsub = NetInfo.addEventListener(handleNetInfoState);

    const appStateSub = AppState.addEventListener("change", (nextState) => {
      if (!isActive || !isMountedRef.current) return;
      const wasBackground = previousState === "background" || previousState === "inactive";
      previousState = nextState;

      if (!wasBackground || nextState !== "active" || logoutInProgressRef.current) {
        return;
      }

      const hadBackgroundReconnect = reconnectedWhileBackgroundedRef.current;
      reconnectedWhileBackgroundedRef.current = false;

      if (
        isOfflineRef.current ||
        authStatusRef.current === "expired_offline" ||
        authStatusRef.current === "local" ||
        hadBackgroundReconnect
      ) {
        void retryAuth();
        return;
      }

      if (authStatusRef.current === "authenticated") {
        void triggerPendingSyncIfEligible("foreground", {
          onlyIfPending: true,
          minCooldownMs: FOREGROUND_SYNC_COOLDOWN_MS
        });
        void triggerPendingPushDispatchIfEligible("foreground");
      }
    });

    return () => {
      isActive = false;
      clearReconnectProbeTimer();
      netInfoUnsub();
      appStateSub.remove();
    };
  }, [markOffline, retryAuth, triggerPendingPushDispatchIfEligible, triggerPendingSyncIfEligible]);

  const login = async (email: string, password: string) => {
    if (logoutInFlightRef.current) {
      await logoutInFlightRef.current.catch(() => {});
    }
    if (!isMountedRef.current || logoutInProgressRef.current) {
      return { error: "Sign-out is currently in progress. Please wait and try again." };
    }

    const { data, error } = await signIn({ email, password });

    if (!isMountedRef.current || logoutInProgressRef.current) {
      return { error: error ?? "Sign-in was interrupted by sign-out." };
    }

    if (!error && data) {
      initialAuthDoneRef.current = true;
      advanceAuthTransitionEpoch();
      markOffline(false);
      pendingPushPermissionPromptUserIdRef.current = data.session?.user?.id ?? null;
      updateAuthStatus("authenticated");
      applyAuthSession(data.session ?? null);
    } else if (error && isNetworkError(error)) {
      markOffline(true);
    }

    return { error };
  };

  const signup = async (fullName: string, email: string, password: string) => {
    if (logoutInFlightRef.current) {
      await logoutInFlightRef.current.catch(() => {});
    }
    if (!isMountedRef.current || logoutInProgressRef.current) {
      return {
        error: "Sign-out is currently in progress. Please wait and try again.",
        isDuplicate: false,
        needsConfirmation: false
      };
    }

    const result = await signUp({ fullName, email, password });

    if (!isMountedRef.current || logoutInProgressRef.current) {
      return {
        error: result.error ?? "Sign-up was interrupted by sign-out.",
        isDuplicate: result.isDuplicate,
        needsConfirmation: result.needsConfirmation
      };
    }

    if (!result.error && result.data?.session) {
      initialAuthDoneRef.current = true;
      advanceAuthTransitionEpoch();
      markOffline(false);
      pendingPushPermissionPromptUserIdRef.current = result.data.session.user?.id ?? null;
      updateAuthStatus("authenticated");
      applyAuthSession(result.data.session);
    } else if (result.error && isNetworkError(result.error)) {
      markOffline(true);
    }

    return {
      error: result.error,
      isDuplicate: result.isDuplicate,
      needsConfirmation: result.needsConfirmation
    };
  };

  const formatBlockedUnsyncedLogoutMessage = (summary: UnsyncedExpenseSummary): string => {
    const pendingOrSyncing = summary.pending + summary.syncing;
    if (summary.failed > 0 && pendingOrSyncing > 0) {
      return `You have ${pendingOrSyncing} pending and ${summary.failed} failed offline expense${
        summary.total === 1 ? "" : "s"
      } on this device. Synchronize or resolve them in History before logging out.`;
    }
    if (summary.failed > 0) {
      return `You have ${summary.failed} failed offline expense${
        summary.failed === 1 ? "" : "s"
      } on this device. Retry syncing or review ${
        summary.failed === 1 ? "it" : "them"
      } in History before logging out.`;
    }
    return `You have ${pendingOrSyncing} unsynchronized offline expense${
      pendingOrSyncing === 1 ? "" : "s"
    }. Connect to finish syncing or delete ${
      pendingOrSyncing === 1 ? "it" : "them"
    } in History before logging out.`;
  };

  const logout = useCallback(async (): Promise<LogoutResult> => {
    if (logoutInFlightRef.current) {
      return logoutInFlightRef.current;
    }

    const myToken = Symbol("logout");
    const loggingOutUserId = currentUserRef.current?.id ?? null;

    activeLogoutTokenRef.current = myToken;
    logoutInProgressRef.current = true;
    if (isMountedRef.current) {
      setIsLoggingOut(true);
    }
    advanceAuthTransitionEpoch();

    let writeFenceEngaged = false;
    if (loggingOutUserId) {
      beginBlockedAccountLogout(loggingOutUserId);
      writeFenceEngaged = true;
      cancelSyncForAccount(loggingOutUserId);
      cancelPushDispatchForAccount(loggingOutUserId);
    }

    let promise: Promise<LogoutResult> | null = null;
    promise = (async () => {
      try {
        if (loggingOutUserId) {
          const syncSettlement = await waitForSyncToSettleForAccount(loggingOutUserId, 3000);
          if (syncSettlement.timedOut || !syncSettlement.settled) {
            return {
              error:
                "Synchronization is still finishing on this device. Please wait a moment and try logging out again.",
              blocked: true,
              reason: "sync_settlement_timeout"
            };
          }

          const pushSettlement = await waitForPushDispatchToSettleForAccount(
            loggingOutUserId,
            1500
          ).catch(() => ({ settled: false, timedOut: true }));
          if (pushSettlement.timedOut || !pushSettlement.settled) {
            return {
              error:
                "Notification dispatch cleanup is still finishing on this device. Please wait a moment and try logging out again.",
              blocked: true,
              reason: "push_settlement_timeout"
            };
          }

          const writeSettlement = await waitForActiveAccountWritesToSettle(loggingOutUserId, 3000);
          if (writeSettlement.timedOut || !writeSettlement.settled) {
            return {
              error:
                "An expense save operation is still finishing. Please wait a moment and try logging out again.",
              blocked: true,
              reason: "local_write_in_progress"
            };
          }

          const dbReady = await ensureDatabaseReady().catch(() => false);
          if (!dbReady) {
            return {
              error:
                "Unable to verify local unsynchronized expenses right now. Sign-out was cancelled to protect your offline data.",
              blocked: true,
              reason: "storage_check_failed"
            };
          }

          let summary: UnsyncedExpenseSummary;
          try {
            summary = await getUnsyncedExpenseSummaryForAccount(loggingOutUserId);
          } catch {
            return {
              error:
                "Unable to verify local unsynchronized expenses right now. Sign-out was cancelled to protect your offline data.",
              blocked: true,
              reason: "storage_check_failed"
            };
          }

          if (summary.total > 0) {
            return {
              error: formatBlockedUnsyncedLogoutMessage(summary),
              blocked: true,
              reason: "unsynced_expenses",
              unsyncedCount: summary.total,
              pendingCount: summary.pending + summary.syncing,
              failedCount: summary.failed
            };
          }
        }

        if (activeLogoutTokenRef.current !== myToken) {
          return { error: "Sign-out was superseded by a newer authentication change." };
        }

        let pushTokenCleanup: LogoutResult["pushTokenCleanup"] = "no_token";
        let pushTokenResidualRisk = false;
        if (loggingOutUserId) {
          if (isOfflineRef.current) {
            pushTokenCleanup = "skipped_offline";
            pushTokenResidualRisk = true;
            clearInMemoryPushTokenCache(loggingOutUserId);
          } else {
            let unregTimeoutId: ReturnType<typeof setTimeout> | null = null;
            const unregOutcome = await Promise.race([
              unregisterCurrentDevicePushTokenForAccount(loggingOutUserId).then(
                (res) => ({ timedOut: false as const, res }),
                () => ({
                  timedOut: false as const,
                  res: {
                    ok: false,
                    removed: false,
                    status: "failed" as const,
                    residualRisk: true,
                    error: "Failed to unregister push token."
                  }
                })
              ),
              new Promise<{ timedOut: true }>((resolve) => {
                unregTimeoutId = setTimeout(
                  () => resolve({ timedOut: true }),
                  PUSH_UNREGISTER_LOGOUT_TIMEOUT_MS
                );
              })
            ]).finally(() => {
              if (unregTimeoutId !== null) {
                clearTimeout(unregTimeoutId);
                unregTimeoutId = null;
              }
            });

            if (unregOutcome.timedOut) {
              pushTokenCleanup = "timeout";
              pushTokenResidualRisk = true;
              clearInMemoryPushTokenCache(loggingOutUserId);
            } else {
              pushTokenCleanup = unregOutcome.res.status;
              pushTokenResidualRisk = unregOutcome.res.residualRisk;
            }
          }

          if (pushTokenResidualRisk && __DEV__) {
            console.warn(
              `[AuthContext] Push token remote cleanup incomplete (${pushTokenCleanup}); stale token may remain until next online session.`
            );
          }
        }

        if (activeLogoutTokenRef.current !== myToken) {
          return { error: "Sign-out was superseded by a newer authentication change." };
        }

        const signOutResult = await signOut();
        if (signOutResult.error) {
          const isTransportFailure = Boolean(
            signOutResult.isNetworkError ||
            isOfflineRef.current ||
            classifyAuthVerificationError(signOutResult.error) === "network"
          );

          if (!isTransportFailure) {
            return {
              error: signOutResult.error,
              blocked: false,
              reason: "signout_failed"
            };
          }

          if (activeLogoutTokenRef.current !== myToken) {
            return { error: "Sign-out was superseded by a newer authentication change." };
          }

          const localSignOutRes = await supabase.auth
            .signOut({ scope: "local" })
            .catch((err) => ({ error: err ?? new Error("Local sign-out failed") }));

          if (localSignOutRes?.error && activeLogoutTokenRef.current === myToken) {
            await AsyncStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY).catch(() => {});
            await AsyncStorage.removeItem(`${SUPABASE_AUTH_STORAGE_KEY}-user`).catch(() => {});
          }
        }

        if (loggingOutUserId && activeLogoutTokenRef.current === myToken) {
          try {
            const clearRes = await clearAccountDataSafely(loggingOutUserId);
            if (!clearRes.cleared) {
              return {
                error:
                  "Unsynchronized offline expenses were detected and preserved on this device before clearing local data.",
                blocked: true,
                reason: "unsynced_expenses",
                unsyncedCount: clearRes.unsyncedCount
              };
            }
          } catch (err) {
            console.warn("[AuthContext] Failed to clear account cache safely on logout:", err);
          }
        }

        if (activeLogoutTokenRef.current === myToken && isMountedRef.current) {
          updateAuthStatus("unauthenticated");
          applyAuthSession(null);
          setIsPasswordRecovery(false);
        }

        return {
          error: null,
          pushTokenCleanup,
          pushTokenResidualRisk
        };
      } finally {
        if (writeFenceEngaged && loggingOutUserId) {
          endBlockedAccountLogout(loggingOutUserId);
        }
        if (activeLogoutTokenRef.current === myToken) {
          activeLogoutTokenRef.current = null;
          logoutInProgressRef.current = false;
          if (isMountedRef.current) {
            setIsLoggingOut(false);
          }
        }
        if (logoutInFlightRef.current === promise) {
          logoutInFlightRef.current = null;
        }
      }
    })();

    logoutInFlightRef.current = promise;
    return promise;
  }, [advanceAuthTransitionEpoch, applyAuthSession, updateAuthStatus]);

  const clearPasswordRecovery = () => {
    setIsPasswordRecovery(false);
  };

  const updateDisplayName = async (name: string) => {
    const startEpoch = authTransitionEpochRef.current;
    const targetUserId = currentUserRef.current?.id;
    try {
      const { data, error } = await supabase.auth.updateUser({
        data: { full_name: name }
      });
      if (
        !isMountedRef.current ||
        logoutInProgressRef.current ||
        authTransitionEpochRef.current !== startEpoch ||
        currentUserRef.current?.id !== targetUserId
      ) {
        return { error: error?.message || "Account session changed while updating profile." };
      }
      if (error) throw error;
      markOffline(false);
      if (data?.user && isMountedRef.current) {
        currentUserRef.current = data.user;
        setUser(data.user);
        await refreshProfile(data.user.id);
      }
      return { error: null };
    } catch (err: any) {
      if (
        isMountedRef.current &&
        !logoutInProgressRef.current &&
        authTransitionEpochRef.current === startEpoch &&
        currentUserRef.current?.id === targetUserId &&
        classifyAuthVerificationError(err) === "network"
      ) {
        markOffline(true);
      }
      console.error("Error in updateDisplayName context:", err);
      return { error: err.message || "Failed to update display name." };
    }
  };

  const isSessionVerified = authStatus === "authenticated";
  const isSessionExpiredOffline = authStatus === "expired_offline";
  const isReadOnlyOffline = isOffline || isSessionExpiredOffline;
  const canCreateOfflineExpense = Boolean(
    user?.id && session && (authStatus === "local" || authStatus === "authenticated")
  );

  const value = useMemo(
    () => ({
      user,
      profile,
      session,
      loading,
      authStatus,
      isOffline,
      isLoggingOut,
      isSessionVerified,
      isSessionExpiredOffline,
      isReadOnlyOffline,
      canCreateOfflineExpense,
      isPasswordRecovery,
      login,
      signup,
      logout,
      updateDisplayName,
      retryAuth,
      markOffline,
      clearPasswordRecovery,
      refreshProfile: async () => {
        if (currentUserRef.current?.id) {
          await refreshProfile(currentUserRef.current.id);
        }
      }
    }),
    [
      user,
      profile,
      session,
      loading,
      authStatus,
      isOffline,
      isLoggingOut,
      isSessionVerified,
      isSessionExpiredOffline,
      isReadOnlyOffline,
      canCreateOfflineExpense,
      isPasswordRecovery,
      logout,
      retryAuth,
      markOffline,
      refreshProfile
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);

  if (!context) {
    throw new Error("useAuth must be used inside an AuthProvider.");
  }

  return context;
}
