// @ts-expect-error Deno npm specifier resolved by Supabase Edge Runtime
import { createClient as createSupabaseClient } from "npm:@supabase/supabase-js@2";

export const MAX_EXPO_RECEIPT_BATCH_SIZE = 1000;
export const EXPO_RECEIPT_FETCH_TIMEOUT_MS = 10_000;
export const MIN_RECEIPT_AGE_MINUTES = 15;
export const MAX_RECEIPT_AGE_HOURS = 24;
export const MAX_DELIVERY_ATTEMPTS = 5;
export const BASE_RETRY_DELAY_SECONDS = 15;
export const MAX_RETRY_DELAY_SECONDS = 300;
export const EXPO_PUSH_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";

const EXPO_TOKEN_IN_TEXT_REGEX = /(ExponentPushToken|ExpoPushToken)\[[^\]]+\]/gi;

export type ReceiptDeliveryCandidate = {
  id: string;
  expense_id: string;
  expo_push_token: string;
  expo_ticket_id: string;
  attempt_count: number;
  ticket_received_at: string;
};

export type ExpoPushReceiptItem = {
  status?: unknown;
  message?: unknown;
  details?: {
    error?: unknown;
  } | null;
};

export type RequeueReceiptResult = {
  updated: boolean;
  delivery_status: "failed_retryable" | "receipt_error";
  dispatch_status: string;
  dispatch_next_retry_at: string | null;
};

export interface ReceiptProcessorDataAdapter {
  getPendingReceiptDeliveries(params: {
    eligibleBeforeIso: string;
    limit: number;
  }): Promise<ReceiptDeliveryCandidate[]>;
  markDeliveryReceiptOk(params: {
    deliveryId: string;
    checkedAtIso: string;
  }): Promise<void>;
  markDeliveryReceiptPermanentError(params: {
    deliveryId: string;
    checkedAtIso: string;
    errorCode: string;
    errorMessage: string;
  }): Promise<void>;
  requeueDeliveryForTransientReceiptError(params: {
    deliveryId: string;
    expenseId: string;
    checkedAtIso: string;
    nextRetryAtIso: string;
    errorCode: string;
    errorMessage: string;
    maxDeliveryAttempts: number;
  }): Promise<RequeueReceiptResult>;
  deleteInvalidPushTokens(tokens: string[]): Promise<void>;
}

export interface ProcessPushReceiptsDeps {
  getEnv?: (name: string) => string | undefined;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  createDataAdapter?: () => Promise<ReceiptProcessorDataAdapter>;
}

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

function sanitizeReceiptText(value: unknown, maxLen = 220): string {
  const raw = typeof value === "string" ? value : String(value ?? "");
  return raw
    .replace(EXPO_TOKEN_IN_TEXT_REGEX, "[REDACTED_TOKEN]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function computeRetryBackoffSeconds(attemptCount: number): number {
  const safeAttempt = Math.max(1, Math.floor(attemptCount));
  return Math.min(MAX_RETRY_DELAY_SECONDS, BASE_RETRY_DELAY_SECONDS * Math.pow(2, safeAttempt - 1));
}

function constantTimeEqual(a: string, b: string): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function extractInvocationToken(req: Request): string | null {
  const cronHeader = req.headers.get("x-cron-secret")?.trim();
  if (cronHeader) return cronHeader;

  const authHeader = req.headers.get("authorization")?.trim();
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+([^\s]+)$/i);
  return match?.[1]?.trim() || null;
}

type ReceiptClassification =
  | { kind: "ok" }
  | { kind: "invalid_token"; errorCode: string; safeError: string }
  | { kind: "retryable"; errorCode: string; safeError: string }
  | { kind: "permanent_no_delete"; errorCode: string; safeError: string };

const PERMANENT_CONFIG_OR_PAYLOAD_ERRORS = new Set([
  "InvalidCredentials",
  "MismatchSenderId",
  "MessageTooBig",
  "DeveloperError"
]);

const TRANSIENT_RECEIPT_ERRORS = new Set([
  "MessageRateExceeded"
]);

function classifyExpoReceipt(rawReceipt: unknown): ReceiptClassification {
  if (!rawReceipt || typeof rawReceipt !== "object" || Array.isArray(rawReceipt)) {
    return {
      kind: "retryable",
      errorCode: "MalformedReceipt",
      safeError: "Expo Push Receipts API returned a malformed receipt object."
    };
  }

  const receipt = rawReceipt as ExpoPushReceiptItem;
  if (receipt.status === "ok") {
    return { kind: "ok" };
  }

  if (receipt.status === "error") {
    const rawCode =
      receipt.details && typeof receipt.details === "object" && typeof receipt.details.error === "string"
        ? receipt.details.error.trim()
        : "UnknownReceiptError";
    const safeError = sanitizeReceiptText(receipt.message || rawCode || "Expo push receipt error.");

    if (rawCode === "DeviceNotRegistered") {
      return {
        kind: "invalid_token",
        errorCode: rawCode,
        safeError
      };
    }

    if (TRANSIENT_RECEIPT_ERRORS.has(rawCode)) {
      return {
        kind: "retryable",
        errorCode: rawCode,
        safeError
      };
    }

    if (PERMANENT_CONFIG_OR_PAYLOAD_ERRORS.has(rawCode)) {
      return {
        kind: "permanent_no_delete",
        errorCode: rawCode,
        safeError
      };
    }

    // Treat unclassified upstream/internal errors conservatively as temporary unless known permanent
    return {
      kind: "retryable",
      errorCode: rawCode || "TransientReceiptError",
      safeError
    };
  }

  return {
    kind: "retryable",
    errorCode: "UnexpectedReceiptStatus",
    safeError: "Expo Push Receipts API returned an unexpected receipt status."
  };
}

type ReceiptsFetchResult =
  | { kind: "ok"; receiptsById: Record<string, unknown> }
  | { kind: "error"; retryable: boolean; errorCode: string; safeError: string };

async function fetchExpoReceipts(
  fetchImpl: typeof fetch,
  ticketIds: string[],
  expoAccessToken: string | undefined
): Promise<ReceiptsFetchResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), EXPO_RECEIPT_FETCH_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Accept-Encoding": "gzip, deflate",
      "Content-Type": "application/json"
    };
    if (expoAccessToken?.trim()) {
      headers.Authorization = `Bearer ${expoAccessToken.trim()}`;
    }

    const response = await fetchImpl(EXPO_PUSH_RECEIPTS_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: ticketIds }),
      signal: controller.signal
    });

    const rawText = await response.text();
    let parsedJson: unknown = null;
    try {
      parsedJson = rawText ? JSON.parse(rawText) : null;
    } catch {
      return {
        kind: "error",
        retryable: response.status === 429 || response.status >= 500 || response.ok,
        errorCode: `InvalidJsonHTTP${response.status}`,
        safeError: `Expo Receipts API returned invalid JSON (HTTP ${response.status}).`
      };
    }

    if (!response.ok) {
      return {
        kind: "error",
        retryable: response.status === 429 || response.status >= 500,
        errorCode: `HTTP_${response.status}`,
        safeError: `Expo Receipts API responded with HTTP ${response.status}.`
      };
    }

    const dataObj =
      parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)
        ? (parsedJson as { data?: unknown }).data
        : null;

    if (!dataObj || typeof dataObj !== "object" || Array.isArray(dataObj)) {
      return {
        kind: "error",
        retryable: true,
        errorCode: "MalformedReceiptsResponse",
        safeError: "Expo Receipts API returned malformed data object."
      };
    }

    return {
      kind: "ok",
      receiptsById: dataObj as Record<string, unknown>
    };
  } catch (err: unknown) {
    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" || err.message.toLowerCase().includes("abort"));
    return {
      kind: "error",
      retryable: true,
      errorCode: isAbort ? "ExpoReceiptsTimeout" : "ExpoReceiptsNetworkError",
      safeError: isAbort
        ? "Expo Receipts API request timed out."
        : sanitizeReceiptText(err instanceof Error ? err.message : "Network error calling Expo Receipts API.")
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function handleProcessPushReceipts(
  req: Request,
  deps: ProcessPushReceiptsDeps = {}
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }
  if (req.method !== "POST") {
    return jsonResponse(405, { ok: false, error: "Method not allowed." });
  }

  const getEnv = deps.getEnv ?? getRuntimeEnv;
  const nowFn = deps.now ?? (() => new Date());
  const fetchImpl = deps.fetchImpl ?? fetch;

  const cronSecret = getEnv("PUSH_RECEIPTS_CRON_SECRET")?.trim() ?? "";
  const rawLegacyServiceRole = getEnv("SUPABASE_SERVICE_ROLE_KEY")?.trim() ?? "";
  const legacyJwtServiceRole =
    rawLegacyServiceRole &&
    !rawLegacyServiceRole.startsWith("sb_secret_") &&
    isJwtLikeKey(rawLegacyServiceRole)
      ? rawLegacyServiceRole
      : "";
  if (!cronSecret && !legacyJwtServiceRole) {
    return jsonResponse(500, { ok: false, error: "Receipt processor credentials are not configured." });
  }

  const callerToken = extractInvocationToken(req);
  if (!callerToken) {
    return jsonResponse(401, { ok: false, error: "Missing receipt processor credentials." });
  }

  const authorizedViaCron = Boolean(cronSecret && constantTimeEqual(callerToken, cronSecret));
  const authorizedViaServiceRole = Boolean(
    legacyJwtServiceRole && constantTimeEqual(callerToken, legacyJwtServiceRole)
  );
  if (!authorizedViaCron && !authorizedViaServiceRole) {
    return jsonResponse(401, { ok: false, error: "Unauthorized receipt processor invocation." });
  }

  let requestedLimit = MAX_EXPO_RECEIPT_BATCH_SIZE;
  let minAgeMinutes = MIN_RECEIPT_AGE_MINUTES;
  const rawBody = await req.text().catch(() => "");
  if (rawBody.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return jsonResponse(400, { ok: false, error: "Invalid JSON request body." });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse(400, { ok: false, error: "Request body must be a JSON object." });
    }
    const maxBatchSize = (parsed as { maxBatchSize?: unknown }).maxBatchSize;
    if (typeof maxBatchSize === "number" && Number.isFinite(maxBatchSize)) {
      requestedLimit = Math.max(1, Math.min(MAX_EXPO_RECEIPT_BATCH_SIZE, Math.floor(maxBatchSize)));
    }
    const minAgeOverride = (parsed as { minAgeMinutes?: unknown }).minAgeMinutes;
    if (typeof minAgeOverride === "number" && Number.isFinite(minAgeOverride) && minAgeOverride >= 0) {
      minAgeMinutes = Math.min(1440, minAgeOverride);
    }
  }

  let dataAdapter: ReceiptProcessorDataAdapter;
  try {
    dataAdapter = deps.createDataAdapter
      ? await deps.createDataAdapter()
      : await createDefaultReceiptDataAdapter(getEnv);
  } catch (err) {
    console.error(
      "[process-push-receipts] Initialization failure:",
      sanitizeReceiptText(err instanceof Error ? err.message : err)
    );
    return jsonResponse(500, { ok: false, error: "Receipt processor backend unavailable." });
  }

  const now = nowFn();
  const nowIso = now.toISOString();
  const eligibleBeforeIso = new Date(now.getTime() - minAgeMinutes * 60_000).toISOString();
  const expiredBeforeMs = now.getTime() - MAX_RECEIPT_AGE_HOURS * 3600_000;

  let candidates: ReceiptDeliveryCandidate[] = [];
  try {
    candidates = await dataAdapter.getPendingReceiptDeliveries({
      eligibleBeforeIso,
      limit: requestedLimit
    });
  } catch (err) {
    console.error(
      "[process-push-receipts] Failed to query pending receipts:",
      sanitizeReceiptText(err instanceof Error ? err.message : err)
    );
    return jsonResponse(500, { ok: false, error: "Failed to query pending receipts." });
  }

  if (candidates.length === 0) {
    return jsonResponse(200, {
      ok: true,
      checkedCount: 0,
      receiptOkCount: 0,
      invalidTokenCount: 0,
      requeuedRetryableCount: 0,
      permanentErrorCount: 0
    });
  }

  const ticketIds = Array.from(
    new Set(candidates.map((c) => c.expo_ticket_id.trim()).filter(Boolean))
  ).slice(0, MAX_EXPO_RECEIPT_BATCH_SIZE);

  const receiptsResult = await fetchExpoReceipts(
    fetchImpl,
    ticketIds,
    getEnv("EXPO_ACCESS_TOKEN")
  );

  if (receiptsResult.kind === "error") {
    return jsonResponse(receiptsResult.retryable ? 503 : 502, {
      ok: false,
      retryable: receiptsResult.retryable,
      errorCode: receiptsResult.errorCode,
      error: receiptsResult.safeError,
      checkedCount: 0
    });
  }

  let receiptOkCount = 0;
  let invalidTokenCount = 0;
  let requeuedRetryableCount = 0;
  let permanentErrorCount = 0;
  const invalidTokens = new Set<string>();

  for (const candidate of candidates) {
    const rawReceipt = Object.prototype.hasOwnProperty.call(
      receiptsResult.receiptsById,
      candidate.expo_ticket_id
    )
      ? receiptsResult.receiptsById[candidate.expo_ticket_id]
      : undefined;

    if (rawReceipt === undefined) {
      const receivedMs = Date.parse(candidate.ticket_received_at);
      if (!Number.isNaN(receivedMs) && receivedMs <= expiredBeforeMs) {
        await dataAdapter.markDeliveryReceiptPermanentError({
          deliveryId: candidate.id,
          checkedAtIso: nowIso,
          errorCode: "ReceiptExpired",
          errorMessage: "Expo receipt was not available within the 24-hour retention window."
        });
        permanentErrorCount += 1;
      }
      continue;
    }

    const classification = classifyExpoReceipt(rawReceipt);

    if (classification.kind === "ok") {
      await dataAdapter.markDeliveryReceiptOk({
        deliveryId: candidate.id,
        checkedAtIso: nowIso
      });
      receiptOkCount += 1;
      continue;
    }

    if (classification.kind === "invalid_token") {
      invalidTokens.add(candidate.expo_push_token);
      await dataAdapter.markDeliveryReceiptPermanentError({
        deliveryId: candidate.id,
        checkedAtIso: nowIso,
        errorCode: classification.errorCode,
        errorMessage: classification.safeError
      });
      invalidTokenCount += 1;
      continue;
    }

    if (classification.kind === "permanent_no_delete") {
      await dataAdapter.markDeliveryReceiptPermanentError({
        deliveryId: candidate.id,
        checkedAtIso: nowIso,
        errorCode: classification.errorCode,
        errorMessage: classification.safeError
      });
      permanentErrorCount += 1;
      continue;
    }

    // Transient upstream error (e.g. MessageRateExceeded)
    const backoffSeconds = computeRetryBackoffSeconds(candidate.attempt_count);
    const nextRetryAtIso = new Date(now.getTime() + backoffSeconds * 1000).toISOString();
    const requeueRes = await dataAdapter.requeueDeliveryForTransientReceiptError({
      deliveryId: candidate.id,
      expenseId: candidate.expense_id,
      checkedAtIso: nowIso,
      nextRetryAtIso,
      errorCode: classification.errorCode,
      errorMessage: classification.safeError,
      maxDeliveryAttempts: MAX_DELIVERY_ATTEMPTS
    });
    if (requeueRes.delivery_status === "receipt_error") {
      permanentErrorCount += 1;
    } else {
      requeuedRetryableCount += 1;
    }
  }

  if (invalidTokens.size > 0) {
    await dataAdapter.deleteInvalidPushTokens(Array.from(invalidTokens));
  }

  return jsonResponse(200, {
    ok: true,
    checkedCount: candidates.length,
    receiptOkCount,
    invalidTokenCount,
    requeuedRetryableCount,
    permanentErrorCount
  });
}

function getRuntimeEnv(name: string): string | undefined {
  const denoGlobal = (globalThis as {
    Deno?: { env?: { get?: (key: string) => string | undefined } };
  }).Deno;
  if (denoGlobal?.env?.get) {
    return denoGlobal.env.get(name);
  }
  if (typeof process !== "undefined" && process.env) {
    return process.env[name];
  }
  return undefined;
}

type SupabaseModuleLike = {
  createClient: (
    url: string,
    key: string,
    options?: Record<string, unknown>
  ) => any;
};

const resolvedCreateClient: SupabaseModuleLike["createClient"] = createSupabaseClient;

export type ResolvedAdminCredential = {
  key: string;
  source: "SUPABASE_SECRET_KEYS" | "SUPABASE_SERVICE_ROLE_KEY";
  isOpaqueSecretKey: boolean;
};

function isJwtLikeKey(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 3 && parts.every((part) => part.trim().length > 0);
}

export function resolveAdminSupabaseCredential(
  getEnv: (name: string) => string | undefined
): ResolvedAdminCredential {
  const rawSecretKeys = getEnv("SUPABASE_SECRET_KEYS")?.trim();
  if (rawSecretKeys) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawSecretKeys);
    } catch {
      throw new Error("SUPABASE_SECRET_KEYS is malformed JSON.");
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("SUPABASE_SECRET_KEYS must be a JSON object dictionary.");
    }

    const rawDefault = (parsed as Record<string, unknown>).default;
    const defaultKey = typeof rawDefault === "string" ? rawDefault.trim() : "";
    if (!defaultKey) {
      throw new Error("SUPABASE_SECRET_KEYS is missing a valid default key.");
    }

    if (defaultKey.startsWith("sb_publishable_") || defaultKey.startsWith("sb_anon_")) {
      throw new Error("SUPABASE_SECRET_KEYS default entry must be a secret key.");
    }

    return {
      key: defaultKey,
      source: "SUPABASE_SECRET_KEYS",
      isOpaqueSecretKey: defaultKey.startsWith("sb_secret_") || !isJwtLikeKey(defaultKey)
    };
  }

  const legacyServiceRoleKey = getEnv("SUPABASE_SERVICE_ROLE_KEY")?.trim();
  if (!legacyServiceRoleKey) {
    throw new Error("Missing SUPABASE_SECRET_KEYS (default) or SUPABASE_SERVICE_ROLE_KEY.");
  }

  return {
    key: legacyServiceRoleKey,
    source: "SUPABASE_SERVICE_ROLE_KEY",
    isOpaqueSecretKey:
      legacyServiceRoleKey.startsWith("sb_secret_") || !isJwtLikeKey(legacyServiceRoleKey)
  };
}

export function createConfiguredAdminClient(
  supabaseUrl: string,
  credential: ResolvedAdminCredential,
  createClientFn: SupabaseModuleLike["createClient"],
  baseFetch: typeof fetch = fetch
): any {
  if (!credential.isOpaqueSecretKey) {
    return createClientFn(supabaseUrl, credential.key, {
      auth: { persistSession: false, autoRefreshToken: false },
      ...(baseFetch !== fetch ? { global: { fetch: baseFetch } } : {})
    });
  }

  // Opaque secret keys (sb_secret_...) must be sent via `apikey` only and never as
  // `Authorization: Bearer <secret>` JWTs. Strip any SDK-synthesized Bearer fallback.
  const opaqueSecretFetch: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("apikey", credential.key);
    const authHeader = headers.get("Authorization")?.trim();
    if (authHeader === `Bearer ${credential.key}`) {
      headers.delete("Authorization");
    }
    return baseFetch(input, {
      ...init,
      headers
    });
  };

  return createClientFn(supabaseUrl, credential.key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      headers: { apikey: credential.key },
      fetch: opaqueSecretFetch
    }
  });
}

async function createDefaultReceiptDataAdapter(
  getEnv: (name: string) => string | undefined
): Promise<ReceiptProcessorDataAdapter> {
  const supabaseUrl = getEnv("SUPABASE_URL")?.trim();
  if (!supabaseUrl) {
    throw new Error("Missing SUPABASE_URL.");
  }
  const adminCredential = resolveAdminSupabaseCredential(getEnv);
  const admin = createConfiguredAdminClient(supabaseUrl, adminCredential, resolvedCreateClient);

  return {
    async getPendingReceiptDeliveries(params): Promise<ReceiptDeliveryCandidate[]> {
      const { data, error } = await admin
        .from("expense_push_deliveries")
        .select("id, expense_id, expo_push_token, expo_ticket_id, attempt_count, ticket_received_at")
        .eq("status", "ticket_ok")
        .not("expo_ticket_id", "is", null)
        .lte("ticket_received_at", params.eligibleBeforeIso)
        .order("ticket_received_at", { ascending: true })
        .limit(params.limit);
      if (error) throw error;
      return ((data ?? []) as ReceiptDeliveryCandidate[]).filter((row) =>
        Boolean(row.expo_ticket_id?.trim())
      );
    },

    async markDeliveryReceiptOk(params): Promise<void> {
      const { error } = await admin
        .from("expense_push_deliveries")
        .update({
          status: "receipt_ok",
          receipt_checked_at: params.checkedAtIso,
          last_error_code: null,
          last_error: null,
          updated_at: params.checkedAtIso
        })
        .eq("id", params.deliveryId);
      if (error) throw error;
    },

    async markDeliveryReceiptPermanentError(params): Promise<void> {
      const { error } = await admin
        .from("expense_push_deliveries")
        .update({
          status: "receipt_error",
          receipt_checked_at: params.checkedAtIso,
          last_error_code: params.errorCode,
          last_error: params.errorMessage,
          updated_at: params.checkedAtIso
        })
        .eq("id", params.deliveryId);
      if (error) throw error;
    },

    async requeueDeliveryForTransientReceiptError(params): Promise<RequeueReceiptResult> {
      const { data, error } = await admin.rpc("requeue_push_delivery_from_receipt", {
        p_delivery_id: params.deliveryId,
        p_expense_id: params.expenseId,
        p_checked_at: params.checkedAtIso,
        p_next_retry_at: params.nextRetryAtIso,
        p_error_code: params.errorCode,
        p_error_message: params.errorMessage,
        p_max_delivery_attempts: params.maxDeliveryAttempts
      });
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      if (!row || typeof row.updated !== "boolean") {
        throw new Error("Unexpected response from requeue_push_delivery_from_receipt RPC.");
      }
      return row as RequeueReceiptResult;
    },

    async deleteInvalidPushTokens(tokens: string[]): Promise<void> {
      if (tokens.length === 0) return;
      const { error } = await admin
        .from("device_push_tokens")
        .delete()
        .in("expo_push_token", tokens);
      if (error) throw error;
    }
  };
}

const denoServe = (globalThis as {
  Deno?: { serve?: (handler: (req: Request) => Response | Promise<Response>) => void };
}).Deno?.serve;

if (typeof denoServe === "function") {
  denoServe((req: Request) => handleProcessPushReceipts(req));
}
