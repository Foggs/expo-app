import { describe, expect, it } from "vitest";
import {
  HOST_RECONNECT_GRACE_MS,
  HOST_RECONNECTING_MESSAGE,
  ROOM_EXPIRED_WAITING_MESSAGE,
  ROOM_LOST_ON_DISCONNECT_MESSAGE,
} from "@shared/friendRoom";
import type { WsClientMessageInput } from "@shared/protocol";
import {
  CONNECTION_LOST_MESSAGE,
  FINISH_GAME_FIRST_MESSAGE,
  INVALID_CODE_MESSAGE,
  INVITE_MATCH_CONNECTION_MESSAGE,
  INVITE_MATCH_GONE_MESSAGE,
  INVITE_MATCH_TIMEOUT_MESSAGE,
  INVITE_MATCH_TIMEOUT_MS,
  createFriendRoomSession,
  type FriendRoomState,
} from "../friendRoomSession";

// The friend-room lifecycle with a fake connection, match flow and clock.

const TEN_MINUTES = 10 * 60_000;

function setup() {
  let time = 1_000_000;
  let nextTimer = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  const socket = {
    open: false,
    opening: false,
    opens: 0,
    closes: 0,
    sent: [] as WsClientMessageInput[],
  };
  const releases: { roomCode: string; giveUpAt: number; stopped: boolean; finish: () => void }[] = [];
  const events: string[] = [];
  const states: FriendRoomState[] = [];

  const session = createFriendRoomSession({
    socket: {
      isOpen: () => socket.open,
      isActive: () => socket.open || socket.opening,
      send: (message) => {
        if (!socket.open) return false;
        socket.sent.push(message);
        return true;
      },
      open: () => {
        socket.opens += 1;
        socket.opening = true;
      },
      close: () => {
        socket.closes += 1;
        socket.open = false;
        socket.opening = false;
      },
    },
    clock: {
      now: () => time,
      setTimeout: (fn, ms) => {
        const id = nextTimer++;
        timers.set(id, { at: time + ms, fn });
        return id;
      },
      clearTimeout: (handle) => {
        timers.delete(handle as number);
      },
    },
    releaseHeldRoom: ({ roomCode, giveUpAt, onFinished }) => {
      const release = { roomCode, giveUpAt, stopped: false, finish: onFinished };
      releases.push(release);
      return () => {
        release.stopped = true;
        onFinished();
      };
    },
    endMatchFlow: () => {
      // Like the app: leaving stops the match flow and closes the connection,
      // without a close event.
      events.push("endMatchFlow");
      socket.open = false;
      socket.opening = false;
      session.setFlowState("idle");
    },
    onChange: (state) => states.push(state),
  });

  return {
    session,
    socket,
    releases,
    events,
    states,
    state: () => session.getState(),
    /** The connection finished opening. */
    connected() {
      socket.open = true;
      socket.opening = false;
      session.socketOpened();
    },
    /** The connection dropped without the app closing it. */
    dropped() {
      socket.open = false;
      socket.opening = false;
      session.socketClosed();
    },
    advance(ms: number) {
      const until = time + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = Math.max(time, due[1].at);
        due[1].fn();
      }
      time = until;
    },
    pendingTimers: () => timers.size,
  };
}

/** A host waiting with a shared code. */
function hosting() {
  const context = setup();
  context.session.create();
  context.connected();
  context.session.handleMessage({ type: "room_created", roomCode: "DUEL42", expiresInMs: TEN_MINUTES });
  context.socket.sent.length = 0;
  return context;
}

describe("hosting a code", () => {
  it("asks for a code once connected and shows its time left", () => {
    const { session, socket, connected, state, advance } = setup();
    expect(session.create()).toBe(true);
    expect(state().status).toBe("creating");
    expect(socket.opens).toBe(1);

    connected();
    expect(socket.sent).toEqual([{ type: "create_room" }]);

    session.handleMessage({ type: "room_created", roomCode: "DUEL42", expiresInMs: TEN_MINUTES });
    const created = state();
    expect(created).toMatchObject({ status: "waiting_for_friend", roomCode: "DUEL42", error: null });
    advance(1_000);
    expect(state().expiresAt).toBe(created.expiresAt);
    expect(created.expiresAt).not.toBeNull();
  });

  it("refuses a new room during a game", () => {
    const { session, state, socket } = setup();
    session.setFlowState("playing");
    expect(session.create()).toBe(false);
    expect(session.join("DUEL42")).toBe(false);
    expect(state().error?.message).toBe(FINISH_GAME_FIRST_MESSAGE);
    expect(socket.opens).toBe(0);
  });

  it("checks a typed code before sending it", () => {
    const { session, state, socket } = setup();
    expect(session.join("abc")).toBe(false);
    expect(state().error?.message).toBe(INVALID_CODE_MESSAGE);
    expect(socket.opens).toBe(0);

    expect(session.join("duel-42")).toBe(true);
    expect(state()).toMatchObject({ status: "joining", roomCode: "DUEL42", error: null });
  });

  it("offers a fresh code only when the code being shared expired", () => {
    const { session, state } = hosting();
    session.handleMessage({ type: "room_error", code: "ROOM_EXPIRED", message: ROOM_EXPIRED_WAITING_MESSAGE });
    expect(state()).toMatchObject({ status: "idle", roomCode: null, expiresAt: null });
    expect(state().error).toEqual({ message: ROOM_EXPIRED_WAITING_MESSAGE, code: "ROOM_EXPIRED", codeExpired: true });

    // A friend's code that expired is not this player's code.
    const joiner = setup();
    joiner.session.join("DUEL42");
    joiner.connected();
    joiner.session.handleMessage({ type: "room_error", code: "ROOM_EXPIRED", message: "Room has expired." });
    expect(joiner.state().error?.codeExpired).toBe(false);

    // Nor is it once the friend is in the room waiting for the host.
    const waitingGuest = setup();
    waitingGuest.session.join("DUEL42");
    waitingGuest.connected();
    waitingGuest.session.handleMessage({ type: "room_joined", roomCode: "DUEL42" });
    expect(waitingGuest.state().status).toBe("waiting_for_friend");
    waitingGuest.session.handleMessage({ type: "room_error", code: "ROOM_EXPIRED", message: "Room has expired." });
    expect(waitingGuest.state().error).toEqual({ message: "Room has expired.", code: "ROOM_EXPIRED", codeExpired: false });
  });

  it("still offers a fresh code when the host's code expires while reconnecting", () => {
    const { session, dropped, advance, connected, state } = hosting();
    dropped();
    advance(500);
    connected();
    session.handleMessage({ type: "room_error", code: "ROOM_EXPIRED", message: ROOM_EXPIRED_WAITING_MESSAGE });
    expect(state().error?.codeExpired).toBe(true);
  });

  it("keeps waiting with the same code when the friend leaves", () => {
    const { session, state } = hosting();
    session.handleMessage({ type: "room_reopened", roomCode: "DUEL42", expiresInMs: TEN_MINUTES, message: "Friend left the room." });
    expect(state()).toMatchObject({ status: "waiting_for_friend", roomCode: "DUEL42" });
    expect(state().error?.message).toBe("Friend left the room.");
  });

  it("forgets the room once the match starts, and tells the server when leaving it", () => {
    const { session, state, socket, connected, releases } = hosting();
    session.handleMessage({
      type: "match_found",
      gameId: "g1",
      playerRole: "player1",
      opponentName: "Friend",
      opponentPlayerId: "friend",
      matchType: "friend",
    });
    expect(state()).toMatchObject({ status: "idle", roomCode: null, error: null });

    connected();
    session.leave();
    expect(socket.sent).toContainEqual({ type: "leave_room" });
    // The code is used up: nothing to release.
    expect(releases).toEqual([]);
  });
});

describe("leaving a hosted code", () => {
  it("tells the server and also releases the code on a separate connection", () => {
    const { session, socket, releases, events, state } = hosting();
    session.leave();
    expect(socket.sent).toEqual([{ type: "leave_room" }]);
    expect(releases.map((release) => release.roomCode)).toEqual(["DUEL42"]);
    expect(events).toContain("endMatchFlow");
    expect(state()).toMatchObject({ status: "idle", roomCode: null, error: null });
  });

  it("releases nothing for a player who did not create the room", () => {
    const { session, connected, releases } = setup();
    session.join("DUEL42");
    connected();
    session.handleMessage({ type: "room_joined", roomCode: "DUEL42" });
    session.leave();
    expect(releases).toEqual([]);
  });

  it("stops releasing when the app goes away", () => {
    const { session, releases } = hosting();
    session.leave();
    session.dispose();
    expect(releases[0].stopped).toBe(true);
  });
});

describe("getting a hosted code back after the connection drops", () => {
  it("reconnects and resumes the same code", () => {
    const { session, socket, dropped, connected, advance, state } = hosting();
    dropped();
    expect(state()).toMatchObject({ status: "reconnecting", roomCode: "DUEL42", error: null });
    // The code keeps its countdown while reconnecting.
    expect(state().expiresAt).not.toBeNull();

    advance(500);
    expect(socket.opens).toBe(2);
    connected();
    expect(socket.sent).toEqual([{ type: "resume_room", roomCode: "DUEL42" }]);

    session.handleMessage({ type: "room_resumed", roomCode: "DUEL42", expiresInMs: TEN_MINUTES - 5_000 });
    expect(state()).toMatchObject({ status: "waiting_for_friend", roomCode: "DUEL42", error: null });
  });

  it("retries with growing delays, then gives up when the server's hold ends", () => {
    const { socket, dropped, advance, state, session } = hosting();
    dropped();
    const opensAt: number[] = [];
    let previous = socket.opens;
    for (let elapsed = 0; elapsed < HOST_RECONNECT_GRACE_MS + 10_000; elapsed += 100) {
      advance(100);
      if (socket.opens > previous) {
        opensAt.push(elapsed + 100);
        previous = socket.opens;
        // This attempt fails too.
        socket.opening = false;
        session.socketClosed();
      }
    }
    expect(opensAt.slice(0, 4)).toEqual([500, 1_500, 3_500, 7_500]);
    expect(state()).toMatchObject({ status: "idle", roomCode: null });
    expect(state().error?.message).toBe(ROOM_LOST_ON_DISCONNECT_MESSAGE);
  });

  it("retries straight away when the app comes back to the foreground", () => {
    const { session, socket, dropped } = hosting();
    dropped();
    session.appForegrounded();
    expect(socket.opens).toBe(2);
    // Not again while that connection is opening.
    session.appForegrounded();
    expect(socket.opens).toBe(2);
  });

  it("releases the code if the host leaves while reconnecting", () => {
    const { session, dropped, releases, pendingTimers } = hosting();
    dropped();
    session.leave();
    expect(releases.map((release) => release.roomCode)).toEqual(["DUEL42"]);
    expect(pendingTimers()).toBe(0);
  });

  it("gives up when the server says the code is gone", () => {
    const { session, dropped, advance, connected, state, pendingTimers } = hosting();
    dropped();
    advance(500);
    connected();
    session.handleMessage({ type: "room_error", code: "ROOM_NOT_FOUND", message: ROOM_LOST_ON_DISCONNECT_MESSAGE });
    expect(state()).toMatchObject({ status: "idle", roomCode: null });
    expect(state().error?.code).toBe("ROOM_NOT_FOUND");
    expect(pendingTimers()).toBe(0);
  });

  it("tells a player who joined someone else's code that the connection was lost", () => {
    const { session, connected, dropped, state, socket } = setup();
    session.join("DUEL42");
    connected();
    session.handleMessage({ type: "room_joined", roomCode: "DUEL42" });
    dropped();
    expect(state()).toMatchObject({ status: "idle", roomCode: null });
    expect(state().error?.message).toBe(CONNECTION_LOST_MESSAGE);
    expect(socket.opens).toBe(1);
  });
});

describe("joining the room an accepted invite reserved", () => {
  function inviting() {
    const context = setup();
    context.session.joinInvite("PLAY42", "Sam");
    context.connected();
    return context;
  }

  it("joins the room and reports the start once the server pairs both players", () => {
    const { session, socket, state } = inviting();
    expect(socket.sent).toEqual([{ type: "join_room", roomCode: "PLAY42" }]);
    expect(state().invite).toMatchObject({ friendName: "Sam", started: false, failureMessage: null });

    session.setFlowState("matched");
    expect(state().invite?.started).toBe(true);
    session.finishInviteJoin();
    expect(state().invite).toBeNull();
  });

  it("counts as an invite join from the call until it is finished, even once the match is found", () => {
    const { session, state } = setup();
    session.joinInvite("PLAY42", "Sam");
    // Visible straight away, before the connection opens or any change is rendered.
    expect(state().invite).not.toBeNull();
    session.handleMessage({
      type: "match_found",
      gameId: "g1",
      playerRole: "player2",
      opponentName: "Sam",
      opponentPlayerId: "sam",
      matchType: "friend",
    });
    session.setFlowState("matched");
    expect(state().invite).not.toBeNull();
    session.finishInviteJoin();
    expect(state().invite).toBeNull();
  });

  it("stops when the friend never arrives", () => {
    const { session, advance, state, events } = inviting();
    session.handleMessage({ type: "room_joined", roomCode: "PLAY42" });
    advance(INVITE_MATCH_TIMEOUT_MS - 1);
    expect(state().invite?.failureMessage).toBeNull();
    advance(1);
    expect(state().invite?.failureMessage).toBe(INVITE_MATCH_TIMEOUT_MESSAGE);
    expect(state()).toMatchObject({ status: "idle", roomCode: null, error: null });
    expect(events.filter((event) => event === "endMatchFlow")).toHaveLength(2);
  });

  it("blames the connection when this player's own join never got an answer", () => {
    const { advance, state } = inviting();
    advance(INVITE_MATCH_TIMEOUT_MS);
    expect(state().invite?.failureMessage).toBe(INVITE_MATCH_CONNECTION_MESSAGE);
  });

  it("stops at once when the game connection fails", () => {
    const { session, state } = inviting();
    session.setFlowState("error_backoff");
    expect(state().invite?.failureMessage).toBe(INVITE_MATCH_CONNECTION_MESSAGE);
  });

  it("explains a closed or expired room in plain words, by the server's reason", () => {
    for (const [code, message] of [
      ["ROOM_NOT_FOUND", "Host is no longer available."],
      ["ROOM_EXPIRED", "Room expired or was closed by host."],
    ] as const) {
      const { session, state } = inviting();
      session.handleMessage({ type: "room_error", code, message });
      expect(state().invite?.failureMessage).toBe(INVITE_MATCH_GONE_MESSAGE);
    }
  });

  it("passes other reasons through", () => {
    const { session, state } = inviting();
    session.handleMessage({ type: "room_error", code: "ROOM_FULL", message: "Room is full." });
    expect(state().invite?.failureMessage).toBe("Room is full.");

    const lost = inviting();
    lost.session.handleMessage({ type: "room_joined", roomCode: "PLAY42" });
    lost.dropped();
    expect(lost.state().invite?.failureMessage).toBe(CONNECTION_LOST_MESSAGE);
  });

  it("does not stop a match that already started", () => {
    const { session, advance, state } = inviting();
    session.setFlowState("playing");
    advance(INVITE_MATCH_TIMEOUT_MS * 3);
    expect(state().invite).toMatchObject({ started: true, failureMessage: null });
  });

  it("leaves the room when the player closes it", () => {
    const { session, socket, state, pendingTimers } = inviting();
    session.handleMessage({ type: "room_joined", roomCode: "PLAY42" });
    session.cancelInviteJoin();
    expect(socket.sent).toContainEqual({ type: "leave_room" });
    expect(state()).toMatchObject({ status: "idle", invite: null, error: null });
    expect(pendingTimers()).toBe(0);
  });

  it("ends when the player leaves or starts another room instead", () => {
    for (const act of [
      (session: ReturnType<typeof setup>["session"]) => session.leave(),
      (session: ReturnType<typeof setup>["session"]) => session.create(),
      (session: ReturnType<typeof setup>["session"]) => session.join("DUEL42"),
    ]) {
      const { session, state, advance, pendingTimers } = inviting();
      session.handleMessage({ type: "room_joined", roomCode: "PLAY42" });
      act(session);
      expect(state().invite).toBeNull();
      // The "Starting match" timeout is gone and never fires later.
      advance(INVITE_MATCH_TIMEOUT_MS * 2);
      expect(state().invite).toBeNull();
      expect(pendingTimers()).toBe(0);
    }
  });

  it("keeps a failed invite on screen when a typed code is invalid", () => {
    const { session, state } = inviting();
    session.handleMessage({ type: "room_error", code: "ROOM_FULL", message: "Room is full." });
    expect(session.join("abc")).toBe(false);
    expect(state().invite?.failureMessage).toBe("Room is full.");
  });

  it("tells a friend trying a code while its host reconnects", () => {
    const { session, state } = setup();
    session.join("DUEL42");
    session.handleMessage({ type: "room_error", code: "HOST_RECONNECTING", message: HOST_RECONNECTING_MESSAGE });
    expect(state().error).toEqual({ message: HOST_RECONNECTING_MESSAGE, code: "HOST_RECONNECTING", codeExpired: false });
  });
});

describe("reporting changes", () => {
  it("reports each change once", () => {
    const { session, states } = setup();
    session.clearError();
    expect(states).toHaveLength(0);
    session.create();
    expect(states.at(-1)?.status).toBe("creating");
    const count = states.length;
    session.setFlowState("idle");
    expect(states).toHaveLength(count);
  });
});
