import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Header } from "../components/Header";
import { CustomButton } from "../components/CustomButton";
import { Avatar } from "../components/Avatar";
import { OfflineBanner, OfflineStateCard } from "../components/OfflineNotice";
import { SyncStatusBadge } from "../components/SyncStatusBadge";
import {
  isDeletableOfflineExpenseStatus,
  isLocalPendingId,
  isUnsyncedExpenseStatus
} from "../src/db";
import { useAuth } from "../src/hooks/useAuth";
import { getExpenseDetails, type ExpenseWithPayer } from "../src/services/expenseService";
import { getGroupDetails, type GroupDetails } from "../src/services/groupService";
import { formatCurrency, formatLastSynced } from "../src/utils/format";
import {
  deleteExpense,
  deleteLocalPendingExpense,
  getExpenseSplitsWithProfiles,
  type SplitWithProfileRow
} from "../src/services/splitService";
import {
  subscribeToSyncEvents,
  syncExpenseById
} from "../src/services/syncService";
import {
  formatUserSyncError,
  getManualRetryFeedback,
  validateManualRetryEligibility
} from "../src/utils/syncErrorFormat";
import { useTheme } from "../src/hooks/useTheme";
import { ColorTheme } from "../src/constants/theme";

type SplitWithProfile = SplitWithProfileRow;

export default function ExpenseDetailsScreen() {
  const { expenseId, groupId } = useLocalSearchParams<{ expenseId: string; groupId: string }>();
  const {
    user: currentUser,
    session,
    isOffline,
    isLoggingOut,
    isSessionExpiredOffline,
    isReadOnlyOffline,
    retryAuth,
    markOffline
  } = useAuth();
  const { theme } = useTheme();
  const styles = getStyles(theme);

  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);
  const [isRetryingSync, setIsRetryingSync] = useState(false);
  const [expense, setExpense] = useState<ExpenseWithPayer | null>(null);
  const [splits, setSplits] = useState<SplitWithProfile[]>([]);
  const [group, setGroup] = useState<GroupDetails | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const deletingRef = useRef(false);
  const retryingSyncRef = useRef(false);
  const isMountedRef = useRef(true);
  const latestRequestIdRef = useRef(0);
  const accountIdRef = useRef<string | undefined>(undefined);
  const expenseRef = useRef<ExpenseWithPayer | null>(null);
  const [dataSource, setDataSource] = useState<"remote" | "cache" | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [offlineEmptyError, setOfflineEmptyError] = useState<string | null>(null);

  const allowRemote = Boolean(session && !isOffline);
  const accountId = currentUser?.id;
  accountIdRef.current = accountId;
  expenseRef.current = expense;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadExpenseData = async (options?: { silent?: boolean; allowRemoteOverride?: boolean }) => {
    if (!expenseId || !groupId) return;
    const requestId = ++latestRequestIdRef.current;
    const requestAccountId = accountId;
    if (!options?.silent) {
      setLoading(true);
    }

    const cacheOpts = {
      allowRemote: options?.allowRemoteOverride ?? allowRemote,
      accountId: requestAccountId
    };
    const [expenseRes, splitsRes, groupRes] = await Promise.all([
      getExpenseDetails(expenseId, cacheOpts),
      getExpenseSplitsWithProfiles(expenseId, cacheOpts),
      getGroupDetails(groupId, cacheOpts)
    ]);

    if (
      !isMountedRef.current ||
      requestId !== latestRequestIdRef.current ||
      accountIdRef.current !== requestAccountId
    ) {
      return;
    }

    setLoading(false);

    if (expenseRes.error || !expenseRes.data) {
      setExpense(null);
      setSplits([]);
      if (expenseRes.isNetworkError) {
        markOffline(true);
        setOfflineEmptyError(expenseRes.error || "Expense details are not saved offline yet.");
      } else {
        setOfflineEmptyError(null);
        if (!options?.silent) {
          Alert.alert("Error", expenseRes.error || "Failed to load expense details.");
        }
      }
      return;
    }

    setOfflineEmptyError(null);
    setExpense(expenseRes.data);
    setDataSource(expenseRes.source ?? null);
    setLastSyncedAt(expenseRes.lastSyncedAt ?? null);
    if (expenseRes.source === "remote") {
      markOffline(false);
    } else if (expenseRes.isNetworkError) {
      markOffline(true);
    }
    setSplits(splitsRes.data || []);
    if (groupRes.data) {
      setGroup(groupRes.data);
    }
  };

  useEffect(() => {
    void loadExpenseData();
  }, [expenseId, groupId, allowRemote, accountId]);

  useEffect(() => {
    if (!accountId || !expenseId) return;

    return subscribeToSyncEvents((event) => {
      if (!isMountedRef.current || accountIdRef.current !== accountId || event.accountId !== accountId) {
        return;
      }

      const activeExpense = expenseRef.current;
      const matchesExpense =
        (event.localExpenseId &&
          (event.localExpenseId === expenseId || event.localExpenseId === activeExpense?.id)) ||
        (event.serverExpenseId &&
          (event.serverExpenseId === expenseId || event.serverExpenseId === activeExpense?.id));

      if (!matchesExpense) {
        return;
      }

      if (event.type === "item_syncing") {
        setExpense((prev) =>
          prev ? { ...prev, sync_status: "syncing", sync_error: null } : prev
        );
        return;
      }

      if (event.type === "item_synced" || event.type === "item_failed" || event.type === "item_requeued") {
        void loadExpenseData({ silent: true, allowRemoteOverride: false });
      }
    });
  }, [accountId, expenseId, groupId]);

  const handleRetryConnection = async () => {
    setRetrying(true);
    const ok = await retryAuth();
    if (!isMountedRef.current) return;
    if (ok) {
      await loadExpenseData();
    }
    if (isMountedRef.current) {
      setRetrying(false);
    }
  };

  const showMessage = (title: string, message: string) => {
    if (Platform.OS === "web") {
      window.alert(`${title}\n\n${message}`);
      return;
    }
    Alert.alert(title, message);
  };

  const isCreator = Boolean(currentUser?.id && expense && currentUser.id === expense.paid_by);
  const isSyncingExpense = Boolean(expense && expense.sync_status === "syncing");
  const isUnsyncedExpense = Boolean(
    expense && (isUnsyncedExpenseStatus(expense.sync_status) || isLocalPendingId(expense.id))
  );
  const isPendingLocalExpense = Boolean(
    expense &&
      isDeletableOfflineExpenseStatus(expense.sync_status) &&
      isLocalPendingId(expense.id)
  );
  const canManualRetry = Boolean(
    isCreator && expense && expense.sync_status === "failed" && isLocalPendingId(expense.id)
  );
  const canDeleteExpense =
    isCreator &&
    (isPendingLocalExpense || isSyncingExpense || (!isReadOnlyOffline && !isUnsyncedExpense));

  const handleRetrySync = async () => {
    if (!expense || retryingSyncRef.current || isRetryingSync || deletingRef.current || isDeleting) {
      return;
    }

    const eligibility = validateManualRetryEligibility({
      accountId,
      paidBy: expense.paid_by,
      syncStatus: expense.sync_status,
      isLoggingOut,
      isSessionExpiredOffline,
      isOffline
    });

    if (!eligibility.allowed) {
      showMessage(eligibility.title, eligibility.message);
      return;
    }

    if (!accountId) return;

    retryingSyncRef.current = true;
    setIsRetryingSync(true);
    try {
      const result = await syncExpenseById(accountId, expense.id, { allowFailedRetry: true });
      if (!isMountedRef.current || accountIdRef.current !== accountId) {
        return;
      }

      const feedback = getManualRetryFeedback(result);
      if (feedback.needsRefreshFromCache) {
        await loadExpenseData({ silent: true, allowRemoteOverride: false });
      }
      if (!isMountedRef.current || accountIdRef.current !== accountId) {
        return;
      }

      if (feedback.status === "synced" || feedback.status === "already_synced") {
        showMessage("Synced", "Expense synchronized successfully!");
      } else if (feedback.title && feedback.message) {
        showMessage(feedback.title, feedback.message);
      }
    } catch (err: any) {
      if (!isMountedRef.current || accountIdRef.current !== accountId) {
        return;
      }
      const feedback = getManualRetryFeedback(null, err?.message || "Sync retry failed.");
      await loadExpenseData({ silent: true, allowRemoteOverride: false });
      if (isMountedRef.current && feedback.title && feedback.message) {
        showMessage(feedback.title, feedback.message);
      }
    } finally {
      retryingSyncRef.current = false;
      if (isMountedRef.current) {
        setIsRetryingSync(false);
      }
    }
  };

  const performDelete = async () => {
    if (deletingRef.current || !expenseId || !groupId || !expense) return;
    if (expense.sync_status === "syncing") {
      showMessage(
        "Sync in Progress",
        "This expense is currently syncing. Wait a moment and try again."
      );
      return;
    }

    deletingRef.current = true;
    setIsDeleting(true);

    try {
      const isPendingTarget =
        isDeletableOfflineExpenseStatus(expense.sync_status) && isLocalPendingId(expense.id);

      if (isPendingTarget) {
        if (!accountId) {
          showMessage("Error", "You must be signed in to delete this pending expense.");
          return;
        }
        const { error, code } = await deleteLocalPendingExpense(accountId, expense.id);
        if (error) {
          if (
            code === "ALREADY_SYNCED" ||
            code === "NOT_FOUND" ||
            code === "SYNC_IN_PROGRESS"
          ) {
            await loadExpenseData();
          }
          showMessage("Failed to delete expense", error);
          return;
        }
        showMessage("Success", "Pending expense deleted from this device.");
        router.back();
        return;
      }

      if (isUnsyncedExpenseStatus(expense.sync_status) || isLocalPendingId(expense.id)) {
        await loadExpenseData();
        showMessage(
          "Invalid Expense State",
          "This expense's synchronization state changed. Please review and try again."
        );
        return;
      }

      const { error } = await deleteExpense(expense.id, groupId, { accountId });
      if (error) {
        showMessage("Failed to delete expense", error);
      } else {
        showMessage("Success", "Expense deleted successfully!");
        router.back();
      }
    } finally {
      deletingRef.current = false;
      setIsDeleting(false);
    }
  };

  const handleDelete = () => {
    if (deletingRef.current || isDeleting || !expense || !expenseId || !groupId) return;
    if (currentUser?.id !== expense.paid_by) {
      showMessage("Permission Denied", "You can only delete expenses that you created.");
      return;
    }

    if (expense.sync_status === "syncing") {
      showMessage(
        "Sync in Progress",
        "This expense is currently syncing. Wait a moment and try again."
      );
      return;
    }

    const isPendingTarget =
      isDeletableOfflineExpenseStatus(expense.sync_status) && isLocalPendingId(expense.id);

    if (!isPendingTarget) {
      if (isUnsyncedExpenseStatus(expense.sync_status) || isLocalPendingId(expense.id)) {
        void loadExpenseData();
        showMessage(
          "Invalid Expense State",
          "This expense's synchronization state changed. Please review and try again."
        );
        return;
      }
      if (isReadOnlyOffline) {
        showMessage(
          "Read-Only Offline Mode",
          "You are currently offline. Reconnect to delete expenses."
        );
        return;
      }
    }

    const confirmTitle = isPendingTarget
      ? expense.sync_status === "failed"
        ? "Delete Failed Expense"
        : "Delete Pending Expense"
      : "Delete Expense";
    const confirmMessage = isPendingTarget
      ? "Delete this unsynced expense? It has not been uploaded and will be permanently removed from this device."
      : "Are you sure you want to delete this expense? This will recalculate everyone's balances.";

    if (Platform.OS === "web") {
      if (window.confirm(confirmMessage)) {
        void performDelete();
      }
      return;
    }

    Alert.alert(confirmTitle, confirmMessage, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => {
          void performDelete();
        }
      }
    ]);
  };

  if (loading) {
    return (
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.loadingContainer}>
          <ActivityIndicator color={theme.primary} size="large" />
        </View>
      </SafeAreaView>
    );
  }

  if (!expense) {
    if (offlineEmptyError) {
      return (
        <SafeAreaView style={styles.safeArea}>
          <View style={[styles.content, { flex: 1, justifyContent: "center" }]}>
            <OfflineStateCard
              message={offlineEmptyError}
              onRetry={handleRetryConnection}
              onSecondaryPress={() => router.back()}
              retrying={retrying}
              retryLabel="Retry"
              secondaryLabel="Go Back"
              title="No Saved Information Available"
            />
          </View>
        </SafeAreaView>
      );
    }
    return (
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.errorContainer}>
          <Text style={styles.errorText}>Expense not found.</Text>
          <CustomButton title="Go Back" onPress={() => router.back()} />
        </View>
      </SafeAreaView>
    );
  }

  const formattedDate = new Date(expense.created_at).toLocaleDateString(undefined, {
    month: "long",
    day: "numeric",
    year: "numeric"
  });

  const payerName = expense.paid_by === currentUser?.id ? "You" : (expense.profiles?.full_name || "Unknown");

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.topRow}>
          <Pressable
            onPress={() => router.back()}
            style={styles.backButtonTextContainer}
          >
            <Text style={styles.backText}>← Back</Text>
          </Pressable>
        </View>

        <Header subtitle="Expense Details" title={expense.title} />

        {(() => {
          const syncText = lastSyncedAt ? ` · Last synced ${formatLastSynced(lastSyncedAt)}` : "";
          const bannerMsg = isSessionExpiredOffline
            ? `Offline – showing saved data (read-only)${syncText}`
            : dataSource === "cache" && isOffline
              ? `Refresh failed – showing saved data${syncText}`
              : isOffline
                ? `Offline – showing saved data${syncText}`
                : null;
          return bannerMsg ? (
            <OfflineBanner
              message={bannerMsg}
              onRetry={handleRetryConnection}
              retrying={retrying}
            />
          ) : null;
        })()}

        <View style={styles.detailsCard}>
          <Text style={styles.amountText}>{formatCurrency(expense.amount)}</Text>
          <Text style={styles.titleText}>{expense.title}</Text>
          {isUnsyncedExpenseStatus(expense.sync_status) ? (
            <SyncStatusBadge
              size="detail"
              status={expense.sync_status}
              style={styles.statusBadge}
            />
          ) : null}
          {expense.sync_status === "failed" ? (
            <View style={styles.syncErrorBox}>
              <Text style={styles.syncErrorText}>
                {formatUserSyncError(expense.sync_error)}
              </Text>
            </View>
          ) : null}
          
          <View style={styles.divider} />
          
          <View style={styles.metaRow}>
            <Text style={styles.metaLabel}>Paid By</Text>
            <Text style={styles.metaValue}>{payerName}</Text>
          </View>
          
          <View style={styles.metaRow}>
            <Text style={styles.metaLabel}>Date Added</Text>
            <Text style={styles.metaValue}>{formattedDate}</Text>
          </View>

          {expense.notes ? (
            <View style={styles.notesSection}>
              <Text style={styles.notesLabel}>NOTES</Text>
              <Text style={styles.notesText}>{expense.notes}</Text>
            </View>
          ) : null}
        </View>

        <Text style={styles.sectionTitle}>Split Details</Text>
        
        <View style={styles.splitsCard}>
          {splits.map((split) => {
            const splitMemberName = split.user_id === currentUser?.id ? "You" : (split.profiles?.full_name || "Unknown");
            return (
              <View key={split.id} style={styles.splitRow}>
                <Avatar
                  avatarUrl={split.profiles?.avatar_url}
                  fullName={split.profiles?.full_name || "Unknown"}
                  email={split.profiles?.email}
                  size="small"
                />
                <View style={styles.splitInfo}>
                  <Text style={styles.splitName}>{splitMemberName}</Text>
                </View>
                <Text style={styles.splitShare}>
                  {formatCurrency(split.amount_owed)}
                </Text>
              </View>
            );
          })}
        </View>

        {(canManualRetry || canDeleteExpense) && (
          <View style={styles.actionContainer}>
            {canManualRetry && (
              <CustomButton
                disabled={isRetryingSync || isDeleting || isLoggingOut}
                onPress={() => {
                  void handleRetrySync();
                }}
                style={styles.actionButton}
                title={isRetryingSync ? "Retrying..." : "Retry Sync"}
                variant="primary"
              />
            )}
            {canDeleteExpense && (
              <CustomButton
                disabled={isDeleting || isRetryingSync}
                onPress={handleDelete}
                style={styles.actionButton}
                title={
                  isDeleting
                    ? "Deleting..."
                    : isSyncingExpense
                      ? "Syncing Expense..."
                      : isPendingLocalExpense
                        ? expense.sync_status === "failed"
                          ? "Delete Failed Expense"
                          : "Delete Pending Expense"
                        : "Delete Expense"
                }
                variant={isSyncingExpense ? "secondary" : "danger"}
              />
            )}
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const getStyles = (theme: ColorTheme) => StyleSheet.create({
  safeArea: {
    backgroundColor: theme.background,
    flex: 1
  },
  content: {
    padding: 24,
    paddingBottom: 60
  },
  loadingContainer: {
    alignItems: "center",
    backgroundColor: theme.background,
    flex: 1,
    justifyContent: "center"
  },
  errorContainer: {
    alignItems: "center",
    backgroundColor: theme.background,
    flex: 1,
    justifyContent: "center",
    padding: 24
  },
  errorText: {
    color: theme.textMuted,
    fontSize: 16,
    fontWeight: "700",
    marginBottom: 16
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    marginBottom: 18
  },
  backButtonTextContainer: {
    paddingVertical: 8
  },
  backText: {
    color: theme.primaryDark,
    fontSize: 15,
    fontWeight: "800"
  },
  backButton: {
    backgroundColor: theme.primarySoft,
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 8
  },
  backButtonText: {
    color: theme.primaryDark,
    fontWeight: "700"
  },
  detailsCard: {
    backgroundColor: theme.card,
    borderRadius: 22,
    padding: 24,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.05,
    shadowRadius: 18,
    elevation: 3,
    marginBottom: 24,
    alignItems: "center"
  },
  amountText: {
    fontSize: 32,
    fontWeight: "900",
    color: theme.text,
    marginBottom: 8
  },
  titleText: {
    fontSize: 18,
    fontWeight: "800",
    color: theme.textMuted,
    textAlign: "center"
  },
  divider: {
    backgroundColor: theme.border,
    height: 1,
    width: "100%",
    marginVertical: 20
  },
  metaRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    width: "100%",
    paddingVertical: 8
  },
  metaLabel: {
    fontSize: 14,
    color: theme.textMuted,
    fontWeight: "600"
  },
  metaValue: {
    fontSize: 14,
    color: theme.text,
    fontWeight: "800"
  },
  notesSection: {
    width: "100%",
    marginTop: 14,
    backgroundColor: theme.input,
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: theme.border
  },
  notesLabel: {
    fontSize: 12,
    color: theme.textMuted,
    fontWeight: "800",
    marginBottom: 4
  },
  notesText: {
    fontSize: 14,
    color: theme.text,
    fontWeight: "600",
    lineHeight: 20
  },
  sectionTitle: {
    color: theme.text,
    fontSize: 18,
    fontWeight: "900",
    marginBottom: 14
  },
  splitsCard: {
    backgroundColor: theme.card,
    borderRadius: 22,
    padding: 8,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.05,
    shadowRadius: 18,
    elevation: 3,
    marginBottom: 30
  },
  splitRow: {
    flexDirection: "row",
    alignItems: "center",
    padding: 14,
    borderBottomColor: theme.border,
    borderBottomWidth: 1
  },
  avatar: {
    alignItems: "center",
    backgroundColor: theme.primarySoft,
    borderRadius: 18,
    height: 36,
    justifyContent: "center",
    width: 36
  },
  avatarText: {
    color: theme.primaryDark,
    fontSize: 14,
    fontWeight: "800"
  },
  splitInfo: {
    flex: 1,
    marginLeft: 12
  },
  splitName: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.text
  },
  splitShare: {
    fontSize: 15,
    fontWeight: "800",
    color: theme.danger
  },
  actionContainer: {
    flexDirection: "row",
    gap: 12
  },
  actionButton: {
    flex: 1
  },
  statusBadge: {
    marginTop: 8
  },
  syncErrorBox: {
    marginTop: 8,
    backgroundColor: theme.dangerSoft,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    width: "100%"
  },
  syncErrorText: {
    color: theme.danger,
    fontSize: 12,
    fontWeight: "600",
    textAlign: "center",
    lineHeight: 17
  }
});
