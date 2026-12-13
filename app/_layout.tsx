import * as SplashScreen from "expo-splash-screen";
import { useEffect, useRef } from "react";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { AuthProvider } from "../src/contexts/AuthContext";
import { ThemeProvider } from "../src/contexts/ThemeContext";
import { initDatabase } from "../src/db";
import { useAuth } from "../src/hooks/useAuth";
import { useTheme } from "../src/hooks/useTheme";

// Keep splash screen visible while app initializes
SplashScreen.preventAutoHideAsync().catch(() => {});

const SPLASH_FALLBACK_TIMEOUT_MS = 8000;

function AppStack() {
  const { theme, isDark, themeLoaded } = useTheme();
  const { loading: authLoading } = useAuth();
  const splashHiddenRef = useRef(false);

  const hideSplash = (reason: string) => {
    if (splashHiddenRef.current) return;
    splashHiddenRef.current = true;
    if (__DEV__) {
      const elapsed =
        typeof global !== "undefined" && (global as any).startupStartTime
          ? `${Date.now() - (global as any).startupStartTime}ms`
          : "n/a";
      console.log(`[BudgetBuddy] SplashScreen hidden (${reason}) at ${elapsed}`);
    }
    SplashScreen.hideAsync().catch(() => {});
  };

  useEffect(() => {
    if (!authLoading && themeLoaded) {
      hideSplash("auth+theme ready");
    }
  }, [authLoading, themeLoaded]);

  useEffect(() => {
    const timer = setTimeout(() => {
      hideSplash("fallback timeout");
    }, SPLASH_FALLBACK_TIMEOUT_MS);

    return () => clearTimeout(timer);
  }, []);

  return (
    <>
      <StatusBar backgroundColor={theme.background} style={isDark ? "light" : "dark"} />
      <Stack
        screenOptions={{
          contentStyle: { backgroundColor: theme.background },
          headerShadowVisible: false,
          headerShown: false,
          headerStyle: { backgroundColor: theme.card },
          headerTintColor: theme.text,
          headerTitleStyle: { color: theme.text }
        }}
      >
        <Stack.Screen name="index" />
        <Stack.Screen name="login" />
        <Stack.Screen name="signup" />
        <Stack.Screen name="confirm-email" />
        <Stack.Screen name="auth-callback" />
        <Stack.Screen name="forgot-password" />
        <Stack.Screen name="reset-password" />
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="create-group" />
        <Stack.Screen name="group-details" />
        <Stack.Screen name="expense-details" />
        <Stack.Screen name="notifications" />
      </Stack>
    </>
  );
}

export default function RootLayout() {
  useEffect(() => {
    void initDatabase();
  }, []);

  return (
    <ThemeProvider>
      <AuthProvider>
        <AppStack />
      </AuthProvider>
    </ThemeProvider>
  );
}
