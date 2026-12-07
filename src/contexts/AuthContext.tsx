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
  checkSupabaseReachable,
  isNetworkError,
  isSessionLocallyExpired,
  readLocalPersistedSession,
  supabase
} from "../lib/supabase";
import {
  signIn,
  signOut,
  signUp
} from "../services/authService";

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

type AuthContextValue = {
  user: User | null;
  profile: ProfileData;
  session: Session | null;
  loading: boolean;
  authStatus: AuthStatus;
  isOffline: boolean;
  isSessionVerified: boolean;
  isSessionExpiredOffline: boolean;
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
  logout: () => Promise<{ error: string | null }>;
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
  const [isPasswordRecovery, setIsPasswordRecovery] = useState(false);

  const isMountedRef = useRef(true);
  const initialAuthDoneRef = useRef(false);
  const authStatusRef = useRef<AuthStatus>("loading");
  const isOfflineRef = useRef(isOffline);
  const currentUserRef = useRef<User | null>(null);
  const inFlightProfileUserIdRef = useRef<string | null>(null);
  const syncedProfileUserIdRef = useRef<string | null>(null);
  const retryInFlightRef = useRef<Promise<boolean> | null>(null);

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
    if (!offline && authStatusRef.current === "local") {
      updateAuthStatus("authenticated");
    }
  }, [updateAuthStatus]);

  const applyAuthSession = useCallback((nextSession: Session | null, nextUserOverride?: User | null) => {
    if (!isMountedRef.current) return;

    const nextUser = nextSession?.user ?? nextUserOverride ?? null;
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

    if (!nextUser) {
      syncedProfileUserIdRef.current = null;
      inFlightProfileUserIdRef.current = null;
      setProfile(null);
    }
  }, []);

  /**
   * Ensures a user has a corresponding row in the public.profiles table.
   * Runs only when an active session is established.
   */
  const ensureProfile = useCallback(async (targetUser: User): Promise<ProfileData> => {
    try {
      const { data: existing, error: selectError } = await supabase
        .from("profiles")
        .select("full_name, email, avatar_url")
        .eq("id", targetUser.id)
        .maybeSingle();

      if (selectError) {
        if (isNetworkError(selectError)) {
          markOffline(true);
        } else {
          console.error("[AuthContext] Error checking profile row:", selectError.message);
        }
        return null;
      }

      markOffline(false);

      if (existing) {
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

      if (insertError) {
        if (isNetworkError(insertError)) {
          markOffline(true);
        } else {
          console.error("[AuthContext] Failed to insert profile row:", insertError.message);
        }
        return null;
      }

      if (__DEV__) {
        console.log("[AuthContext] Profile row created for authenticated user:", targetUser.id);
      }
      return inserted;
    } catch (err) {
      if (isNetworkError(err)) {
        markOffline(true);
      } else {
        console.error("[AuthContext] Unexpected error in ensureProfile:", err);
      }
      return null;
    }
  }, [markOffline]);

  const refreshProfile = useCallback(async (userId?: string) => {
    const targetId = userId || currentUserRef.current?.id;
    if (!targetId) return;

    try {
      const { data, error } = await supabase
        .from("profiles")
        .select("full_name, email, avatar_url")
        .eq("id", targetId)
        .maybeSingle();

      if (error) throw error;
      markOffline(false);
      if (data && isMountedRef.current && currentUserRef.current?.id === targetId) {
        syncedProfileUserIdRef.current = targetId;
        setProfile(data);
      }
    } catch (err) {
      if (isNetworkError(err)) {
        markOffline(true);
      } else {
        console.error("[AuthContext] Error refreshing profile:", err);
      }
    }
  }, [markOffline]);

  /**
   * Parses and exchanges tokens or PKCE auth codes from incoming deep links
   */
  const handleDeepLinkUrl = useCallback(async (url: string | null) => {
    if (!url || !isMountedRef.current) return;

    if (__DEV__) {
      console.log("[AuthContext] Received incoming deep link:", url);
    }

    try {
      // 1. Check for PKCE code in query string (e.g. ?code=...)
      if (url.includes("code=")) {
        const { data, error } = await supabase.auth.exchangeCodeForSession(url);
        if (!isMountedRef.current) return;
        if (error) {
          if (isNetworkError(error)) markOffline(true);
          console.error("[AuthContext] exchangeCodeForSession failed:", error.message);
        } else if (data.session) {
          if (__DEV__) {
            console.log("[AuthContext] Exchanged code for session");
          }
          initialAuthDoneRef.current = true;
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

          if (!isMountedRef.current) return;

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
  }, [applyAuthSession, markOffline, updateAuthStatus]);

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

      if (error && isNetworkError(error)) {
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
      try {
        // 1. Read persisted session directly from AsyncStorage (pure local, zero network)
        const localSession = await readLocalPersistedSession();

        if (!isActive || !isMountedRef.current) return;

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
          setLoading(false);

          // Sync with GoTrueClient in background; preserve local user if offline
          supabase.auth
            .getSession()
            .then(({ data, error }) => {
              if (!isActive || !isMountedRef.current) return;
              if (data.session) {
                applyAuthSession(data.session);
              } else if (error && isNetworkError(error)) {
                markOffline(true);
                updateAuthStatus("expired_offline");
                applyAuthSession(null, localSession.user);
              } else if (!error && !data.session) {
                updateAuthStatus("unauthenticated");
                applyAuthSession(null);
              }
            })
            .catch((err) => {
              if (isNetworkError(err)) {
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

        if (!isActive || !isMountedRef.current) return;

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
        setLoading(false);

        // If the in-flight refresh completes online shortly after, promote seamlessly
        refreshPromise
          .then((res) => {
            if (!isActive || !isMountedRef.current) return;
            if (res.data.session) {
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
        updateAuthStatus("unauthenticated");
        applyAuthSession(null);
        setLoading(false);
        return;
      }

      // SIGNED_IN, TOKEN_REFRESHED, USER_UPDATED
      initialAuthDoneRef.current = true;
      if (newSession) {
        if (event === "TOKEN_REFRESHED" || event === "USER_UPDATED") {
          markOffline(false);
          updateAuthStatus("authenticated");
        } else if (authStatusRef.current === "loading" || authStatusRef.current === "unauthenticated") {
          updateAuthStatus("local");
        }
        applyAuthSession(newSession);
      }
      setLoading(false);
    });

    return () => {
      isActive = false;
      linkingSub.remove();
      subscription.unsubscribe();
    };
  }, [applyAuthSession, handleDeepLinkUrl, markOffline, updateAuthStatus]);

  useEffect(() => {
    const userId = user?.id;
    const targetUser = currentUserRef.current;

    // Do not attempt profile DB queries when there is no active session (e.g. expired_offline)
    if (!userId || !targetUser || !session) {
      return;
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
          syncedProfileUserIdRef.current = userId;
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
  }, [user?.id, session?.access_token, ensureProfile]);

  const retryAuth = useCallback(async (): Promise<boolean> => {
    if (retryInFlightRef.current) {
      return retryInFlightRef.current;
    }

    const promise = (async () => {
      try {
        const reachable = await checkSupabaseReachable();
        if (!reachable) {
          markOffline(true);
          return false;
        }

        markOffline(false);

        if (authStatusRef.current === "expired_offline" || !session) {
          const localSession = await readLocalPersistedSession();
          if (!localSession) {
            updateAuthStatus("unauthenticated");
            applyAuthSession(null);
            return false;
          }

          const { data, error } = await supabase.auth.getSession();
          if (!isMountedRef.current) return false;

          if (data.session) {
            updateAuthStatus("authenticated");
            applyAuthSession(data.session);
            return true;
          }

          if (error && isNetworkError(error)) {
            markOffline(true);
            updateAuthStatus("expired_offline");
            applyAuthSession(null, localSession.user);
            return false;
          }

          updateAuthStatus("unauthenticated");
          applyAuthSession(null);
          return false;
        }

        if (authStatusRef.current === "local") {
          updateAuthStatus("authenticated");
        }
        return true;
      } catch (err) {
        if (isNetworkError(err)) {
          markOffline(true);
        }
        return false;
      } finally {
        retryInFlightRef.current = null;
      }
    })();

    retryInFlightRef.current = promise;
    return promise;
  }, [applyAuthSession, markOffline, session, updateAuthStatus]);

  // Listen for foreground resume (native) or browser online/offline events (web)
  // without polling or spamming failed requests.
  useEffect(() => {
    if (Platform.OS === "web" && typeof window !== "undefined") {
      const onOnline = () => {
        if (isOfflineRef.current || authStatusRef.current === "expired_offline") {
          void retryAuth();
        } else {
          markOffline(false);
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

    let previousState = AppState.currentState;
    const appStateSub = AppState.addEventListener("change", (nextState) => {
      const wasBackground = previousState === "background" || previousState === "inactive";
      previousState = nextState;

      if (
        wasBackground &&
        nextState === "active" &&
        (isOfflineRef.current || authStatusRef.current === "expired_offline")
      ) {
        void retryAuth();
      }
    });

    return () => {
      appStateSub.remove();
    };
  }, [markOffline, retryAuth]);

  const login = async (email: string, password: string) => {
    const { data, error } = await signIn({ email, password });

    if (!error && data) {
      initialAuthDoneRef.current = true;
      markOffline(false);
      updateAuthStatus("authenticated");
      applyAuthSession(data.session ?? null);
    } else if (error && isNetworkError(error)) {
      markOffline(true);
    }

    return { error };
  };

  const signup = async (fullName: string, email: string, password: string) => {
    const result = await signUp({ fullName, email, password });

    if (!result.error && result.data?.session) {
      initialAuthDoneRef.current = true;
      markOffline(false);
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

  const logout = async () => {
    const { error } = await signOut();

    if (!error) {
      updateAuthStatus("unauthenticated");
      applyAuthSession(null);
      setIsPasswordRecovery(false);
      return { error: null };
    }

    // Allow local sign-out when offline so user is not trapped
    if (isNetworkError(error)) {
      await supabase.auth.signOut({ scope: "local" }).catch(() => {});
      updateAuthStatus("unauthenticated");
      applyAuthSession(null);
      setIsPasswordRecovery(false);
      return { error: null };
    }

    return { error };
  };

  const clearPasswordRecovery = () => {
    setIsPasswordRecovery(false);
  };

  const updateDisplayName = async (name: string) => {
    try {
      const { data, error } = await supabase.auth.updateUser({
        data: { full_name: name }
      });
      if (error) throw error;
      markOffline(false);
      if (data?.user && isMountedRef.current) {
        currentUserRef.current = data.user;
        setUser(data.user);
        await refreshProfile(data.user.id);
      }
      return { error: null };
    } catch (err: any) {
      if (isNetworkError(err)) {
        markOffline(true);
      }
      console.error("Error in updateDisplayName context:", err);
      return { error: err.message || "Failed to update display name." };
    }
  };

  const isSessionVerified = authStatus === "authenticated";
  const isSessionExpiredOffline = authStatus === "expired_offline";

  const value = useMemo(
    () => ({
      user,
      profile,
      session,
      loading,
      authStatus,
      isOffline,
      isSessionVerified,
      isSessionExpiredOffline,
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
      isSessionVerified,
      isSessionExpiredOffline,
      isPasswordRecovery,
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
