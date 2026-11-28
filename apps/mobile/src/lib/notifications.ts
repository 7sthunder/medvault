import { Platform } from "react-native";

import Constants, { ExecutionEnvironment } from "expo-constants";

import { expandSchedule } from "@shared/calc/schedule";
import type { MedicationDTO } from "@shared/types";
import { addLocalDays, localDateKey } from "@shared/times";

/**
 * `expo-notifications` *throws while the module is being evaluated* when it is loaded under Expo
 * Go: SDK 53 removed remote push from Expo Go and the package throws to say so.
 *
 * That makes a plain top-level `import` actively destructive. Metro evaluates the graph eagerly, so
 * the throw happens on the single import line and takes everything downstream with it:
 * `lib/notifications` -> `hooks/use-reminder-sync` -> `app/_layout` all fail to finish evaluating.
 * expo-router then sees a route module that is `undefined`, reports the misleading
 * `Route "./_layout.tsx" is missing the required default export`, and finally dies inside
 * `fromImport` on `Cannot read property 'ErrorBoundary' of undefined` — a white screen, with the
 * real cause buried several frames up.
 *
 * So the module is resolved through a guarded, memoised accessor instead. Nothing throws at import
 * time, and if the native module is unavailable every entry point below degrades to a harmless
 * no-op rather than taking the app down. Remote push registration (see the bottom of this file)
 * is additionally skipped under Expo Go, where the Expo push token API is unavailable.
 */
type NotificationsModule = typeof import("expo-notifications");

/** `undefined` = not yet probed, `null` = probed and unavailable. */
let cachedModule: NotificationsModule | null | undefined;

function notifications(): NotificationsModule | null {
  if (cachedModule !== undefined) return cachedModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedModule = require("expo-notifications") as NotificationsModule;
  } catch {
    // Expected under Expo Go. Remember the failure so this is only paid for once.
    cachedModule = null;
  }
  return cachedModule;
}

/**
 * Medication reminders on a phone.
 *
 * ── Two delivery mechanisms, one source of truth ──────────────────────────────
 * Dose reminders are LOCAL notifications: the app schedules each upcoming dose *on the
 * device* and the OS wakes it up. For a medication app this is the better mechanism:
 *   - it fires with no network and no server uptime, which is when you most need it;
 *   - a dose reminder is per-device by nature — you do not want your phone buzzing for
 *     someone else's regimen, and there is no cross-device push state to get wrong;
 *   - snoozing a reminder stays on the device, so it survives the app being killed.
 *
 * Server-originated events the device cannot know about locally — missed-dose escalations,
 * caregiver alerts, insights, system messages — arrive as REMOTE pushes through the Expo
 * Push Service (see `getRemotePushToken` below and `use-push-registration`). The server
 * deliberately does not remote-push `upcoming_dose`/`due_dose` to Expo devices, because the
 * local schedule already covers those instants and a second buzz would be a duplicate.
 *
 * The web app keeps its VAPID web-push path for browser users. Same schedule,
 * two delivery mechanisms, one source of truth (the `schedule` table).
 *
 * ── Why a rolling window ───────────────────────────────────────────────────────
 * iOS caps an app at 64 pending local notifications, and scheduling a year out would blow
 * that instantly. So we schedule a rolling window (default 14 days) and re-sync whenever
 * the app is opened or the schedule changes. Resyncing is cheap and idempotent: every
 * sync clears the previously scheduled set first.
 */

const CHANNEL_ID = "medication-reminders";

/** Android channel remote (server) pushes land on; mirrors `EXPO_PUSH_CHANNEL_ID` server-side. */
export const REMOTE_CHANNEL_ID = "alerts";

/** Days of schedule to keep scheduled on the device. */
export const REMINDER_WINDOW_DAYS = 14;

/** Hard ceiling well under iOS's 64-notification cap, leaving room for snoozes. */
const MAX_PENDING = 48;

let handlerConfigured = false;

/**
 * Foreground presentation. Without this, a reminder that fires while the app is open is
 * silently dropped on Android.
 */
export function configureNotifications(): void {
  const Notifications = notifications();
  if (!Notifications || handlerConfigured) return;
  handlerConfigured = true;

  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });

  if (Platform.OS === "android") {
    // Must exist before the first schedule on Android 8+; without a channel the
    // notification is never shown at all.
    void Notifications.setNotificationChannelAsync(CHANNEL_ID, {
      name: "Medication reminders",
      importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: "#10b981",
      sound: "default",
    });
    // Server-driven pushes (missed-dose escalation, caregiver alerts, insights) get their own
    // channel so users can tune them separately from dose reminders. Must exist before the
    // first remote push arrives — Android 8+ drops notifications for unknown channels.
    void Notifications.setNotificationChannelAsync(REMOTE_CHANNEL_ID, {
      name: "Alerts & updates",
      importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: "#10b981",
      sound: "default",
    });
  }
}

export type PermissionState = "granted" | "denied" | "undetermined";

export async function getPermission(): Promise<PermissionState> {
  const Notifications = notifications();
  if (!Notifications) return "undetermined";
  configureNotifications();
  const { status } = await Notifications.getPermissionsAsync();
  if (status === "granted") return "granted";
  if (status === "denied") return "denied";
  return "undetermined";
}

/** Ask for notification permission. Safe to call repeatedly — the OS only prompts once. */
export async function requestPermission(): Promise<PermissionState> {
  const Notifications = notifications();
  if (!Notifications) return "undetermined";
  configureNotifications();
  const current = await getPermission();
  if (current !== "undetermined") return current;

  const { status } = await Notifications.requestPermissionsAsync();
  if (status === "granted") return "granted";
  return status === "denied" ? "denied" : "undetermined";
}

export interface ReminderPlanEntry {
  /** Stable id so a resync produces the same identifiers. */
  id: string;
  title: string;
  body: string;
  /** When to fire. */
  date: Date;
  doseEventId: string | null;
}

function dosageLabel(med: MedicationDTO): string {
  return `${med.dosageAmount} ${med.dosageUnit}`.trim();
}

/**
 * Turn the medication list into concrete reminder instants.
 *
 * Uses the *shared* `expandSchedule` generator rather than re-deriving weekday maths on
 * the client, so the phone and the server agree on exactly which doses exist — a
 * reminder for a dose the server never creates would be worse than no reminder at all.
 */
export function planReminders(
  medications: readonly MedicationDTO[],
  timeZone: string,
  from = new Date(),
  days = REMINDER_WINDOW_DAYS,
): ReminderPlanEntry[] {
  const fromKey = localDateKey(from, timeZone);
  const toKey = localDateKey(addLocalDays(from, days, timeZone), timeZone);

  const entries: ReminderPlanEntry[] = [];

  for (const med of medications) {
    if (med.status !== "active") continue;

    const doses = expandSchedule(
      {
        id: med.id,
        dosageAmount: med.dosageAmount,
        startDate: med.startDate,
        endDate: med.endDate,
      },
      med.slots,
      fromKey,
      toKey,
      timeZone,
    );

    for (const dose of doses) {
      if (dose.scheduledFor.getTime() <= from.getTime()) continue;
      entries.push({
        id: `dose-${med.id}-${dose.scheduleId}-${dose.scheduledFor.toISOString()}`,
        title: `Time for ${med.name}`,
        body: `${dosageLabel(med)} · ${med.instructions ?? "Take as scheduled"}`.trim(),
        date: dose.scheduledFor,
        doseEventId: null,
      });
    }
  }

  entries.sort((a, b) => a.date.getTime() - b.date.getTime());
  return entries.slice(0, MAX_PENDING);
}

/**
 * Replace every scheduled medication reminder with `entries`.
 *
 * Clear-then-add rather than diffing: the window slides forward on every open, and
 * matching old ids to new ones would mean persisting the previous plan to compare
 * against — a lot of state to save a handful of `scheduleNotificationAsync` calls.
 */
export async function syncReminders(entries: readonly ReminderPlanEntry[]): Promise<number> {
  const Notifications = notifications();
  if (!Notifications) return 0;
  configureNotifications();

  if ((await getPermission()) !== "granted") return 0;

  await Notifications.cancelAllScheduledNotificationsAsync();

  let scheduled = 0;
  for (const entry of entries) {
    try {
      await Notifications.scheduleNotificationAsync({
        content: {
          title: entry.title,
          body: entry.body,
          data: { doseEventId: entry.doseEventId, kind: "dose-reminder" },
          ...(Platform.OS === "android" ? { channelId: CHANNEL_ID } : null),
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: entry.date,
          ...(Platform.OS === "android" ? { channelId: CHANNEL_ID } : null),
        },
      });
      scheduled += 1;
    } catch {
      // One bad entry must not abort the rest of the window — a phone that misses one
      // reminder is better than one that silently loses all of them.
    }
  }
  return scheduled;
}

export async function cancelAllReminders(): Promise<void> {
  const Notifications = notifications();
  if (!Notifications) return;
  await Notifications.cancelAllScheduledNotificationsAsync();
}

/** Diagnostics for the Settings → Reminders screen. */
export async function pendingCount(): Promise<number> {
  const Notifications = notifications();
  if (!Notifications) return 0;
  return (await Notifications.getAllScheduledNotificationsAsync()).length;
}

/* ── Remote push (Expo Push Service) ────────────────────────────────────────────
 *
 * Server-driven notifications (missed-dose escalation, caregiver alerts, insights,
 * system messages) arrive through the Expo Push Service. The device registers its
 * Expo push token with the server (`push.subscribe`, channel "expo"); the server's
 * push channel fans out to it like any other subscription. Dose-time reminders are
 * deliberately NOT part of this path — the local schedule above already covers them
 * offline, and the server skips `upcoming_dose`/`due_dose` for expo devices so the
 * phone never buzzes twice for one dose.
 */

/** True when running inside Expo Go, where the Expo push token API is unavailable (SDK 53+). */
function isExpoGo(): boolean {
  return Constants.executionEnvironment === ExecutionEnvironment.StoreClient;
}

/**
 * The token most recently registered with the server, kept in module state so `signOut`
 * can unsubscribe this device without threading the value through React — after the
 * session cookie is cleared the unsubscribe call could no longer authenticate.
 */
let lastRemoteToken: string | null = null;

export function getLastRemotePushToken(): string | null {
  return lastRemoteToken;
}

export function setLastRemotePushToken(token: string | null): void {
  lastRemoteToken = token;
}

/**
 * This device's Expo push token, or null when remote push is unavailable (web, Expo Go,
 * missing native module, or the token request failed). Does not ask for permission —
 * callers go through `requestPermission()` first.
 */
export async function getRemotePushToken(): Promise<string | null> {
  const Notifications = notifications();
  if (!Notifications) return null;
  if (Platform.OS === "web") return null;
  if (isExpoGo()) return null;
  configureNotifications();

  try {
    // Release builds infer the project from the app itself; dev builds need the explicit
    // projectId from the EAS config (`extra.eas.projectId` in app.json once set up).
    const projectId =
      Constants.easConfig?.projectId ??
      (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId;
    const token = projectId
      ? await Notifications.getExpoPushTokenAsync({ projectId })
      : await Notifications.getExpoPushTokenAsync();
    return token.data;
  } catch {
    // No token without native push set up (e.g. missing APNs credentials on iOS). Local
    // reminders still work, so remote push degrades to "unavailable" rather than an error.
    return null;
  }
}

export interface PushResponseSubscription {
  remove(): void;
}

/**
 * Listen for taps on a displayed notification (local or remote). `handler` receives the
 * notification's `data` payload; remote pushes sent by the server carry `{ url,
 * notificationId }`, local reminders carry `{ kind: "dose-reminder", doseEventId }`.
 * Returns null when the notifications module is unavailable.
 */
export function addPushResponseHandler(
  handler: (data: Record<string, unknown>) => void,
): PushResponseSubscription | null {
  const Notifications = notifications();
  if (!Notifications) return null;
  return Notifications.addNotificationResponseReceivedListener((response) => {
    const data = response.notification.request.content.data;
    handler((data ?? {}) as Record<string, unknown>);
  });
}

/**
 * Map the web-style route the server puts in a push's `data.url` (`pushTargetHref` in
 * `src/server/domain/notifications/channels.ts`) onto this app's expo-router paths.
 * Destinations that do not exist here yet fall back to the home tab — landing somewhere
 * sensible beats an unmatched-route screen.
 */
export function mobileRouteForPush(url: string): string {
  if (url.startsWith("/medications/")) {
    const id = url.slice("/medications/".length);
    if (id) return `/medication/${id}`;
  }
  if (url === "/caregiver") return "/settings/caregiver";
  // "/schedule", "/insights", "/notifications" → home until those screens exist natively.
  return "/";
}
