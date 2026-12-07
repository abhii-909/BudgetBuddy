import { Ionicons } from "@expo/vector-icons";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CustomButton } from "./CustomButton";
import { ColorTheme } from "../src/constants/theme";
import { useTheme } from "../src/hooks/useTheme";

type OfflineBannerProps = {
  message?: string;
  onRetry?: () => void;
  retrying?: boolean;
};

export function OfflineBanner({
  message = "No internet connection",
  onRetry,
  retrying = false
}: OfflineBannerProps) {
  const { theme } = useTheme();
  const styles = getStyles(theme);

  return (
    <View style={styles.banner}>
      <View style={styles.bannerLeft}>
        <Ionicons name="cloud-offline-outline" size={18} color={theme.warning} />
        <Text style={styles.bannerText} numberOfLines={2}>
          {message}
        </Text>
      </View>
      {onRetry ? (
        <Pressable
          disabled={retrying}
          onPress={onRetry}
          style={({ pressed }) => [styles.retryPill, pressed && styles.pressed]}
        >
          <Text style={styles.retryPillText}>{retrying ? "Checking..." : "Retry"}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

type OfflineStateCardProps = {
  title: string;
  message: string;
  accountHint?: string | null;
  onRetry: () => void;
  retrying?: boolean;
  retryLabel?: string;
  secondaryLabel?: string;
  onSecondaryPress?: () => void;
  tertiaryLabel?: string;
  onTertiaryPress?: () => void;
  fullScreen?: boolean;
};

export function OfflineStateCard({
  title,
  message,
  accountHint,
  onRetry,
  retrying = false,
  retryLabel = "Retry Connection",
  secondaryLabel,
  onSecondaryPress,
  tertiaryLabel,
  onTertiaryPress,
  fullScreen = false
}: OfflineStateCardProps) {
  const { theme } = useTheme();
  const styles = getStyles(theme);

  const cardContent = (
    <View style={styles.card}>
      <View style={styles.iconCircle}>
        <Ionicons name="cloud-offline-outline" size={32} color={theme.warning} />
      </View>
      <Text style={styles.title}>{title}</Text>
      {accountHint ? <Text style={styles.accountHint}>{accountHint}</Text> : null}
      <Text style={styles.message}>{message}</Text>

      <CustomButton
        disabled={retrying}
        onPress={onRetry}
        style={styles.primaryButton}
        title={retrying ? "Checking..." : retryLabel}
      />

      {secondaryLabel && onSecondaryPress ? (
        <CustomButton
          onPress={onSecondaryPress}
          style={styles.secondaryButton}
          title={secondaryLabel}
          variant="ghost"
        />
      ) : null}

      {tertiaryLabel && onTertiaryPress ? (
        <Pressable onPress={onTertiaryPress} style={styles.tertiaryLink}>
          <Text style={styles.tertiaryText}>{tertiaryLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );

  if (fullScreen) {
    return (
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.fullScreenWrapper}>{cardContent}</View>
      </SafeAreaView>
    );
  }

  return cardContent;
}

const getStyles = (theme: ColorTheme) =>
  StyleSheet.create({
    safeArea: {
      backgroundColor: theme.background,
      flex: 1
    },
    fullScreenWrapper: {
      flex: 1,
      justifyContent: "center",
      padding: 24
    },
    banner: {
      alignItems: "center",
      backgroundColor: theme.warningSoft,
      borderColor: theme.border,
      borderRadius: 14,
      borderWidth: 1,
      flexDirection: "row",
      justifyContent: "space-between",
      marginBottom: 16,
      paddingHorizontal: 14,
      paddingVertical: 10
    },
    bannerLeft: {
      alignItems: "center",
      flex: 1,
      flexDirection: "row",
      gap: 8,
      marginRight: 10
    },
    bannerText: {
      color: theme.text,
      flex: 1,
      fontSize: 13,
      fontWeight: "700"
    },
    retryPill: {
      backgroundColor: theme.card,
      borderColor: theme.border,
      borderRadius: 10,
      borderWidth: 1,
      paddingHorizontal: 10,
      paddingVertical: 6
    },
    retryPillText: {
      color: theme.primaryDark,
      fontSize: 12,
      fontWeight: "800"
    },
    pressed: {
      opacity: 0.75
    },
    card: {
      alignItems: "center",
      backgroundColor: theme.card,
      borderColor: theme.border,
      borderRadius: 24,
      borderWidth: 1,
      padding: 24,
      shadowColor: theme.shadow,
      shadowOffset: { width: 0, height: 10 },
      shadowOpacity: 0.06,
      shadowRadius: 18,
      elevation: 3
    },
    iconCircle: {
      alignItems: "center",
      backgroundColor: theme.warningSoft,
      borderRadius: 30,
      height: 60,
      justifyContent: "center",
      marginBottom: 16,
      width: 60
    },
    title: {
      color: theme.text,
      fontSize: 20,
      fontWeight: "900",
      marginBottom: 8,
      textAlign: "center"
    },
    accountHint: {
      color: theme.primaryDark,
      fontSize: 13,
      fontWeight: "700",
      marginBottom: 8,
      textAlign: "center"
    },
    message: {
      color: theme.textMuted,
      fontSize: 14,
      lineHeight: 20,
      marginBottom: 20,
      textAlign: "center"
    },
    primaryButton: {
      width: "100%"
    },
    secondaryButton: {
      marginTop: 10,
      width: "100%"
    },
    tertiaryLink: {
      marginTop: 14,
      paddingVertical: 6
    },
    tertiaryText: {
      color: theme.textMuted,
      fontSize: 14,
      fontWeight: "700"
    }
  });
