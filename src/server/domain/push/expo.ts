/**
 * Expo push sender (native iOS/Android via the Expo Push Service). Mirrors `server.ts` (the
 * VAPID web-push sender) so the notification channel can fan out to browsers and phones through
 * one interface: same payload shape in, same `PushResult` union out.
 *
 * Unlike web push this needs no server-side credentials — the APNs/FCM keys live in the Expo
 * project (managed via `eas credentials`), and the server only needs an Expo push token per
 * device. There is therefore no "configured" check: delivery is possible whenever the
 * `expo-server-sdk` module loads.
 *
 * `expo-server-sdk` v8 is ESM-only, so it is resolved with a lazy dynamic `import()` rather than
 * a static one. That keeps it out of the Next.js server graph (it is also listed in
 * `serverExternalPackages` in `next.config.ts`), degrades to "push disabled" instead of failing
 * the build if the optional dependency is missing, and lets vitest intercept the import with
 * `vi.mock`.
 */

import { log } from "@/lib/log";

import type { PushPayload, PushResult } from "./server";

type ExpoModule = typeof import("expo-server-sdk");
type ExpoClient = InstanceType<ExpoModule["Expo"]>;

let cached: ExpoClient | null = null;
let loadFailed = false;

/** Resolve `expo-server-sdk` on first use. Returns null if it is missing or unloadable. */
async function getExpo(): Promise<ExpoClient | null> {
  if (cached) return cached;
  if (loadFailed) return null;
  try {
    const mod = (await import("expo-server-sdk")) as ExpoModule;
    cached = new mod.Expo();
  } catch (error) {
    loadFailed = true;
    log.warn("expo-server-sdk could not be loaded; expo push delivery is disabled", {
      message: (error as Error).message,
    });
    return null;
  }
  return cached;
}

/**
 * Shape check for `ExponentPushToken[…]` strings. Kept local (rather than calling the SDK's
 * static `Expo.isExpoPushToken`) so the tRPC router can validate input without loading the SDK.
 */
export function isExpoPushToken(token: string): boolean {
  return /^ExponentPushToken\[[^\s[\]]{1,255}\]$/.test(token);
}

/**
 * Android notification channel remote pushes land on. Must be created on the device before the
 * first push arrives (Android 8+ drops notifications for unknown channels) — the mobile app's
 * `configureNotifications()` does that. Deliberately separate from the local-reminder channel so
 * users can tune server alerts independently of dose reminders.
 */
export const EXPO_PUSH_CHANNEL_ID = "alerts";

/**
 * Send one payload to one Expo push token. Never throws, for the same reason `sendPush` does not:
 * a push failure must never roll back the in-app notification row.
 *
 * `gone` means Expo reported `DeviceNotRegistered` (app uninstalled or token revoked) and the
 * caller should delete the subscription row.
 */
export async function sendExpoPush(token: string, payload: PushPayload): Promise<PushResult> {
  const expo = await getExpo();
  if (!expo) {
    return { status: "skipped", reason: "expo-sdk-unavailable" };
  }
  if (!isExpoPushToken(token)) {
    return { status: "skipped", reason: "invalid-expo-token" };
  }

  // Same collapse key on both providers (APNs `apns-collapse-id`, FCM `collapse_key`) so a
  // repeated push for the same entity replaces the pending one instead of stacking.
  const collapseId = payload.tag ?? payload.notificationId ?? undefined;

  try {
    const [ticket] = await expo.sendPushNotificationsAsync([
      {
        to: token,
        title: payload.title,
        body: payload.body,
        data: {
          url: payload.url ?? "/notifications",
          notificationId: payload.notificationId,
        },
        sound: "default",
        priority: "high",
        ttl: 60 * 60,
        channelId: EXPO_PUSH_CHANNEL_ID,
        ...(collapseId ? { collapseId, tag: collapseId } : {}),
      },
    ]);

    if (!ticket) return { status: "failed", reason: "no-ticket-returned" };
    if (ticket.status === "ok") return { status: "sent" };

    if (ticket.details?.error === "DeviceNotRegistered") {
      return { status: "gone" };
    }
    log.warn("Expo push delivery failed", {
      error: ticket.details?.error,
      message: ticket.message,
    });
    return { status: "failed", reason: ticket.message };
  } catch (error) {
    log.warn("Expo push request failed", { message: (error as Error).message });
    return { status: "failed", reason: (error as Error).message };
  }
}
