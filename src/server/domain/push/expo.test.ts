import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PushPayload } from "./server";

/**
 * The sender resolves `expo-server-sdk` through a lazy dynamic `import()`, which `vi.mock`
 * intercepts — no network is ever touched here.
 */
const sendPushNotificationsAsync = vi.fn();

vi.mock("expo-server-sdk", () => {
  class Expo {
    sendPushNotificationsAsync = sendPushNotificationsAsync;
  }
  return { Expo, default: Expo };
});

import { EXPO_PUSH_CHANNEL_ID, isExpoPushToken, sendExpoPush } from "./expo";

const TOKEN = "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]";

function payload(overrides: Partial<PushPayload> = {}): PushPayload {
  return { title: "Missed dose", body: "Metformin was missed", ...overrides };
}

beforeEach(() => {
  sendPushNotificationsAsync.mockReset();
});

describe("isExpoPushToken", () => {
  it("accepts the ExponentPushToken[…] shape", () => {
    expect(isExpoPushToken(TOKEN)).toBe(true);
  });

  it("rejects anything else", () => {
    expect(isExpoPushToken("https://fcm.googleapis.com/...")).toBe(false);
    expect(isExpoPushToken("ExponentPushToken[]")).toBe(false);
    expect(isExpoPushToken("")).toBe(false);
  });
});

describe("sendExpoPush", () => {
  it("returns sent on an ok ticket and builds the expected message", async () => {
    sendPushNotificationsAsync.mockResolvedValue([{ status: "ok", id: "receipt-1" }]);

    const result = await sendExpoPush(TOKEN, payload({ url: "/schedule", notificationId: "n1" }));

    expect(result).toEqual({ status: "sent" });
    expect(sendPushNotificationsAsync).toHaveBeenCalledTimes(1);
    const [message] = sendPushNotificationsAsync.mock.calls[0]![0]!;
    expect(message.to).toBe(TOKEN);
    expect(message.title).toBe("Missed dose");
    expect(message.channelId).toBe(EXPO_PUSH_CHANNEL_ID);
    expect(message.data).toEqual({ url: "/schedule", notificationId: "n1" });
    expect(message.priority).toBe("high");
  });

  it("uses tag/notificationId as the collapse id so repeats replace instead of stack", async () => {
    sendPushNotificationsAsync.mockResolvedValue([{ status: "ok", id: "r" }]);

    await sendExpoPush(TOKEN, payload({ tag: "entity-9" }));
    let [message] = sendPushNotificationsAsync.mock.calls[0]![0]!;
    expect(message.collapseId).toBe("entity-9");
    expect(message.tag).toBe("entity-9");

    await sendExpoPush(TOKEN, payload({ notificationId: "n2" }));
    [message] = sendPushNotificationsAsync.mock.calls[1]![0]!;
    expect(message.collapseId).toBe("n2");
  });

  it("maps a DeviceNotRegistered ticket to gone", async () => {
    sendPushNotificationsAsync.mockResolvedValue([
      { status: "error", message: "not registered", details: { error: "DeviceNotRegistered" } },
    ]);

    expect(await sendExpoPush(TOKEN, payload())).toEqual({ status: "gone" });
  });

  it("maps any other error ticket to failed", async () => {
    sendPushNotificationsAsync.mockResolvedValue([
      { status: "error", message: "boom", details: { error: "MessageTooBig" } },
    ]);

    expect(await sendExpoPush(TOKEN, payload())).toEqual({ status: "failed", reason: "boom" });
  });

  it("skips invalid tokens without calling the SDK", async () => {
    expect(await sendExpoPush("not-a-token", payload())).toEqual({
      status: "skipped",
      reason: "invalid-expo-token",
    });
    expect(sendPushNotificationsAsync).not.toHaveBeenCalled();
  });

  it("swallows transport errors as failed (never throws)", async () => {
    sendPushNotificationsAsync.mockRejectedValue(new Error("network down"));

    expect(await sendExpoPush(TOKEN, payload())).toEqual({
      status: "failed",
      reason: "network down",
    });
  });
});
