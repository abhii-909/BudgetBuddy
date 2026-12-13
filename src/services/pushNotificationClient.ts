import type ConstantsType from "expo-constants";
import type * as DeviceType from "expo-device";
import type * as NotificationsType from "expo-notifications";
import { Platform } from "react-native";

function getExpoConstants(): typeof ConstantsType | null {
  try {
    const mod = require("expo-constants");
    return (mod?.default ?? mod) as typeof ConstantsType;
  } catch {
    return null;
  }
}

function getExpoDevice(): typeof DeviceType | null {
  try {
    return require("expo-device") as typeof DeviceType;
  } catch {
    return null;
  }
}

function getExpoNotifications(): typeof NotificationsType | null {
  try {
    return require("expo-notifications") as typeof NotificationsType;
  } catch {
    return null;
  }
}

export const DEFAULT_NOTIFICATION_CHANNEL_ID = "default";
export const DEFAULT_NOTIFICATION_CHANNEL_NAME = "Expense Updates";

export type PushSupportedPlatform = "android" | "ios" | "web" | "unsupported";

export type PushPermissionStatus =
  | "granted"
  | "denied"
  | "undetermined"
  | "unsupported"
  | "unavailable";

export type PushDeviceSupportResult = {
  supported: boolean;
  platform: PushSupportedPlatform;
  isPhysicalDevice: boolean;
  reason: string | null;
};

export type PushPermissionState = {
  granted: boolean;
  status: PushPermissionStatus;
  canAskAgain: boolean;
  reason?: string | null;
};

export type NotificationChannelResult = {
  created: boolean;
  channelId: string | null;
  error: string | null;
};

export type PushTokenAcquisitionStatus =
  | "success"
  | "unsupported_device"
  | "permission_denied"
  | "permission_undetermined"
  | "missing_project_id"
  | "token_failed"
  | "unavailable";

export type PushTokenAcquisitionResult = {
  ok: boolean;
  status: PushTokenAcquisitionStatus;
  token: string | null;
  platform: PushSupportedPlatform;
  permissionStatus: PushPermissionStatus;
  canAskAgain: boolean;
  message: string | null;
};

function getNormalizedPlatform(): PushSupportedPlatform {
  if (Platform.OS === "android") return "android";
  if (Platform.OS === "ios") return "ios";
  if (Platform.OS === "web") return "web";
  return "unsupported";
}

function isNotificationPermissionGranted(
  settings: NotificationsType.NotificationPermissionsStatus
): boolean {
  if (settings.granted) return true;
  const iosAuth = getExpoNotifications()?.IosAuthorizationStatus;
  if (!iosAuth) return false;
  return (
    settings.ios?.status === iosAuth.PROVISIONAL ||
    settings.ios?.status === iosAuth.AUTHORIZED ||
    settings.ios?.status === iosAuth.EPHEMERAL
  );
}

function normalizePermissionState(
  settings: NotificationsType.NotificationPermissionsStatus
): PushPermissionState {
  const granted = isNotificationPermissionGranted(settings);
  if (granted) {
    return {
      granted: true,
      status: "granted",
      canAskAgain: Boolean(settings.canAskAgain)
    };
  }

  return {
    granted: false,
    status: settings.status === "denied" ? "denied" : "undetermined",
    canAskAgain: Boolean(settings.canAskAgain)
  };
}

/**
 * Checks whether the current runtime and hardware can receive native remote push notifications.
 * Simulators/emulators and web runtimes return `supported: false` safely.
 */
export function isPushNotificationDeviceSupported(): PushDeviceSupportResult {
  const platform = getNormalizedPlatform();
  const deviceMod = getExpoDevice();
  const isPhysicalDevice = Boolean(deviceMod?.isDevice);

  if (platform === "web" || platform === "unsupported") {
    return {
      supported: false,
      platform,
      isPhysicalDevice: false,
      reason: "Push notifications are only supported on Android and iOS devices."
    };
  }

  if (!deviceMod) {
    return {
      supported: false,
      platform,
      isPhysicalDevice: false,
      reason: "Push notification device capabilities are unavailable in this runtime."
    };
  }

  if (!isPhysicalDevice) {
    return {
      supported: false,
      platform,
      isPhysicalDevice: false,
      reason: "Push notifications require a physical mobile device rather than a simulator or emulator."
    };
  }

  return {
    supported: true,
    platform,
    isPhysicalDevice: true,
    reason: null
  };
}

/**
 * Resolves the EAS Project ID configured in app metadata without throwing.
 */
export function resolveEasProjectId(): string | null {
  const constantsMod = getExpoConstants();
  if (!constantsMod) return null;

  const easProjectId =
    constantsMod.easConfig?.projectId ??
    (constantsMod.expoConfig?.extra as { eas?: { projectId?: unknown } } | undefined)?.eas?.projectId;

  if (typeof easProjectId !== "string") {
    return null;
  }

  const trimmed = easProjectId.trim();
  return trimmed ? trimmed : null;
}

/**
 * Reads current notification permission status without prompting the user.
 */
export async function getNotificationPermissionState(): Promise<PushPermissionState> {
  const platform = getNormalizedPlatform();
  if (platform === "web" || platform === "unsupported") {
    return {
      granted: false,
      status: "unsupported",
      canAskAgain: false,
      reason: "Notifications are not supported on this platform."
    };
  }

  const notificationsMod = getExpoNotifications();
  if (!notificationsMod) {
    return {
      granted: false,
      status: "unavailable",
      canAskAgain: false,
      reason: "Notification permission services are currently unavailable."
    };
  }

  try {
    const current = await notificationsMod.getPermissionsAsync();
    return normalizePermissionState(current);
  } catch {
    return {
      granted: false,
      status: "unavailable",
      canAskAgain: false,
      reason: "Notification permission services are currently unavailable."
    };
  }
}

/**
 * Requests notification permission only when appropriate:
 * - Never prompts on unsupported platforms or simulators/emulators.
 * - Never re-prompts if permission was previously denied or `canAskAgain` is false,
 *   unless `forcePrompt: true` is passed by an explicit user action while `canAskAgain` is true.
 */
export async function requestNotificationPermission(options?: {
  forcePrompt?: boolean;
}): Promise<PushPermissionState> {
  const deviceSupport = isPushNotificationDeviceSupported();
  if (!deviceSupport.supported) {
    return {
      granted: false,
      status: "unsupported",
      canAskAgain: false,
      reason: deviceSupport.reason
    };
  }

  const current = await getNotificationPermissionState();
  if (current.granted || current.status === "unavailable" || current.status === "unsupported") {
    return current;
  }

  if (!current.canAskAgain) {
    return {
      ...current,
      reason: "Notification permissions have been disabled in device settings."
    };
  }

  if (current.status === "denied" && !options?.forcePrompt) {
    return {
      ...current,
      reason: "Notification permissions were previously declined."
    };
  }

  const notificationsMod = getExpoNotifications();
  if (!notificationsMod) {
    return {
      granted: false,
      status: "unavailable",
      canAskAgain: false,
      reason: "Notification services are unavailable in this runtime."
    };
  }

  try {
    const requested = await notificationsMod.requestPermissionsAsync({
      ios: {
        allowAlert: true,
        allowBadge: true,
        allowSound: true
      }
    });
    return normalizePermissionState(requested);
  } catch {
    return {
      granted: false,
      status: "unavailable",
      canAskAgain: false,
      reason: "Unable to request notification permissions right now."
    };
  }
}

/**
 * Ensures the default Android notification channel exists before acquiring a token or showing notifications.
 */
export async function ensureDefaultNotificationChannel(): Promise<NotificationChannelResult> {
  if (Platform.OS !== "android") {
    return {
      created: false,
      channelId: null,
      error: null
    };
  }

  const notificationsMod = getExpoNotifications();
  if (!notificationsMod) {
    return {
      created: false,
      channelId: null,
      error: "Notification services are unavailable in this runtime."
    };
  }

  try {
    await notificationsMod.setNotificationChannelAsync(DEFAULT_NOTIFICATION_CHANNEL_ID, {
      name: DEFAULT_NOTIFICATION_CHANNEL_NAME,
      description: "Notifications when group expenses are added or updated.",
      importance: notificationsMod.AndroidImportance.HIGH,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: "#10B981",
      sound: "default",
      enableVibrate: true,
      showBadge: true
    });
    return {
      created: true,
      channelId: DEFAULT_NOTIFICATION_CHANNEL_ID,
      error: null
    };
  } catch (err: any) {
    if (typeof __DEV__ !== "undefined" && __DEV__) {
      console.warn("[PushNotifications] Failed to configure Android notification channel.");
    }
    return {
      created: false,
      channelId: null,
      error: err?.message || "Failed to create Android notification channel."
    };
  }
}

/**
 * Safely acquires an Expo push token using the configured EAS project ID.
 * Never logs token values, never touches Supabase, and never crashes when unavailable.
 */
export async function getExpoPushTokenSafely(options?: {
  requestPermission?: boolean;
  forcePrompt?: boolean;
}): Promise<PushTokenAcquisitionResult> {
  const support = isPushNotificationDeviceSupported();
  if (!support.supported) {
    return {
      ok: false,
      status: "unsupported_device",
      token: null,
      platform: support.platform,
      permissionStatus: "unsupported",
      canAskAgain: false,
      message: support.reason
    };
  }

  const permission = options?.requestPermission
    ? await requestNotificationPermission({ forcePrompt: options.forcePrompt })
    : await getNotificationPermissionState();

  if (!permission.granted) {
    const mappedStatus: PushTokenAcquisitionStatus =
      permission.status === "unavailable"
        ? "unavailable"
        : permission.status === "denied"
          ? "permission_denied"
          : "permission_undetermined";
    return {
      ok: false,
      status: mappedStatus,
      token: null,
      platform: support.platform,
      permissionStatus: permission.status,
      canAskAgain: permission.canAskAgain,
      message:
        permission.reason ||
        (permission.status === "denied"
          ? "Notification permission was denied."
          : "Notification permission has not been granted yet.")
    };
  }

  if (support.platform === "android") {
    const channelRes = await ensureDefaultNotificationChannel();
    if (!channelRes.created) {
      return {
        ok: false,
        status: "unavailable",
        token: null,
        platform: support.platform,
        permissionStatus: permission.status,
        canAskAgain: permission.canAskAgain,
        message: channelRes.error || "Unable to initialize Android notification channel."
      };
    }
  }

  const projectId = resolveEasProjectId();
  if (!projectId) {
    return {
      ok: false,
      status: "missing_project_id",
      token: null,
      platform: support.platform,
      permissionStatus: permission.status,
      canAskAgain: permission.canAskAgain,
      message: "EAS project ID is missing from app configuration."
    };
  }

  const notificationsMod = getExpoNotifications();
  if (!notificationsMod) {
    return {
      ok: false,
      status: "unavailable",
      token: null,
      platform: support.platform,
      permissionStatus: permission.status,
      canAskAgain: permission.canAskAgain,
      message: "Notification services are unavailable in this runtime."
    };
  }

  try {
    const tokenResponse = await notificationsMod.getExpoPushTokenAsync({ projectId });
    const rawToken = typeof tokenResponse?.data === "string" ? tokenResponse.data.trim() : "";

    if (!rawToken) {
      return {
        ok: false,
        status: "token_failed",
        token: null,
        platform: support.platform,
        permissionStatus: permission.status,
        canAskAgain: permission.canAskAgain,
        message: "Push token response was empty."
      };
    }

    return {
      ok: true,
      status: "success",
      token: rawToken,
      platform: support.platform,
      permissionStatus: "granted",
      canAskAgain: permission.canAskAgain,
      message: null
    };
  } catch {
    if (typeof __DEV__ !== "undefined" && __DEV__) {
      console.warn("[PushNotifications] Unable to acquire Expo push token right now.");
    }
    return {
      ok: false,
      status: "token_failed",
      token: null,
      platform: support.platform,
      permissionStatus: permission.status,
      canAskAgain: permission.canAskAgain,
      message: "Failed to acquire Expo push token."
    };
  }
}
