export type SchemaMigrationRecord = {
  version: number;
  name: string;
  applied_at: string;
};

export type CachedProfileRow = {
  account_id: string;
  id: string;
  full_name: string;
  email: string;
  avatar_url: string | null;
  created_at: string | null;
  synced_at: string;
};

export type UpsertProfileInput = {
  id: string;
  full_name: string;
  email: string;
  avatar_url?: string | null;
  created_at?: string | null;
  synced_at?: string;
};

export type CachedGroupRow = {
  account_id: string;
  id: string;
  name: string;
  created_by: string;
  created_at: string;
  synced_at: string;
};

export type UpsertGroupInput = {
  id: string;
  name: string;
  created_by: string;
  created_at: string;
  synced_at?: string;
};

export type CachedGroupMemberRow = {
  account_id: string;
  group_id: string;
  user_id: string;
  joined_at: string | null;
  synced_at: string;
};

export type UpsertGroupMemberInput = {
  group_id: string;
  user_id: string;
  joined_at?: string | null;
  synced_at?: string;
};

export type ExpenseSyncStatus = "synced" | "pending" | "syncing" | "failed";

export type CachedExpenseRow = {
  account_id: string;
  id: string;
  group_id: string;
  title: string;
  amount: number;
  paid_by: string;
  notes: string | null;
  created_at: string;
  synced_at: string;
  sync_status: ExpenseSyncStatus;
  local_id: string | null;
  server_id: string | null;
  created_offline_at: string | null;
  sync_error: string | null;
};

export type UpsertExpenseInput = {
  id: string;
  group_id: string;
  title: string;
  amount: number;
  paid_by: string;
  notes?: string | null;
  created_at: string;
  synced_at?: string;
  sync_status?: ExpenseSyncStatus;
  local_id?: string | null;
  server_id?: string | null;
  created_offline_at?: string | null;
  sync_error?: string | null;
};

export type CachedExpenseSplitRow = {
  account_id: string;
  id: string;
  expense_id: string;
  user_id: string;
  amount_owed: number;
  synced_at: string;
  sync_status: ExpenseSyncStatus;
  local_id: string | null;
};

export type UpsertExpenseSplitInput = {
  id: string;
  expense_id: string;
  user_id: string;
  amount_owed: number;
  synced_at?: string;
  sync_status?: ExpenseSyncStatus;
  local_id?: string | null;
};

export type CreatePendingExpenseSplitInput = {
  user_id: string;
  amount_owed: number;
};

export type CreatePendingExpenseInput = {
  group_id: string;
  title: string;
  amount: number;
  paid_by: string;
  notes?: string | null;
  splits: CreatePendingExpenseSplitInput[];
};

export type CreatePendingExpenseResult = {
  expense: CachedExpenseRow;
  splits: CachedExpenseSplitRow[];
};

export type DeletePendingExpenseCode =
  | "DELETED"
  | "INVALID_ID"
  | "NOT_FOUND"
  | "UNAUTHORIZED"
  | "ALREADY_SYNCED"
  | "SYNC_IN_PROGRESS";

export type DeletePendingExpenseResult = {
  deleted: boolean;
  code: DeletePendingExpenseCode;
  deletedSplitsCount: number;
  error: string | null;
};

export type SyncQueueExpenseWithSplits = {
  expense: CachedExpenseRow;
  splits: CachedExpenseSplitRow[];
};

export type ClaimPendingExpenseResult =
  | {
      claimed: true;
      expense: CachedExpenseRow;
      splits: CachedExpenseSplitRow[];
    }
  | {
      claimed: false;
      reason: "NOT_FOUND" | "ALREADY_SYNCED" | "ALREADY_SYNCING" | "INVALID_STATUS";
      expense: CachedExpenseRow | null;
    };

export type CompleteOfflineExpenseSyncServerSplitInput = {
  id: string;
  user_id: string;
  amount_owed: number;
};

export type CompleteOfflineExpenseSyncInput = {
  localExpenseId: string;
  serverExpense: {
    id: string;
    group_id: string;
    title: string;
    amount: number;
    paid_by: string;
    notes?: string | null;
    created_at: string;
  };
  serverSplits: CompleteOfflineExpenseSyncServerSplitInput[];
  syncedAt?: string;
};

export type CompleteOfflineExpenseSyncResult = {
  completed: boolean;
  alreadySynced: boolean;
  expense: CachedExpenseRow | null;
  splits: CachedExpenseSplitRow[];
};

export type ResetStaleSyncingResult = {
  resetCount: number;
  resetExpenseIds: string[];
};

export type RequeueClaimedExpenseResult = {
  requeued: boolean;
  reason: "REQUEUED" | "NOT_FOUND" | "ALREADY_SYNCED" | "NOT_SYNCING";
  expense: CachedExpenseRow | null;
};

export type UnsyncedExpenseSummary = {
  total: number;
  pending: number;
  syncing: number;
  failed: number;
};

export type CachedSettlementRow = {
  account_id: string;
  id: string;
  group_id: string;
  payer_id: string;
  receiver_id: string;
  amount: number;
  settled_at: string;
  status: string;
  confirmed_at: string | null;
  confirmed_by: string | null;
  notes: string | null;
  synced_at: string;
};

export type UpsertSettlementInput = {
  id: string;
  group_id: string;
  payer_id: string;
  receiver_id: string;
  amount: number;
  settled_at: string;
  status: string;
  confirmed_at?: string | null;
  confirmed_by?: string | null;
  notes?: string | null;
  synced_at?: string;
};

export type SyncMetadataRow = {
  account_id: string;
  entity_key: string;
  last_synced_at: string;
};

export type DatabaseInitState = {
  initialized: boolean;
  schemaVersion: number;
  error: string | null;
};

export type PendingPushDispatchStatus = "pending" | "processing" | "failed" | "completed";

export type PendingPushDispatchRow = {
  account_id: string;
  expense_id: string;
  status: PendingPushDispatchStatus;
  attempt_count: number;
  next_retry_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};
