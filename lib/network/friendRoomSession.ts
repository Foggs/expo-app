import {
  HOST_RECONNECT_GRACE_MS,
  ROOM_CODE_LENGTH,
  ROOM_LOST_ON_DISCONNECT_MESSAGE,
  isValidRoomCode,
  normalizeRoomCode,
} from "@shared/friendRoom";
import type { GameServerMessage, RoomErrorCode, WsClientMessageInput } from "@shared/protocol";

/**
 * The app side of a friend room, from creating or joining a code to the match
 * starting: hosting, getting a hosted code back after the connection drops,
 * letting a held code go when the host leaves, and joining the room an
 * accepted invite reserved (with its "Starting match" timeout).
 *
 * It has no React in it. The game connection, the match flow and the clock
 * come in through adapters, and every change is reported through `onChange`,
 * so the whole lifecycle can be tested with fakes.
 */

/**
 * "reconnecting": this player created the code, their connection dropped, and
 * they are getting the same code back (the server holds it for a short while).
 */
export type FriendRoomStatus = "idle" | "creating" | "joining" | "waiting_for_friend" | "reconnecting";

export interface FriendRoomError {
  /** Shown to the player as is. */
  message: string;
  /** The server's reason; null for problems found in the app (lost connection, bad input). */
  code: RoomErrorCode | null;
  /** The code this player was sharing stopped working, so a fresh one should be offered. */
  codeExpired: boolean;
}

/** Joining the room an accepted friend invite reserved. */
export interface InviteJoin {
  roomCode: string;
  friendName: string;
  startedAt: number;
  /** The server paired both players. */
  started: boolean;
  /** Why joining stopped; null while it is still going. */
  failureMessage: string | null;
}

export interface FriendRoomState {
  status: FriendRoomStatus;
  roomCode: string | null;
  error: FriendRoomError | null;
  /** Local time (ms) when the code this player is sharing stops working; null when unknown. */
  expiresAt: number | null;
  invite: InviteJoin | null;
}

export const INITIAL_FRIEND_ROOM_STATE: FriendRoomState = {
  status: "idle",
  roomCode: null,
  error: null,
  expiresAt: null,
  invite: null,
};

export interface FriendRoomSocket {
  isOpen(): boolean;
  /** Open, or opening: a new connection is not needed. */
  isActive(): boolean;
  /** Sends on the open connection; false when it could not be sent. */
  send(message: WsClientMessageInput): boolean;
  open(): void;
  close(): void;
}

export interface FriendRoomClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface FriendRoomSessionDeps {
  socket: FriendRoomSocket;
  clock: FriendRoomClock;
  /**
   * Asks the server, on a separate short-lived connection, to let a held code
   * go; retries until `giveUpAt`. Returns a function that stops trying, or
   * null when no connection can be made.
   */
  releaseHeldRoom(options: { roomCode: string; giveUpAt: number; onFinished: () => void }): (() => void) | null;
  /** Leaves the queue if searching, stops the match flow, closes the connection and forgets the match. */
  endMatchFlow(): void;
  onChange(state: FriendRoomState): void;
}

/** How long both players get to reach the room an accepted invite reserved. */
export const INVITE_MATCH_TIMEOUT_MS = 20_000;
export const INVITE_MATCH_TIMEOUT_MESSAGE =
  "Your friend didn't join in time. Go back to Friends and send a new invite.";
export const INVITE_MATCH_CONNECTION_MESSAGE =
  "Couldn't connect to start the match. Check your connection and try again.";
export const INVITE_MATCH_GONE_MESSAGE =
  "This match is no longer available. Go back to Friends and send a new invite.";

export const FINISH_GAME_FIRST_MESSAGE = "Finish the current game before starting a new one.";
export const SEND_FAILED_MESSAGE = "Unable to send friend room request.";
export const OPEN_SEND_FAILED_MESSAGE = "Failed to send friend room request.";
export const CONNECTION_LOST_MESSAGE = "Connection lost while in friend room.";
export const CONNECTION_FAILED_MESSAGE = "Friend room connection failed.";
export const INVALID_CODE_MESSAGE = `Enter a valid ${ROOM_CODE_LENGTH}-character room code.`;

/** First retry delay while a host gets their room code back; doubles up to the max. */
const HOST_RESUME_FIRST_DELAY_MS = 500;
const HOST_RESUME_MAX_DELAY_MS = 5_000;
/** Time after the server's hold ends to wait for an answer already on its way. */
const HOST_RESUME_ANSWER_MARGIN_MS = 5_000;

/** Match flow states from which the room join will not complete without the player acting. */
const FAILED_FLOW_STATES = new Set(["error_recoverable", "error_backoff", "error_fatal"]);
/** Match flow states reached once the server has paired both players. */
const STARTED_FLOW_STATES = new Set(["matched", "playing"]);
/**
 * Server reasons meaning a reserved room is gone (expired, closed, or its
 * first player left). The invited player never saw a code, so say it plainly.
 */
const ROOM_GONE_CODES = new Set<RoomErrorCode>(["ROOM_NOT_FOUND", "ROOM_EXPIRED"]);

type RoomMessage = Extract<
  GameServerMessage,
  { type: "match_found" | "room_created" | "room_joined" | "room_reopened" | "room_resumed" | "room_error" }
>;

export type FriendRoomSession = ReturnType<typeof createFriendRoomSession>;

export function createFriendRoomSession(deps: FriendRoomSessionDeps) {
  const { socket, clock } = deps;

  let status: FriendRoomStatus = "idle";
  let roomCode: string | null = null;
  let error: FriendRoomError | null = null;
  /** Tied to the code it was reported for, so it never outlives that room. */
  let expiry: { roomCode: string; expiresAt: number } | null = null;
  let invite: InviteJoin | null = null;
  let flowState = "idle";

  /** Sent once the connection opens. */
  let pendingAction: WsClientMessageInput | null = null;
  /** The code this player created and is waiting in, so a dropped connection can resume it. */
  let hostedRoomCode: string | null = null;
  /** Set once a friend match starts, so leaving it tells the server. */
  let inFriendMatch = false;
  /** Set while getting a hosted room code back after the connection dropped. */
  let resume: { roomCode: string; deadline: number; attempts: number } | null = null;
  let resumeTimer: unknown = null;
  let resumeGiveUpTimer: unknown = null;
  let inviteTimer: unknown = null;
  /** Stops for connections releasing codes the host left while reconnecting. */
  const releases = new Set<() => void>();

  let depth = 0;
  let lastState: FriendRoomState | null = null;

  function getState(): FriendRoomState {
    const showsExpiry =
      (status === "waiting_for_friend" || status === "reconnecting") &&
      roomCode !== null &&
      expiry?.roomCode === roomCode;
    return { status, roomCode, error, expiresAt: showsExpiry ? expiry!.expiresAt : null, invite };
  }

  function sameState(a: FriendRoomState, b: FriendRoomState): boolean {
    return (
      a.status === b.status &&
      a.roomCode === b.roomCode &&
      a.error === b.error &&
      a.expiresAt === b.expiresAt &&
      a.invite === b.invite
    );
  }

  /**
   * Runs a change, then (once the outermost change is done) checks the invite
   * join and reports the new state. Changes nest: leaving a room stops the
   * match flow, which reports its new state back here.
   */
  function batch<T>(fn: () => T): T {
    depth += 1;
    try {
      return fn();
    } finally {
      depth -= 1;
      if (depth === 0) {
        checkInviteJoin();
        const next = getState();
        if (!lastState || !sameState(lastState, next)) {
          lastState = next;
          deps.onChange(next);
        }
      }
    }
  }

  function clearTimer(handle: unknown): null {
    if (handle !== null) clock.clearTimeout(handle);
    return null;
  }

  function setError(message: string, code: RoomErrorCode | null = null, codeExpired = false): void {
    error = { message, code, codeExpired };
  }

  function backToIdle(): void {
    status = "idle";
    roomCode = null;
  }

  // ---------------------------------------------------------------------------
  // Getting a hosted code back after the connection dropped
  // ---------------------------------------------------------------------------

  function clearResume(): void {
    resume = null;
    resumeTimer = clearTimer(resumeTimer);
    resumeGiveUpTimer = clearTimer(resumeGiveUpTimer);
  }

  /** The hosted code could not be recovered in time: back to the start, saying why. */
  function giveUpResume(): void {
    clearResume();
    hostedRoomCode = null;
    pendingAction = null;
    backToIdle();
    setError(ROOM_LOST_ON_DISCONNECT_MESSAGE);
  }

  /** Opens a new connection that asks for the hosted room code back. */
  function attemptResume(): void {
    if (!resume) return;
    resumeTimer = clearTimer(resumeTimer);
    pendingAction = { type: "resume_room", roomCode: resume.roomCode };
    socket.open();
  }

  /** Retries with growing delays until the server's hold on the code runs out. */
  function scheduleResume(): void {
    const current = resume;
    if (!current) return;
    const msLeft = current.deadline - clock.now();
    if (msLeft <= 0) {
      giveUpResume();
      return;
    }
    const delay = Math.min(HOST_RESUME_FIRST_DELAY_MS * 2 ** current.attempts, HOST_RESUME_MAX_DELAY_MS, msLeft);
    current.attempts += 1;
    resumeTimer = clearTimer(resumeTimer);
    resumeTimer = clock.setTimeout(() => {
      resumeTimer = null;
      if (resume === current) batch(attemptResume);
    }, delay);
  }

  function startResume(code: string): void {
    const current = { roomCode: code, deadline: clock.now() + HOST_RECONNECT_GRACE_MS, attempts: 0 };
    resume = current;
    pendingAction = null;
    status = "reconnecting";
    error = null;
    resumeGiveUpTimer = clock.setTimeout(() => {
      resumeGiveUpTimer = null;
      if (resume !== current) return;
      batch(() => {
        socket.close();
        giveUpResume();
      });
    }, HOST_RECONNECT_GRACE_MS + HOST_RESUME_ANSWER_MARGIN_MS);
    scheduleResume();
  }

  // ---------------------------------------------------------------------------
  // Leaving, and starting a room
  // ---------------------------------------------------------------------------

  /**
   * The host left a code they created. leave_room may never arrive (the app is
   * reconnecting, or its connection died without the app noticing yet), so
   * also ask the server to drop the code on a separate connection.
   */
  function releaseHeldCode(code: string): void {
    let stop: (() => void) | null = null;
    stop = deps.releaseHeldRoom({
      roomCode: code,
      giveUpAt: clock.now() + HOST_RECONNECT_GRACE_MS + HOST_RESUME_ANSWER_MARGIN_MS,
      onFinished: () => {
        if (stop) releases.delete(stop);
      },
    });
    if (stop) releases.add(stop);
  }

  function leaveNow(clearError: boolean): void {
    pendingAction = null;
    // The code being taken back after a dropped connection, otherwise the code
    // this player created and is waiting in.
    const heldCode = resume?.roomCode ?? hostedRoomCode;
    hostedRoomCode = null;
    clearResume();
    if (heldCode) releaseHeldCode(heldCode);
    if (inFriendMatch || roomCode !== null || status !== "idle") {
      socket.send({ type: "leave_room" });
    }
    inFriendMatch = false;
    deps.endMatchFlow();
    backToIdle();
    if (clearError) error = null;
  }

  /** A new match cannot start mid-game; says so and returns true. */
  function refuseWhilePlaying(): boolean {
    if (flowState !== "playing") return false;
    batch(() => setError(FINISH_GAME_FIRST_MESSAGE));
    return true;
  }

  /** Stops an invite join's "Starting match" without leaving any room. */
  function dropInvite(): void {
    inviteTimer = clearTimer(inviteTimer);
    invite = null;
  }

  function startRoomAction(
    action: WsClientMessageInput,
    nextStatus: FriendRoomStatus,
    code: string | null,
    keepInvite = false,
  ): boolean {
    // Starting any other room ends an invite join, so "Starting match" never
    // waits on a room this player has moved away from.
    if (!keepInvite) dropInvite();
    leaveNow(false);
    status = nextStatus;
    roomCode = code;
    error = null;
    pendingAction = action;
    if (socket.isOpen()) {
      pendingAction = null;
      if (socket.send(action)) return true;
      backToIdle();
      setError(SEND_FAILED_MESSAGE);
      return false;
    }
    socket.open();
    return true;
  }

  function join(input: string, keepInvite = false): boolean {
    const code = normalizeRoomCode(input);
    if (!isValidRoomCode(code)) {
      setError(INVALID_CODE_MESSAGE);
      return false;
    }
    if (flowState === "playing") {
      setError(FINISH_GAME_FIRST_MESSAGE);
      return false;
    }
    return startRoomAction({ type: "join_room", roomCode: code }, "joining", code, keepInvite);
  }

  // ---------------------------------------------------------------------------
  // Joining the room an accepted invite reserved
  // ---------------------------------------------------------------------------

  function inviteProgress(
    current: InviteJoin,
  ): { kind: "waiting" } | { kind: "started" } | { kind: "failed"; message: string } {
    if (STARTED_FLOW_STATES.has(flowState)) return { kind: "started" };
    if (error) {
      const gone = error.code !== null && ROOM_GONE_CODES.has(error.code);
      return { kind: "failed", message: gone ? INVITE_MATCH_GONE_MESSAGE : error.message };
    }
    if (FAILED_FLOW_STATES.has(flowState)) return { kind: "failed", message: INVITE_MATCH_CONNECTION_MESSAGE };
    if (clock.now() - current.startedAt >= INVITE_MATCH_TIMEOUT_MS) {
      // Only a player the server already placed in the room is waiting on the
      // friend; otherwise this player's own join never got an answer.
      return {
        kind: "failed",
        message: status === "waiting_for_friend" ? INVITE_MATCH_TIMEOUT_MESSAGE : INVITE_MATCH_CONNECTION_MESSAGE,
      };
    }
    return { kind: "waiting" };
  }

  /** "Starting match" never stays up past a room error, a failed connection or the timeout. */
  function checkInviteJoin(): void {
    const current = invite;
    if (!current || current.started || current.failureMessage !== null) return;
    const progress = inviteProgress(current);
    if (progress.kind === "waiting") return;
    inviteTimer = clearTimer(inviteTimer);
    if (progress.kind === "started") {
      invite = { ...current, started: true };
      return;
    }
    // Mark it failed first, so the nested change below does not check it again.
    invite = { ...current, failureMessage: progress.message };
    batch(() => leaveNow(true));
  }

  // ---------------------------------------------------------------------------
  // Messages and connection events
  // ---------------------------------------------------------------------------

  function handleMessage(msg: RoomMessage): void {
    batch(() => {
      switch (msg.type) {
        case "match_found":
          inFriendMatch = msg.matchType === "friend";
          pendingAction = null;
          hostedRoomCode = null;
          clearResume();
          backToIdle();
          error = null;
          break;
        case "room_created":
          pendingAction = null;
          hostedRoomCode = msg.roomCode;
          status = "waiting_for_friend";
          roomCode = msg.roomCode;
          expiry = { roomCode: msg.roomCode, expiresAt: clock.now() + msg.expiresInMs };
          error = null;
          break;
        case "room_joined":
          pendingAction = null;
          hostedRoomCode = null;
          status = "waiting_for_friend";
          roomCode = msg.roomCode;
          expiry = null;
          error = null;
          break;
        case "room_reopened":
          // The friend who joined is gone; keep waiting with the same code,
          // whose time the server just reset.
          pendingAction = null;
          hostedRoomCode = msg.roomCode;
          status = "waiting_for_friend";
          roomCode = msg.roomCode;
          expiry = { roomCode: msg.roomCode, expiresAt: clock.now() + msg.expiresInMs };
          setError(msg.message);
          break;
        case "room_resumed":
          // Reconnected in time: the code already shared keeps working.
          pendingAction = null;
          clearResume();
          hostedRoomCode = msg.roomCode;
          status = "waiting_for_friend";
          roomCode = msg.roomCode;
          expiry = { roomCode: msg.roomCode, expiresAt: clock.now() + msg.expiresInMs };
          error = null;
          break;
        case "room_error": {
          // Only the player who created the code is sharing it; a friend
          // waiting in someone else's room has no code of their own to renew.
          const wasSharing =
            (status === "waiting_for_friend" || status === "reconnecting") &&
            (hostedRoomCode !== null || resume !== null);
          pendingAction = null;
          hostedRoomCode = null;
          clearResume();
          backToIdle();
          const code = msg.code ?? null;
          setError(msg.message, code, code === "ROOM_EXPIRED" && wasSharing);
          break;
        }
      }
    });
  }

  lastState = getState();

  return {
    getState,

    /** Creates a code to share. False when it could not be asked for. */
    create(): boolean {
      if (refuseWhilePlaying()) return false;
      return batch(() => startRoomAction({ type: "create_room" }, "creating", null));
    },

    /** Joins a friend's code as typed. False when it is invalid or could not be sent. */
    join(input: string): boolean {
      return batch(() => join(input));
    },

    /** Joins the room an accepted invite reserved, giving up after INVITE_MATCH_TIMEOUT_MS. */
    joinInvite(code: string, friendName: string): void {
      batch(() => {
        inviteTimer = clearTimer(inviteTimer);
        invite = { roomCode: code, friendName, startedAt: clock.now(), started: false, failureMessage: null };
        error = null;
        inviteTimer = clock.setTimeout(() => {
          inviteTimer = null;
          batch(() => {});
        }, INVITE_MATCH_TIMEOUT_MS);
        join(code, true);
      });
    },

    /** The player closed "Starting match", whether it was still going or had failed. */
    cancelInviteJoin(): void {
      batch(() => {
        dropInvite();
        leaveNow(true);
      });
    },

    /** The invited match opened. */
    finishInviteJoin(): void {
      batch(dropInvite);
    },

    /**
     * Leaves any room or match, letting go of a code this player was holding.
     * Also ends an invite join, so "Starting match" does not wait on a room
     * this player already left.
     */
    leave(options: { clearError?: boolean } = {}): void {
      batch(() => {
        dropInvite();
        leaveNow(options.clearError ?? true);
      });
    },

    refuseWhilePlaying,

    clearError(): void {
      batch(() => {
        error = null;
      });
    },

    handleMessage,

    setFlowState(stateId: string): void {
      batch(() => {
        flowState = stateId;
      });
    },

    /** Sends the room request that was waiting for the connection. */
    socketOpened(): void {
      batch(() => {
        const action = pendingAction;
        if (!action) return;
        pendingAction = null;
        if (socket.send(action)) return;
        backToIdle();
        setError(OPEN_SEND_FAILED_MESSAGE);
      });
    },

    /** The connection closed. Call before the match flow hears about it. */
    socketClosed(): void {
      batch(() => {
        const inRoom = roomCode !== null && flowState === "idle";
        if (resume) {
          // A reconnect attempt failed; try again while the code is held.
          scheduleResume();
        } else if (inRoom && hostedRoomCode !== null && hostedRoomCode === roomCode) {
          // This player's code is already shared: the server holds it for a
          // short while, so reconnect and take it back.
          startResume(hostedRoomCode);
        } else if (inRoom) {
          pendingAction = null;
          backToIdle();
          setError(CONNECTION_LOST_MESSAGE);
        }
      });
    },

    /** The connection reported an error (it also closes). */
    socketErrored(): void {
      batch(() => {
        if (!resume && roomCode !== null && flowState === "idle") setError(CONNECTION_FAILED_MESSAGE);
      });
    },

    /** A connection could not even be started. */
    socketOpenFailed(): void {
      batch(() => {
        if (resume) scheduleResume();
      });
    },

    /** Back in the app while getting a hosted code back: retry now rather than after the remaining delay. */
    appForegrounded(): void {
      batch(() => {
        if (resume && !socket.isActive()) attemptResume();
      });
    },

    /** Stops all timers and releases; the session stays usable. */
    dispose(): void {
      clearResume();
      inviteTimer = clearTimer(inviteTimer);
      pendingAction = null;
      inFriendMatch = false;
      for (const stop of [...releases]) stop();
      releases.clear();
    },
  };
}
