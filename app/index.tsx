import { Redirect, router } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Image, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CustomButton } from "../components/CustomButton";
import { OfflineBanner, OfflineStateCard } from "../components/OfflineNotice";
import { useAuth } from "../src/hooks/useAuth";
import { useTheme } from "../src/hooks/useTheme";
import { ColorTheme } from "../src/constants/theme";

export default function WelcomeScreen() {
  const {
    session,
    user,
    loading,
    isPasswordRecovery,
    isSessionExpiredOffline,
    isOffline,
    retryAuth,
    logout
  } = useAuth();
  const { theme } = useTheme();
  const styles = getStyles(theme);
  const [retrying, setRetrying] = useState(false);

  const openLogin = () => {
    router.push("/login");
  };

  const openSignup = () => {
    router.push("/signup");
  };

  const handleRetryConnection = async () => {
    setRetrying(true);
    await retryAuth();
    setRetrying(false);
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

  if (isSessionExpiredOffline) {
    return (
      <OfflineStateCard
        accountHint={user?.email ? `Signed in as ${user.email}` : null}
        fullScreen
        message="You are offline and your saved session needs to be refreshed. Reconnect to the internet and tap Retry, or sign in again."
        onRetry={handleRetryConnection}
        onSecondaryPress={openLogin}
        onTertiaryPress={() => {
          void logout();
        }}
        retrying={retrying}
        retryLabel="Retry Connection"
        secondaryLabel="Sign In Again"
        tertiaryLabel="Log Out"
        title="Offline — Session Expired"
      />
    );
  }

  if (session && !isPasswordRecovery) {
    return <Redirect href="/(tabs)/dashboard" />;
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.container}>
        {isOffline ? (
          <OfflineBanner
            message="You're offline. Connect to log in or create an account."
            onRetry={handleRetryConnection}
            retrying={retrying}
          />
        ) : null}
        <View style={styles.hero}>
          <View style={styles.logo}>
            <Image source={require("../assets/icon.png")} style={styles.logoImage} />
          </View>
          <Text style={styles.appName}>BudgetBuddy</Text>
          <Text style={styles.tagline}>Split expenses with friends</Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Track shared spending without the math.</Text>
          <Text style={styles.cardText}>
            Create groups, add bills, and see who owes what in one simple place.
          </Text>
          <CustomButton title="Login" onPress={openLogin} />
          <CustomButton
            title="Sign Up"
            onPress={openSignup}
            style={styles.secondaryButton}
            variant="ghost"
          />
        </View>
      </View>
    </SafeAreaView>
  );
}

const getStyles = (theme: ColorTheme) => StyleSheet.create({
  safeArea: {
    backgroundColor: theme.background,
    flex: 1
  },
  loadingContainer: {
    alignItems: "center",
    backgroundColor: theme.background,
    flex: 1,
    justifyContent: "center"
  },
  container: {
    flex: 1,
    justifyContent: "space-between",
    padding: 24
  },
  hero: {
    alignItems: "center",
    flex: 1,
    justifyContent: "center"
  },
  logo: {
    alignItems: "center",
    backgroundColor: theme.card,
    borderRadius: 24,
    height: 84,
    justifyContent: "center",
    marginBottom: 24,
    borderWidth: 1,
    borderColor: theme.border,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.08,
    shadowRadius: 16,
    elevation: 4,
    width: 84
  },
  logoImage: {
    width: "82%",
    height: "82%",
    borderRadius: 18
  },
  logoText: {
    color: theme.white,
    fontSize: 28,
    fontWeight: "900"
  },
  appName: {
    color: theme.text,
    fontSize: 38,
    fontWeight: "900",
    marginBottom: 10
  },
  tagline: {
    color: theme.textMuted,
    fontSize: 18,
    fontWeight: "600"
  },
  card: {
    backgroundColor: theme.card,
    borderRadius: 28,
    padding: 22,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 16 },
    shadowOpacity: 0.08,
    shadowRadius: 24,
    elevation: 5
  },
  cardTitle: {
    color: theme.text,
    fontSize: 22,
    fontWeight: "900",
    lineHeight: 28,
    marginBottom: 8
  },
  cardText: {
    color: theme.textMuted,
    fontSize: 15,
    lineHeight: 22,
    marginBottom: 22
  },
  secondaryButton: {
    marginTop: 12
  }
});
