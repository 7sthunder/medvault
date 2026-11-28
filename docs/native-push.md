# Push notifications (web + native iOS/Android)

Two delivery mechanisms share one server-side fan-out; both are best-effort mirrors of the
authoritative in-app `notifications` row and can never break it.

| Channel | Transport                             | Credentials                                                                   | Covers                                         |
| ------- | ------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------- |
| `web`   | VAPID web push (`web-push`)           | `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` env vars | Browsers (and installed PWAs, incl. iOS 16.4+) |
| `expo`  | Expo Push Service (`expo-server-sdk`) | None on the server — APNs/FCM keys live in the Expo project                   | Native iOS/Android builds of `apps/mobile`     |

Dose-time reminders (`upcoming_dose`, `due_dose`) are **not** remote-pushed to native
devices: the app schedules those locally (`apps/mobile/src/lib/notifications.ts`), which
fires offline. The server skips them for `expo` subscriptions only
(`LOCALLY_COVERED_TYPES` in `src/server/domain/notifications/channels.ts`), so missed-dose
escalations, caregiver alerts, insights and system messages still reach every device.

## Flow

1. **Subscribe** — mobile: `usePushRegistration` gets an Expo push token
   (`getExpoPushTokenAsync`) and calls `push.subscribe` with `{ channel: "expo", token }`.
   Web: `PushOptIn` calls the same procedure with `{ channel: "web", endpoint, keys }`.
   Both land in `push_subscriptions` (upsert keyed on endpoint/token).
2. **Send** — `notificationsService.create` → `pushChannel` fans out per subscription:
   `sendPush` (web) or `sendExpoPush` (native). `gone` results (web 404/410, expo
   `DeviceNotRegistered`) reap the dead row.
3. **Receive** — web: `public/sw.js` shows the notification and routes the click.
   Native: expo-notifications shows it on the `alerts` Android channel; a tap is routed by
   `mobileRouteForPush` (`data.url` carries the web-style route).
4. **Sign-out (mobile)** — `session-provider` unsubscribes the token _before_ the session
   cookie is cleared, so a signed-out phone stops receiving the previous account's alerts.

## One-time native setup (cannot be done from code)

Remote push does not work in **Expo Go** (SDK 53+); use a dev build (`eas build --profile
development` or `npx expo run:android` / `run:ios`).

### Both platforms

- Create an EAS project (`eas init` in `apps/mobile`) and record the project id under
  `expo.extra.eas.projectId` in `app.json`. Dev builds need it to mint push tokens;
  release builds infer it.

### iOS

- Requires an Apple Developer account. Upload an APNs key: `eas credentials` →
  iOS → Push Notifications: Manage → generate/upload an APNs key from
  developer.apple.com. Without it, `getExpoPushTokenAsync` fails and the app degrades to
  local-only reminders (by design — see `getRemotePushToken`).

### Android

- Works out of the box through Expo's shared FCM sender. For your own sender (higher
  quotas, no Expo rate limits), create a Firebase project, add
  `google-services.json` via the `@react-native-firebase/app` config plugin or
  `expo-build-properties`, and upload the FCM service-account key with `eas credentials`.

## Testing

- `src/server/domain/push/expo.test.ts` — sender ticket handling (mocked SDK).
- `src/server/domain/push/store.test.ts` — DB round-trips for both channels.
- `src/server/domain/notifications/channels.test.ts` — fan-out, per-channel gating, reaping.
- Manual: `eas build --profile development`, sign in, then trigger a notification
  server-side (e.g. mark a dose missed) and confirm it arrives with the app backgrounded.
