import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import { Pool } from "pg";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  HOST_RECONNECTING_MESSAGE,
  ROOM_EXPIRED_WAITING_MESSAGE,
  ROOM_LOST_ON_DISCONNECT_MESSAGE,
} from "@shared/friendRoom";
import { createGameCenterVerifier } from "../gameCenterVerifier";
import { startIsolatedDatabase, type IsolatedDatabase } from "./support/realServer";
import {
  generateTestCertificates,
  signTestProof,
  TEST_INTERMEDIATE_URL,
  type TestCertificateSet,
} from "./support/testCertificates";

// A player left waiting in a friend room must hear when it closes, instead of
// sharing a code that no longer works. Runs the real routes and WebSocket
// server against a throwaway Postgres database, with short room lifetimes.

const BUNDLE_ID = "app.replit.sketchduel";
const TEST_TIMEOUT_MS = 60_000;
const MESSAGE_TIMEOUT_MS = 10_000;
const FRIEND_ROOM_TTL_MS = 1_500;
const INVITE_ROOM_TTL_MS = 1_500;
const ROOM_CLEANUP_INTERVAL_MS = 200;
/** Long enough for the cleanup timer to run several times, well inside the room lifetime. */
const EARLY_CHECK_MS = 600;
/** Cleanup that never runs during a test, so only a late join can find the expired room. */
const NO_CLEANUP_INTERVAL_MS = 10 * 60_000;
/** Reconnect tests: a code that outlives the test, held briefly after its host drops. */
const RECONNECT_ROOM_TTL_MS = 30_000;
const HOST_RECONNECT_GRACE_MS = 3_000;
/** Long enough for several cleanup runs, well inside the reconnect window. */
const BRIEF_DROP_MS = 600;

type ServerMessage = { type: string; [key: string]: unknown };

let certs: TestCertificateSet;
let database: IsolatedDatabase;
let previousDatabaseUrl: string | undefined;
let httpServer: Server;
type WebSocketModule = typeof import("../websocket");
let setupWebSocket: WebSocketModule["setupWebSocket"];
let wss: ReturnType<WebSocketModule["setupWebSocket"]> | undefined;
let appPool: Pool;
let baseUrl: string;
let wsUrl: string;
const openClients: Client[] = [];

function newDeviceToken(): string {
  return randomBytes(32).toString("hex");
}

/** A device signed in to Game Center as this player; returns its session token. */
async function linkedDevice(gcId: string): Promise<string> {
  const token = newDeviceToken();
  const proof = signTestProof({ signer: certs.appleSigner, playerId: gcId, bundleId: BUNDLE_ID, timestamp: Date.now() });
  const response = await fetch(`${baseUrl}/api/identity/game-center`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-session-token": token },
    body: JSON.stringify(proof),
  });
  expect(response.status).toBe(200);
  return token;
}

/** A WebSocket session that records every server message and lets tests consume them in order. */
class Client {
  private readonly inbox: ServerMessage[] = [];
  private waiters: (() => void)[] = [];

  private constructor(private readonly ws: WebSocket) {
    ws.on("message", (data) => {
      this.inbox.push(JSON.parse(data.toString()) as ServerMessage);
      for (const wake of this.waiters.splice(0)) wake();
    });
  }

  static async open(token: string): Promise<Client> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolveOpen, reject) => {
      ws.once("open", () => resolveOpen());
      ws.once("error", reject);
    });
    const client = new Client(ws);
    openClients.push(client);
    client.send({ type: "authenticate", sessionToken: token });
    return client;
  }

  send(message: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message));
  }

  /** Removes and returns the first message of this type, waiting if needed. */
  async take(type: string): Promise<ServerMessage> {
    const deadline = Date.now() + MESSAGE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const index = this.inbox.findIndex((message) => message.type === type);
      if (index !== -1) return this.inbox.splice(index, 1)[0];
      await new Promise<void>((wake) => {
        const timer = setTimeout(wake, 100);
        this.waiters.push(() => {
          clearTimeout(timer);
          wake();
        });
      });
    }
    throw new Error(`Timed out waiting for ${type}; inbox ${JSON.stringify(this.inbox)}`);
  }

  /** Messages of this type received so far, without consuming them. */
  received(type: string): ServerMessage[] {
    return this.inbox.filter((message) => message.type === type);
  }

  /** Loses the connection without saying goodbye, as when a phone switches networks. */
  async drop(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolveClose) => {
      this.ws.once("close", () => resolveClose());
      this.ws.terminate();
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolveClose) => {
      this.ws.once("close", () => resolveClose());
      this.ws.close();
    });
  }
}

async function stopWebSocket(): Promise<void> {
  const current = wss;
  if (!current) return;
  wss = undefined;
  for (const client of current.clients) client.terminate();
  await new Promise<void>((resolveClose) => current.close(() => resolveClose()));
}

/** (Re)starts the WebSocket server on the shared HTTP server with short room lifetimes. */
async function startWebSocket(
  roomCleanupIntervalMs: number,
  overrides: Parameters<WebSocketModule["setupWebSocket"]>[1] = {},
): Promise<void> {
  await stopWebSocket();
  wss = setupWebSocket(httpServer, {
    friendRoomTtlMs: FRIEND_ROOM_TTL_MS,
    inviteRoomTtlMs: INVITE_ROOM_TTL_MS,
    roomCleanupIntervalMs,
    ...overrides,
  });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

/** Waits until some database query is stuck behind a table lock. */
async function waitForBlockedQuery(): Promise<void> {
  const deadline = Date.now() + MESSAGE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { rows } = await appPool.query<{ blocked: number }>(
      "SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE wait_event_type = 'Lock'",
    );
    if (rows[0].blocked > 0) return;
    await wait(50);
  }
  throw new Error("Timed out waiting for a query to block on the table lock");
}

/** The status of the one game saved since `earlierGameIds`, once it reaches `expected`. */
async function waitForNewGameStatus(earlierGameIds: string[], expected: string): Promise<string | undefined> {
  const deadline = Date.now() + MESSAGE_TIMEOUT_MS;
  let status: string | undefined;
  while (Date.now() < deadline) {
    const { rows } = await appPool.query<{ status: string }>(
      "SELECT status FROM games WHERE NOT (id = ANY($1::varchar[]))",
      [earlierGameIds],
    );
    expect(rows.length).toBeLessThanOrEqual(1);
    status = rows[0]?.status;
    if (status === expected) break;
    await wait(50);
  }
  return status;
}

/** Advisory lock key that the "mark active" trigger waits on. */
const MARK_ACTIVE_LOCK_KEY = 8484;

/**
 * Holds open the second save step, which marks a new game active, while
 * letting the first step (creating the game row) through: a temporary trigger
 * makes that update wait for an advisory lock held by a separate connection.
 * The update succeeds once `release` is called.
 */
async function holdMarkActive(): Promise<{ release: () => Promise<void> }> {
  await appPool.query(`
    CREATE OR REPLACE FUNCTION test_hold_mark_active() RETURNS trigger AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(${MARK_ACTIVE_LOCK_KEY});
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await appPool.query(`
    CREATE TRIGGER test_hold_mark_active BEFORE UPDATE ON games
    FOR EACH ROW WHEN (NEW.status = 'active') EXECUTE FUNCTION test_hold_mark_active()`);

  const lockPool = new Pool({ connectionString: database.databaseUrl, max: 1 });
  const lock = await lockPool.connect();
  await lock.query("BEGIN");
  await lock.query("SELECT pg_advisory_xact_lock($1)", [MARK_ACTIVE_LOCK_KEY]);

  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      try {
        await lock.query("COMMIT");
      } finally {
        await lock.query("ROLLBACK").catch(() => undefined);
        lock.release();
        await lockPool.end();
        await appPool.query("DROP TRIGGER IF EXISTS test_hold_mark_active ON games");
        await appPool.query("DROP FUNCTION IF EXISTS test_hold_mark_active()");
      }
    },
  };
}

/** Statuses of games saved since `earlierGameIds`. */
async function newGameStatuses(earlierGameIds: string[]): Promise<string[]> {
  const { rows } = await appPool.query<{ status: string }>(
    "SELECT status FROM games WHERE NOT (id = ANY($1::varchar[]))",
    [earlierGameIds],
  );
  return rows.map((row) => row.status);
}

async function existingGameIds(): Promise<string[]> {
  const { rows } = await appPool.query<{ id: string }>("SELECT id FROM games");
  return rows.map((row) => row.id);
}

beforeAll(async () => {
  certs = generateTestCertificates();
  database = await startIsolatedDatabase();
  previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = database.databaseUrl;

  // Imported after DATABASE_URL points at the throwaway database.
  const [{ registerRoutes }, websocketModule, dbModule] = await Promise.all([
    import("../routes"),
    import("../websocket"),
    import("../db"),
  ]);
  appPool = dbModule.pool as Pool;
  setupWebSocket = websocketModule.setupWebSocket;

  const gameCenterVerifier = createGameCenterVerifier({
    bundleIds: [BUNDLE_ID],
    trustedRoots: [certs.root],
    fetchCertificate: async (url) => (url === TEST_INTERMEDIATE_URL ? certs.intermediateDer : certs.appleSigner.der),
  });

  const app = express();
  app.use(express.json({ limit: "2mb" }));
  httpServer = await registerRoutes(app, { gameCenterVerifier, identityLinksPerMinute: 1_000 });
  await startWebSocket(ROOM_CLEANUP_INTERVAL_MS);
  await new Promise<void>((resolveListen) => httpServer.listen(0, "127.0.0.1", resolveListen));
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
  baseUrl = `http://127.0.0.1:${address.port}`;
  wsUrl = `ws://127.0.0.1:${address.port}/ws`;
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  await Promise.all(openClients.map((client) => client.close()));
  await stopWebSocket();
  if (httpServer?.listening) {
    await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
  }
  await appPool?.end();
  await database?.stop();
  certs?.cleanup();
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
}, TEST_TIMEOUT_MS);

describe("Friend room expiry", () => {
  it("tells a host waiting with a room code that the code expired", async () => {
    const host = await Client.open(newDeviceToken());
    host.send({ type: "create_room" });
    const created = await host.take("room_created");
    const roomCode = created.roomCode as string;
    expect(roomCode).toMatch(/^[A-Z0-9]{6}$/);
    // The host is told how long the code works, to show the time left.
    expect(created.expiresInMs).toBe(FRIEND_ROOM_TTL_MS);

    // Still open while it has time left.
    await new Promise((resolveWait) => setTimeout(resolveWait, EARLY_CHECK_MS));
    expect(host.received("room_error")).toEqual([]);

    expect(await host.take("room_error")).toEqual({
      type: "room_error",
      message: ROOM_EXPIRED_WAITING_MESSAGE,
      code: "ROOM_EXPIRED",
    });

    // The code no longer works for a friend who tries it late.
    const lateFriend = await Client.open(newDeviceToken());
    lateFriend.send({ type: "join_room", roomCode });
    expect(await lateFriend.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });

    // The host can make a fresh room straight away.
    host.send({ type: "create_room" });
    const fresh = await host.take("room_created");
    expect(fresh.roomCode).not.toBe(roomCode);

    await Promise.all([host.close(), lateFriend.close()]);
  }, TEST_TIMEOUT_MS);

  it("tells the first player in a room reserved by an accepted invite when it expires", async () => {
    const [ivyToken, jackToken] = await Promise.all([
      linkedDevice("T:_expiry-ivy"),
      linkedDevice("T:_expiry-jack"),
    ]);
    const ivySocial = await Client.open(ivyToken);
    const jackSocial = await Client.open(jackToken);
    ivySocial.send({ type: "set_friends", friendIds: ["T:_expiry-jack"] });
    jackSocial.send({ type: "set_friends", friendIds: ["T:_expiry-ivy"] });
    await Promise.all([ivySocial.take("friends_status"), jackSocial.take("friends_status")]);

    ivySocial.send({ type: "invite_friend", playerId: "T:_expiry-jack" });
    await ivySocial.take("invite_sent");
    const received = await jackSocial.take("invite_received");
    jackSocial.send({ type: "respond_invite", inviteId: received.inviteId, accept: true });
    const accepted = await ivySocial.take("invite_accepted");
    const roomCode = accepted.roomCode as string;

    // Ivy reaches the room; Jack never does.
    const ivyGame = await Client.open(ivyToken);
    ivyGame.send({ type: "join_room", roomCode });
    await ivyGame.take("room_joined");

    expect(await ivyGame.take("room_error")).toEqual({
      type: "room_error",
      message: ROOM_EXPIRED_WAITING_MESSAGE,
      code: "ROOM_EXPIRED",
    });

    const jackGame = await Client.open(jackToken);
    jackGame.send({ type: "join_room", roomCode });
    expect(await jackGame.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });

    await Promise.all([ivySocial.close(), jackSocial.close(), ivyGame.close(), jackGame.close()]);
  }, TEST_TIMEOUT_MS);

  it("gives the host a fresh lifetime, and says so, when a friend joins and leaves", async () => {
    const host = await Client.open(newDeviceToken());
    host.send({ type: "create_room" });
    const roomCode = (await host.take("room_created")).roomCode as string;
    const originalExpiry = Date.now() + FRIEND_ROOM_TTL_MS;

    // Most of the code's time is used up before a friend arrives.
    await new Promise((resolveWait) => setTimeout(resolveWait, FRIEND_ROOM_TTL_MS - 600));

    // The match cannot be stored, so the friend is sent back out of the room.
    await appPool.query("ALTER TABLE games RENAME TO games_unavailable");
    let reopened: ServerMessage;
    const friend = await Client.open(newDeviceToken());
    try {
      friend.send({ type: "join_room", roomCode });
      await host.take("room_joined");
      reopened = await host.take("room_reopened");
      expect(await friend.take("room_error")).toMatchObject({ message: "Failed to start room match." });
    } finally {
      await appPool.query("ALTER TABLE games_unavailable RENAME TO games");
    }

    // The host keeps the same code with its full time again, not what was left.
    expect(reopened).toMatchObject({ type: "room_reopened", roomCode, message: "Failed to start room match." });
    expect(reopened.expiresInMs).toBe(FRIEND_ROOM_TTL_MS);
    expect(host.received("room_error")).toEqual([]);

    // Past the original expiry, the code still works for the next friend.
    await new Promise((resolveWait) => setTimeout(resolveWait, Math.max(0, originalExpiry - Date.now()) + 300));
    expect(host.received("room_error")).toEqual([]);
    const nextFriend = await Client.open(newDeviceToken());
    nextFriend.send({ type: "join_room", roomCode });
    await Promise.all([host.take("match_found"), nextFriend.take("match_found")]);

    await Promise.all([host.close(), friend.close(), nextFriend.close()]);
  }, TEST_TIMEOUT_MS);

  it("keeps the host's code with a fresh lifetime when a joining friend's connection drops", async () => {
    const host = await Client.open(newDeviceToken());
    host.send({ type: "create_room" });
    const roomCode = (await host.take("room_created")).roomCode as string;
    const originalExpiry = Date.now() + FRIEND_ROOM_TTL_MS;
    const friend = await Client.open(newDeviceToken());

    // Most of the code's time is used up before a friend arrives.
    await wait(FRIEND_ROOM_TTL_MS - 600);

    // The friend is only in the room while the match is being stored, so hold
    // that step open: a separate connection locks the games table, and later
    // renames it so the stalled start fails instead of matching a gone friend.
    const lockPool = new Pool({ connectionString: database.databaseUrl, max: 1 });
    const lock = await lockPool.connect();
    let reopened: ServerMessage;
    try {
      await lock.query("BEGIN");
      await lock.query("ALTER TABLE games RENAME TO games_unavailable");

      friend.send({ type: "join_room", roomCode });
      await Promise.all([host.take("room_joined"), friend.take("room_joined")]);
      await waitForBlockedQuery();

      // The friend's phone loses its connection while the match is starting.
      await friend.drop();
      reopened = await host.take("room_reopened");

      // Let the stalled start finish; it can no longer find the table and fails.
      await lock.query("COMMIT");
      expect(await host.take("room_reopened")).toMatchObject({ roomCode, message: "Failed to start room match." });
      await lock.query("ALTER TABLE games_unavailable RENAME TO games");
    } finally {
      await lock.query("ROLLBACK").catch(() => undefined);
      await lock
        .query(
          "DO $$ BEGIN IF to_regclass('games_unavailable') IS NOT NULL THEN ALTER TABLE games_unavailable RENAME TO games; END IF; END $$",
        )
        .catch(() => undefined);
      lock.release();
      await lockPool.end();
    }

    // The host keeps the same code with its full time again, not what was left.
    expect(reopened).toEqual({
      type: "room_reopened",
      roomCode,
      expiresInMs: FRIEND_ROOM_TTL_MS,
      message: "Friend left the room.",
    });
    expect(host.received("room_error")).toEqual([]);
    expect(host.received("match_found")).toEqual([]);

    // Past the original expiry, the code still works for the next friend.
    await wait(Math.max(0, originalExpiry - Date.now()) + 300);
    expect(host.received("room_error")).toEqual([]);
    const nextFriend = await Client.open(newDeviceToken());
    nextFriend.send({ type: "join_room", roomCode });
    await Promise.all([host.take("match_found"), nextFriend.take("match_found")]);

    await Promise.all([host.close(), nextFriend.close()]);
  }, TEST_TIMEOUT_MS);

  it("does not start the match when a joining friend drops and the save then succeeds", async () => {
    const host = await Client.open(newDeviceToken());
    host.send({ type: "create_room" });
    const roomCode = (await host.take("room_created")).roomCode as string;
    const originalExpiry = Date.now() + FRIEND_ROOM_TTL_MS;
    const friend = await Client.open(newDeviceToken());
    const earlierGameIds = await existingGameIds();

    // Most of the code's time is used up before a friend arrives.
    await wait(FRIEND_ROOM_TTL_MS - 600);

    // The friend is only in the room while the match is being saved, so hold
    // that step open with a table lock from a separate connection. The save
    // succeeds once the lock is released.
    const lockPool = new Pool({ connectionString: database.databaseUrl, max: 1 });
    const lock = await lockPool.connect();
    let reopened: ServerMessage;
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE games IN ACCESS EXCLUSIVE MODE");

      friend.send({ type: "join_room", roomCode });
      await Promise.all([host.take("room_joined"), friend.take("room_joined")]);
      await waitForBlockedQuery();

      // The friend's phone loses its connection while the match is starting.
      await friend.drop();
      reopened = await host.take("room_reopened");

      await lock.query("COMMIT");
    } finally {
      await lock.query("ROLLBACK").catch(() => undefined);
      lock.release();
      await lockPool.end();
    }

    // The saved game is set aside instead of started against nobody.
    expect(await waitForNewGameStatus(earlierGameIds, "abandoned")).toBe("abandoned");
    expect(reopened).toEqual({
      type: "room_reopened",
      roomCode,
      expiresInMs: FRIEND_ROOM_TTL_MS,
      message: "Friend left the room.",
    });
    expect(host.received("match_found")).toEqual([]);
    expect(host.received("game_state")).toEqual([]);
    expect(host.received("opponent_disconnected")).toEqual([]);
    expect(host.received("room_reopened")).toEqual([]);
    expect(host.received("room_error")).toEqual([]);

    // Past the original expiry, the code the host was told still works does.
    await wait(Math.max(0, originalExpiry - Date.now()) + 300);
    expect(host.received("room_error")).toEqual([]);
    const nextFriend = await Client.open(newDeviceToken());
    nextFriend.send({ type: "join_room", roomCode });
    const [hostMatch, friendMatch] = await Promise.all([host.take("match_found"), nextFriend.take("match_found")]);
    expect(hostMatch.gameId).toBe(friendMatch.gameId);

    await Promise.all([host.close(), nextFriend.close()]);
  }, TEST_TIMEOUT_MS);

  describe("when a friend joins after the code expired but before cleanup", () => {
    beforeAll(() => startWebSocket(NO_CLEANUP_INTERVAL_MS));

    it("tells both the late friend and the waiting host, and the host can make a new code", async () => {
      const host = await Client.open(newDeviceToken());
      host.send({ type: "create_room" });
      const roomCode = (await host.take("room_created")).roomCode as string;

      await new Promise((resolveWait) => setTimeout(resolveWait, FRIEND_ROOM_TTL_MS + 200));
      expect(host.received("room_error")).toEqual([]);

      const lateFriend = await Client.open(newDeviceToken());
      lateFriend.send({ type: "join_room", roomCode });
      expect(await lateFriend.take("room_error")).toEqual({
        type: "room_error",
        message: "Room has expired.",
        code: "ROOM_EXPIRED",
      });
      expect(await host.take("room_error")).toEqual({
        type: "room_error",
        message: ROOM_EXPIRED_WAITING_MESSAGE,
        code: "ROOM_EXPIRED",
      });
      expect(lateFriend.received("room_error")).toEqual([]);

      host.send({ type: "create_room" });
      const fresh = await host.take("room_created");
      expect(fresh.roomCode).not.toBe(roomCode);
      lateFriend.send({ type: "join_room", roomCode: fresh.roomCode });
      await Promise.all([host.take("match_found"), lateFriend.take("match_found")]);

      await Promise.all([host.close(), lateFriend.close()]);
    }, TEST_TIMEOUT_MS);
  });

  describe("when the host's connection drops", () => {
    beforeAll(() =>
      startWebSocket(ROOM_CLEANUP_INTERVAL_MS, {
        friendRoomTtlMs: RECONNECT_ROOM_TTL_MS,
        hostReconnectGraceMs: HOST_RECONNECT_GRACE_MS,
      }),
    );

    it("keeps the code for a host who reconnects in time, and tells a friend meanwhile", async () => {
      const hostToken = newDeviceToken();
      const host = await Client.open(hostToken);
      host.send({ type: "create_room" });
      const roomCode = (await host.take("room_created")).roomCode as string;
      await host.drop();

      // Several cleanup runs pass while the host is away.
      await wait(BRIEF_DROP_MS);
      const friend = await Client.open(newDeviceToken());
      friend.send({ type: "join_room", roomCode });
      expect(await friend.take("room_error")).toEqual({
        type: "room_error",
        message: HOST_RECONNECTING_MESSAGE,
        code: "HOST_RECONNECTING",
      });

      // Somebody else cannot take the room over.
      const stranger = await Client.open(newDeviceToken());
      stranger.send({ type: "resume_room", roomCode });
      expect(await stranger.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });

      const returned = await Client.open(hostToken);
      returned.send({ type: "resume_room", roomCode });
      const resumed = await returned.take("room_resumed");
      expect(resumed.roomCode).toBe(roomCode);
      // The code keeps the time it had left, not a fresh lifetime.
      expect(resumed.expiresInMs).toBeGreaterThan(0);
      expect(resumed.expiresInMs).toBeLessThanOrEqual(RECONNECT_ROOM_TTL_MS - BRIEF_DROP_MS);

      // Well past the reconnect window, the room is still the host's.
      await wait(HOST_RECONNECT_GRACE_MS + 2 * ROOM_CLEANUP_INTERVAL_MS);
      expect(returned.received("room_error")).toEqual([]);
      friend.send({ type: "join_room", roomCode });
      await Promise.all([returned.take("match_found"), friend.take("match_found")]);

      await Promise.all([returned.close(), friend.close(), stranger.close()]);
    }, TEST_TIMEOUT_MS);

    it("lets the host take the code back before the server notices the old connection is gone", async () => {
      const hostToken = newDeviceToken();
      const oldConnection = await Client.open(hostToken);
      oldConnection.send({ type: "create_room" });
      const roomCode = (await oldConnection.take("room_created")).roomCode as string;

      const newConnection = await Client.open(hostToken);
      newConnection.send({ type: "resume_room", roomCode });
      expect((await newConnection.take("room_resumed")).roomCode).toBe(roomCode);

      // The old connection finally closes; the room stays with the new one.
      await oldConnection.drop();
      await wait(HOST_RECONNECT_GRACE_MS + 2 * ROOM_CLEANUP_INTERVAL_MS);
      expect(newConnection.received("room_error")).toEqual([]);

      const friend = await Client.open(newDeviceToken());
      friend.send({ type: "join_room", roomCode });
      await Promise.all([newConnection.take("match_found"), friend.take("match_found")]);

      await Promise.all([newConnection.close(), friend.close()]);
    }, TEST_TIMEOUT_MS);

    it("closes the room when the host does not return in time", async () => {
      const hostToken = newDeviceToken();
      const host = await Client.open(hostToken);
      host.send({ type: "create_room" });
      const roomCode = (await host.take("room_created")).roomCode as string;
      await host.drop();

      await wait(HOST_RECONNECT_GRACE_MS + 2 * ROOM_CLEANUP_INTERVAL_MS);

      const friend = await Client.open(newDeviceToken());
      friend.send({ type: "join_room", roomCode });
      expect(await friend.take("room_error")).toMatchObject({ message: "Room not found.", code: "ROOM_NOT_FOUND" });

      const lateHost = await Client.open(hostToken);
      lateHost.send({ type: "resume_room", roomCode });
      expect(await lateHost.take("room_error")).toEqual({
        type: "room_error",
        message: ROOM_LOST_ON_DISCONNECT_MESSAGE,
        code: "ROOM_NOT_FOUND",
      });

      await Promise.all([friend.close(), lateHost.close()]);
    }, TEST_TIMEOUT_MS);

    it("closes the room straight away when the host leaves on purpose", async () => {
      const host = await Client.open(newDeviceToken());
      host.send({ type: "create_room" });
      const roomCode = (await host.take("room_created")).roomCode as string;
      host.send({ type: "leave_room" });
      await host.close();

      const friend = await Client.open(newDeviceToken());
      friend.send({ type: "join_room", roomCode });
      expect(await friend.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });

      await friend.close();
    }, TEST_TIMEOUT_MS);

    it("closes the held code straight away when the host leaves while reconnecting", async () => {
      const hostToken = newDeviceToken();
      const host = await Client.open(hostToken);
      host.send({ type: "create_room" });
      const roomCode = (await host.take("room_created")).roomCode as string;
      await host.drop();

      const friend = await Client.open(newDeviceToken());
      friend.send({ type: "join_room", roomCode });
      expect(await friend.take("room_error")).toMatchObject({ code: "HOST_RECONNECTING" });

      // Somebody else cannot close the room.
      const stranger = await Client.open(newDeviceToken());
      stranger.send({ type: "release_room", roomCode });
      expect(await stranger.take("room_released")).toEqual({ type: "room_released", roomCode });
      friend.send({ type: "join_room", roomCode });
      expect(await friend.take("room_error")).toMatchObject({ code: "HOST_RECONNECTING" });

      // The host taps Leave Room before the app got the code back: it asks
      // the server, on a short-lived connection, to let the code go.
      const leaving = await Client.open(hostToken);
      leaving.send({ type: "release_room", roomCode });
      expect(await leaving.take("room_released")).toEqual({ type: "room_released", roomCode });
      await leaving.close();

      // Well inside the reconnect window, the code is already gone.
      friend.send({ type: "join_room", roomCode });
      expect(await friend.take("room_error")).toEqual({
        type: "room_error",
        message: "Room not found.",
        code: "ROOM_NOT_FOUND",
      });
      const lateHost = await Client.open(hostToken);
      lateHost.send({ type: "resume_room", roomCode });
      expect(await lateHost.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });

      await Promise.all([friend.close(), stranger.close(), lateHost.close()]);
    }, TEST_TIMEOUT_MS);

    it("closes the code when the host leaves before the server notices the old connection is gone", async () => {
      const hostToken = newDeviceToken();
      const oldConnection = await Client.open(hostToken);
      oldConnection.send({ type: "create_room" });
      const roomCode = (await oldConnection.take("room_created")).roomCode as string;

      const leaving = await Client.open(hostToken);
      leaving.send({ type: "release_room", roomCode });
      await leaving.take("room_released");
      await leaving.close();

      // When the old connection finally closes, it does not hold the code again.
      await oldConnection.drop();
      const friend = await Client.open(newDeviceToken());
      friend.send({ type: "join_room", roomCode });
      expect(await friend.take("room_error")).toMatchObject({ message: "Room not found.", code: "ROOM_NOT_FOUND" });

      await friend.close();
    }, TEST_TIMEOUT_MS);

    it("cancels a friend's join when the host's release arrives while the match is being saved", async () => {
      const hostToken = newDeviceToken();
      const host = await Client.open(hostToken);
      host.send({ type: "create_room" });
      const roomCode = (await host.take("room_created")).roomCode as string;
      const friend = await Client.open(newDeviceToken());
      const earlierGameIds = await existingGameIds();

      // The friend is only in the room while the match is being saved, so hold
      // that step open with a table lock from a separate connection. The save
      // succeeds once the lock is released, so only the release can stop it.
      const lockPool = new Pool({ connectionString: database.databaseUrl, max: 1 });
      const lock = await lockPool.connect();
      try {
        await lock.query("BEGIN");
        await lock.query("LOCK TABLE games IN ACCESS EXCLUSIVE MODE");

        friend.send({ type: "join_room", roomCode });
        await Promise.all([host.take("room_joined"), friend.take("room_joined")]);
        await waitForBlockedQuery();

        // The host taps Leave Room on a connection that silently died: the app
        // asks for the code to be released on a short-lived connection. It is
        // answered at once, without waiting for the stalled join.
        const leaving = await Client.open(hostToken);
        leaving.send({ type: "release_room", roomCode });
        expect(await leaving.take("room_released")).toEqual({ type: "room_released", roomCode });
        await leaving.close();

        expect(await friend.take("room_error")).toEqual({
          type: "room_error",
          message: "Host left the room.",
          code: "STATE_BLOCKED",
        });

        await lock.query("COMMIT");
      } finally {
        await lock.query("ROLLBACK").catch(() => undefined);
        lock.release();
        await lockPool.end();
      }

      // The saved game is set aside instead of started.
      expect(await waitForNewGameStatus(earlierGameIds, "abandoned")).toBe("abandoned");
      expect(friend.received("match_found")).toEqual([]);
      expect(host.received("match_found")).toEqual([]);
      expect(friend.received("room_error")).toEqual([]);

      // The code is gone, and the friend is free to play someone else.
      const otherFriend = await Client.open(newDeviceToken());
      otherFriend.send({ type: "join_room", roomCode });
      expect(await otherFriend.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });
      const nextHost = await Client.open(newDeviceToken());
      nextHost.send({ type: "create_room" });
      const nextRoomCode = (await nextHost.take("room_created")).roomCode as string;
      friend.send({ type: "join_room", roomCode: nextRoomCode });
      await Promise.all([nextHost.take("match_found"), friend.take("match_found")]);

      await Promise.all([host.close(), friend.close(), otherFriend.close(), nextHost.close()]);
    }, TEST_TIMEOUT_MS);
    it("tells a joining friend once that the host left when the host's connection drops while the match is being saved", async () => {
      const hostToken = newDeviceToken();
      const host = await Client.open(hostToken);
      host.send({ type: "create_room" });
      const roomCode = (await host.take("room_created")).roomCode as string;
      const friend = await Client.open(newDeviceToken());
      const earlierGameIds = await existingGameIds();

      // The friend is only in the room while the match is being saved, so hold
      // that step open with a table lock from a separate connection. The save
      // succeeds once the lock is released, so only the host's drop can stop it.
      const lockPool = new Pool({ connectionString: database.databaseUrl, max: 1 });
      const lock = await lockPool.connect();
      try {
        await lock.query("BEGIN");
        await lock.query("LOCK TABLE games IN ACCESS EXCLUSIVE MODE");

        friend.send({ type: "join_room", roomCode });
        await Promise.all([host.take("room_joined"), friend.take("room_joined")]);
        await waitForBlockedQuery();

        // The host's phone loses its connection. A friend is already joining,
        // so the code is not held for the host: the room closes at once.
        await host.drop();
        expect(await friend.take("room_error")).toEqual({
          type: "room_error",
          message: "Host left the room.",
          code: "STATE_BLOCKED",
        });

        await lock.query("COMMIT");
      } finally {
        await lock.query("ROLLBACK").catch(() => undefined);
        lock.release();
        await lockPool.end();
      }

      // The saved game is set aside; the friend heard only that the host left.
      expect(await waitForNewGameStatus(earlierGameIds, "abandoned")).toBe("abandoned");
      await wait(300);
      expect(friend.received("room_error")).toEqual([]);
      expect(friend.received("opponent_disconnected")).toEqual([]);
      expect(friend.received("match_found")).toEqual([]);
      expect(friend.received("game_state")).toEqual([]);

      // The host cannot take the code back, and nobody else can use it.
      const returned = await Client.open(hostToken);
      returned.send({ type: "resume_room", roomCode });
      expect(await returned.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });
      const otherFriend = await Client.open(newDeviceToken());
      otherFriend.send({ type: "join_room", roomCode });
      expect(await otherFriend.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });

      // The friend is free to play someone else.
      const nextHost = await Client.open(newDeviceToken());
      nextHost.send({ type: "create_room" });
      const nextRoomCode = (await nextHost.take("room_created")).roomCode as string;
      friend.send({ type: "join_room", roomCode: nextRoomCode });
      await Promise.all([nextHost.take("match_found"), friend.take("match_found")]);
      expect(friend.received("opponent_disconnected")).toEqual([]);

      await Promise.all([friend.close(), returned.close(), otherFriend.close(), nextHost.close()]);
    }, TEST_TIMEOUT_MS);
  });

  describe("when the host's reconnect window ends before cleanup runs", () => {
    beforeAll(() =>
      startWebSocket(NO_CLEANUP_INTERVAL_MS, {
        friendRoomTtlMs: RECONNECT_ROOM_TTL_MS,
        hostReconnectGraceMs: HOST_RECONNECT_GRACE_MS,
      }),
    );

    it("still refuses both the friend and the returning host", async () => {
      const hostToken = newDeviceToken();
      const host = await Client.open(hostToken);
      host.send({ type: "create_room" });
      const roomCode = (await host.take("room_created")).roomCode as string;
      await host.drop();

      await wait(HOST_RECONNECT_GRACE_MS + 300);

      const lateHost = await Client.open(hostToken);
      lateHost.send({ type: "resume_room", roomCode });
      expect(await lateHost.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });

      const friend = await Client.open(newDeviceToken());
      friend.send({ type: "join_room", roomCode });
      expect(await friend.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });

      await Promise.all([friend.close(), lateHost.close()]);
    }, TEST_TIMEOUT_MS);
  });
  describe("when a player drops while the saved match is being marked active", () => {
    beforeAll(() => startWebSocket(ROOM_CLEANUP_INTERVAL_MS));

    it("does not tell the remaining queue player about the match, and keeps them queued", async () => {
      const earlierGameIds = await existingGameIds();
      const hold = await holdMarkActive();
      const stayer = await Client.open(newDeviceToken());
      const dropper = await Client.open(newDeviceToken());
      try {
        stayer.send({ type: "join_queue" });
        await stayer.take("queue_joined");
        dropper.send({ type: "join_queue" });
        await dropper.take("queue_joined");

        // The game row is saved; only marking it active is held up.
        await waitForBlockedQuery();
        expect(await newGameStatuses(earlierGameIds)).toEqual(["waiting"]);

        // One player's phone loses its connection during that step.
        await dropper.drop();
        await wait(500);
        expect(stayer.received("opponent_disconnected")).toEqual([]);
      } finally {
        await hold.release();
      }

      // The saved game is set aside, and the remaining player heard nothing.
      expect(await waitForNewGameStatus(earlierGameIds, "abandoned")).toBe("abandoned");
      await wait(300);
      expect(stayer.received("match_found")).toEqual([]);
      expect(stayer.received("game_state")).toEqual([]);
      expect(stayer.received("opponent_disconnected")).toEqual([]);
      expect(stayer.received("error")).toEqual([]);

      // They are still in the queue: the next player to arrive is matched with them.
      const next = await Client.open(newDeviceToken());
      next.send({ type: "join_queue" });
      const [stayerMatch, nextMatch] = await Promise.all([stayer.take("match_found"), next.take("match_found")]);
      expect(stayerMatch.gameId).toBe(nextMatch.gameId);
      expect(await stayer.take("game_state")).toMatchObject({ gameId: stayerMatch.gameId, status: "active" });
      expect(stayer.received("opponent_disconnected")).toEqual([]);

      await Promise.all([stayer.close(), next.close()]);
    }, TEST_TIMEOUT_MS);

    it("does not tell a friend room host about the match when the joining friend drops", async () => {
      const host = await Client.open(newDeviceToken());
      host.send({ type: "create_room" });
      const roomCode = (await host.take("room_created")).roomCode as string;
      const friend = await Client.open(newDeviceToken());
      const earlierGameIds = await existingGameIds();
      const hold = await holdMarkActive();
      let reopened: ServerMessage;
      try {
        friend.send({ type: "join_room", roomCode });
        await Promise.all([host.take("room_joined"), friend.take("room_joined")]);

        // The game row is saved; only marking it active is held up.
        await waitForBlockedQuery();
        expect(await newGameStatuses(earlierGameIds)).toEqual(["waiting"]);

        // The friend's phone loses its connection during that step.
        await friend.drop();
        reopened = await host.take("room_reopened");
      } finally {
        await hold.release();
      }

      // The saved game is set aside; the host only hears that the friend left.
      expect(await waitForNewGameStatus(earlierGameIds, "abandoned")).toBe("abandoned");
      await wait(300);
      expect(reopened).toMatchObject({ type: "room_reopened", roomCode, message: "Friend left the room." });
      expect(host.received("opponent_disconnected")).toEqual([]);
      expect(host.received("match_found")).toEqual([]);
      expect(host.received("game_state")).toEqual([]);
      expect(host.received("room_reopened")).toEqual([]);
      expect(host.received("room_error")).toEqual([]);

      // The host's code still works for the next friend.
      const nextFriend = await Client.open(newDeviceToken());
      nextFriend.send({ type: "join_room", roomCode });
      const [hostMatch, friendMatch] = await Promise.all([host.take("match_found"), nextFriend.take("match_found")]);
      expect(hostMatch.gameId).toBe(friendMatch.gameId);
      expect(host.received("opponent_disconnected")).toEqual([]);

      await Promise.all([host.close(), nextFriend.close()]);
    }, TEST_TIMEOUT_MS);

    it("tells a joining friend only that the host left when the host's connection drops", async () => {
      const hostToken = newDeviceToken();
      const host = await Client.open(hostToken);
      host.send({ type: "create_room" });
      const roomCode = (await host.take("room_created")).roomCode as string;
      const friend = await Client.open(newDeviceToken());
      const earlierGameIds = await existingGameIds();
      const hold = await holdMarkActive();
      try {
        friend.send({ type: "join_room", roomCode });
        await Promise.all([host.take("room_joined"), friend.take("room_joined")]);

        // The game row is saved and both players are in the game room; only
        // marking it active is held up.
        await waitForBlockedQuery();
        expect(await newGameStatuses(earlierGameIds)).toEqual(["waiting"]);

        // The host's phone loses its connection during that step. Leaving the
        // room and leaving the game both happen; the friend hears one of them.
        await host.drop();
        expect(await friend.take("room_error")).toEqual({
          type: "room_error",
          message: "Host left the room.",
          code: "STATE_BLOCKED",
        });
        await wait(300);
        expect(friend.received("opponent_disconnected")).toEqual([]);
      } finally {
        await hold.release();
      }

      // The saved game is set aside, and nothing else reaches the friend.
      expect(await waitForNewGameStatus(earlierGameIds, "abandoned")).toBe("abandoned");
      await wait(300);
      expect(friend.received("room_error")).toEqual([]);
      expect(friend.received("opponent_disconnected")).toEqual([]);
      expect(friend.received("match_found")).toEqual([]);
      expect(friend.received("game_state")).toEqual([]);
      expect(friend.received("error")).toEqual([]);

      // The code is gone, and the friend is free to play someone else.
      const returned = await Client.open(hostToken);
      returned.send({ type: "resume_room", roomCode });
      expect(await returned.take("room_error")).toMatchObject({ code: "ROOM_NOT_FOUND" });
      const nextHost = await Client.open(newDeviceToken());
      nextHost.send({ type: "create_room" });
      const nextRoomCode = (await nextHost.take("room_created")).roomCode as string;
      friend.send({ type: "join_room", roomCode: nextRoomCode });
      await Promise.all([nextHost.take("match_found"), friend.take("match_found")]);
      expect(friend.received("opponent_disconnected")).toEqual([]);

      await Promise.all([friend.close(), returned.close(), nextHost.close()]);
    }, TEST_TIMEOUT_MS);
  });
});

describe("Queue match being saved", () => {
  beforeAll(() => startWebSocket(ROOM_CLEANUP_INTERVAL_MS, { friendRoomTtlMs: RECONNECT_ROOM_TTL_MS }));

  it("keeps a player who searches again out of the queue and rooms, and matches them once", async () => {
    const earlierGameIds = await existingGameIds();
    // A friend's code for the re-searching player to try mid-save.
    const friendHost = await Client.open(newDeviceToken());
    friendHost.send({ type: "create_room" });
    const roomCode = (await friendHost.take("room_created")).roomCode as string;

    const searcher = await Client.open(newDeviceToken());
    const opponent = await Client.open(newDeviceToken());

    // Hold open the first save step (creating the game row) with a table lock
    // from a separate connection. The save succeeds once the lock is released.
    const lockPool = new Pool({ connectionString: database.databaseUrl, max: 1 });
    const lock = await lockPool.connect();
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE games IN ACCESS EXCLUSIVE MODE");

      searcher.send({ type: "join_queue" });
      await searcher.take("queue_joined");
      opponent.send({ type: "join_queue" });
      await opponent.take("queue_joined");
      await waitForBlockedQuery();

      // The app searches again (a double tap), and tries a room, while the
      // match is being saved.
      searcher.send({ type: "join_queue" });
      expect(await searcher.take("error")).toEqual({
        type: "error",
        message: "Already in queue",
        code: "ALREADY_IN_QUEUE",
      });
      searcher.send({ type: "create_room" });
      expect(await searcher.take("room_error")).toMatchObject({ code: "STATE_BLOCKED" });
      searcher.send({ type: "join_room", roomCode });
      expect(await searcher.take("room_error")).toMatchObject({ code: "STATE_BLOCKED" });
      expect(searcher.received("queue_joined")).toEqual([]);
      expect(friendHost.received("room_joined")).toEqual([]);

      await lock.query("COMMIT");
    } finally {
      await lock.query("ROLLBACK").catch(() => undefined);
      lock.release();
      await lockPool.end();
    }

    // The match goes ahead as normal.
    const [searcherMatch, opponentMatch] = await Promise.all([searcher.take("match_found"), opponent.take("match_found")]);
    expect(searcherMatch.gameId).toBe(opponentMatch.gameId);
    expect(await searcher.take("game_state")).toMatchObject({ gameId: searcherMatch.gameId, status: "active" });
    expect(await newGameStatuses(earlierGameIds)).toEqual(["active"]);

    // The searcher is not left in the queue: the next player to search waits
    // instead of being matched with them a second time.
    const next = await Client.open(newDeviceToken());
    next.send({ type: "join_queue" });
    await next.take("queue_joined");
    await wait(500);
    expect(next.received("match_found")).toEqual([]);
    expect(searcher.received("match_found")).toEqual([]);
    expect(searcher.received("room_created")).toEqual([]);
    expect(searcher.received("room_joined")).toEqual([]);
    expect(friendHost.received("room_joined")).toEqual([]);
    expect(await newGameStatuses(earlierGameIds)).toEqual(["active"]);

    next.send({ type: "leave_queue" });
    await next.take("queue_left");
    await Promise.all([friendHost.close(), searcher.close(), opponent.close(), next.close()]);
  }, TEST_TIMEOUT_MS);
});
