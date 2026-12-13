// @ts-expect-error Deno npm specifier resolved by Supabase Edge Runtime
import { createClient as createSupabaseClient } from "npm:@supabase/supabase-js@2";

export const MAX_EXPO_SEND_BATCH_SIZE = 100;
export const EXPO_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_LEASE_SECONDS = 60;
export const MAX_DELIVERY_ATTEMPTS = 5;
export const BASE_RETRY_DELAY_SECONDS = 15;
export const MAX_RETRY_DELAY_SECONDS = 300;
export const EXPO_PUSH_SEND_URL = "https://exp.host/--/api/v2/push/send";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPO_TOKEN_IN_TEXT_REGEX = /(ExponentPushToken|ExpoPushToken)\[[^\]]+\]/gi;

export type DispatchStatus =
  | "processing"
  | "sent"
  | "partial_retryable"
  | "failed_retryable"
  | "skipped_no_recipients"
  | "failed_permanent";

export type DeliveryStatus =
  | "pending"
  | "ticket_ok"
  | "failed_retryable"
  | "failed_permanent"
  | "receipt_ok"
  | "receipt_error";

export type ExpenseRow = {
  id: string;
  group_id: string;
  title: string;
  amount: number | string;
  paid_by: string;
};

export type GroupMemberRow = {
  user_id: string;
};

export type DevicePushTokenRow = {
  id: string;
  user_id: string;
  expo_push_token: string;
  platform: "android" | "ios";
};

export type DeliveryRow = {
  id: string;
  expense_id: string;
  recipient_user_id: string;
  expo_push_token: string;
  platform: "android" | "ios" | null;
  status: DeliveryStatus;
  attempt_count: number;
  next_retry_at: string | null;
  expo_ticket_id: string | null;
};

export type ClaimDispatchRow = {
  claimed: boolean;
  claim_reason: string;
  status: DispatchStatus;
  lease_token: string | null;
  lease_expires_at: string | null;
  next_retry_at: string | null;
  attempt_count: number;
};

export type ExpoPushMessage = {
  to: string;
  sound: "default";
  channelId: "default";
  priority: "high";
  title: string;
  body: string;
  data: {
    type: "expense_added";
    expenseId: string;
    groupId: string;
  };
};

export type ExpoPushTicket = {
  status?: unknown;
  id?: unknown;
  message?: unknown;
  details?: {
    error?: unknown;
  } | null;
};

export type DeliveryOutcomeUpdate = {
  deliveryId: string;
  expenseId: string;
  recipientUserId: string;
  expoPushToken: string;
  platform: "android" | "ios" | null;
  status: DeliveryStatus;
  attemptCount: number;
  nextRetryAt: string | null;
  expoTicketId: string | null;
  ticketReceivedAt: string | null;
  lastErrorCode: string | null;
  lastError: string | null;
  updatedAt: string;
};

export type FinalizeDispatchRow = {
  finalized: boolean;
  stale_lease: boolean;
  status: DispatchStatus | "missing";
  ticketed_count: number;
  retryable_count: number;
  permanent_failed_count: number;
  next_retry_at: string | null;
};

export interface NotifyUserAuthClient {
  getUser(jwt: string): Promise<{ data: { user: { id: string } | null }; error: unknown }>;
}

export interface NotifyDataAdapter {
  getExpenseById(expenseId: string): Promise<ExpenseRow | null>;
  isUserMemberOfGroup(groupId: string, userId: string): Promise<boolean>;
  getGroupName(groupId: string): Promise<string | null>;
  getProfileDisplayName(userId: string): Promise<string | null>;
  getGroupRecipientIds(groupId: string, excludeUserId: string): Promise<string[]>;
  getDevicePushTokensForUsers(userIds: string[]): Promise<DevicePushTokenRow[]>;
  claimDispatchLease(params: {
    expenseId: string;
    groupId: string;
    paidBy: string;
    leaseSeconds: number;
  }): Promise<ClaimDispatchRow>;
  ensurePendingDeliveries(
    expenseId: string,
    tokens: DevicePushTokenRow[]
  ): Promise<void>;
  getDeliveriesForExpense(expenseId: string): Promise<DeliveryRow[]>;
  recordDeliveryChunkOutcomes(updates: DeliveryOutcomeUpdate[]): Promise<void>;
  deleteInvalidPushTokens(tokens: string[]): Promise<void>;
  finalizeDispatch(params: {
    expenseId: string;
    leaseToken: string;
    lastError: string | null;
    forceRetryable: boolean;
    forceRetryAt: string | null;
    maxDeliveryAttempts: number;
  }): Promise<FinalizeDispatchRow>;
}

export interface NotifyExpenseDeps {
  getEnv?: (name: string) => string | undefined;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  createUserAuthClient?: (authHeader: string) => Promise<NotifyUserAuthClient>;
  createDataAdapter?: () => Promise<NotifyDataAdapter>;
  leaseSeconds?: number;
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

export function sanitizePushLogText(value: unknown, maxLen = 220): string {
  const raw = typeof value === "string" ? value : String(value ?? "");
  return raw
    .replace(EXPO_TOKEN_IN_TEXT_REGEX, "[REDACTED_TOKEN]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function computeRetryBackoffSeconds(attemptNumber: number): number {
  const safeAttempt = Math.max(1, Math.floor(attemptNumber));
  return Math.min(MAX_RETRY_DELAY_SECONDS, BASE_RETRY_DELAY_SECONDS * Math.pow(2, safeAttempt - 1));
}

function formatExpenseNotificationBody(
  payerName: string | null,
  rawTitle: string,
  rawAmount: number | string,
  groupName: string | null
): string {
  const safePayer = sanitizePushLogText(payerName || "Someone", 40) || "Someone";
  const safeGroup = sanitizePushLogText(groupName || "Group", 40) || "Group";
  const safeTitle = sanitizePushLogText(rawTitle || "Expense", 60) || "Expense";
  const numericAmount = typeof rawAmount === "number" ? rawAmount : Number.parseFloat(String(rawAmount));
  const formattedAmount = Number.isFinite(numericAmount) ? numericAmount.toFixed(2) : "0.00";
  return `${safePayer} added "${safeTitle}" (₹${formattedAmount}) in ${safeGroup}.`;
}

function extractBearerJwt(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const match = headerValue.match(/^Bearer\s+([^\s]+)$/i);
  return match?.[1]?.trim() || null;
}

type TicketClassification =
  | { kind: "ticket_ok"; ticketId: string }
  | { kind: "retryable"; errorCode: string; safeError: string }
  | { kind: "invalid_token"; errorCode: string; safeError: string }
  | { kind: "permanent"; errorCode: string; safeError: string };

const PERMANENT_TICKET_ERRORS = new Set([
  "DeviceNotRegistered",
  "MessageTooBig",
  "InvalidCredentials",
  "MismatchSenderId",
  "DeveloperError"
]);

function classifyExpoTicket(rawTicket: unknown): TicketClassification {
  if (!rawTicket || typeof rawTicket !== "object" || Array.isArray(rawTicket)) {
    return {
      kind: "retryable",
      errorCode: "MalformedTicket",
      safeError: "Expo Push API returned a malformed ticket item."
    };
  }

  const ticket = rawTicket as ExpoPushTicket;
  if (ticket.status === "ok" && typeof ticket.id === "string" && ticket.id.trim().length > 0) {
    return {
      kind: "ticket_ok",
      ticketId: ticket.id.trim()
    };
  }

  if (ticket.status === "error") {
    const rawCode =
      ticket.details && typeof ticket.details === "object" && typeof ticket.details.error === "string"
        ? ticket.details.error.trim()
        : "UnknownExpoTicketError";
    const safeError = sanitizePushLogText(ticket.message || rawCode || "Expo push ticket error");

    if (rawCode === "DeviceNotRegistered") {
      return {
        kind: "invalid_token",
        errorCode: rawCode,
        safeError
      };
    }

    if (rawCode === "MessageRateExceeded") {
      return {
        kind: "retryable",
        errorCode: rawCode,
        safeError
      };
    }

    if (PERMANENT_TICKET_ERRORS.has(rawCode)) {
      return {
        kind: "permanent",
        errorCode: rawCode,
        safeError
      };
    }

    return {
      kind: "retryable",
      errorCode: rawCode || "TransientTicketError",
      safeError
    };
  }

  return {
    kind: "retryable",
    errorCode: "UnexpectedTicketStatus",
    safeError: "Expo Push API returned an unexpected ticket status."
  };
}

type ChunkSendResult =
  | { kind: "tickets"; tickets: TicketClassification[] }
  | { kind: "chunk_error"; retryable: boolean; errorCode: string; safeError: string };

async function sendExpoPushChunk(
  fetchImpl: typeof fetch,
  messages: ExpoPushMessage[],
  expoAccessToken: string | undefined
): Promise<ChunkSendResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), EXPO_FETCH_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Accept-Encoding": "gzip, deflate",
      "Content-Type": "application/json"
    };
    if (expoAccessToken?.trim()) {
      headers.Authorization = `Bearer ${expoAccessToken.trim()}`;
    }

    const response = await fetchImpl(EXPO_PUSH_SEND_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(messages),
      signal: controller.signal
    });

    const rawText = await response.text();
    let parsedJson: unknown = null;
    try {
      parsedJson = rawText ? JSON.parse(rawText) : null;
    } catch {
      return {
        kind: "chunk_error",
        retryable: response.status === 429 || response.status >= 500 || response.ok,
        errorCode: `InvalidJsonHTTP${response.status}`,
        safeError: `Expo Push API returned invalid JSON (HTTP ${response.status}).`
      };
    }

    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      return {
        kind: "chunk_error",
        retryable,
        errorCode: `HTTP_${response.status}`,
        safeError: sanitizePushLogText(`Expo Push API responded with HTTP ${response.status}.`)
      };
    }

    if (
      !parsedJson ||
      typeof parsedJson !== "object" ||
      Array.isArray(parsedJson) ||
      !Array.isArray((parsedJson as { data?: unknown }).data)
    ) {
      return {
        kind: "chunk_error",
        retryable: true,
        errorCode: "MalformedExpoResponse",
        safeError: "Expo Push API returned malformed response payload."
      };
    }

    const tickets = (parsedJson as { data: unknown[] }).data;
    if (tickets.length !== messages.length) {
      return {
        kind: "chunk_error",
        retryable: true,
        errorCode: "TicketCountMismatch",
        safeError: `Expo Push API returned ${tickets.length} tickets for ${messages.length} messages.`
      };
    }

    return {
      kind: "tickets",
      tickets: tickets.map(classifyExpoTicket)
    };
  } catch (err: unknown) {
    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" || err.message.toLowerCase().includes("abort"));
    return {
      kind: "chunk_error",
      retryable: true,
      errorCode: isAbort ? "ExpoTimeout" : "ExpoNetworkError",
      safeError: isAbort
        ? "Expo Push API request timed out."
        : sanitizePushLogText(err instanceof Error ? err.message : "Network error calling Expo Push API.")
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function handleNotifyExpenseAdded(
  req: Request,
  deps: NotifyExpenseDeps = {}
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
  const leaseSeconds = deps.leaseSeconds ?? DEFAULT_LEASE_SECONDS;

  const jwt = extractBearerJwt(req.headers.get("authorization"));
  if (!jwt) {
    return jsonResponse(401, { ok: false, error: "Missing or invalid authorization token." });
  }

  let bodyJson: unknown;
  try {
    bodyJson = await req.json();
  } catch {
    return jsonResponse(400, { ok: false, error: "Invalid JSON request body." });
  }

  if (!bodyJson || typeof bodyJson !== "object" || Array.isArray(bodyJson)) {
    return jsonResponse(400, { ok: false, error: "Request body must be a JSON object." });
  }

  const rawExpenseId = (bodyJson as { expenseId?: unknown }).expenseId;
  const expenseId = typeof rawExpenseId === "string" ? rawExpenseId.trim() : "";
  if (!UUID_REGEX.test(expenseId)) {
    return jsonResponse(400, { ok: false, error: "A valid expenseId UUID is required." });
  }

  const rawOptionalGroupId = (bodyJson as { groupId?: unknown }).groupId;
  let expectedGroupId: string | null = null;
  if (rawOptionalGroupId !== undefined && rawOptionalGroupId !== null) {
    if (typeof rawOptionalGroupId !== "string" || !UUID_REGEX.test(rawOptionalGroupId.trim())) {
      return jsonResponse(400, { ok: false, error: "Optional groupId must be a valid UUID." });
    }
    expectedGroupId = rawOptionalGroupId.trim();
  }

  let userAuthClient: NotifyUserAuthClient;
  let dataAdapter: NotifyDataAdapter;
  try {
    userAuthClient = deps.createUserAuthClient
      ? await deps.createUserAuthClient(`Bearer ${jwt}`)
      : await createDefaultUserAuthClient(`Bearer ${jwt}`, getEnv);
    dataAdapter = deps.createDataAdapter
      ? await deps.createDataAdapter()
      : await createDefaultDataAdapter(getEnv);
  } catch (err) {
    console.error("[notify-expense-added] Initialization failure:", sanitizePushLogText(err instanceof Error ? err.message : err));
    return jsonResponse(500, { ok: false, error: "Push dispatch service is not configured." });
  }

  const { data: userData, error: userError } = await userAuthClient.getUser(jwt);
  const callerId = userData?.user?.id;
  if (userError || !callerId || !UUID_REGEX.test(callerId)) {
    return jsonResponse(401, { ok: false, error: "Invalid or expired authentication session." });
  }

  let expense: ExpenseRow | null = null;
  try {
    expense = await dataAdapter.getExpenseById(expenseId);
  } catch (err) {
    console.error("[notify-expense-added] Failed to load expense:", sanitizePushLogText(err instanceof Error ? err.message : err));
    return jsonResponse(500, { ok: false, error: "Failed to verify expense." });
  }

  if (!expense) {
    return jsonResponse(404, { ok: false, error: "Expense not found." });
  }

  if (expectedGroupId && expectedGroupId !== expense.group_id) {
    return jsonResponse(403, { ok: false, error: "Expense does not belong to the specified group." });
  }

  if (expense.paid_by !== callerId) {
    return jsonResponse(403, { ok: false, error: "Only the expense creator can trigger notifications." });
  }

  let callerIsMember = false;
  try {
    callerIsMember = await dataAdapter.isUserMemberOfGroup(expense.group_id, callerId);
  } catch (err) {
    console.error("[notify-expense-added] Failed to verify caller membership:", sanitizePushLogText(err instanceof Error ? err.message : err));
    return jsonResponse(500, { ok: false, error: "Failed to verify group membership." });
  }

  if (!callerIsMember) {
    return jsonResponse(403, { ok: false, error: "Caller is not a member of this group." });
  }

  let claim: ClaimDispatchRow;
  try {
    claim = await dataAdapter.claimDispatchLease({
      expenseId: expense.id,
      groupId: expense.group_id,
      paidBy: expense.paid_by,
      leaseSeconds
    });
  } catch (err) {
    console.error("[notify-expense-added] Claim lease failed:", sanitizePushLogText(err instanceof Error ? err.message : err));
    return jsonResponse(500, { ok: false, error: "Failed to claim notification dispatch lease." });
  }

  if (!claim.claimed) {
    if (claim.claim_reason === "already_completed") {
      return jsonResponse(200, {
        ok: true,
        idempotent: true,
        status: claim.status
      });
    }
    if (claim.claim_reason === "lease_active") {
      return jsonResponse(202, {
        ok: true,
        inProgress: true,
        status: claim.status
      });
    }
    return jsonResponse(202, {
      ok: false,
      retryDeferred: true,
      status: claim.status,
      nextRetryAt: claim.next_retry_at
    });
  }

  const leaseToken = claim.lease_token!;
  const releaseLeaseOnError = async (message: string): Promise<void> => {
    const now = nowFn();
    const retryAt = new Date(now.getTime() + BASE_RETRY_DELAY_SECONDS * 1000).toISOString();
    try {
      await dataAdapter.finalizeDispatch({
        expenseId: expense!.id,
        leaseToken,
        lastError: sanitizePushLogText(message),
        forceRetryable: true,
        forceRetryAt: retryAt,
        maxDeliveryAttempts: MAX_DELIVERY_ATTEMPTS
      });
    } catch {
      // Lease timeout protects against stuck state even if fallback release fails
    }
  };

  try {
    const [recipientIds, groupName, payerName] = await Promise.all([
      dataAdapter.getGroupRecipientIds(expense.group_id, expense.paid_by),
      dataAdapter.getGroupName(expense.group_id),
      dataAdapter.getProfileDisplayName(expense.paid_by)
    ]);

    if (recipientIds.length === 0) {
      const finalized = await dataAdapter.finalizeDispatch({
        expenseId: expense.id,
        leaseToken,
        lastError: null,
        forceRetryable: false,
        forceRetryAt: null,
        maxDeliveryAttempts: MAX_DELIVERY_ATTEMPTS
      });
      if (finalized.stale_lease) {
        return jsonResponse(409, {
          ok: false,
          staleLease: true,
          status: finalized.status
        });
      }
      return jsonResponse(200, {
        ok: true,
        status: finalized.status,
        dispatchedCount: 0
      });
    }

    const registeredTokens = await dataAdapter.getDevicePushTokensForUsers(recipientIds);
    const filteredTokens = registeredTokens.filter(
      (row) => row.user_id !== expense!.paid_by && Boolean(row.expo_push_token?.trim())
    );

    if (filteredTokens.length > 0) {
      await dataAdapter.ensurePendingDeliveries(expense.id, filteredTokens);
    }

    const existingDeliveries = await dataAdapter.getDeliveriesForExpense(expense.id);
    if (existingDeliveries.length === 0) {
      const finalized = await dataAdapter.finalizeDispatch({
        expenseId: expense.id,
        leaseToken,
        lastError: null,
        forceRetryable: false,
        forceRetryAt: null,
        maxDeliveryAttempts: MAX_DELIVERY_ATTEMPTS
      });
      if (finalized.stale_lease) {
        return jsonResponse(409, {
          ok: false,
          staleLease: true,
          status: finalized.status
        });
      }
      return jsonResponse(200, {
        ok: true,
        status: finalized.status,
        dispatchedCount: 0
      });
    }

    const nowMs = nowFn().getTime();
    const eligibleDeliveries = existingDeliveries.filter((delivery) => {
      if (delivery.status === "pending") return true;
      if (delivery.status !== "failed_retryable") return false;
      if (delivery.attempt_count >= MAX_DELIVERY_ATTEMPTS) return false;
      if (!delivery.next_retry_at) return true;
      const nextRetryMs = Date.parse(delivery.next_retry_at);
      return Number.isNaN(nextRetryMs) || nextRetryMs <= nowMs;
    });

    const notificationBody = formatExpenseNotificationBody(
      payerName,
      expense.title,
      expense.amount,
      groupName
    );
    const expoAccessToken = getEnv("EXPO_ACCESS_TOKEN");
    const invalidTokensToDelete = new Set<string>();

    // Reliability note: Expo Push API `/push/send` provides no client idempotency key.
    // Batching ticket persistence to one atomic DB upsert per chunk shrinks the crash window
    // between Expo ingestion and DB commit, yielding an explicit at-least-once guarantee:
    // if an isolate crashes/times out post-send before the chunk upsert commits, expired-lease
    // recovery resends those unpersisted rows rather than risking silent non-delivery.
    for (let offset = 0; offset < eligibleDeliveries.length; offset += MAX_EXPO_SEND_BATCH_SIZE) {
      const chunk = eligibleDeliveries.slice(offset, offset + MAX_EXPO_SEND_BATCH_SIZE);
      const messages: ExpoPushMessage[] = chunk.map((delivery) => ({
        to: delivery.expo_push_token,
        sound: "default",
        channelId: "default",
        priority: "high",
        title: "New Expense Added",
        body: notificationBody,
        data: {
          type: "expense_added",
          expenseId: expense!.id,
          groupId: expense!.group_id
        }
      }));

      const chunkResult = await sendExpoPushChunk(fetchImpl, messages, expoAccessToken);
      const stepNow = nowFn();
      const stepNowIso = stepNow.toISOString();
      const chunkUpdates: DeliveryOutcomeUpdate[] = [];

      if (chunkResult.kind === "chunk_error") {
        for (const delivery of chunk) {
          const nextAttempt = delivery.attempt_count + 1;
          const exhausted = !chunkResult.retryable || nextAttempt >= MAX_DELIVERY_ATTEMPTS;
          const nextStatus: DeliveryStatus = exhausted ? "failed_permanent" : "failed_retryable";
          const nextRetryAt = exhausted
            ? null
            : new Date(stepNow.getTime() + computeRetryBackoffSeconds(nextAttempt) * 1000).toISOString();

          chunkUpdates.push({
            deliveryId: delivery.id,
            expenseId: delivery.expense_id,
            recipientUserId: delivery.recipient_user_id,
            expoPushToken: delivery.expo_push_token,
            platform: delivery.platform,
            status: nextStatus,
            attemptCount: nextAttempt,
            nextRetryAt,
            expoTicketId: null,
            ticketReceivedAt: null,
            lastErrorCode: chunkResult.errorCode,
            lastError: chunkResult.safeError,
            updatedAt: stepNowIso
          });
        }
        await dataAdapter.recordDeliveryChunkOutcomes(chunkUpdates);
        continue;
      }

      for (let idx = 0; idx < chunk.length; idx += 1) {
        const delivery = chunk[idx];
        const ticket = chunkResult.tickets[idx];
        const nextAttempt = delivery.attempt_count + 1;

        if (ticket.kind === "ticket_ok") {
          chunkUpdates.push({
            deliveryId: delivery.id,
            expenseId: delivery.expense_id,
            recipientUserId: delivery.recipient_user_id,
            expoPushToken: delivery.expo_push_token,
            platform: delivery.platform,
            status: "ticket_ok",
            attemptCount: nextAttempt,
            nextRetryAt: null,
            expoTicketId: ticket.ticketId,
            ticketReceivedAt: stepNowIso,
            lastErrorCode: null,
            lastError: null,
            updatedAt: stepNowIso
          });
          continue;
        }

        if (ticket.kind === "invalid_token") {
          invalidTokensToDelete.add(delivery.expo_push_token);
          chunkUpdates.push({
            deliveryId: delivery.id,
            expenseId: delivery.expense_id,
            recipientUserId: delivery.recipient_user_id,
            expoPushToken: delivery.expo_push_token,
            platform: delivery.platform,
            status: "failed_permanent",
            attemptCount: nextAttempt,
            nextRetryAt: null,
            expoTicketId: null,
            ticketReceivedAt: null,
            lastErrorCode: ticket.errorCode,
            lastError: ticket.safeError,
            updatedAt: stepNowIso
          });
          continue;
        }

        if (ticket.kind === "permanent" || nextAttempt >= MAX_DELIVERY_ATTEMPTS) {
          chunkUpdates.push({
            deliveryId: delivery.id,
            expenseId: delivery.expense_id,
            recipientUserId: delivery.recipient_user_id,
            expoPushToken: delivery.expo_push_token,
            platform: delivery.platform,
            status: "failed_permanent",
            attemptCount: nextAttempt,
            nextRetryAt: null,
            expoTicketId: null,
            ticketReceivedAt: null,
            lastErrorCode: ticket.errorCode,
            lastError: ticket.safeError,
            updatedAt: stepNowIso
          });
          continue;
        }

        const retryAt = new Date(
          stepNow.getTime() + computeRetryBackoffSeconds(nextAttempt) * 1000
        ).toISOString();
        chunkUpdates.push({
          deliveryId: delivery.id,
          expenseId: delivery.expense_id,
          recipientUserId: delivery.recipient_user_id,
          expoPushToken: delivery.expo_push_token,
          platform: delivery.platform,
          status: "failed_retryable",
          attemptCount: nextAttempt,
          nextRetryAt: retryAt,
          expoTicketId: null,
          ticketReceivedAt: null,
          lastErrorCode: ticket.errorCode,
          lastError: ticket.safeError,
          updatedAt: stepNowIso
        });
      }

      await dataAdapter.recordDeliveryChunkOutcomes(chunkUpdates);
    }

    if (invalidTokensToDelete.size > 0) {
      await dataAdapter.deleteInvalidPushTokens(Array.from(invalidTokensToDelete));
    }

    // Atomic parent-first finalization re-queries deliveries under FOR UPDATE lock so concurrent
    // receipt requeues are never overwritten by a stale 'sent' state.
    const finalized = await dataAdapter.finalizeDispatch({
      expenseId: expense.id,
      leaseToken,
      lastError: null,
      forceRetryable: false,
      forceRetryAt: null,
      maxDeliveryAttempts: MAX_DELIVERY_ATTEMPTS
    });

    if (finalized.stale_lease) {
      return jsonResponse(409, {
        ok: false,
        staleLease: true,
        status: finalized.status
      });
    }

    if (finalized.retryable_count > 0) {
      return jsonResponse(503, {
        ok: false,
        retryable: true,
        status: finalized.status,
        ticketedCount: finalized.ticketed_count,
        retryableCount: finalized.retryable_count,
        permanentFailedCount: finalized.permanent_failed_count,
        nextRetryAt: finalized.next_retry_at
      });
    }

    return jsonResponse(200, {
      ok: true,
      status: finalized.status,
      ticketedCount: finalized.ticketed_count,
      retryableCount: 0,
      permanentFailedCount: finalized.permanent_failed_count
    });
  } catch (err) {
    const safeMsg = sanitizePushLogText(err instanceof Error ? err.message : "Dispatch failed.");
    console.error("[notify-expense-added] Unhandled dispatch failure:", safeMsg);
    await releaseLeaseOnError(safeMsg);
    return jsonResponse(500, {
      ok: false,
      retryable: true,
      error: "Failed to process push notification dispatch."
    });
  }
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

async function createDefaultUserAuthClient(
  authHeader: string,
  getEnv: (name: string) => string | undefined
): Promise<NotifyUserAuthClient> {
  const supabaseUrl = getEnv("SUPABASE_URL")?.trim();
  const publicApiKey =
    getEnv("SUPABASE_ANON_KEY")?.trim() || getEnv("SUPABASE_PUBLISHABLE_KEY")?.trim();
  if (!supabaseUrl || !publicApiKey) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_ANON_KEY/SUPABASE_PUBLISHABLE_KEY.");
  }
  const client = resolvedCreateClient(supabaseUrl, publicApiKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: authHeader } }
  });
  return {
    getUser: (jwt: string) => client.auth.getUser(jwt)
  };
}

async function createDefaultDataAdapter(
  getEnv: (name: string) => string | undefined
): Promise<NotifyDataAdapter> {
  const supabaseUrl = getEnv("SUPABASE_URL")?.trim();
  if (!supabaseUrl) {
    throw new Error("Missing SUPABASE_URL.");
  }
  const adminCredential = resolveAdminSupabaseCredential(getEnv);
  const admin = createConfiguredAdminClient(supabaseUrl, adminCredential, resolvedCreateClient);

  return {
    async getExpenseById(expenseId: string): Promise<ExpenseRow | null> {
      const { data, error } = await admin
        .from("expenses")
        .select("id, group_id, title, amount, paid_by")
        .eq("id", expenseId)
        .maybeSingle();
      if (error) throw error;
      return (data as ExpenseRow | null) ?? null;
    },

    async isUserMemberOfGroup(groupId: string, userId: string): Promise<boolean> {
      const { data, error } = await admin
        .from("group_members")
        .select("user_id")
        .eq("group_id", groupId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw error;
      return Boolean(data?.user_id);
    },

    async getGroupName(groupId: string): Promise<string | null> {
      const { data, error } = await admin
        .from("groups")
        .select("name")
        .eq("id", groupId)
        .maybeSingle();
      if (error) throw error;
      return typeof data?.name === "string" ? data.name : null;
    },

    async getProfileDisplayName(userId: string): Promise<string | null> {
      const { data, error } = await admin
        .from("profiles")
        .select("full_name")
        .eq("id", userId)
        .maybeSingle();
      if (error) throw error;
      return typeof data?.full_name === "string" ? data.full_name : null;
    },

    async getGroupRecipientIds(groupId: string, excludeUserId: string): Promise<string[]> {
      const { data, error } = await admin
        .from("group_members")
        .select("user_id")
        .eq("group_id", groupId)
        .neq("user_id", excludeUserId);
      if (error) throw error;
      return Array.from(
        new Set(
          ((data ?? []) as GroupMemberRow[])
            .map((row) => row.user_id)
            .filter((id) => typeof id === "string" && id !== excludeUserId)
        )
      );
    },

    async getDevicePushTokensForUsers(userIds: string[]): Promise<DevicePushTokenRow[]> {
      if (userIds.length === 0) return [];
      const { data, error } = await admin
        .from("device_push_tokens")
        .select("id, user_id, expo_push_token, platform")
        .in("user_id", userIds);
      if (error) throw error;
      return (data ?? []) as DevicePushTokenRow[];
    },

    async claimDispatchLease(params): Promise<ClaimDispatchRow> {
      const { data, error } = await admin.rpc("claim_expense_push_dispatch", {
        p_expense_id: params.expenseId,
        p_group_id: params.groupId,
        p_paid_by: params.paidBy,
        p_lease_seconds: params.leaseSeconds
      });
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      if (!row || typeof row.claimed !== "boolean") {
        throw new Error("Unexpected response from claim_expense_push_dispatch RPC.");
      }
      return row as ClaimDispatchRow;
    },

    async ensurePendingDeliveries(expenseId: string, tokens: DevicePushTokenRow[]): Promise<void> {
      if (tokens.length === 0) return;
      const rows = tokens.map((tokenRow) => ({
        expense_id: expenseId,
        recipient_user_id: tokenRow.user_id,
        expo_push_token: tokenRow.expo_push_token,
        platform: tokenRow.platform,
        status: "pending",
        attempt_count: 0
      }));
      const { error } = await admin
        .from("expense_push_deliveries")
        .upsert(rows, {
          onConflict: "expense_id,expo_push_token",
          ignoreDuplicates: true
        });
      if (error) throw error;
    },

    async getDeliveriesForExpense(expenseId: string): Promise<DeliveryRow[]> {
      const { data, error } = await admin
        .from("expense_push_deliveries")
        .select(
          "id, expense_id, recipient_user_id, expo_push_token, platform, status, attempt_count, next_retry_at, expo_ticket_id"
        )
        .eq("expense_id", expenseId)
        .order("created_at", { ascending: true });
      if (error) throw error;
      return (data ?? []) as DeliveryRow[];
    },

    async recordDeliveryChunkOutcomes(updates: DeliveryOutcomeUpdate[]): Promise<void> {
      if (updates.length === 0) return;
      const upsertRows = updates.map((u) => ({
        expense_id: u.expenseId,
        recipient_user_id: u.recipientUserId,
        expo_push_token: u.expoPushToken,
        platform: u.platform,
        status: u.status,
        attempt_count: u.attemptCount,
        next_retry_at: u.nextRetryAt,
        expo_ticket_id: u.expoTicketId,
        ticket_received_at: u.ticketReceivedAt,
        last_error_code: u.lastErrorCode,
        last_error: u.lastError,
        updated_at: u.updatedAt
      }));
      const { error } = await admin
        .from("expense_push_deliveries")
        .upsert(upsertRows, {
          onConflict: "expense_id,expo_push_token"
        });
      if (error) throw error;
    },

    async deleteInvalidPushTokens(tokens: string[]): Promise<void> {
      if (tokens.length === 0) return;
      const { error } = await admin
        .from("device_push_tokens")
        .delete()
        .in("expo_push_token", tokens);
      if (error) throw error;
    },

    async finalizeDispatch(params): Promise<FinalizeDispatchRow> {
      const { data, error } = await admin.rpc("finalize_expense_push_dispatch", {
        p_expense_id: params.expenseId,
        p_lease_token: params.leaseToken,
        p_last_error: params.lastError,
        p_force_retryable: params.forceRetryable,
        p_force_retry_at: params.forceRetryAt,
        p_max_delivery_attempts: params.maxDeliveryAttempts
      });
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      if (!row || typeof row.finalized !== "boolean") {
        throw new Error("Unexpected response from finalize_expense_push_dispatch RPC.");
      }
      return row as FinalizeDispatchRow;
    }
  };
}

const denoServe = (globalThis as {
  Deno?: { serve?: (handler: (req: Request) => Response | Promise<Response>) => void };
}).Deno?.serve;

if (typeof denoServe === "function") {
  denoServe((req: Request) => handleNotifyExpenseAdded(req));
}
