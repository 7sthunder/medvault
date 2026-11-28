import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DbClient } from "@/server/db/helpers";
import type { NotificationInput } from "./channels";

/**
 * The push channel is pure orchestration — fan-out, per-channel gating and dead-row reaping —
 * so the senders and the subscription store are mocked and no database is touched.
 */
const listSubscriptions = vi.fn();
const isDemoUser = vi.fn();
const deleteSubscription = vi.fn();
const isPushConfigured = vi.fn();
const sendPush = vi.fn();
const sendExpoPush = vi.fn();

vi.mock("@/server/domain/push/store", () => ({
  listSubscriptions: (...args: unknown[]) => listSubscriptions(...args),
  isDemoUser: (...args: unknown[]) => isDemoUser(...args),
  deleteSubscription: (...args: unknown[]) => deleteSubscription(...args),
}));
vi.mock("@/server/domain/push/server", () => ({
  isPushConfigured: () => isPushConfigured(),
  sendPush: (...args: unknown[]) => sendPush(...args),
}));
vi.mock("@/server/domain/push/expo", () => ({
  sendExpoPush: (...args: unknown[]) => sendExpoPush(...args),
}));

import { pushChannel } from "./channels";

const db = {} as DbClient;

const WEB_ROW = {
  id: "sub-web",
  channel: "web" as const,
  endpoint: "https://fcm.googleapis.com/fcm/send/abc",
  p256dh: "p256dh-key",
  auth: "auth-key",
};
const EXPO_ROW = {
  id: "sub-expo",
  channel: "expo" as const,
  endpoint: "ExponentPushToken[abc123]",
  p256dh: null,
  auth: null,
};

function input(overrides: Partial<NotificationInput> = {}): NotificationInput {
  return {
    userId: "user-1",
    type: "missed_dose",
    title: "Missed dose",
    body: "Metformin was missed",
    entityType: "doseEvent",
    entityId: "dose-1",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  listSubscriptions.mockResolvedValue([]);
  isDemoUser.mockResolvedValue(false);
  deleteSubscription.mockResolvedValue(undefined);
  isPushConfigured.mockReturnValue(true);
  sendPush.mockResolvedValue({ status: "sent" });
  sendExpoPush.mockResolvedValue({ status: "sent" });
});

describe("pushChannel fan-out", () => {
  it("delivers to both web and expo devices", async () => {
    listSubscriptions.mockResolvedValue([WEB_ROW, EXPO_ROW]);

    await pushChannel.deliver(db, input());

    expect(sendPush).toHaveBeenCalledWith(
      { endpoint: WEB_ROW.endpoint, p256dh: "p256dh-key", auth: "auth-key" },
      expect.objectContaining({ title: "Missed dose", tag: "dose-1", url: "/schedule" }),
    );
    expect(sendExpoPush).toHaveBeenCalledWith(
      EXPO_ROW.endpoint,
      expect.objectContaining({ title: "Missed dose", url: "/schedule" }),
    );
  });

  it("skips locally-covered dose types for expo devices only", async () => {
    listSubscriptions.mockResolvedValue([WEB_ROW, EXPO_ROW]);

    await pushChannel.deliver(db, input({ type: "due_dose" }));

    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(sendExpoPush).not.toHaveBeenCalled();
  });

  it("still delivers caregiver alerts, insights and missed doses to expo devices", async () => {
    listSubscriptions.mockResolvedValue([EXPO_ROW]);

    for (const type of ["missed_dose", "caregiver_alert", "insight", "system"] as const) {
      await pushChannel.deliver(db, input({ type }));
    }

    expect(sendExpoPush).toHaveBeenCalledTimes(4);
  });

  it("delivers expo pushes even when VAPID is not configured", async () => {
    listSubscriptions.mockResolvedValue([WEB_ROW, EXPO_ROW]);
    isPushConfigured.mockReturnValue(false);

    await pushChannel.deliver(db, input());

    expect(sendPush).not.toHaveBeenCalled();
    expect(sendExpoPush).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for demo users (simulated clock must not fire real pushes)", async () => {
    listSubscriptions.mockResolvedValue([WEB_ROW, EXPO_ROW]);
    isDemoUser.mockResolvedValue(true);

    await pushChannel.deliver(db, input());

    expect(sendPush).not.toHaveBeenCalled();
    expect(sendExpoPush).not.toHaveBeenCalled();
  });

  it("reaps subscriptions the push service reported as gone", async () => {
    listSubscriptions.mockResolvedValue([WEB_ROW, EXPO_ROW]);
    sendPush.mockResolvedValue({ status: "gone" });
    sendExpoPush.mockResolvedValue({ status: "gone" });

    await pushChannel.deliver(db, input());

    expect(deleteSubscription).toHaveBeenCalledWith(db, WEB_ROW.endpoint);
    expect(deleteSubscription).toHaveBeenCalledWith(db, EXPO_ROW.endpoint);
  });

  it("does not touch the demo check when the user has no subscriptions", async () => {
    listSubscriptions.mockResolvedValue([]);

    await pushChannel.deliver(db, input());

    expect(isDemoUser).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
    expect(sendExpoPush).not.toHaveBeenCalled();
  });
});
