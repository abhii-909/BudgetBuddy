import { Ionicons } from "@expo/vector-icons";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CustomButton } from "../../components/CustomButton";
import { OfflineBanner } from "../../components/OfflineNotice";
import { useAuth } from "../../src/hooks/useAuth";
import {
  getProfileById,
  getUnsyncedExpenseSummaryForAccount,
  upsertProfile,
  type UnsyncedExpenseSummary
} from "../../src/db";
import { isNetworkError, supabase } from "../../src/lib/supabase";
import { Avatar } from "../../components/Avatar";
import { pickAndUploadAvatar, deleteAvatar } from "../../src/services/avatarService";
import { getDashboardData, type DashboardData } from "../../src/services/dashboardService";
import { getConfirmedSettlementsCountForUser } from "../../src/services/splitService";
import { formatCurrency, formatLastSynced } from "../../src/utils/format";
import { useTheme } from "../../src/hooks/useTheme";
import { ColorTheme } from "../../src/constants/theme";

export default function ProfileScreen() {
  const {
    logout,
    user,
    profile: authProfile,
    session,
    isOffline,
    isLoggingOut,
    isSessionExpiredOffline,
    isReadOnlyOffline,
    updateDisplayName,
    refreshProfile,
    retryAuth,
    markOffline
  } = useAuth();
  const { theme, isDark, setThemeMode } = useTheme();
  const styles = getStyles(theme);
  
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [savingName, setSavingName] = useState(false);
  const [uploading, setUploading] = useState(false);

  // Data states
  const [profile, setProfile] = useState<{ full_name: string; email: string; created_at: string | null; avatar_url: string | null } | null>(null);
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);
  const [settlementsCount, setSettlementsCount] = useState(0);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  // Edit Name Modal State
  const [showEditModal, setShowEditModal] = useState(false);
  const [newName, setNewName] = useState("");

  const allowRemote = Boolean(session);
  const PROFILE_CACHE_STALE_MS = 60_000;

  const isMountedRef = useRef(true);
  const loggingOutRef = useRef(false);
  const latestRequestIdRef = useRef(0);
  const hasDashboardRef = useRef(false);
  hasDashboardRef.current = Boolean(dashboard);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadProfileData = useCallback(async (isRefreshing = false) => {
    if (!user) return;
    const requestId = ++latestRequestIdRef.current;

    if (isRefreshing) {
      setRefreshing(true);
    } else if (!hasDashboardRef.current) {
      setLoading(true);
    }

    try {
      const applyFallbackProfile = async () => {
        const cached = await getProfileById(user.id, user.id).catch(() => null);
        if (!isMountedRef.current || requestId !== latestRequestIdRef.current) return null;

        if (cached) {
          setProfile({
            full_name: cached.full_name,
            email: cached.email,
            created_at: cached.created_at || user.created_at || null,
            avatar_url: cached.avatar_url
          });
          setNewName(cached.full_name);
          return cached;
        }
        if (authProfile) {
          setProfile({
            full_name: authProfile.full_name,
            email: authProfile.email,
            created_at: user.created_at || null,
            avatar_url: authProfile.avatar_url
          });
          setNewName(authProfile.full_name);
        }
        return null;
      };

      let cachedProfileRow: Awaited<ReturnType<typeof getProfileById>> = null;
      let hasFreshDashboardCache = false;

      if (!isRefreshing) {
        const [cachedProfile, cachedDashRes, cachedSettlementsRes] = await Promise.all([
          getProfileById(user.id, user.id).catch(() => null),
          getDashboardData(user.id, { allowRemote: false }),
          getConfirmedSettlementsCountForUser(user.id, { allowRemote: false })
        ]);

        if (!isMountedRef.current || requestId !== latestRequestIdRef.current) return;

        cachedProfileRow = cachedProfile;
        if (cachedProfile) {
          setProfile({
            full_name: cachedProfile.full_name,
            email: cachedProfile.email,
            created_at: cachedProfile.created_at || user.created_at || null,
            avatar_url: cachedProfile.avatar_url
          });
          setNewName(cachedProfile.full_name);
        } else if (authProfile) {
          setProfile({
            full_name: authProfile.full_name,
            email: authProfile.email,
            created_at: user.created_at || null,
            avatar_url: authProfile.avatar_url
          });
          setNewName(authProfile.full_name);
        }

        if (!cachedDashRes.error && cachedDashRes.data) {
          setDashboard(cachedDashRes.data);
          setLastSyncedAt(cachedDashRes.lastSyncedAt ?? null);
          setSettlementsCount(cachedSettlementsRes.count || 0);
          setLoading(false);

          const syncedMs = cachedDashRes.lastSyncedAt
            ? new Date(cachedDashRes.lastSyncedAt).getTime()
            : NaN;
          hasFreshDashboardCache =
            Number.isFinite(syncedMs) && Date.now() - syncedMs < PROFILE_CACHE_STALE_MS;
        } else {
          setSettlementsCount(cachedSettlementsRes.count || 0);
        }

        if (!allowRemote) {
          return;
        }
      }

      const needProfileRemote = isRefreshing || !cachedProfileRow || !cachedProfileRow.created_at;
      const needDashboardRemote = isRefreshing || !hasFreshDashboardCache;

      if (!needProfileRemote && !needDashboardRemote) {
        return;
      }

      const profilePromise = needProfileRemote
        ? supabase
            .from("profiles")
            .select("full_name, email, created_at, avatar_url")
            .eq("id", user.id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null });

      const dashboardPromise = needDashboardRemote
        ? Promise.all([
            getDashboardData(user.id, { allowRemote: true }),
            getConfirmedSettlementsCountForUser(user.id, { allowRemote: true })
          ])
        : Promise.resolve(null);

      const [profileRes, dashboardTuple] = await Promise.all([
        profilePromise,
        dashboardPromise
      ]);

      if (!isMountedRef.current || requestId !== latestRequestIdRef.current) return;

      if (needProfileRemote) {
        if (profileRes.data) {
          setProfile(profileRes.data);
          setNewName(profileRes.data.full_name);
          markOffline(false);
          await upsertProfile(user.id, {
            id: user.id,
            full_name: profileRes.data.full_name,
            email: profileRes.data.email,
            avatar_url: profileRes.data.avatar_url,
            created_at: profileRes.data.created_at
          }).catch(() => {});
        } else {
          if (profileRes.error && isNetworkError(profileRes.error)) {
            markOffline(true);
          }
          await applyFallbackProfile();
        }
      }

      if (dashboardTuple) {
        const [dashboardRes, settlementsRes] = dashboardTuple;
        if (dashboardRes.data) {
          setDashboard(dashboardRes.data);
          setLastSyncedAt(dashboardRes.lastSyncedAt ?? null);
          if (dashboardRes.source === "remote") {
            markOffline(false);
          } else if (dashboardRes.isNetworkError) {
            markOffline(true);
          }
        } else if (dashboardRes.isNetworkError) {
          markOffline(true);
        }
        setSettlementsCount(settlementsRes.count || 0);
      }
    } catch (err) {
      if (isNetworkError(err)) {
        markOffline(true);
      }
      console.error("Error loading profile details:", err);
    } finally {
      if (isMountedRef.current && requestId === latestRequestIdRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [user, authProfile, allowRemote, markOffline]);

  useFocusEffect(
    useCallback(() => {
      void loadProfileData();
    }, [loadProfileData])
  );

  const onRefresh = () => {
    void loadProfileData(true);
  };

  const handleRetryConnection = async () => {
    setRetrying(true);
    const ok = await retryAuth();
    if (ok) {
      await loadProfileData(true);
    }
    setRetrying(false);
  };

  const showBlockedUnsyncedDialog = (summary: UnsyncedExpenseSummary, customMessage?: string) => {
    const pendingTotal = summary.pending + summary.syncing;
    const parts: string[] = [];
    if (pendingTotal > 0) {
      parts.push(`${pendingTotal} pending`);
    }
    if (summary.failed > 0) {
      parts.push(`${summary.failed} failed`);
    }
    const countsText = parts.length > 0 ? parts.join(" and ") : `${summary.total} unsynced`;
    const message =
      customMessage ||
      `You have ${countsText} offline expense${
        summary.total === 1 ? "" : "s"
      } stored on this device. Connect to sync or resolve them in History before logging out.`;

    if (Platform.OS === "web") {
      if (window.confirm(`${message}\n\nOpen History now?`)) {
        router.push("/(tabs)/history");
      }
      return;
    }

    Alert.alert("Cannot Log Out Yet", message, [
      { text: "Cancel", style: "cancel" },
      {
        text: "View History",
        onPress: () => {
          router.push("/(tabs)/history");
        }
      }
    ]);
  };

  const handleLogout = async () => {
    if (loggingOutRef.current || loggingOut || isLoggingOut) {
      return;
    }

    loggingOutRef.current = true;
    setLoggingOut(true);
    try {
      if (user?.id) {
        try {
          const summary = await getUnsyncedExpenseSummaryForAccount(user.id);
          if (!isMountedRef.current) return;
          if (summary.total > 0) {
            showBlockedUnsyncedDialog(summary);
            return;
          }
        } catch {
          if (isMountedRef.current) {
            Alert.alert(
              "Unable to Verify Offline Data",
              "Could not check unsynchronized expenses safely right now. Sign-out was cancelled to protect your local data."
            );
          }
          return;
        }
      }

      const result = await logout();
      if (!isMountedRef.current) return;

      if (result.blocked) {
        if (result.reason === "unsynced_expenses") {
          showBlockedUnsyncedDialog(
            {
              total: result.unsyncedCount ?? 0,
              pending: result.pendingCount ?? 0,
              syncing: 0,
              failed: result.failedCount ?? 0
            },
            result.error ?? undefined
          );
          return;
        }
        Alert.alert("Cannot Log Out Yet", result.error || "Please wait a moment and try again.");
        return;
      }

      if (result.error) {
        Alert.alert("Logout failed", result.error);
        return;
      }

      router.replace("/login");
    } finally {
      loggingOutRef.current = false;
      if (isMountedRef.current) {
        setLoggingOut(false);
      }
    }
  };

  const handleUpdateName = async () => {
    if (isReadOnlyOffline) {
      Alert.alert("Read-Only Offline Mode", "You are currently offline. Reconnect to update your profile.");
      return;
    }
    if (!newName.trim()) {
      Alert.alert("Validation Error", "Please enter a valid display name.");
      return;
    }

    if (!user) return;
    setSavingName(true);

    try {
      // 1. Sync Supabase Auth user metadata
      const { error: authError } = await updateDisplayName(newName.trim());
      if (authError) throw new Error(authError);

      // 2. Update profiles table record
      const { error: dbError } = await supabase
        .from("profiles")
        .update({ full_name: newName.trim() })
        .eq("id", user.id);

      if (dbError) throw dbError;

      Alert.alert("Success", "Profile name updated successfully!");
      setShowEditModal(false);
      await refreshProfile();
      await loadProfileData(true);
    } catch (error: any) {
      console.error("Failed to update display name:", error);
      Alert.alert("Update Failed", error.message || "Something went wrong.");
    } finally {
      setSavingName(false);
    }
  };

  const handleToggleTheme = async () => {
    // If currently dark, switch to light. If currently light, switch to dark.
    await setThemeMode(isDark ? "light" : "dark");
  };

  const handlePickAvatar = async () => {
    if (isReadOnlyOffline) {
      Alert.alert("Read-Only Offline Mode", "You are currently offline. Reconnect to update your photo.");
      return;
    }
    if (!user) return;
    setUploading(true);
    const { data: storagePath, error } = await pickAndUploadAvatar(user.id);
    setUploading(false);

    if (error) {
      Alert.alert("Upload Error", error);
    } else if (storagePath) {
      // Immediately reflect the new avatar in local state (before the network round-trip)
      setProfile(prev => prev ? { ...prev, avatar_url: storagePath } : null);
      // Synchronize auth context so Dashboard header also updates
      await refreshProfile();
      // Re-fetch profile to confirm the saved state from the database
      await loadProfileData(true);
    }
  };

  const handleRemoveAvatar = () => {
    if (isReadOnlyOffline) {
      Alert.alert("Read-Only Offline Mode", "You are currently offline. Reconnect to remove your photo.");
      return;
    }
    if (!user) return;

    Alert.alert(
      "Remove Profile Photo?",
      "Your profile photo will be deleted and your initials will be displayed instead.",
      [
        {
          text: "Cancel",
          style: "cancel"
        },
        {
          text: "Remove",
          style: "destructive",
          onPress: async () => {
            setUploading(true);
            const { success, error } = await deleteAvatar(user.id);
            setUploading(false);

            if (!success || error) {
              Alert.alert("Error Removing Photo", error || "Failed to delete avatar.");
            } else {
              setProfile(prev => prev ? { ...prev, avatar_url: null } : null);
              await refreshProfile();
              await loadProfileData(true);
            }
          }
        }
      ]
    );
  };

  // Derive Display Info
  const displayName = profile?.full_name || user?.user_metadata?.full_name || "User";
  const displayEmail = profile?.email || user?.email || "";

  const memberSinceRaw = profile?.created_at || user?.created_at;
  const formattedMemberSince = memberSinceRaw
    ? new Date(memberSinceRaw).toLocaleDateString("en-US", { month: "short", year: "numeric" })
    : "";

  // Derive Stats from Dashboard Data
  const groupsCount = dashboard?.groupSummaries?.length || 0;
  const expensesCount = dashboard?.allExpenses?.filter((e) => e.paid_by === user?.id).length || 0;
  const pendingApprovalsCount = dashboard?.pendingActions?.length || 0;

  if (loading && !dashboard) {
    return (
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.loadingContainer}>
          <ActivityIndicator color={theme.primary} size="large" />
          <Text style={styles.loadingText}>Loading Profile...</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl colors={[theme.primary]} onRefresh={onRefresh} refreshing={refreshing} />
        }
        showsVerticalScrollIndicator={false}
      >
        {/* Profile Header Row with Theme Toggle */}
        <View style={styles.headerRow}>
          <Text style={styles.headerTitle}>Profile</Text>
          <Pressable
            accessibilityLabel={isDark ? "Switch to light mode" : "Switch to dark mode"}
            accessibilityRole="button"
            onPress={handleToggleTheme}
            style={({ pressed }) => [
              styles.themeToggleButton,
              pressed && styles.themeToggleButtonPressed
            ]}
          >
            <Ionicons
              name={isDark ? "sunny-outline" : "moon-outline"}
              size={22}
              color={isDark ? "#F59E0B" : theme.text}
            />
          </Pressable>
        </View>

        {isReadOnlyOffline ? (
          <OfflineBanner
            message={
              isSessionExpiredOffline
                ? `Offline – showing saved data (read-only)${lastSyncedAt ? ` · Last synced ${formatLastSynced(lastSyncedAt)}` : ""}`
                : `Offline – showing saved data${lastSyncedAt ? ` · Last synced ${formatLastSynced(lastSyncedAt)}` : ""}`
            }
            onRetry={handleRetryConnection}
            retrying={retrying}
          />
        ) : null}

        {/* Profile Card Hero */}
        <View style={styles.heroCard}>
          <View style={styles.avatarContainer}>
            <Avatar
              avatarUrl={profile?.avatar_url}
              fullName={displayName}
              email={displayEmail}
              size="large"
              onPress={handlePickAvatar}
              loading={uploading}
            />
            <Pressable onPress={handlePickAvatar} disabled={uploading}>
              <Text style={styles.changePhotoText}>
                {profile?.avatar_url ? "Change Photo" : "Upload Photo"}
              </Text>
            </Pressable>
            {profile?.avatar_url ? (
              <Pressable onPress={handleRemoveAvatar} disabled={uploading}>
                <Text style={styles.removePhotoText}>Remove Photo</Text>
              </Pressable>
            ) : null}
          </View>
          <View style={styles.heroDetails}>
            <Text style={styles.heroName}>{displayName}</Text>
            <Text style={styles.heroEmail}>{displayEmail}</Text>
            {formattedMemberSince ? (
              <Text style={styles.heroMemberSince}>Member since {formattedMemberSince}</Text>
            ) : null}
          </View>
        </View>

        {/* Your Balance */}
        <Text style={styles.sectionTitle}>Your Balance</Text>
        <View style={styles.snapshotCard}>
          <View style={styles.snapshotRow}>
            <View style={styles.snapshotItem}>
              <Text style={styles.snapshotLabel}>To Receive</Text>
              <Text style={[styles.snapshotValue, { color: theme.primary }]}>
                {formatCurrency(dashboard?.totalOwedToMe || 0)}
              </Text>
            </View>
            <View style={styles.snapshotDivider} />
            <View style={styles.snapshotItem}>
              <Text style={styles.snapshotLabel}>To Pay</Text>
              <Text style={[styles.snapshotValue, { color: theme.danger }]}>
                {formatCurrency(dashboard?.totalOwed || 0)}
              </Text>
            </View>
          </View>
          <View style={styles.snapshotBottomRow}>
            <View style={styles.netBalanceBox}>
              <Text style={styles.snapshotSubLabel}>Net Balance</Text>
              <Text
                style={[
                  styles.netBalanceValue,
                  (dashboard?.netBalance || 0) >= 0 ? { color: theme.primary } : { color: theme.danger }
                ]}
              >
                {(dashboard?.netBalance || 0) >= 0 ? "+" : ""}
                {formatCurrency(dashboard?.netBalance || 0)}
              </Text>
            </View>
            {pendingApprovalsCount > 0 ? (
              <View style={styles.pendingBadge}>
                <Text style={styles.pendingBadgeText}>
                  {pendingApprovalsCount} Action Required
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        {/* Your Activity Section */}
        <Text style={styles.sectionTitle}>Your Activity</Text>
        <View style={styles.statsCard}>
          <View style={styles.statItem}>
            <Text style={styles.statValue}>{groupsCount}</Text>
            <Text style={styles.statLabel}>Groups</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            <Text style={styles.statValue}>{expensesCount}</Text>
            <Text style={styles.statLabel}>Expenses</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            <Text style={styles.statValue}>{settlementsCount}</Text>
            <Text style={styles.statLabel}>Settlements</Text>
          </View>
        </View>

        {/* Settings & Information */}
        <Text style={styles.sectionTitle}>Account Actions</Text>
        <View style={styles.settingsCard}>
          <Pressable onPress={() => setShowEditModal(true)} style={styles.settingRow}>
            <Text style={styles.settingText}>Change Display Name</Text>
            <Text style={styles.chevron}>›</Text>
          </Pressable>
        </View>

        {/* Logout Section */}
        <CustomButton
          disabled={loggingOut || isLoggingOut}
          onPress={handleLogout}
          style={styles.logoutButton}
          title={loggingOut || isLoggingOut ? "Logging Out..." : "Log Out"}
          variant="danger"
        />
      </ScrollView>


      {/* Edit Name Modal */}
      <Modal
        animationType="fade"
        transparent
        visible={showEditModal}
        onRequestClose={() => setShowEditModal(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Change Display Name</Text>
            
            <Text style={styles.modalLabel}>Display Name</Text>
            <TextInput
              onChangeText={setNewName}
              placeholder="Enter your name"
              placeholderTextColor={theme.textMuted}
              style={styles.modalInput}
              value={newName}
            />

            <View style={styles.modalButtons}>
              <CustomButton
                disabled={savingName}
                onPress={() => setShowEditModal(false)}
                style={styles.modalButton}
                title="Cancel"
                variant="ghost"
              />
              <CustomButton
                disabled={savingName}
                onPress={handleUpdateName}
                style={styles.modalButton}
                title={savingName ? "Saving..." : "Save"}
              />
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}
const getStyles = (theme: ColorTheme) => StyleSheet.create({
  safeArea: {
    backgroundColor: theme.background,
    flex: 1
  },
  content: {
    padding: 20,
    paddingBottom: 40
  },
  headerRow: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 20
  },
  headerTitle: {
    color: theme.text,
    fontSize: 26,
    fontWeight: "900"
  },
  themeToggleButton: {
    alignItems: "center",
    backgroundColor: theme.surface,
    borderColor: theme.border,
    borderRadius: 22,
    borderWidth: 1,
    elevation: 2,
    height: 44,
    justifyContent: "center",
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 10,
    width: 44
  },
  themeToggleButtonPressed: {
    opacity: 0.75,
    transform: [{ scale: 0.95 }]
  },
  loadingContainer: {
    alignItems: "center",
    flex: 1,
    justifyContent: "center"
  },
  loadingText: {
    color: theme.textMuted,
    fontSize: 15,
    fontWeight: "600",
    marginTop: 12
  },
  heroCard: {
    alignItems: "center",
    backgroundColor: theme.card,
    borderRadius: 20,
    flexDirection: "row",
    marginBottom: 24,
    padding: 20,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.05,
    shadowRadius: 16,
    elevation: 3
  },
  avatarContainer: {
    alignItems: "center",
    marginRight: 16,
    gap: 8
  },
  changePhotoText: {
    color: theme.primary,
    fontSize: 12,
    fontWeight: "700"
  },
  removePhotoText: {
    color: theme.danger,
    fontSize: 12,
    fontWeight: "700"
  },
  heroDetails: {
    flex: 1
  },
  heroName: {
    color: theme.text,
    fontSize: 22,
    fontWeight: "800",
    marginBottom: 4
  },
  heroEmail: {
    color: theme.textMuted,
    fontSize: 14,
    marginBottom: 6
  },
  heroMemberSince: {
    color: theme.textMuted,
    fontSize: 12,
    fontStyle: "italic"
  },
  sectionTitle: {
    color: theme.text,
    fontSize: 18,
    fontWeight: "900",
    marginBottom: 16,
    marginTop: 26
  },
  snapshotCard: {
    backgroundColor: theme.card,
    borderRadius: 20,
    padding: 18,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.05,
    shadowRadius: 16,
    elevation: 3,
    marginBottom: 10
  },
  snapshotRow: {
    flexDirection: "row",
    justifyContent: "space-between"
  },
  snapshotItem: {
    alignItems: "center",
    flex: 1
  },
  snapshotLabel: {
    color: theme.textMuted,
    fontSize: 12,
    fontWeight: "600",
    marginBottom: 6
  },
  snapshotValue: {
    fontSize: 18,
    fontWeight: "900"
  },
  snapshotDivider: {
    backgroundColor: theme.border,
    width: 1
  },
  snapshotBottomRow: {
    alignItems: "center",
    borderTopColor: theme.border,
    borderTopWidth: 1,
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 14,
    paddingTop: 12
  },
  netBalanceBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  snapshotSubLabel: {
    color: theme.textMuted,
    fontSize: 13,
    fontWeight: "600"
  },
  netBalanceValue: {
    fontSize: 16,
    fontWeight: "800"
  },
  pendingBadge: {
    backgroundColor: theme.warningSoft,
    borderColor: theme.warning,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4
  },
  pendingBadgeText: {
    color: theme.warning,
    fontSize: 11,
    fontWeight: "700"
  },
  statsCard: {
    backgroundColor: theme.card,
    borderRadius: 20,
    flexDirection: "row",
    justifyContent: "space-between",
    padding: 18,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.05,
    shadowRadius: 16,
    elevation: 3,
    marginBottom: 10
  },
  statDivider: {
    backgroundColor: theme.border,
    width: 1
  },
  statItem: {
    alignItems: "center",
    flex: 1
  },
  statValue: {
    color: theme.text,
    fontSize: 20,
    fontWeight: "800",
    marginBottom: 4
  },
  statLabel: {
    color: theme.textMuted,
    fontSize: 12,
    fontWeight: "600"
  },
  settingsCard: {
    backgroundColor: theme.card,
    borderRadius: 20,
    overflow: "hidden",
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.05,
    shadowRadius: 16,
    elevation: 3,
    marginBottom: 10
  },
  settingRow: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    minHeight: 52,
    paddingHorizontal: 16
  },
  settingRowInfo: {
    alignItems: "center",
    borderBottomColor: theme.border,
    borderBottomWidth: 1,
    flexDirection: "row",
    justifyContent: "space-between",
    minHeight: 52,
    paddingHorizontal: 16
  },
  settingText: {
    color: theme.text,
    fontSize: 14,
    fontWeight: "700"
  },
  chevron: {
    color: theme.textMuted,
    fontSize: 20,
    fontWeight: "800"
  },
  infoLabel: {
    color: theme.textMuted,
    fontSize: 12,
    fontWeight: "600"
  },
  logoutButton: {
    marginTop: 24,
    marginBottom: 20
  },
  modalOverlay: {
    alignItems: "center",
    backgroundColor: "rgba(0,0,0,0.5)",
    flex: 1,
    justifyContent: "center"
  },
  modalContent: {
    backgroundColor: theme.card,
    borderRadius: 24,
    padding: 24,
    width: "85%",
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.1,
    shadowRadius: 16,
    elevation: 10
  },
  modalTitle: {
    color: theme.text,
    fontSize: 20,
    fontWeight: "800",
    marginBottom: 20,
    textAlign: "center"
  },
  modalLabel: {
    color: theme.text,
    fontSize: 14,
    fontWeight: "800",
    marginBottom: 8
  },
  modalInput: {
    backgroundColor: theme.input,
    borderColor: theme.border,
    borderRadius: 14,
    borderWidth: 1,
    color: theme.text,
    fontSize: 16,
    minHeight: 52,
    paddingHorizontal: 14,
    marginBottom: 20
  },
  modalButtons: {
    flexDirection: "row",
    gap: 12
  },
  modalButton: {
    flex: 1,
    minHeight: 48
  }
});
