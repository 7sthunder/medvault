import { z } from "zod";

import { publicVapidKey } from "@/server/domain/push/server";
import { isExpoPushToken } from "@/server/domain/push/expo";
import {
  deleteSubscription,
  deleteSubscriptionsForUser,
  saveSubscription,
} from "@/server/domain/push/store";
import { headers } from "next/headers";

import { protectedProcedure, router } from "../trpc";

/**
 * Push router (§10.7 `webPush` channel + native Expo channel). `subscribe` stores the device's
 * push credentials — a browser's VAPID PushSubscription or an Expo push token — so the push
 * channel can reach it later; `unsubscribe` revokes one device. `publicKey` exposes the VAPID
 * public key, which is safe to ship to the browser.
 */
export const pushRouter = router({
  /** VAPID public key + whether this origin can use web push at all. */
  publicKey: protectedProcedure.query(async () => {
    const publicKey = publicVapidKey();
    return { publicKey, enabled: publicKey !== null };
  }),

  /** Register this device's push subscription against the signed-in user. */
  subscribe: protectedProcedure
    .input(
      z.discriminatedUnion("channel", [
        z.object({
          channel: z.literal("web"),
          endpoint: z.string().url().max(2048),
          keys: z.object({ p256dh: z.string().min(1).max(512), auth: z.string().min(1).max(512) }),
        }),
        z.object({
          channel: z.literal("expo"),
          token: z.string().max(512).refine(isExpoPushToken, { message: "not an Expo push token" }),
        }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      const headerList = await headers();
      const userAgent = headerList.get("user-agent");
      await saveSubscription(ctx.db, ctx.user.id, { ...input, userAgent });
      return { ok: true };
    }),

  /** Revoke a single device (this browser, identified by its endpoint / Expo token). */
  unsubscribe: protectedProcedure
    .input(z.object({ endpoint: z.string().min(1).max(2048) }))
    .mutation(async ({ ctx, input }) => {
      await deleteSubscription(ctx.db, input.endpoint);
      return { ok: true };
    }),

  /** Revoke every device for the signed-in user ("turn push off"). */
  unsubscribeAll: protectedProcedure.mutation(async ({ ctx }) => {
    const removed = await deleteSubscriptionsForUser(ctx.db, ctx.user.id);
    return { ok: true, removed };
  }),
});
