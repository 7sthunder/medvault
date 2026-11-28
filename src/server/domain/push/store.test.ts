import { afterAll, describe, expect, it } from "vitest";

import { db, pool } from "@/server/db/client";
import { uuidv7 } from "@/server/db/helpers";
import type { DbTx } from "@/server/db/helpers";
import { users } from "@/server/db/schema";

import {
  deleteSubscription,
  deleteSubscriptionsForUser,
  listSubscriptions,
  saveSubscription,
} from "./store";

const dbTests = describe.skipIf(!process.env.DATABASE_URL);

async function inRollbackTransaction<T>(
  name: string,
  email: string,
  fn: (tx: DbTx, userId: string) => Promise<T>,
): Promise<T> {
  let caught: Error | null = null;
  let result: T | undefined;
  try {
    await db.transaction(async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({ id: uuidv7(), name, email, timezone: "UTC", onboardingCompleted: true })
        .returning({ id: users.id });
      result = await fn(tx, user!.id);
      throw new RollbackSignal();
    });
  } catch (err) {
    if (err instanceof RollbackSignal) return result as T;
    caught = err as Error;
  }
  throw caught ?? new Error("transaction did not run");
}

class RollbackSignal extends Error {
  constructor() {
    super("expected rollback");
  }
}

afterAll(async () => {
  await pool.end();
});

dbTests("push subscription store (web + expo)", () => {
  it("saves and lists web subscriptions with their keys", async () => {
    await inRollbackTransaction("Push One", "push-one@meditrackai.local", async (tx, userId) => {
      await saveSubscription(tx, userId, {
        channel: "web",
        endpoint: "https://fcm.googleapis.com/fcm/send/web-1",
        keys: { p256dh: "p-key", auth: "a-key" },
        userAgent: "test-browser",
      });

      const rows = await listSubscriptions(tx, userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        channel: "web",
        endpoint: "https://fcm.googleapis.com/fcm/send/web-1",
        p256dh: "p-key",
        auth: "a-key",
      });
    });
  });

  it("saves expo tokens with null web keys", async () => {
    await inRollbackTransaction("Push Two", "push-two@meditrackai.local", async (tx, userId) => {
      await saveSubscription(tx, userId, {
        channel: "expo",
        token: "ExponentPushToken[test-token]",
      });

      const rows = await listSubscriptions(tx, userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        channel: "expo",
        endpoint: "ExponentPushToken[test-token]",
        p256dh: null,
        auth: null,
      });
    });
  });

  it("re-subscribing the same endpoint upserts and re-points the owner", async () => {
    await inRollbackTransaction(
      "Push Three",
      "push-three@meditrackai.local",
      async (tx, userId) => {
        const endpoint = "ExponentPushToken[shared-device]";
        await saveSubscription(tx, userId, { channel: "expo", token: endpoint });

        const otherUserId = uuidv7();
        await tx.insert(users).values({
          id: otherUserId,
          name: "Push Four",
          email: "push-four@meditrackai.local",
          timezone: "UTC",
          onboardingCompleted: true,
        });
        await saveSubscription(tx, otherUserId, { channel: "expo", token: endpoint });

        expect(await listSubscriptions(tx, userId)).toHaveLength(0);
        const rows = await listSubscriptions(tx, otherUserId);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.endpoint).toBe(endpoint);
      },
    );
  });

  it("deletes a single subscription by endpoint/token", async () => {
    await inRollbackTransaction("Push Five", "push-five@meditrackai.local", async (tx, userId) => {
      await saveSubscription(tx, userId, { channel: "expo", token: "ExponentPushToken[a]" });
      await saveSubscription(tx, userId, {
        channel: "web",
        endpoint: "https://push.example/web-a",
        keys: { p256dh: "p", auth: "a" },
      });

      await deleteSubscription(tx, "ExponentPushToken[a]");

      const rows = await listSubscriptions(tx, userId);
      expect(rows.map((r) => r.endpoint)).toEqual(["https://push.example/web-a"]);
    });
  });

  it("deletes every subscription for a user across channels", async () => {
    await inRollbackTransaction("Push Six", "push-six@meditrackai.local", async (tx, userId) => {
      await saveSubscription(tx, userId, { channel: "expo", token: "ExponentPushToken[b]" });
      await saveSubscription(tx, userId, {
        channel: "web",
        endpoint: "https://push.example/web-b",
        keys: { p256dh: "p", auth: "a" },
      });

      const removed = await deleteSubscriptionsForUser(tx, userId);

      expect(removed).toBe(2);
      expect(await listSubscriptions(tx, userId)).toHaveLength(0);
    });
  });
});
