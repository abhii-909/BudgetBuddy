import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { GroupCard } from "../../components/GroupCard";
import { Header } from "../../components/Header";
import { EmptyState } from "../../components/EmptyState";
import { OfflineBanner, OfflineStateCard } from "../../components/OfflineNotice";
import { useAuth } from "../../src/hooks/useAuth";
import { getUserGroups, type Group } from "../../src/services/groupService";
import { formatCurrency, formatLastSynced } from "../../src/utils/format";
import { useTheme } from "../../src/hooks/useTheme";
import { ColorTheme } from "../../src/constants/theme";

export default function GroupsScreen() {
  const {
    user,
    session,
    isOffline,
    isSessionExpiredOffline,
    isReadOnlyOffline,
    retryAuth,
    markOffline
  } = useAuth();
  const { theme } = useTheme();
  const styles = getStyles(theme);
  const [groupsList, setGroupsList] = useState<
    (Group & {
      group_members: { user_id: string }[];
      expenses: { amount: number }[];
    })[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [dataSource, setDataSource] = useState<"remote" | "cache" | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [offlineEmptyError, setOfflineEmptyError] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  const latestRequestIdRef = useRef(0);
  const hasGroupsRef = useRef(false);
  hasGroupsRef.current = groupsList.length > 0;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const allowRemote = Boolean(session);

  const fetchGroups = useCallback(async (isRefreshing = false) => {
    if (!user) return;
    const requestId = ++latestRequestIdRef.current;

    if (isRefreshing) {
      setRefreshing(true);
    } else if (!hasGroupsRef.current) {
      setLoading(true);
    }

    try {
      if (!isRefreshing && allowRemote) {
        const cachedRes = await getUserGroups(user.id, { allowRemote: false });
        if (!isMountedRef.current || requestId !== latestRequestIdRef.current) return;
        if (!cachedRes.error && cachedRes.data && (cachedRes.data.length > 0 || cachedRes.lastSyncedAt)) {
          setOfflineEmptyError(null);
          setDataSource(cachedRes.source ?? "cache");
          setLastSyncedAt(cachedRes.lastSyncedAt ?? null);
          setGroupsList(cachedRes.data);
          setLoading(false);
        }
      }

      const res = await getUserGroups(user.id, { allowRemote });
      if (!isMountedRef.current || requestId !== latestRequestIdRef.current) return;

      if (res.error || !res.data) {
        if (res.isNetworkError) {
          markOffline(true);
          setOfflineEmptyError(res.error || "No saved groups available offline.");
        } else {
          console.error("Failed to fetch groups:", res.error);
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
      setGroupsList(res.data);
    } finally {
      if (isMountedRef.current && requestId === latestRequestIdRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [user, allowRemote, markOffline]);

  useFocusEffect(
    useCallback(() => {
      void fetchGroups();
    }, [fetchGroups])
  );

  const onRefresh = () => {
    void fetchGroups(true);
  };

  const handleRetry = async () => {
    setRetrying(true);
    const ok = await retryAuth();
    if (ok) {
      await fetchGroups(true);
    }
    setRetrying(false);
  };

  const filteredGroups = groupsList.filter((group) =>
    group.name.toLowerCase().includes(searchQuery.toLowerCase())
  );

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
      <View style={styles.wrapper}>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              colors={[theme.primary]}
              onRefresh={onRefresh}
              refreshing={refreshing}
            />
          }
          showsVerticalScrollIndicator={false}
        >
          <Header subtitle="Shared spaces" title="Groups" />

          {bannerMessage ? (
            <OfflineBanner
              message={bannerMessage}
              onRetry={handleRetry}
              retrying={retrying}
            />
          ) : null}

          <View style={styles.searchBox}>
            <Text style={styles.searchIcon}>🔍</Text>
            <TextInput
              onChangeText={setSearchQuery}
              placeholder="Search groups"
              placeholderTextColor={theme.textMuted}
              style={styles.searchInput}
              value={searchQuery}
            />
          </View>

          {loading && groupsList.length === 0 ? (
            <View style={styles.skeletonContainer}>
              <View style={styles.skeletonCard} />
              <View style={styles.skeletonCard} />
              <View style={styles.skeletonCard} />
            </View>
          ) : offlineEmptyError && groupsList.length === 0 ? (
            <OfflineStateCard
              message={offlineEmptyError}
              onRetry={handleRetry}
              retrying={retrying}
              retryLabel="Retry"
              title="No Saved Information Available"
            />
          ) : filteredGroups.length === 0 ? (
            <EmptyState
              actionText={searchQuery || isReadOnlyOffline ? undefined : "Create Group"}
              description={
                searchQuery
                  ? "Try searching for something else."
                  : isReadOnlyOffline
                    ? "No groups found in saved offline data."
                    : "Create a group to start splitting bills with friends."
              }
              icon="👥"
              onActionPress={() => router.push("/create-group")}
              title={searchQuery ? "No groups found" : "No groups yet"}
            />
          ) : (
            filteredGroups.map((group) => {
              const membersCount = group.group_members?.length || 0;
              const totalExpenses = formatCurrency(
                group.expenses?.reduce((sum, exp) => sum + (exp.amount || 0), 0) || 0
              );

              return (
                <Pressable
                  key={group.id}
                  onPress={() =>
                    router.push({
                      pathname: "/group-details",
                      params: { id: group.id }
                    })
                  }
                  style={({ pressed }) => [pressed && styles.cardPressed]}
                >
                  <GroupCard
                    createdAt={group.created_at}
                    membersCount={membersCount}
                    name={group.name}
                    totalExpenses={totalExpenses}
                  />
                </Pressable>
              );
            })
          )}
        </ScrollView>

        {!isReadOnlyOffline ? (
          <Pressable
            onPress={() => router.push("/create-group")}
            style={({ pressed }) => [styles.fab, pressed && styles.fabPressed]}
          >
            <Text style={styles.fabText}>+</Text>
          </Pressable>
        ) : null}
      </View>
    </SafeAreaView>
  );
}

const getStyles = (theme: ColorTheme) => StyleSheet.create({
  safeArea: {
    backgroundColor: theme.background,
    flex: 1
  },
  wrapper: {
    flex: 1
  },
  cardPressed: {
    opacity: 0.96,
    transform: [{ scale: 0.99 }]
  },
  content: {
    padding: 20,
    paddingBottom: 110
  },
  searchBox: {
    alignItems: "center",
    backgroundColor: theme.input,
    borderColor: theme.border,
    borderRadius: 16,
    borderWidth: 1,
    flexDirection: "row",
    marginBottom: 20,
    paddingHorizontal: 16
  },
  searchIcon: {
    color: theme.textMuted,
    fontSize: 13,
    fontWeight: "800",
    marginRight: 8
  },
  searchInput: {
    color: theme.text,
    flex: 1,
    fontSize: 16,
    minHeight: 52
  },
  loadingWrapper: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 200
  },
  emptyWrapper: {
    alignItems: "center",
    justifyContent: "center",
    marginTop: 40,
    paddingHorizontal: 24
  },
  emptyIcon: {
    fontSize: 48,
    marginBottom: 16
  },
  emptyTitle: {
    color: theme.text,
    fontSize: 18,
    fontWeight: "800",
    marginBottom: 8
  },
  emptyText: {
    color: theme.textMuted,
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center"
  },
  fab: {
    alignItems: "center",
    backgroundColor: theme.primary,
    borderRadius: 32,
    bottom: 22,
    height: 64,
    justifyContent: "center",
    position: "absolute",
    right: 22,
    shadowColor: theme.primary,
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.3,
    shadowRadius: 20,
    width: 64,
    elevation: 6
  },
  fabPressed: {
    opacity: 0.85,
    transform: [{ scale: 0.98 }]
  },
  fabText: {
    color: theme.white,
    fontSize: 34,
    fontWeight: "500",
    marginTop: -3
  },
  skeletonContainer: {
    gap: 14
  },
  skeletonCard: {
    height: 90,
    borderRadius: 20,
    backgroundColor: theme.border
  }
});
