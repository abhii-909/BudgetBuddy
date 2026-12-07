import React, { createContext, useCallback, useEffect, useMemo, useState } from "react";
import { useColorScheme } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { ColorTheme, ThemeMode, lightThemeColors, darkThemeColors } from "../constants/theme";

interface ThemeContextValue {
  themeMode: ThemeMode;
  theme: ColorTheme;
  isDark: boolean;
  themeLoaded: boolean;
  setThemeMode: (mode: ThemeMode) => Promise<void>;
}

export const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

const THEME_STORAGE_KEY = "@budgetbuddy_theme_mode";

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const systemColorScheme = useColorScheme();
  const [themeMode, setThemeModeState] = useState<ThemeMode>("system");
  const [themeLoaded, setThemeLoaded] = useState(false);

  useEffect(() => {
    let isMounted = true;
    const start = Date.now();

    const loadStoredTheme = async () => {
      try {
        const storedMode = await AsyncStorage.getItem(THEME_STORAGE_KEY);
        if (!isMounted) return;
        if (storedMode === "light" || storedMode === "dark" || storedMode === "system") {
          setThemeModeState(storedMode);
        }
      } catch (error) {
        console.error("Failed to load theme mode:", error);
      } finally {
        if (isMounted) {
          setThemeLoaded(true);
          if (__DEV__) {
            console.log(`[BudgetBuddy] Theme restoration took: ${Date.now() - start}ms`);
          }
        }
      }
    };

    loadStoredTheme();

    return () => {
      isMounted = false;
    };
  }, []);

  const setThemeMode = useCallback(async (mode: ThemeMode) => {
    try {
      await AsyncStorage.setItem(THEME_STORAGE_KEY, mode);
      setThemeModeState(mode);
    } catch (error) {
      console.error("Failed to save theme mode:", error);
    }
  }, []);

  const activeMode = themeMode === "system" ? (systemColorScheme || "light") : themeMode;
  const theme = activeMode === "dark" ? darkThemeColors : lightThemeColors;
  const isDark = activeMode === "dark";
  const contextValue = useMemo(
    () => ({ themeMode, theme, isDark, themeLoaded, setThemeMode }),
    [themeMode, theme, isDark, themeLoaded, setThemeMode]
  );

  return (
    <ThemeContext.Provider value={contextValue}>
      {children}
    </ThemeContext.Provider>
  );
};
