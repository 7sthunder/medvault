import { useCallback, useEffect } from "react";
import { AppState, Platform } from "react-native";
import { router } from "expo-router";
import type { Href } from "expo-router";

import {
  addPushResponseHandler,
  getRemotePushToken,
  mobileRouteForPush,
  requestPermission,
  setLastRemotePushToken,
} from "@/lib/notifications";
import { api } from "@/lib/trpc";
import { useSession } from "@/providers/session-provider";

/**
 * Registers this device for server-driven remote push (Expo Push Service).
 *
 * Triggers on sign-in and every app foreground: the token can rotate after an app update
 * or an OS restore, and a cold-start registration may have failed offline. Both re-runs
 * are idempotent — the server upserts on the token, so an unchanged registration is a
 * cheap no-op write.
 *
 * Permission is shared with the local-reminder pipeline (`requestPermission` is a no-op
 * read once granted), so the user is never prompted twice. Under Expo Go and on web this
 * hook does nothing: `getRemotePushToken` returns null there.
 *
 * Sign-out cleanup lives in `session-provider` (it must run *before* the session cookie is
 * cleared, or the unsubscribe call could no longer authenticate).
 */
export function usePushRegistration(): void {
  const { isAuthenticated } = useSession();
  // `mutateAsync` is a stable reference in TanStack Query v5, so it is safe as a dep.
  const { mutateAsync: subscribePush } = api.push.subscribe.useMutation();

  const register = useCallback(async () => {
    if (!isAuthenticated || Platform.OS === "web") return;

    const permission = await requestPermission();
    if (permission !== "granted") {
      setLastRemotePushToken(null);
      return;
    }

    const token = await getRemotePushToken();
    if (!token) return;

    setLastRemotePushToken(token);
    await subscribePush({ channel: "expo", token }).catch(() => void 0);
  }, [isAuthenticated, subscribePush]);

  // Reading the OS push token and writing the server registration is a genuine
  // external-system sync, which is what effects are for; every state touch sits behind
  // an `await` inside the callbacks above.
  useEffect(() => {
    void register();
  }, [register]);

  // Foreground pass — re-check the token when the app resumes.
  useEffect(() => {
    if (!isAuthenticated || Platform.OS === "web") return;

    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void register();
    });
    return () => subscription.remove();
  }, [isAuthenticated, register]);

  // Once signed out, forget the token so a later sign-out cannot unsubscribe with a stale
  // value (the provider already revoked it server-side while the session was live).
  useEffect(() => {
    if (!isAuthenticated) setLastRemotePushToken(null);
  }, [isAuthenticated]);

  // Tap on a displayed notification → deep link. The server sends web-style routes in
  // `data.url`; `mobileRouteForPush` maps them onto this app's paths.
  useEffect(() => {
    const subscription = addPushResponseHandler((data) => {
      const url = typeof data.url === "string" ? data.url : "/";
      try {
        router.push(mobileRouteForPush(url) as Href);
      } catch {
        // An unmatched route must never dead-end the user from a notification tap.
        router.push("/");
      }
    });
    return () => subscription?.remove();
  }, []);
}
