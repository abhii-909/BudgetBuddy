import { Redirect, router } from "expo-router";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CustomButton } from "../components/CustomButton";
import { getUnsyncedExpenseSummaryForAccount } from "../src/db";
import { useAuth } from "../src/hooks/useAuth";
import { useTheme } from "../src/hooks/useTheme";
import { ColorTheme } from "../src/constants/theme";

const isValidEmail = (email: string) => {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
};

export default function LoginScreen() {
  const {
    login,
    session,
    loading,
    isPasswordRecovery,
    user,
    isSessionExpiredOffline,
    isLoggingOut
  } = useAuth();
  const { theme } = useTheme();
  const styles = getStyles(theme);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loadingLogin, setLoadingLogin] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  const [focusedField, setFocusedField] = useState<"email" | "password" | null>(null);

  if (loading) {
    return (
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.loadingContainer}>
          <ActivityIndicator color={theme.primary} size="large" />
        </View>
      </SafeAreaView>
    );
  }

  if (session && !isPasswordRecovery) {
    return <Redirect href="/(tabs)/dashboard" />;
  }

  const validateForm = () => {
    if (!email.trim() || !password) {
      return "Please enter your email and password.";
    }

    if (!isValidEmail(email.trim())) {
      return "Please enter a valid email address.";
    }

    return "";
  };

  const performLogin = async (trimmedEmail: string) => {
    setLoadingLogin(true);
    const { error } = await login(trimmedEmail, password);
    setLoadingLogin(false);

    if (error) {
      setErrorMessage(error);
      return;
    }

    router.replace("/(tabs)/dashboard");
  };

  const handleLogin = async () => {
    if (loadingLogin || isLoggingOut) {
      return;
    }

    const validationError = validateForm();
    setErrorMessage("");

    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    const trimmedEmail = email.trim();
    const isSwitchingExpiredOfflineAccount = Boolean(
      !isPasswordRecovery &&
        !session &&
        isSessionExpiredOffline &&
        user?.id &&
        trimmedEmail.toLowerCase() !== (user.email ?? "").trim().toLowerCase()
    );

    if (isSwitchingExpiredOfflineAccount && user?.id) {
      let unsyncedCount: number | null = null;
      try {
        const summary = await getUnsyncedExpenseSummaryForAccount(user.id);
        unsyncedCount = summary.total;
      } catch {
        unsyncedCount = null;
      }

      if (unsyncedCount === null || unsyncedCount > 0) {
        const accountLabel = user.email || "the previous account";
        const countDescription =
          unsyncedCount === null
            ? "may have unsynchronized offline expenses"
            : `still has ${unsyncedCount} unsynchronized offline expense${
                unsyncedCount === 1 ? "" : "s"
              }`;
        const warningMsg = `${accountLabel} ${countDescription} saved on this device. Switching accounts will keep those expenses stored locally under ${accountLabel}; they will not be visible or uploaded from the new account. Continue switching accounts?`;

        if (Platform.OS === "web") {
          if (!window.confirm(warningMsg)) {
            return;
          }
          await performLogin(trimmedEmail);
          return;
        }

        Alert.alert("Switch Account?", warningMsg, [
          { text: "Cancel", style: "cancel" },
          {
            text: "Switch Account",
            onPress: () => {
              void performLogin(trimmedEmail);
            }
          }
        ]);
        return;
      }
    }

    await performLogin(trimmedEmail);
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={styles.keyboardView}
      >
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <Pressable
            onPress={() => {
              if (router.canGoBack()) {
                router.back();
              } else {
                router.replace("/");
              }
            }}
            style={({ pressed }) => [styles.backButton, pressed && styles.backButtonPressed]}
          >
            <Text style={styles.backText}>← Back</Text>
          </Pressable>

          <View style={styles.header}>
            <View style={styles.logo}>
              <Image source={require("../assets/icon.png")} style={styles.logoImage} />
            </View>
            <Text style={styles.title}>Welcome Back</Text>
            <Text style={styles.subtitle}>
              Log in to view balances, groups, and shared expenses.
            </Text>
          </View>

          <View style={styles.formCard}>
            <Text style={styles.label}>Email</Text>
            <TextInput
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              onChangeText={setEmail}
              onFocus={() => setFocusedField("email")}
              onBlur={() => setFocusedField(null)}
              placeholder="you@example.com"
              placeholderTextColor={theme.textMuted}
              style={[styles.input, focusedField === "email" && styles.inputFocused]}
              value={email}
            />

            <View style={styles.passwordLabelRow}>
              <Text style={styles.labelNoMargin}>Password</Text>
              <Pressable
                onPress={() =>
                  router.push({
                    pathname: "/forgot-password",
                    params: email.trim() ? { email: email.trim() } : undefined
                  })
                }
              >
                <Text style={styles.forgotPasswordText}>Forgot Password?</Text>
              </Pressable>
            </View>
            <TextInput
              onChangeText={setPassword}
              onFocus={() => setFocusedField("password")}
              onBlur={() => setFocusedField(null)}
              placeholder="Enter your password"
              placeholderTextColor={theme.textMuted}
              secureTextEntry
              style={[styles.input, focusedField === "password" && styles.inputFocused]}
              value={password}
            />


            {errorMessage ? (
              <View style={styles.messageBoxError}>
                <Text style={styles.errorText}>{errorMessage}</Text>
              </View>
            ) : null}

            <CustomButton
              disabled={loadingLogin || isLoggingOut}
              onPress={() => {
                if (!loadingLogin && !isLoggingOut) {
                  void handleLogin();
                }
              }}
              style={styles.submitButton}
              title={loadingLogin ? "Logging In..." : "Login"}
            />

            <Pressable
              onPress={() => router.push("/signup")}
              style={styles.signupLink}
            >
              <Text style={styles.signupText}>
                New to BudgetBuddy? <Text style={styles.signupTextStrong}>Create Account</Text>
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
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
  keyboardView: {
    flex: 1
  },
  content: {
    flexGrow: 1,
    justifyContent: "center",
    padding: 24
  },
  backButton: {
    alignSelf: "flex-start",
    marginBottom: 18,
    paddingVertical: 8
  },
  backButtonPressed: {
    opacity: 0.7
  },
  backText: {
    color: theme.primaryDark,
    fontSize: 15,
    fontWeight: "800"
  },
  header: {
    alignItems: "center",
    marginBottom: 24
  },
  logo: {
    alignItems: "center",
    backgroundColor: theme.card,
    borderRadius: 20,
    height: 64,
    justifyContent: "center",
    marginBottom: 18,
    borderWidth: 1,
    borderColor: theme.border,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.06,
    shadowRadius: 12,
    elevation: 3,
    width: 64
  },
  logoImage: {
    width: "82%",
    height: "82%",
    borderRadius: 14
  },
  logoText: {
    color: theme.white,
    fontSize: 20,
    fontWeight: "900"
  },
  title: {
    color: theme.text,
    fontSize: 30,
    fontWeight: "900",
    marginBottom: 8
  },
  subtitle: {
    color: theme.textMuted,
    fontSize: 15,
    lineHeight: 22,
    maxWidth: 310,
    textAlign: "center"
  },
  formCard: {
    backgroundColor: theme.card,
    borderRadius: 24,
    padding: 20,
    shadowColor: theme.shadow,
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.07,
    shadowRadius: 22,
    elevation: 5
  },
  label: {
    color: theme.text,
    fontSize: 14,
    fontWeight: "800",
    marginBottom: 8,
    marginTop: 14
  },
  passwordLabelRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 8,
    marginTop: 14
  },
  labelNoMargin: {
    color: theme.text,
    fontSize: 14,
    fontWeight: "800"
  },
  forgotPasswordText: {
    color: theme.primary,
    fontSize: 13,
    fontWeight: "700"
  },
  input: {
    backgroundColor: theme.input,
    borderColor: theme.border,
    borderRadius: 14,
    borderWidth: 1,
    color: theme.text,
    fontSize: 16,
    minHeight: 52,
    paddingHorizontal: 14
  },
  inputFocused: {
    borderColor: theme.primary,
    backgroundColor: theme.white
  },
  messageBoxError: {
    backgroundColor: theme.dangerSoft,
    borderRadius: 14,
    marginTop: 18,
    padding: 12
  },
  errorText: {
    color: theme.danger,
    fontSize: 14,
    fontWeight: "700",
    lineHeight: 20
  },
  submitButton: {
    marginTop: 20
  },
  signupLink: {
    alignItems: "center",
    marginTop: 18,
    paddingVertical: 8
  },
  signupText: {
    color: theme.textMuted,
    fontSize: 14,
    fontWeight: "600"
  },
  signupTextStrong: {
    color: theme.primaryDark,
    fontWeight: "900"
  }
});
