import { describe, expect, it } from "vitest";
import { ROOM_EXPIRED_WAITING_MESSAGE } from "@shared/friendRoom";
import {
  INVITE_MATCH_CONNECTION_MESSAGE,
  INVITE_MATCH_GONE_MESSAGE,
  INVITE_MATCH_TIMEOUT_MESSAGE,
  INVITE_MATCH_TIMEOUT_MS,
  inviteMatchProgress,
  resultsMayClose,
} from "@/lib/social/inviteMatchGuard";

const joining = { flowState: "idle", roomStatus: "joining", roomError: null, elapsedMs: 1_000 };
const waiting = { ...joining, roomStatus: "waiting_for_friend" };

describe("joining the room an accepted invite reserved", () => {
  it("keeps waiting while the join is progressing", () => {
    expect(inviteMatchProgress(joining)).toEqual({ kind: "waiting" });
    expect(inviteMatchProgress(waiting)).toEqual({ kind: "waiting" });
  });

  it("reports a started match once the server pairs both players", () => {
    for (const flowState of ["matched", "playing"]) {
      expect(inviteMatchProgress({ ...waiting, flowState, roomStatus: "idle" })).toEqual({ kind: "started" });
      // A started match is never cancelled by the timeout.
      expect(inviteMatchProgress({ ...waiting, flowState, elapsedMs: INVITE_MATCH_TIMEOUT_MS * 3 }))
        .toEqual({ kind: "started" });
    }
  });

  it("stops when the friend never arrives", () => {
    expect(inviteMatchProgress({ ...waiting, elapsedMs: INVITE_MATCH_TIMEOUT_MS - 1 })).toEqual({ kind: "waiting" });
    expect(inviteMatchProgress({ ...waiting, elapsedMs: INVITE_MATCH_TIMEOUT_MS }))
      .toEqual({ kind: "failed", message: INVITE_MATCH_TIMEOUT_MESSAGE });
  });

  it("blames the connection when this player's own join never got an answer", () => {
    for (const roomStatus of ["joining", "idle"]) {
      expect(inviteMatchProgress({ ...joining, roomStatus, elapsedMs: INVITE_MATCH_TIMEOUT_MS }))
        .toEqual({ kind: "failed", message: INVITE_MATCH_CONNECTION_MESSAGE });
    }
  });

  it("stops at once when the game connection fails", () => {
    for (const flowState of ["error_recoverable", "error_backoff", "error_fatal"]) {
      expect(inviteMatchProgress({ ...joining, flowState, elapsedMs: 0 }))
        .toEqual({ kind: "failed", message: INVITE_MATCH_CONNECTION_MESSAGE });
    }
  });

  it("stops at once when the connection drops mid-join, whatever the room status", () => {
    for (const roomStatus of ["idle", "joining", "waiting_for_friend"]) {
      expect(inviteMatchProgress({ ...joining, roomStatus, roomError: "Connection lost while in friend room.", elapsedMs: 0 }))
        .toEqual({ kind: "failed", message: "Connection lost while in friend room." });
    }
  });

  it("explains an expired or closed reserved room in plain words", () => {
    for (const roomError of [
      "Room not found.",
      "Room has expired.",
      "Room expired or was closed by host.",
      "Host is no longer available.",
      ROOM_EXPIRED_WAITING_MESSAGE,
    ]) {
      expect(inviteMatchProgress({ ...waiting, roomError, elapsedMs: 0 }))
        .toEqual({ kind: "failed", message: INVITE_MATCH_GONE_MESSAGE });
    }
  });

  it("passes other server reasons through", () => {
    const roomError = "Finish the current game before starting a new one.";
    expect(inviteMatchProgress({ ...joining, roomStatus: "idle", roomError, elapsedMs: 0 }))
      .toEqual({ kind: "failed", message: roomError });
  });

  it("never waits past the timeout in any non-started state", () => {
    const flowStates = ["idle", "connecting", "queueing", "completed", "opponent_disconnected", "error_backoff"];
    const roomStatuses = ["idle", "creating", "joining", "waiting_for_friend"];
    for (const flowState of flowStates) {
      for (const roomStatus of roomStatuses) {
        for (const roomError of [null, "Room is full."]) {
          const progress = inviteMatchProgress({ flowState, roomStatus, roomError, elapsedMs: INVITE_MATCH_TIMEOUT_MS });
          expect(progress.kind).toBe("failed");
        }
      }
    }
  });
});

describe("leaving the results screen", () => {
  it("lets an accepted invite take the player home", () => {
    expect(resultsMayClose({ actionType: "POP_TO_TOP", inviteAccepted: true })).toBe(true);
  });

  it("still refuses to pop back into a finished game otherwise", () => {
    for (const actionType of ["POP_TO_TOP", "GO_BACK", "POP"]) {
      expect(resultsMayClose({ actionType, inviteAccepted: false })).toBe(false);
    }
    expect(resultsMayClose({ actionType: "REPLACE", inviteAccepted: false })).toBe(true);
  });
});
