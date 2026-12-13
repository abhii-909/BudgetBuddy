import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Header } from "../../components/Header";
import { EmptyState } from "../../components/EmptyState";
import { OfflineBanner, OfflineStateCard } from "../../components/OfflineNotice";
import { SyncStatusBadge } from "../../components/SyncStatusBadge";
import { isLocalPendingId, isUnsyncedExpenseStatus } from "../../src/db";
import { useAuth } from "../../src/hooks/useAuth";
import {
  getExpenseHistory,
  type DashboardExpense,
} from "../../src/services/dashboardService";
import {
  subscribeToSyncEvents,
  syncExpenseById,
} from "../../src/services/syncService";
import {
  formatUserSyncError,
  getManualRetryFeedback,
  validateManualRetryEligibility,
} from "../../src/utils/syncErrorFormat";
import { formatCurrency, formatLastSynced } from "../../src/utils/format";
import { useTheme } from "../../src/hooks/useTheme";
import { ColorTheme } from "../../src/constants/theme";

function formatDate(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diffDays = Math.floor((now.getTime() - d.getTime()) / 86400000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export default function ExpenseHistoryScreen() {
  const {
    user,
    session,
    isOffline,
    isLoggingOut,
    isSessionExpiredOffline,
    retryAuth,
    markOffline,
  } = useAuth();
  const { theme } = useTheme();
  const styles = getStyles(theme);
  const [expenses, setExpenses] = useState<DashboardExpense[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryingExpenseIds, setRetryingExpenseIds] = useState<Record<string, boolean>>({});
  const [dataSource, setDataSource] = useState<"remote" | "cache" | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [offlineEmptyError, setOfflineEmptyError] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  const latestRequestIdRef = useRef(0);
  const hasExpensesRef = useRef(false);
  const userIdRef = useRef<string | undefined>(undefined);
  const retryingIdsRef = useRef<Set<string>>(new Set());
  const cacheRefreshInFlightRef = useRef(false);
  const cacheRefreshQueuedRef = useRef(false);
  hasExpensesRef.current = expenses.length > 0;
  userIdRef.current = user?.id;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const showAlert = (title: string, message: string) => {
    if (Platform.OS === "web") {
      window.alert(`${title}\n\n${message}`);
      return;
    }
    Alert.alert(title, message);
  };

  const allowRemote = Boolean(session);

  const loadHistory = useCallback(async (isRefreshing = false) => {
    const activeUserId = user?.id;
    if (!activeUserId) return;
    const requestId = ++latestRequestIdRef.current;

    if (isRefreshing) setRefreshing(true);
    else if (!hasExpensesRef.current) setLoading(true);

    try {
      if (!isRefreshing && allowRemote) {
        const cachedRes = await getExpenseHistory(activeUserId, { allowRemote: false });
        if (
          !isMountedRef.current ||
          requestId !== latestRequestIdRef.current ||
          userIdRef.current !== activeUserId
        ) {
          return;
        }
        if (!cachedRes.error && cachedRes.data) {
          setOfflineEmptyError(null);
          setDataSource(cachedRes.source ?? "cache");
          setLastSyncedAt(cachedRes.lastSyncedAt ?? null);
          setExpenses(cachedRes.data);
          setLoading(false);
        }
      }

      const res = await getExpenseHistory(activeUserId, { allowRemote });
      if (
        !isMountedRef.current ||
        requestId !== latestRequestIdRef.current ||
        userIdRef.current !== activeUserId
      ) {
        return;
      }

      if (res.error || !res.data) {
        if (res.isNetworkError) {
          markOffline(true);
          setOfflineEmptyError(res.error || "No saved expense history available offline.");
        }
        return;
      }

      setOfflineEmptyError(null);
      setDataSource(res.source ?? null);
      setLastSyncedAt(res.lastSyncedAt ?? null);
      if (res.source === "remote") {
        markOffline(false);
      } else if (res.isNetworkError) {
        markOffline(true);
      }
      setExpenses(res.data);
    } finally {
      if (isMountedRef.current && requestId === latestRequestIdRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [user, allowRemote, markOffline]);

  const refreshHistoryFromCacheCoalesced = useCallback(async () => {
    const activeUserId = userIdRef.current;
    if (!activeUserId || !isMountedRef.current) return;

    if (cacheRefreshInFlightRef.current) {
      cacheRefreshQueuedRef.current = true;
      return;
    }

    cacheRefreshInFlightRef.current = true;
    try {
      do {
        cacheRefreshQueuedRef.current = false;
        const targetId = userIdRef.current;
        if (!targetId || !isMountedRef.current) break;

        const requestId = ++latestRequestIdRef.current;
        const cachedRes = await getExpenseHistory(targetId, { allowRemote: false });
        if (
          !isMountedRef.current ||
          requestId !== latestRequestIdRef.current ||
          userIdRef.current !== targetId
        ) {
          continue;
        }
        if (!cachedRes.error && cachedRes.data) {
          setOfflineEmptyError(null);
          setDataSource(cachedRes.source ?? "cache");
          setLastSyncedAt(cachedRes.lastSyncedAt ?? null);
          setExpenses(cachedRes.data);
          setLoading(false);
        }
      } while (cacheRefreshQueuedRef.current && isMountedRef.current);
    } finally {
      cacheRefreshInFlightRef.current = false;
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadHistory();
    }, [loadHistory])
  );

  useEffect(() => {
    const activeUserId = user?.id;
    if (!activeUserId) return;

    return subscribeToSyncEvents((event) => {
      if (
        !isMountedRef.current ||
        userIdRef.current !== activeUserId ||
        event.accountId !== activeUserId
      ) {
        return;
      }

      if (event.type === "item_syncing" && event.localExpenseId) {
        setExpenses((prev) =>
          prev.map((item) =>
            item.id === event.localExpenseId
              ? { ...item, sync_status: "syncing", sync_error: null }
              : item
          )
        );
        return;
      }

      if (
        event.type === "item_synced" ||
        event.type === "item_failed" ||
        event.type === "item_requeued"
      ) {
        void refreshHistoryFromCacheCoalesced();
      }
    });
  }, [user?.id, refreshHistoryFromCacheCoalesced]);

  const onRefresh = () => void loadHistory(true);

  const handleRetry = async () => {
    setRetrying(true);
    const ok = await retryAuth();
    if (!isMountedRef.current) return;
    if (ok) {
      await loadHistory(true);
    }
    if (isMountedRef.current) {
      setRetrying(false);
    }
  };

  const handleRetryExpense = async (expense: DashboardExpense) => {
    const activeUserId = user?.id;
    if (retryingIdsRef.current.has(expense.id)) {
      return;
    }

    const eligibility = validateManualRetryEligibility({
      accountId: activeUserId,
      paidBy: expense.paid_by,
      syncStatus: expense.sync_status,
      isLoggingOut,
      isSessionExpiredOffline,
      isOffline,
    });

    if (!eligibility.allowed) {
      showAlert(eligibility.title, eligibility.message);
      return;
    }

    if (!activeUserId) return;

    retryingIdsRef.current.add(expense.id);
    setRetryingExpenseIds((prev) => ({ ...prev, [expense.id]: true }));
    try {
      const result = await syncExpenseById(activeUserId, expense.id, {
        allowFailedRetry: true,
      });
      if (!isMountedRef.current || userIdRef.current !== activeUserId) {
        return;
      }

      const feedback = getManualRetryFeedback(result);
      if (feedback.needsRefreshFromCache) {
        await refreshHistoryFromCacheCoalesced();
      }
      if (!isMountedRef.current || userIdRef.current !== activeUserId) {
        return;
      }

      if (feedback.title && feedback.message) {
        showAlert(feedback.title, feedback.message);
      }
    } catch (err: any) {
      if (!isMountedRef.current || userIdRef.current !== activeUserId) {
        return;
      }
      const feedback = getManualRetryFeedback(null, err?.message || "Sync retry failed.");
      await refreshHistoryFromCacheCoalesced();
      if (isMountedRef.current && feedback.title && feedback.message) {
        showAlert(feedback.title, feedback.message);
      }
    } finally {
      retryingIdsRef.current.delete(expense.id);
      if (isMountedRef.current) {
        setRetryingExpenseIds((prev) => {
          if (!prev[expense.id]) return prev;
          const next = { ...prev };
          delete next[expense.id];
          return next;
        });
      }
    }
  };

  const syncText = lastSyncedAt ? ` · Last synced ${formatLastSynced(lastSyncedAt)}` : "";
  const bannerMessage = isSessionExpiredOffline
    ? `Offline – showing saved data (read-only)${syncText}`
    : dataSource === "cache" && isOffline
      ? `Refresh failed – showing saved data${syncText}`
      : isOffline
        ? `Offline – showing saved data${syncText}`
        : null;

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl colors={[theme.primary]} onRefresh={onRefresh} refreshing={refreshing} />
        }
        showsVerticalScrollIndicator={false}
      >
        <Header subtitle="All shared spending across groups" title="History" />

        {bannerMessage ? (
          <OfflineBanner
            message={bannerMessage}
            onRetry={handleRetry}
            retrying={retrying}
          />
        ) : null}

        {loading && expenses.length === 0 ? (
          <View style={styles.skeletonContainer}>
            <View style={styles.skeletonCard} />
            <View style={styles.skeletonCard} />
            <View style={styles.skeletonCard} />
            <View style={styles.skeletonCard} />
          </View>
        ) : offlineEmptyError && expenses.length === 0 ? (
          <OfflineStateCard
            message={offlineEmptyError}
            onRetry={handleRetry}
            retrying={retrying}
            retryLabel="Retry"
            title="No Saved Information Available"
          />
        ) : expenses.length === 0 ? (
          <EmptyState
            description="Add expenses in your groups and they will appear here."
            icon="🧾"
            title="No expenses yet"
          />
        ) : (
          <>
            <Text style={styles.count}>{expenses.length} expense{expenses.length !== 1 ? "s" : ""}</Text>
            {expenses.map((expense) => {
              const isCreator = Boolean(user?.id && expense.paid_by === user.id);
              const isRowFailed = expense.sync_status === "failed";
              const canRetryRow = isCreator && isRowFailed && isLocalPendingId(expense.id);
              const isRowRetrying = Boolean(retryingExpenseIds[expense.id]);

              return (
                <Pressable
                  key={expense.id}
                  onPress={() =>
                    router.push({
                      pathname: "/expense-details",
                      params: { expenseId: expense.id, groupId: expense.group_id },
                    })
                  }
                  style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
                >
                  <View style={styles.cardMainRow}>
                    <View style={styles.iconBox}>
                      <Text style={styles.iconText}>₹</Text>
                    </View>
                    <View style={styles.cardContent}>
                      <Text style={styles.title} numberOfLines={1}>{expense.title}</Text>
                      <Text style={styles.meta}>
                        {formatDate(expense.created_at)} · Paid by {expense.payerName}
                      </Text>
                      <View style={styles.tagRow}>
                        <Text style={styles.groupTag}>{expense.groupName}</Text>
                        {isUnsyncedExpenseStatus(expense.sync_status) ? (
                          <SyncStatusBadge status={expense.sync_status} />
                        ) : null}
                      </View>
                    </View>
                    <Text style={styles.amount}>{formatCurrency(expense.amount)}</Text>
                  </View>

                  {isRowFailed ? (
                    <View style={styles.failedFooter}>
                      <Text style={styles.syncErrorText} numberOfLines={2}>
                        {formatUserSyncError(expense.sync_error)}
                      </Text>
                      {canRetryRow ? (
                        <Pressable
                          disabled={isRowRetrying || isLoggingOut}
                          onPress={(e: any) => {
                            e?.stopPropagation?.();
                            void handleRetryExpense(expense);
                          }}
                          style={({ pressed }) => [
                            styles.retryButton,
                            (isRowRetrying || isLoggingOut) && styles.retryButtonDisabled,
                            pressed && !isRowRetrying && !isLoggingOut && styles.retryButtonPressed,
                          ]}
                        >
                          {isRowRetrying ? (
                            <ActivityIndicator color={theme.white} size="small" style={styles.retrySpinner} />
                          ) : null}
                          <Text style={styles.retryButtonText}>
                            {isRowRetrying ? "Retrying..." : "Retry"}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const getStyles = (theme: ColorTheme) => StyleSheet.create({
  safeArea: { backgroundColor: theme.background, flex: 1 },
  content: { padding: 20, paddingBottom: 110 },
  loadingWrapper: { alignItems: "center", justifyContent: "center", minHeight: 200 },
  emptyWrapper: { alignItems: "center", justifyContent: "center", marginTop: 60, paddingHorizontal: 24 },
  emptyIcon: { fontSize: 48, marginBottom: 16 },
  emptyTitle: { color: theme.text, fontSize: 18, fontWeight: "800", marginBottom: 8 },
  emptyText: { color: theme.textMuted, fontSize: 14, lineHeight: 20, textAlign: "center" },
  count: { color: theme.textMuted, fontSize: 13, fontWeight: "600", marginBottom: 14 },
  card: {
    backgroundColor: theme.card,
    borderRadius: 18,
    marginBottom: 12,
    padding: 14,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.05,
    shadowRadius: 14,
    elevation: 3,
  },
  cardPressed: {
    opacity: 0.9,
  },
  cardMainRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  iconBox: {
    width: 44,
    height: 44,
    borderRadius: 16,
    backgroundColor: theme.secondarySoft,
    alignItems: "center",
    justifyContent: "center",
    marginRight: 12,
  },
  iconText: { color: theme.secondary, fontSize: 18, fontWeight: "900" },
  cardContent: { flex: 1 },
  title: { color: theme.text, fontSize: 15, fontWeight: "700", marginBottom: 3 },
  meta: { color: theme.textMuted, fontSize: 12, marginBottom: 4 },
  groupTag: {
    alignSelf: "flex-start",
    backgroundColor: theme.primarySoft,
    borderRadius: 8,
    color: theme.primaryDark,
    fontSize: 11,
    fontWeight: "700",
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  tagRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  failedFooter: {
    marginTop: 10,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: theme.divider,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  syncErrorText: {
    flex: 1,
    color: theme.danger,
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 16,
  },
  retryButton: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: theme.danger,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  retryButtonDisabled: {
    opacity: 0.6,
  },
  retryButtonPressed: {
    opacity: 0.85,
  },
  retrySpinner: {
    marginRight: 6,
    transform: [{ scale: 0.7 }],
  },
  retryButtonText: {
    color: theme.white,
    fontSize: 12,
    fontWeight: "800",
  },
  amount: { color: theme.text, fontSize: 15, fontWeight: "800", marginLeft: 10 },
  skeletonContainer: {
    gap: 12
  },
  skeletonCard: {
    height: 80,
    borderRadius: 20,
    backgroundColor: theme.border
  }
});
