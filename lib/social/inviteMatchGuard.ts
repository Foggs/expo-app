import { ROOM_EXPIRED_WAITING_MESSAGE } from "@shared/friendRoom";

/** How long both players get to reach the room an accepted invite reserved. */
export const INVITE_MATCH_TIMEOUT_MS = 20_000;

export const INVITE_MATCH_TIMEOUT_MESSAGE =
  "Your friend didn't join in time. Go back to Friends and send a new invite.";
export const INVITE_MATCH_CONNECTION_MESSAGE =
  "Couldn't connect to start the match. Check your connection and try again.";
export const INVITE_MATCH_GONE_MESSAGE =
  "This match is no longer available. Go back to Friends and send a new invite.";

/** Connection states from which the room join will not complete without the player acting. */
const FAILED_FLOW_STATES = new Set(["error_recoverable", "error_backoff", "error_fatal"]);
/** Connection states reached once the server has paired both players. */
const STARTED_FLOW_STATES = new Set(["matched", "playing"]);
/**
 * Server room errors that mean the reserved room is gone (expired, closed, or
 * its first player left). The player never saw a room code, so say it plainly.
 */
const ROOM_GONE_ERRORS = new Set([
  "Room not found.",
  "Room has expired.",
  "Room expired or was closed by host.",
  "Host is no longer available.",
  ROOM_EXPIRED_WAITING_MESSAGE,
]);

export type InviteMatchProgress =
  | { kind: "waiting" }
  | { kind: "started" }
  | { kind: "failed"; message: string };

/**
 * Where joining an accepted invite's room stands. "Starting match" may only
 * stay up while this is "waiting", and "waiting" never outlasts
 * INVITE_MATCH_TIMEOUT_MS.
 */
export function inviteMatchProgress(input: {
  /** Game connection state (match flow state id). */
  flowState: string;
  /** Friend room status: "idle" | "creating" | "joining" | "waiting_for_friend". */
  roomStatus: string;
  /** Message the game connection reported for the room, if any. */
  roomError: string | null;
  /** Time since this player started joining the room. */
  elapsedMs: number;
}): InviteMatchProgress {
  if (STARTED_FLOW_STATES.has(input.flowState)) return { kind: "started" };
  if (input.roomError) {
    return {
      kind: "failed",
      message: ROOM_GONE_ERRORS.has(input.roomError) ? INVITE_MATCH_GONE_MESSAGE : input.roomError,
    };
  }
  if (FAILED_FLOW_STATES.has(input.flowState)) {
    return { kind: "failed", message: INVITE_MATCH_CONNECTION_MESSAGE };
  }
  if (input.elapsedMs >= INVITE_MATCH_TIMEOUT_MS) {
    // Only a player the server already placed in the room is waiting on the friend;
    // otherwise this player's own join never got an answer.
    return {
      kind: "failed",
      message:
        input.roomStatus === "waiting_for_friend" ? INVITE_MATCH_TIMEOUT_MESSAGE : INVITE_MATCH_CONNECTION_MESSAGE,
    };
  }
  return { kind: "waiting" };
}

/**
 * Whether the results screen, which normally refuses to be popped back into a
 * finished game, should let a navigation action remove it. Replacements are
 * deliberate exits; an accepted invite must reach home to start its match.
 */
export function resultsMayClose(input: { actionType: string; inviteAccepted: boolean }): boolean {
  return input.actionType === "REPLACE" || input.inviteAccepted;
}
