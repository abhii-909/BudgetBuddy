import { ActivityIndicator, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import type { ColorTheme } from "../src/constants/theme";
import type { ExpenseSyncStatus } from "../src/db";
import { useTheme } from "../src/hooks/useTheme";

export type SyncStatusBadgeSize = "compact" | "regular" | "detail";

type SyncStatusBadgeProps = {
  status?: ExpenseSyncStatus | null;
  size?: SyncStatusBadgeSize;
  style?: StyleProp<ViewStyle>;
};

const LABELS: Record<Exclude<ExpenseSyncStatus, "synced">, Record<SyncStatusBadgeSize, string>> = {
  pending: {
    compact: "Pending",
    regular: "Pending sync",
    detail: "Pending Sync"
  },
  syncing: {
    compact: "Syncing...",
    regular: "Syncing...",
    detail: "Syncing..."
  },
  failed: {
    compact: "Failed",
    regular: "Sync failed",
    detail: "Sync Failed"
  }
};

export function SyncStatusBadge({
  status,
  size = "regular",
  style
}: SyncStatusBadgeProps) {
  const { theme } = useTheme();
  if (!status || status === "synced") {
    return null;
  }

  const styles = getStyles(theme, size);
  const label = LABELS[status][size];

  const containerVariant =
    status === "syncing"
      ? styles.syncingContainer
      : status === "failed"
        ? styles.failedContainer
        : styles.pendingContainer;

  const textVariant =
    status === "syncing"
      ? styles.syncingText
      : status === "failed"
        ? styles.failedText
        : styles.pendingText;

  return (
    <View
      accessibilityLabel={label}
      style={[styles.baseContainer, containerVariant, style]}
    >
      {status === "syncing" ? (
        <ActivityIndicator
          color={theme.primaryDark}
          size="small"
          style={styles.spinner}
        />
      ) : null}
      <Text style={[styles.baseText, textVariant]}>{label}</Text>
    </View>
  );
}

const getStyles = (theme: ColorTheme, size: SyncStatusBadgeSize) =>
  StyleSheet.create({
    baseContainer: {
      alignSelf: "flex-start",
      alignItems: "center",
      flexDirection: "row",
      borderRadius: size === "detail" ? 10 : 8,
      paddingHorizontal: size === "compact" ? 7 : size === "detail" ? 10 : 8,
      paddingVertical: size === "detail" ? 4 : 2
    },
    pendingContainer: {
      backgroundColor: theme.warningSoft
    },
    syncingContainer: {
      backgroundColor: theme.primarySoft
    },
    failedContainer: {
      backgroundColor: theme.dangerSoft
    },
    baseText: {
      fontSize: size === "compact" ? 10 : size === "detail" ? 12 : 11,
      fontWeight: "700"
    },
    pendingText: {
      color: theme.warning
    },
    syncingText: {
      color: theme.primaryDark
    },
    failedText: {
      color: theme.danger
    },
    spinner: {
      marginRight: size === "detail" ? 6 : 4,
      transform: [{ scale: size === "detail" ? 0.72 : 0.6 }]
    }
  });
