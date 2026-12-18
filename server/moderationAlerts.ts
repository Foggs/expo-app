import { createHmac } from "node:crypto";
import type { IStorage } from "./storage";

/**
 * Moderator alerts for new content reports: claiming a delivery, sending the
 * signed webhook, retrying temporary failures, giving up after the attempt
 * limit, resuming due alerts after a restart, and a moderator's manual retry.
 *
 * Storage, the webhook sender and its configuration are passed in, so the
 * delivery rules can be tested without a database or network.
 */

/** Delivery attempts per alert, counted in storage so the limit survives restarts. */
export const MODERATION_ALERT_MAX_ATTEMPTS = 3;
/** Wait before attempt 2 and attempt 3 after a temporary failure. */
const RETRY_DELAYS_MS = [500, 1_500] as const;
const DELIVERY_TIMEOUT_MS = 5_000;
const SCAN_ERROR_LOG_INTERVAL_MS = 60_000;
/** How often due alerts are looked for while the server runs. */
const RESUME_INTERVAL_MS = 5_000;

// ---------------------------------------------------------------------------
// Signed webhook sender
// ---------------------------------------------------------------------------

export type ModerationWebhookConfig = {
  /** Must be HTTPS without credentials or a fragment. */
  url?: string;
  /** Signs report alerts; test notifications are sent unsigned. */
  signingSecret?: string;
};

export type ModerationNotificationStatus = "configured" | "signing_secret_missing" | "not_configured" | "invalid";
type NotificationFailureKind = "configuration" | "transient" | "permanent";

export class ModerationNotificationError extends Error {
  constructor(
    message: string,
    readonly kind: NotificationFailureKind,
  ) {
    super(message);
    this.name = "ModerationNotificationError";
  }
}

/** The webhook settings from the environment. */
export function readModerationWebhookConfig(env: NodeJS.ProcessEnv = process.env): ModerationWebhookConfig {
  return {
    url: env.MODERATION_NOTIFICATION_WEBHOOK_URL,
    signingSecret: env.MODERATION_NOTIFICATION_WEBHOOK_SECRET,
  };
}

export type ModerationWebhookSender = {
  status(): ModerationNotificationStatus;
  /** Sends a signed "report created" alert keyed by the report ID. */
  sendReportAlert(reportId: string): Promise<void>;
  /** Sends an unsigned test notification. */
  sendTest(): Promise<void>;
};

export function createModerationWebhookSender(config: ModerationWebhookConfig): ModerationWebhookSender {
  const signingSecret = config.signingSecret?.trim() ? config.signingSecret : undefined;

  function destination(): { status: ModerationNotificationStatus; url?: URL } {
    const configuredUrl = config.url?.trim();
    if (!configuredUrl) return { status: "not_configured" };
    try {
      const url = new URL(configuredUrl);
      if (url.protocol !== "https:" || url.username || url.password || url.hash) {
        return { status: "invalid" };
      }
      return { status: signingSecret ? "configured" : "signing_secret_missing", url };
    } catch {
      return { status: "invalid" };
    }
  }

  async function send(isTest: boolean, reportId?: string): Promise<void> {
    const { status, url } = destination();
    if (!url) {
      throw new ModerationNotificationError(
        status === "invalid" ? "Notification webhook URL is invalid" : "Notification webhook is not configured",
        "configuration",
      );
    }
    if (!isTest && !reportId) {
      throw new TypeError("A report ID is required for report notifications");
    }
    if (!isTest && !signingSecret) {
      throw new ModerationNotificationError("Notification webhook signing secret is not configured", "configuration");
    }
    const payload = {
      event: isTest ? "moderation.notification.test" : "moderation.report.created",
      message: isTest
        ? "Test notification from SketchDuel moderation."
        : "A new SketchDuel content report needs review.",
      reviewPath: "/moderation/reports",
      ...(isTest ? {} : { idempotencyKey: reportId }),
    };
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (!isTest) {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const signature = createHmac("sha256", signingSecret!)
        .update(`${timestamp}.${body}`)
        .digest("hex");
      headers["X-SketchDuel-Timestamp"] = timestamp;
      headers["X-SketchDuel-Signature"] = `v1=${signature}`;
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
    } catch {
      throw new ModerationNotificationError("Notification webhook request failed", "transient");
    }

    if (!response.ok) {
      const kind = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500
        ? "transient"
        : "permanent";
      throw new ModerationNotificationError(`Notification webhook returned HTTP ${response.status}`, kind);
    }
  }

  return {
    status: () => destination().status,
    sendReportAlert: (reportId) => send(false, reportId),
    sendTest: () => send(true),
  };
}

// ---------------------------------------------------------------------------
// Delivery, retries and resuming
// ---------------------------------------------------------------------------

export type ModerationAlertStorage = Pick<
  IStorage,
  | "claimPendingModerationReportAlertAttempt"
  | "getDueModerationReportAlertDeliveries"
  | "getModerationReportAlertDeliveryStatus"
  | "claimFailedModerationReportAlertRetry"
  | "updateModerationReportAlertDeliveryStatus"
>;

/**
 * "pending": another attempt is scheduled, or another worker holds the claim.
 * "unknown": sent, but the delivery could not be recorded.
 */
export type AlertDeliveryResult = "delivered" | "failed" | "pending" | "unknown";

export type ModerationAlerts = ReturnType<typeof createModerationAlerts>;

export function createModerationAlerts(deps: {
  storage: ModerationAlertStorage;
  sender: ModerationWebhookSender;
  /** Current time in ms. Defaults to Date.now. */
  now?: () => number;
}) {
  const { storage, sender } = deps;
  const now = deps.now ?? (() => Date.now());
  let isResuming = false;
  let nextScanErrorLogAt = 0;

  /** Claims one attempt for a pending alert, sends it, and records the outcome. */
  async function deliver(reportId: string): Promise<AlertDeliveryResult> {
    let attempt: number | undefined;
    try {
      attempt = await storage.claimPendingModerationReportAlertAttempt(reportId, MODERATION_ALERT_MAX_ATTEMPTS);
    } catch {
      console.error("Could not claim a pending moderation report notification.");
      return "pending";
    }
    if (attempt === undefined) return "pending";

    try {
      await sender.sendReportAlert(reportId);
    } catch (error) {
      const failureKind = error instanceof ModerationNotificationError ? error.kind : "permanent";
      const exhausted = attempt >= MODERATION_ALERT_MAX_ATTEMPTS;
      const shouldRetry = failureKind === "transient" && !exhausted;
      try {
        const nextAttemptAt = shouldRetry ? new Date(now() + RETRY_DELAYS_MS[attempt - 1]) : null;
        await storage.updateModerationReportAlertDeliveryStatus(
          reportId,
          shouldRetry ? "pending" : "failed",
          nextAttemptAt,
        );
      } catch {
        // The claim lease lets the worker recover if this status update fails or the process exits.
        console.error("Could not record moderation report notification delivery failure.");
      }
      console.warn(`Moderation report notification delivery failed (${failureKind}; attempt ${attempt}).`);
      return shouldRetry ? "pending" : "failed";
    }
    try {
      await storage.updateModerationReportAlertDeliveryStatus(reportId, "delivered", null);
      return "delivered";
    } catch {
      // Do not mark a successfully sent alert as failed; that could invite a duplicate retry.
      console.error("Could not record successful moderation report notification delivery.");
      return "unknown";
    }
  }

  /** Sends every alert that is due, and fails those that used up their attempts. */
  async function resumePending(): Promise<void> {
    if (isResuming) return;
    isResuming = true;
    try {
      const deliveries = await storage.getDueModerationReportAlertDeliveries();
      for (const delivery of deliveries) {
        if (delivery.alertDeliveryAttempts >= MODERATION_ALERT_MAX_ATTEMPTS) {
          try {
            await storage.updateModerationReportAlertDeliveryStatus(delivery.id, "failed", null);
          } catch {
            console.error("Could not mark an exhausted moderation report notification as failed.");
          }
          continue;
        }
        await deliver(delivery.id);
      }
    } catch {
      if (now() >= nextScanErrorLogAt) {
        console.error("Could not load pending moderation report notifications.");
        nextScanErrorLogAt = now() + SCAN_ERROR_LOG_INTERVAL_MS;
      }
    } finally {
      isResuming = false;
    }
  }

  /**
   * A moderator asks to send a failed alert again, with a fresh set of
   * attempts. Only one of several simultaneous requests gets the claim.
   */
  async function retryFailed(reportId: string): Promise<AlertDeliveryResult | "not_found" | "not_failed"> {
    const claimed = await storage.claimFailedModerationReportAlertRetry(reportId);
    if (!claimed) {
      const currentStatus = await storage.getModerationReportAlertDeliveryStatus(reportId);
      return currentStatus === undefined ? "not_found" : "not_failed";
    }
    return deliver(reportId);
  }

  /**
   * Sends due alerts now and then every few seconds, until the returned
   * function is called (on shutdown, before the database pool closes).
   */
  function startResuming(intervalMs: number = RESUME_INTERVAL_MS): () => void {
    void resumePending();
    const timer = setInterval(() => {
      void resumePending();
    }, intervalMs);
    return () => clearInterval(timer);
  }

  return {
    /** Sends a new report's alert; call without waiting. */
    deliver,
    resumePending,
    startResuming,
    retryFailed,
    status: () => sender.status(),
    sendTest: () => sender.sendTest(),
  };
}
