import "react-native-url-polyfill/auto";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createClient, type Session } from "@supabase/supabase-js";

const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
const supabaseAnonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    "Missing EXPO_PUBLIC_SUPABASE_URL or EXPO_PUBLIC_SUPABASE_ANON_KEY"
  );
}

const DEFAULT_FETCH_TIMEOUT_MS = 8000;
const SESSION_EXPIRY_MARGIN_MS = 90_000;

const getSupabaseStorageKey = (url: string): string => {
  try {
    const hostname = new URL(url).hostname;
    const projectRef = hostname.split(".")[0];
    if (projectRef) {
      return `sb-${projectRef}-auth-token`;
    }
  } catch {
    // Fallback below if URL parsing unexpectedly fails
  }
  return "sb-budgetbuddy-auth-token";
};

export const SUPABASE_AUTH_STORAGE_KEY = getSupabaseStorageKey(supabaseUrl);

/**
 * Fetch wrapper with an AbortController timeout so offline/stalled sockets
 * cannot hang startup or data requests indefinitely.
 */
const fetchWithTimeout: typeof fetch = async (input, init) => {
  const controller = new AbortController();
  const externalSignal = init?.signal;

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timeoutId = setTimeout(() => {
    controller.abort();
  }, DEFAULT_FETCH_TIMEOUT_MS);

  try {
    return await fetch(input, {
      ...init,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeoutId);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
};

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: AsyncStorage,
    storageKey: SUPABASE_AUTH_STORAGE_KEY,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false
  },
  global: {
    fetch: fetchWithTimeout
  }
});

/**
 * Reads the persisted Supabase session directly from AsyncStorage without
 * triggering any network token refresh.
 */
export async function readLocalPersistedSession(): Promise<Session | null> {
  try {
    const raw = await AsyncStorage.getItem(SUPABASE_AUTH_STORAGE_KEY);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as Partial<Session> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.access_token !== "string" ||
      typeof parsed.refresh_token !== "string" ||
      !parsed.user ||
      typeof parsed.user.id !== "string"
    ) {
      return null;
    }

    return parsed as Session;
  } catch (err) {
    if (__DEV__) {
      console.warn("[Supabase] Failed to read local persisted session:", err);
    }
    return null;
  }
}

export function isSessionLocallyExpired(session: Session): boolean {
  if (!session.expires_at) return false;
  return session.expires_at * 1000 - Date.now() < SESSION_EXPIRY_MARGIN_MS;
}

export function isNetworkError(error: unknown): boolean {
  if (!error) return false;

  if (typeof error === "object") {
    const errObj = error as {
      name?: unknown;
      status?: unknown;
      message?: unknown;
      __isAuthError?: unknown;
    };

    if (errObj.name === "AbortError" || errObj.name === "AuthRetryableFetchError") {
      return true;
    }
    if (errObj.status === 0) {
      return true;
    }
  }

  const message =
    typeof error === "string"
      ? error
      : typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message ?? "")
      : "";

  const normalized = message.toLowerCase();
  return (
    normalized.includes("network request failed") ||
    normalized.includes("failed to fetch") ||
    normalized.includes("network error") ||
    normalized.includes("networkerror") ||
    normalized.includes("aborted") ||
    normalized.includes("abort") ||
    normalized.includes("timed out") ||
    normalized.includes("timeout") ||
    normalized.includes("internet") ||
    normalized.includes("offline")
  );
}

/**
 * Lightweight on-demand connectivity probe against Supabase Auth health endpoint.
 * Never polled automatically; used only on manual retry or foreground resume when offline.
 */
export async function checkSupabaseReachable(timeoutMs = 4000): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const healthUrl = new URL("auth/v1/health", supabaseUrl).toString();
    const res = await fetch(healthUrl, {
      method: "GET",
      headers: {
        apikey: supabaseAnonKey!
      },
      signal: controller.signal
    });
    return res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
