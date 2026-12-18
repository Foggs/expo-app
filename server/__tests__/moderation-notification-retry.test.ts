import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createModerationAlerts,
  MODERATION_ALERT_MAX_ATTEMPTS,
  ModerationNotificationError,
  type ModerationAlertStorage,
  type ModerationWebhookSender,
} from "../moderationAlerts";

// Alert delivery rules, driven through the alerts module with in-memory
// storage and a fake webhook sender. Restarts against a real database and
// webhook are covered in moderation-notification-restart.test.ts.

vi.mock("../storage", () => ({ storage: {} }));

const REPORT_ID = "report-123";
const ADMIN_TOKEN = "test-moderator-token";
/** How long a claimed attempt is held, as in the real storage. */
const CLAIM_LEASE_MS = 7_000;

type AlertRow = { status: string; attempts: number; nextAttemptAt: number | null };

/** One report's alert state, with the same claim rules as the database queries. */
function memoryAlertStorage(clock: { now: number }) {
  const rows = new Map<string, AlertRow>();
  const calls = { claims: 0, updates: [] as [string, string, Date | null][] };

  const storage: ModerationAlertStorage = {
    async claimPendingModerationReportAlertAttempt(id, maxAttempts) {
      const row = rows.get(id);
      if (
        !row ||
        row.status !== "pending" ||
        row.attempts >= maxAttempts ||
        row.nextAttemptAt === null ||
        row.nextAttemptAt > clock.now
      ) return undefined;
      calls.claims += 1;
      row.attempts += 1;
      row.nextAttemptAt = clock.now + CLAIM_LEASE_MS;
      return row.attempts;
    },
    async getDueModerationReportAlertDeliveries() {
      return [...rows.entries()]
        .filter(([, row]) => row.status === "pending" && row.nextAttemptAt !== null && row.nextAttemptAt <= clock.now)
        .map(([id, row]) => ({ id, alertDeliveryAttempts: row.attempts }));
    },
    async getModerationReportAlertDeliveryStatus(id) {
      return rows.get(id)?.status;
    },
    async claimFailedModerationReportAlertRetry(id) {
      const row = rows.get(id);
      if (!row || row.status !== "failed") return false;
      Object.assign(row, { status: "pending", attempts: 0, nextAttemptAt: clock.now });
      return true;
    },
    async updateModerationReportAlertDeliveryStatus(id, status, nextAttemptAt = null) {
      calls.updates.push([id, status, nextAttemptAt]);
      const row = rows.get(id);
      if (!row) return false;
      row.status = status;
      row.nextAttemptAt = nextAttemptAt ? nextAttemptAt.getTime() : null;
      return true;
    },
  };

  return {
    storage,
    calls,
    put(id: string, row: AlertRow) {
      rows.set(id, { ...row });
    },
    get(id: string): AlertRow | undefined {
      const row = rows.get(id);
      return row ? { ...row } : undefined;
    },
  };
}

function fakeSender() {
  const sendReportAlert = vi.fn<ModerationWebhookSender["sendReportAlert"]>(async () => undefined);
  const sender: ModerationWebhookSender = {
    status: () => "configured",
    sendReportAlert,
    sendTest: vi.fn(async () => undefined),
  };
  return { sender, sendReportAlert };
}

function setup(row: AlertRow = { status: "pending", attempts: 0, nextAttemptAt: 0 }) {
  const clock = { now: 1_700_000_000_000 };
  row = { ...row, nextAttemptAt: row.nextAttemptAt === null ? null : clock.now + row.nextAttemptAt };
  const memory = memoryAlertStorage(clock);
  memory.put(REPORT_ID, row);
  const { sender, sendReportAlert } = fakeSender();
  const alerts = createModerationAlerts({ storage: memory.storage, sender, now: () => clock.now });
  return { clock, memory, alerts, sendReportAlert };
}

const transient = () => new ModerationNotificationError("temporary failure", "transient");
const permanent = () => new ModerationNotificationError("destination rejected delivery", "permanent");

describe("moderation alert delivery", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends a new report's alert once and records it as delivered", async () => {
    const { alerts, memory, sendReportAlert } = setup();

    expect(await alerts.deliver(REPORT_ID)).toBe("delivered");

    expect(sendReportAlert).toHaveBeenCalledExactlyOnceWith(REPORT_ID);
    expect(memory.get(REPORT_ID)).toEqual({ status: "delivered", attempts: 1, nextAttemptAt: null });
    // Already delivered: nothing more to claim.
    expect(await alerts.deliver(REPORT_ID)).toBe("pending");
    expect(sendReportAlert).toHaveBeenCalledOnce();
  });

  it("retries temporary failures with growing delays, then gives up at the attempt limit", async () => {
    const { alerts, memory, clock, sendReportAlert } = setup();
    sendReportAlert.mockRejectedValue(transient());

    expect(await alerts.deliver(REPORT_ID)).toBe("pending");
    expect(memory.get(REPORT_ID)).toEqual({ status: "pending", attempts: 1, nextAttemptAt: clock.now + 500 });

    // Not due yet.
    await alerts.resumePending();
    expect(sendReportAlert).toHaveBeenCalledOnce();

    clock.now += 500;
    await alerts.resumePending();
    expect(memory.get(REPORT_ID)).toEqual({ status: "pending", attempts: 2, nextAttemptAt: clock.now + 1_500 });

    clock.now += 1_500;
    await alerts.resumePending();
    expect(memory.get(REPORT_ID)).toEqual({ status: "failed", attempts: MODERATION_ALERT_MAX_ATTEMPTS, nextAttemptAt: null });
    expect(sendReportAlert).toHaveBeenCalledTimes(MODERATION_ALERT_MAX_ATTEMPTS);

    clock.now += 60_000;
    await alerts.resumePending();
    expect(sendReportAlert).toHaveBeenCalledTimes(MODERATION_ALERT_MAX_ATTEMPTS);
  });

  it("does not retry a permanent or configuration failure", async () => {
    for (const error of [permanent(), new ModerationNotificationError("not configured", "configuration"), new Error("bug")]) {
      const { alerts, memory, sendReportAlert } = setup();
      sendReportAlert.mockRejectedValueOnce(error);
      expect(await alerts.deliver(REPORT_ID)).toBe("failed");
      expect(memory.get(REPORT_ID)).toEqual({ status: "failed", attempts: 1, nextAttemptAt: null });
    }
  });

  it("resumes an alert left pending by an earlier server", async () => {
    const { alerts, memory, sendReportAlert } = setup({ status: "pending", attempts: 1, nextAttemptAt: 0 });
    await alerts.resumePending();
    expect(sendReportAlert).toHaveBeenCalledExactlyOnceWith(REPORT_ID);
    expect(memory.get(REPORT_ID)?.status).toBe("delivered");
  });

  it("marks a pending alert failed once its stored attempts are used up", async () => {
    const { alerts, memory, sendReportAlert } = setup({
      status: "pending",
      attempts: MODERATION_ALERT_MAX_ATTEMPTS,
      nextAttemptAt: 0,
    });
    await alerts.resumePending();
    expect(sendReportAlert).not.toHaveBeenCalled();
    expect(memory.get(REPORT_ID)?.status).toBe("failed");
  });

  it("does not run two resume passes at once", async () => {
    const { alerts, sendReportAlert } = setup();
    let finish!: () => void;
    sendReportAlert.mockImplementation(() => new Promise<void>((resolve) => {
      finish = resolve;
    }));
    const first = alerts.resumePending();
    await vi.waitFor(() => expect(sendReportAlert).toHaveBeenCalledOnce());
    await alerts.resumePending();
    finish();
    await first;
    expect(sendReportAlert).toHaveBeenCalledOnce();
  });

  it("does not record a sent alert as failed when saving its delivery fails", async () => {
    const { alerts, memory } = setup();
    memory.storage.updateModerationReportAlertDeliveryStatus = async () => {
      throw new Error("database unavailable");
    };
    expect(await alerts.deliver(REPORT_ID)).toBe("unknown");
  });

  it("lets a moderator retry a failed alert with a fresh set of attempts", async () => {
    const { alerts, memory, sendReportAlert } = setup({ status: "failed", attempts: 3, nextAttemptAt: null });
    expect(await alerts.retryFailed(REPORT_ID)).toBe("delivered");
    expect(sendReportAlert).toHaveBeenCalledOnce();
    expect(memory.get(REPORT_ID)).toEqual({ status: "delivered", attempts: 1, nextAttemptAt: null });

    expect(await alerts.retryFailed(REPORT_ID)).toBe("not_failed");
    expect(await alerts.retryFailed("missing")).toBe("not_found");
    expect(sendReportAlert).toHaveBeenCalledOnce();
  });

  it("looks for due alerts on a timer until stopped, as on shutdown", async () => {
    vi.useFakeTimers();
    try {
      const scans = vi.fn(async () => []);
      const alerts = createModerationAlerts({
        storage: { ...memoryAlertStorage({ now: 0 }).storage, getDueModerationReportAlertDeliveries: scans },
        sender: fakeSender().sender,
      });
      const stop = alerts.startResuming(1_000);
      expect(scans).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(scans).toHaveBeenCalledTimes(4);

      stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(scans).toHaveBeenCalledTimes(4);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("moderation alert retry route", () => {
  let server: Awaited<ReturnType<typeof import("../routes")["registerRoutes"]>>;
  let baseUrl: string;
  let current: ReturnType<typeof setup>;

  beforeAll(async () => {
    const { registerRoutes } = await import("../routes");
    // The route reads `current` at request time, so each test can set its own state.
    const alerts = {
      deliver: (id: string) => current.alerts.deliver(id),
      resumePending: () => current.alerts.resumePending(),
      startResuming: (intervalMs?: number) => current.alerts.startResuming(intervalMs),
      retryFailed: (id: string) => current.alerts.retryFailed(id),
      status: () => current.alerts.status(),
      sendTest: () => current.alerts.sendTest(),
    };
    server = await registerRoutes(express(), { moderationAlerts: alerts });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  beforeEach(() => {
    vi.stubEnv("SESSION_SECRET", ADMIN_TOKEN);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    current = setup({ status: "failed", attempts: 3, nextAttemptAt: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function retryAlert(token?: string, reportId = REPORT_ID): Promise<Response> {
    const headers = token ? { "x-moderation-admin-token": token } : undefined;
    return fetch(`${baseUrl}/api/moderation/reports/${reportId}/notification-retry`, { method: "POST", headers });
  }

  it("rejects requests without a valid moderator token before claiming the retry", async () => {
    for (const token of [undefined, "wrong-token"]) {
      expect((await retryAlert(token)).status).toBe(401);
    }
    vi.stubEnv("SESSION_SECRET", "");
    expect((await retryAlert(ADMIN_TOKEN)).status).toBe(503);
    expect(current.memory.calls.claims).toBe(0);
    expect(current.memory.get(REPORT_ID)?.status).toBe("failed");
  });

  it("reports each delivery outcome", async () => {
    let response = await retryAlert(ADMIN_TOKEN);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: "Report alert delivered." });

    current = setup({ status: "failed", attempts: 3, nextAttemptAt: null });
    current.sendReportAlert.mockRejectedValueOnce(permanent());
    response = await retryAlert(ADMIN_TOKEN);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ message: "Report alert delivery failed. You can try again." });

    current = setup({ status: "failed", attempts: 3, nextAttemptAt: null });
    current.sendReportAlert.mockRejectedValueOnce(transient());
    response = await retryAlert(ADMIN_TOKEN);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ message: "Report alert is queued for another delivery attempt." });
  });

  it.each(["pending", "delivered"])("does not retry an alert already marked %s", async (status) => {
    current = setup({ status, attempts: 1, nextAttemptAt: null });
    const response = await retryAlert(ADMIN_TOKEN);
    expect(response.status).toBe(409);
    expect(current.sendReportAlert).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown report", async () => {
    expect((await retryAlert(ADMIN_TOKEN, "missing")).status).toBe(404);
  });

  it("allows only one delivery for concurrent requests", async () => {
    let beginDelivery!: () => void;
    let finishDelivery!: () => void;
    const deliveryStarted = new Promise<void>((resolve) => {
      beginDelivery = resolve;
    });
    const deliveryGate = new Promise<void>((resolve) => {
      finishDelivery = resolve;
    });
    current.sendReportAlert.mockImplementation(async () => {
      beginDelivery();
      await deliveryGate;
    });

    const firstRequest = retryAlert(ADMIN_TOKEN);
    await deliveryStarted;
    const secondResponse = await retryAlert(ADMIN_TOKEN);
    finishDelivery();
    const firstResponse = await firstRequest;

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(409);
    expect(current.sendReportAlert).toHaveBeenCalledOnce();
  });
});
