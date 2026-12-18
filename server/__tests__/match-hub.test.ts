import { describe, expect, it } from "vitest";
import type { WsServerMessage } from "@shared/protocol";
import {
  HOST_RECONNECTING_MESSAGE,
  ROOM_EXPIRED_WAITING_MESSAGE,
  ROOM_LOST_ON_DISCONNECT_MESSAGE,
} from "@shared/friendRoom";
import { createMatchHub, initialMatchState, type MatchConnection } from "../matchHub";
import { createMemoryMatchStorage } from "./support/memoryMatchStorage";

// Races in matchmaking, friend rooms and games, driven through the match hub's
// interface with in-memory storage and a test clock. The real-server tests in
// room-expiry.test.ts cover the same rules end to end.

const FRIEND_ROOM_TTL_MS = 10 * 60_000;
const INVITE_ROOM_TTL_MS = 60_000;
const HOST_RECONNECT_GRACE_MS = 30_000;
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";

type TestConnection = MatchConnection & { open: boolean; inbox: WsServerMessage[] };

/** Lets pending promise callbacks (the hub's save steps) run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup() {
  const memory = createMemoryMatchStorage();
  const connections = new Map<string, TestConnection>();
  const changedPlayers: string[][] = [];
  let time = 1_000_000;
  let nextConn = 1;
  let nextCode = 1;

  const hub = createMatchHub<TestConnection>(
    {
      getConnection: (id) => connections.get(id),
      isOpen: (conn) => conn.open,
      send: (conn, message) => {
        if (conn.open) conn.inbox.push(message);
      },
      playersChanged: (keys) => changedPlayers.push(keys),
      storage: memory.storage,
      now: () => time,
      generateRoomCode: () => {
        const n = nextCode++;
        return `DUEL${CODE_LETTERS[Math.floor(n / 24) % 24]}${CODE_LETTERS[n % 24]}`;
      },
    },
    {
      friendRoomTtlMs: FRIEND_ROOM_TTL_MS,
      inviteRoomTtlMs: INVITE_ROOM_TTL_MS,
      hostReconnectGraceMs: HOST_RECONNECT_GRACE_MS,
    },
  );

  function connect(playerKey: string): TestConnection {
    const id = `conn-${nextConn++}`;
    const conn: TestConnection = {
      id,
      playerName: `Player ${playerKey}`,
      sessionKey: playerKey,
      playerKeys: [playerKey],
      ...initialMatchState(time),
      open: true,
      inbox: [],
    };
    connections.set(id, conn);
    return conn;
  }

  /** The connection closes; the hub hears about it as the socket server would. */
  function drop(conn: TestConnection): void {
    conn.open = false;
    hub.disconnect(conn);
    connections.delete(conn.id);
  }

  return {
    hub,
    memory,
    changedPlayers,
    connect,
    drop,
    advance(ms: number) {
      time += ms;
    },
  };
}

function types(conn: TestConnection): string[] {
  return conn.inbox.map((message) => message.type);
}

function last<T extends WsServerMessage["type"]>(conn: TestConnection, type: T): Extract<WsServerMessage, { type: T }> {
  const found = conn.inbox.filter((message) => message.type === type).at(-1);
  if (!found) throw new Error(`No ${type} in ${JSON.stringify(conn.inbox)}`);
  return found as Extract<WsServerMessage, { type: T }>;
}

describe("matchmaking queue", () => {
  it("pairs two waiting players and saves the game as active", async () => {
    const { hub, memory, connect, changedPlayers } = setup();
    const alice = connect("alice");
    const bob = connect("bob");

    await hub.joinQueue(alice);
    await hub.joinQueue(bob);

    expect(last(alice, "match_found")).toMatchObject({ playerRole: "player1", opponentPlayerId: "bob", matchType: "queue" });
    expect(last(bob, "match_found")).toMatchObject({ playerRole: "player2", opponentPlayerId: "alice" });
    expect(last(bob, "game_state")).toMatchObject({ currentRound: 1, currentPlayer: "player1", status: "active" });
    expect([...memory.games.values()].map((game) => game.status)).toEqual(["active"]);
    expect(changedPlayers).toContainEqual(["alice", "bob"]);
  });

  it("never pairs blocked players or two devices of the same player", async () => {
    const { hub, memory, connect } = setup();
    memory.block("alice", "bob");
    const alice = connect("alice");
    const bob = connect("bob");
    const alicePhone = connect("alice");

    await hub.joinQueue(alice);
    await hub.joinQueue(bob);
    await hub.joinQueue(alicePhone);

    expect(memory.games.size).toBe(0);
    for (const conn of [alice, bob, alicePhone]) expect(types(conn)).toEqual(["queue_joined"]);
  });

  it("puts the other player back in the queue when one leaves while the match is saved", async () => {
    const { hub, memory, connect } = setup();
    const alice = connect("alice");
    const bob = connect("bob");
    const carol = connect("carol");
    const held = memory.holdNextMarkActive();

    await hub.joinQueue(alice);
    const matching = hub.joinQueue(bob);
    await settle();

    // Entering a room is refused while the match is saved.
    hub.createRoom(alice);
    expect(last(alice, "room_error")).toMatchObject({ code: "ALREADY_IN_GAME" });
    expect(types(alice)).not.toContain("room_created");

    hub.leaveQueue(bob);
    held.open();
    await matching;

    expect(types(alice)).not.toContain("match_found");
    expect(types(bob)).not.toContain("match_found");
    expect([...memory.games.values()].map((game) => game.status)).toEqual(["abandoned"]);

    // Alice kept her place and is matched with the next player.
    await hub.joinQueue(carol);
    expect(last(alice, "match_found")).toMatchObject({ opponentPlayerId: "carol" });
  });

  it("puts both players back in the queue when the game cannot be saved", async () => {
    const { hub, memory, connect } = setup();
    const alice = connect("alice");
    const bob = connect("bob");
    memory.failNextCreateGame();

    await hub.joinQueue(alice);
    await hub.joinQueue(bob);
    expect(types(alice)).not.toContain("match_found");

    // Both are still queued: the next attempt pairs them.
    const carol = connect("carol");
    await hub.joinQueue(carol);
    expect(last(alice, "match_found")).toMatchObject({ opponentPlayerId: "bob" });
    expect(types(carol)).toEqual(["queue_joined"]);
  });

  it("times out a player who waited too long", async () => {
    const { hub, connect, advance } = setup();
    const alice = connect("alice");
    await hub.joinQueue(alice);

    advance(119_000);
    hub.sweepQueue();
    expect(types(alice)).toEqual(["queue_joined"]);

    advance(2_000);
    hub.sweepQueue();
    expect(last(alice, "error")).toMatchObject({ code: "MATCHMAKING_TIMEOUT" });
  });
});

describe("friend rooms", () => {
  it("starts a match when a friend joins the code", async () => {
    const { hub, connect } = setup();
    const host = connect("host");
    const friend = connect("friend");

    hub.createRoom(host);
    const { roomCode, expiresInMs } = last(host, "room_created");
    expect(expiresInMs).toBe(FRIEND_ROOM_TTL_MS);

    await hub.joinRoom(friend, roomCode);
    expect(last(host, "match_found")).toMatchObject({ matchType: "friend", opponentPlayerId: "friend" });
    expect(last(friend, "match_found")).toMatchObject({ matchType: "friend", playerRole: "player2" });

    // The code is used up.
    const late = connect("late");
    await hub.joinRoom(late, roomCode);
    expect(last(late, "room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });
  });

  it("holds a code for a host whose connection dropped, and gives it back on resume", async () => {
    const { hub, connect, drop, advance } = setup();
    const host = connect("host");
    hub.createRoom(host);
    const { roomCode } = last(host, "room_created");

    drop(host);
    const friend = connect("friend");
    await hub.joinRoom(friend, roomCode);
    expect(last(friend, "room_error")).toEqual({
      type: "room_error",
      message: HOST_RECONNECTING_MESSAGE,
      code: "HOST_RECONNECTING",
    });

    advance(10_000);
    hub.sweepRooms();
    const hostAgain = connect("host");
    await hub.resumeRoom(hostAgain, roomCode);
    expect(last(hostAgain, "room_resumed")).toEqual({
      type: "room_resumed",
      roomCode,
      expiresInMs: FRIEND_ROOM_TTL_MS - 10_000,
    });

    await hub.joinRoom(friend, roomCode);
    expect(last(friend, "match_found")).toMatchObject({ opponentPlayerId: "host" });
  });

  it("closes a held code once the host stays away past the grace period", async () => {
    const { hub, connect, drop, advance } = setup();
    const host = connect("host");
    hub.createRoom(host);
    const { roomCode } = last(host, "room_created");

    drop(host);
    advance(HOST_RECONNECT_GRACE_MS + 1);
    hub.sweepRooms();

    const hostAgain = connect("host");
    await hub.resumeRoom(hostAgain, roomCode);
    expect(last(hostAgain, "room_error")).toEqual({
      type: "room_error",
      message: ROOM_LOST_ON_DISCONNECT_MESSAGE,
      code: "ROOM_NOT_FOUND",
    });
  });

  it("only lets the player who created the code resume it", async () => {
    const { hub, connect, drop } = setup();
    const host = connect("host");
    hub.createRoom(host);
    const { roomCode } = last(host, "room_created");
    drop(host);

    const stranger = connect("stranger");
    await hub.resumeRoom(stranger, roomCode);
    expect(last(stranger, "room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });
  });

  it("tells a waiting host when the code expires", () => {
    const { hub, connect, advance } = setup();
    const host = connect("host");
    hub.createRoom(host);

    advance(FRIEND_ROOM_TTL_MS - 1);
    hub.sweepRooms();
    expect(types(host)).toEqual(["room_created"]);

    advance(2);
    hub.sweepRooms();
    expect(last(host, "room_error")).toEqual({
      type: "room_error",
      message: ROOM_EXPIRED_WAITING_MESSAGE,
      code: "ROOM_EXPIRED",
    });
  });

  it("stops the match when the host releases the code while it is being saved", async () => {
    const { hub, memory, connect, drop } = setup();
    const host = connect("host");
    hub.createRoom(host);
    const { roomCode } = last(host, "room_created");
    drop(host);
    const hostAgain = connect("host");
    await hub.resumeRoom(hostAgain, roomCode);

    const friend = connect("friend");
    const held = memory.holdNextMarkActive();
    const joining = hub.joinRoom(friend, roomCode);
    await settle();

    // The release does not wait for the join, which holds the room lock.
    hub.releaseRoom(hostAgain, roomCode);
    expect(last(hostAgain, "room_released")).toEqual({ type: "room_released", roomCode });
    expect(last(friend, "room_error")).toMatchObject({ message: "Host left the room.", code: "STATE_BLOCKED" });

    held.open();
    await joining;
    expect(types(friend)).not.toContain("match_found");
    expect(types(hostAgain)).not.toContain("match_found");
    await settle();
    expect([...memory.games.values()].map((game) => game.status)).toEqual(["abandoned"]);
  });

  it("keeps the code for the host when the friend leaves while the match is being saved", async () => {
    const { hub, memory, connect } = setup();
    const host = connect("host");
    hub.createRoom(host);
    const { roomCode } = last(host, "room_created");

    const friend = connect("friend");
    const held = memory.holdNextMarkActive();
    const joining = hub.joinRoom(friend, roomCode);
    await settle();

    hub.leaveRoom(friend);
    held.open();
    await joining;

    expect(types(host)).not.toContain("match_found");
    expect(last(host, "room_reopened")).toMatchObject({ roomCode, expiresInMs: FRIEND_ROOM_TTL_MS });

    // The same code still works for the next friend.
    const nextFriend = connect("next");
    await hub.joinRoom(nextFriend, roomCode);
    expect(last(host, "match_found")).toMatchObject({ opponentPlayerId: "next" });
  });

  it("lets only the two invited accounts into an invite room", async () => {
    const { hub, connect } = setup();
    const roomCode = hub.createInviteRoom("alice", "bob");
    expect(roomCode).not.toBeNull();

    const stranger = connect("stranger");
    await hub.joinRoom(stranger, roomCode!);
    expect(last(stranger, "room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });

    const bob = connect("bob");
    const alice = connect("alice");
    await hub.joinRoom(bob, roomCode!);
    expect(last(bob, "room_joined")).toEqual({ type: "room_joined", roomCode });
    await hub.joinRoom(alice, roomCode!);
    expect(last(alice, "match_found")).toMatchObject({ opponentPlayerId: "bob", matchType: "friend" });
  });

  it("refuses the queue while the player is in a friend room", async () => {
    const { hub, connect } = setup();
    const host = connect("host");
    hub.createRoom(host);
    await hub.joinQueue(host);
    expect(last(host, "room_error")).toMatchObject({ code: "STATE_BLOCKED" });
  });
});

describe("playing a game", () => {
  async function startedGame() {
    const context = setup();
    const p1 = context.connect("alice");
    const p2 = context.connect("bob");
    await context.hub.joinQueue(p1);
    await context.hub.joinQueue(p2);
    return { ...context, p1, p2, gameId: last(p1, "match_found").gameId };
  }

  it("plays three rounds to completion", async () => {
    const { hub, memory, p1, p2, gameId } = await startedGame();

    for (let round = 1; round <= 3; round++) {
      await hub.submitTurn(p1, []);
      await hub.submitTurn(p2, []);
    }

    expect(last(p1, "game_complete")).toEqual({ type: "game_complete", gameId });
    expect(p1.inbox.filter((message) => message.type === "round_complete")).toHaveLength(2);
    expect(memory.games.get(gameId)?.status).toBe("completed");
    expect(memory.turns).toHaveLength(6);
    expect(p1.gameId).toBeNull();
    expect(p2.gameId).toBeNull();
  });

  it("takes one turn at a time, so a double submit is refused", async () => {
    const { hub, memory, p1 } = await startedGame();

    await Promise.all([hub.submitTurn(p1, []), hub.submitTurn(p1, [])]);

    expect(memory.turns).toHaveLength(1);
    expect(last(p1, "error")).toMatchObject({ code: "NOT_YOUR_TURN" });
  });

  it("relays live drawing only from the player whose turn it is", async () => {
    const { hub, p1, p2 } = await startedGame();
    const stroke = { id: "s1", path: "M0 0 L1 1", color: "#000000", strokeWidth: 4 };

    hub.drawStroke(p2, stroke);
    expect(types(p1)).not.toContain("opponent_stroke");

    hub.drawStroke(p1, stroke);
    expect(last(p2, "opponent_stroke")).toEqual({ type: "opponent_stroke", stroke });

    hub.drawStroke(p1, { ...stroke, path: "<script>" });
    expect(last(p1, "error")).toMatchObject({ code: "INVALID_STROKE" });
  });

  it("tells the opponent and marks the game abandoned when a player drops", async () => {
    const { hub, memory, p1, p2, gameId, drop } = await startedGame();

    drop(p1);
    await settle();

    expect(last(p2, "opponent_disconnected")).toEqual({ type: "opponent_disconnected" });
    expect(memory.games.get(gameId)?.status).toBe("abandoned");
    hub.requestGameState(p2);
    expect(last(p2, "error")).toMatchObject({ code: "NOT_IN_GAME" });
  });
});

describe("disposing the hub", () => {
  it("forgets rooms and cancels a match still being saved", async () => {
    const { hub, memory, connect } = setup();
    const host = connect("host");
    hub.createRoom(host);
    const { roomCode } = last(host, "room_created");

    const alice = connect("alice");
    const bob = connect("bob");
    const held = memory.holdNextMarkActive();
    await hub.joinQueue(alice);
    const matching = hub.joinQueue(bob);
    await settle();

    hub.dispose();
    held.open();
    await matching;
    expect(types(alice)).not.toContain("match_found");

    const friend = connect("friend");
    await hub.joinRoom(friend, roomCode);
    expect(last(friend, "room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });
  });
});
