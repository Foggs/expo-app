import { WebSocketServer, WebSocket } from "ws";
import type { Server, IncomingMessage } from "http";
import { wsClientMessageSchema, type WsServerMessage, type WsClientMessage } from "@shared/protocol";
import { storage, type PlayerIdentity } from "./storage";
import { getSessionKey } from "./sessionIdentity";
import {
  createFriendHub,
  initialSocialState,
  type FriendHub,
  type FriendHubOptions,
  type SocialConnection,
} from "./friendHub";
import {
  createMatchHub,
  initialMatchState,
  type MatchConnection,
  type MatchHub,
  type MatchHubOptions,
} from "./matchHub";

/**
 * The game WebSocket: connections, origin checks, message size and rate
 * limits, heartbeat and authentication. Validated messages go to the match hub
 * (queue, rooms, games) and the friend hub (friends, presence, invites).
 *
 * Each call to setupWebSocket builds its own connections and hubs, and closing
 * the server disposes them, so a restarted server starts clean.
 */

const MAX_MESSAGE_SIZE = 512 * 1024; // 512KB
const HEARTBEAT_INTERVAL = 30_000;
const MAX_CONTROL_MESSAGES_PER_MINUTE = 300;
const MAX_DRAW_MESSAGES_PER_MINUTE = 1_200;
const MATCHMAKING_SWEEP_INTERVAL_MS = 10_000;
const RATE_LIMIT_WINDOW = 60_000;
const RATE_LIMIT_DIAGNOSTIC_INTERVAL = 10_000;
const DEFAULT_ROOM_CLEANUP_INTERVAL_MS = 60_000;
const MAX_CONNECTIONS = 500;
const MAX_PENDING_AUTH_MESSAGES = 20;

interface PlayerConnection extends SocialConnection, MatchConnection {
  ws: WebSocket;
  id: string;
  playerName: string;
  /** Canonical player key: the Game Center account key once linked, otherwise the device key. */
  sessionKey: string;
  /** Every key whose history (games, blocks) belongs to this player. */
  playerKeys: string[];
  authState: "none" | "pending" | "done";
  /** One-way key of the device token this connection authenticated with. */
  deviceKey: string;
  /** Set when a link changed this player's identity while authentication was resolving. */
  identityStale: boolean;
  /** Messages received while authentication is resolving, replayed in order. */
  pendingMessages: WsClientMessage[];
  gameId: string | null;
  isAlive: boolean;
  messageCount: number;
  drawMessageCount: number;
  droppedControlMessages: number;
  droppedDrawMessages: number;
  lastRateLimitLogAt: number;
  rateLimitReset: number;
}

/** One running WebSocket server and everything it holds. */
interface SocketServer {
  connections: Map<string, PlayerConnection>;
  friendHub: FriendHub;
  matchHub: MatchHub<PlayerConnection>;
}

/** Servers currently running; normally exactly one. */
const runningServers = new Set<SocketServer>();

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substr(2, 9);
}

function generatePlayerName(): string {
  const adjectives = ["Swift", "Bold", "Clever", "Daring", "Eager", "Fierce", "Gentle", "Happy", "Keen", "Lively", "Mighty", "Noble"];
  const nouns = ["Artist", "Painter", "Sketcher", "Drawer", "Creator", "Doodler", "Crafter", "Maker", "Scriber", "Designer"];
  const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
  const noun = nouns[Math.floor(Math.random() * nouns.length)];
  const num = Math.floor(Math.random() * 100);
  return `${adj}${noun}${num}`;
}

function isOpen(conn: PlayerConnection): boolean {
  return conn.ws.readyState === WebSocket.OPEN;
}

function sendMessage(conn: PlayerConnection, message: WsServerMessage): void {
  if (conn.ws.readyState === WebSocket.OPEN) {
    try {
      conn.ws.send(JSON.stringify(message));
    } catch (err) {
      console.warn(
        `[WS] Failed to send "${message.type}" to ${conn.playerName ?? conn.id}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}

type RateLimitBucket = "control" | "draw";

function maybeLogRateLimitDiagnostics(
  conn: PlayerConnection,
  now: number,
  force = false,
): void {
  if (process.env.NODE_ENV === "production") return;
  if (!force && now - conn.lastRateLimitLogAt < RATE_LIMIT_DIAGNOSTIC_INTERVAL) {
    return;
  }
  if (conn.droppedControlMessages === 0 && conn.droppedDrawMessages === 0) {
    return;
  }

  console.warn(
    `[ws-rate-limit] ${conn.playerName} throttled messages: draw=${conn.droppedDrawMessages}, control=${conn.droppedControlMessages}`,
  );
  conn.droppedControlMessages = 0;
  conn.droppedDrawMessages = 0;
  conn.lastRateLimitLogAt = now;
}

function resetRateLimitWindowIfNeeded(conn: PlayerConnection, now: number): void {
  if (now <= conn.rateLimitReset) return;
  maybeLogRateLimitDiagnostics(conn, now, true);
  conn.messageCount = 0;
  conn.drawMessageCount = 0;
  conn.rateLimitReset = now + RATE_LIMIT_WINDOW;
}

function isRateLimited(conn: PlayerConnection, bucket: RateLimitBucket): boolean {
  const now = Date.now();
  resetRateLimitWindowIfNeeded(conn, now);

  if (bucket === "draw") {
    conn.drawMessageCount++;
    if (conn.drawMessageCount > MAX_DRAW_MESSAGES_PER_MINUTE) {
      conn.droppedDrawMessages++;
      maybeLogRateLimitDiagnostics(conn, now);
      return true;
    }
    return false;
  }

  conn.messageCount++;
  if (conn.messageCount > MAX_CONTROL_MESSAGES_PER_MINUTE) {
    conn.droppedControlMessages++;
    maybeLogRateLimitDiagnostics(conn, now);
    return true;
  }

  return false;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.startsWith("10.") ||
    hostname.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)
  );
}

function parseConfiguredHostname(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  try {
    if (/^https?:\/\//i.test(trimmed)) {
      return new URL(trimmed).hostname;
    }
    return new URL(`https://${trimmed}`).hostname;
  } catch {
    return null;
  }
}

function validateOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // Allow connections without origin (native apps)

  let hostname: string;
  try {
    hostname = new URL(origin).hostname;
  } catch {
    return false;
  }

  if (hostname === "localhost" || hostname === "127.0.0.1") {
    return true;
  }

  if (
    process.env.NODE_ENV !== "production" &&
    isPrivateOrLocalHostname(hostname)
  ) {
    return true;
  }

  if (
    process.env.NODE_ENV !== "production" &&
    (hostname.endsWith(".ngrok-free.dev") || hostname.endsWith(".ngrok.io"))
  ) {
    return true;
  }

  const publicDomain = process.env.EXPO_PUBLIC_DOMAIN;
  if (publicDomain) {
    const configuredHost = parseConfiguredHostname(publicDomain);
    if (configuredHost && (hostname === configuredHost || hostname.endsWith("." + configuredHost))) {
      return true;
    }
  }

  if (process.env.REPLIT_DEV_DOMAIN) {
    const devDomain = process.env.REPLIT_DEV_DOMAIN;
    if (hostname === devDomain || hostname.endsWith("." + devDomain)) {
      return true;
    }
  }

  if (process.env.REPLIT_DOMAINS) {
    const domains = process.env.REPLIT_DOMAINS.split(",").map(d => d.trim());
    for (const domain of domains) {
      if (hostname === domain || hostname.endsWith("." + domain)) return true;
    }
  }

  return false;
}

function handleMessage(server: SocketServer, conn: PlayerConnection, data: Buffer | ArrayBuffer | Buffer[]): void {
  let raw: string;
  try {
    raw = data.toString();
  } catch {
    if (isRateLimited(conn, "control")) return;
    sendMessage(conn, { type: "error", message: "Invalid message encoding", code: "INVALID_ENCODING" });
    return;
  }

  if (raw.length > MAX_MESSAGE_SIZE) {
    sendMessage(conn, { type: "error", message: "Message too large", code: "MESSAGE_TOO_LARGE" });
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (isRateLimited(conn, "control")) return;
    sendMessage(conn, { type: "error", message: "Invalid JSON", code: "INVALID_JSON" });
    return;
  }

  const result = wsClientMessageSchema.safeParse(parsed);
  if (!result.success) {
    if (isRateLimited(conn, "control")) return;
    sendMessage(conn, {
      type: "error",
      message: "Invalid message format",
      code: "VALIDATION_FAILED",
    });
    return;
  }

  const msg: WsClientMessage = result.data;
  const rateLimitBucket: RateLimitBucket =
    msg.type === "draw_stroke" ? "draw" : "control";
  if (isRateLimited(conn, rateLimitBucket)) {
    if (rateLimitBucket === "control") {
      sendMessage(conn, {
        type: "error",
        message: "Rate limited, slow down",
        code: "RATE_LIMITED",
      });
    }
    return;
  }

  if (msg.type === "authenticate") {
    if (conn.authState !== "none") {
      sendMessage(conn, { type: "error", message: "Session is already authenticated", code: "ALREADY_AUTHENTICATED" });
      return;
    }
    const deviceKey = getSessionKey(msg.sessionToken);
    if (!deviceKey) {
      conn.ws.close(1008, "Valid device session required");
      return;
    }
    conn.authState = "pending";
    conn.deviceKey = deviceKey;
    void authenticateConnection(server, conn, deviceKey);
    return;
  }

  if (conn.authState === "pending") {
    if (conn.pendingMessages.length >= MAX_PENDING_AUTH_MESSAGES) {
      conn.ws.close(1008, "Too many messages before authentication finished");
      return;
    }
    conn.pendingMessages.push(msg);
    return;
  }

  if (conn.authState !== "done") {
    conn.ws.close(1008, "Authenticate before sending game actions");
    return;
  }

  dispatchMessage(server, conn, msg);
}

/**
 * Resolves the device key to its player (a linked Game Center account or the
 * device itself), then replays any messages that arrived meanwhile.
 */
async function authenticateConnection(server: SocketServer, conn: PlayerConnection, deviceKey: string): Promise<void> {
  try {
    let identity = await storage.resolvePlayerIdentity(deviceKey);
    while (conn.identityStale) {
      conn.identityStale = false;
      identity = await storage.resolvePlayerIdentity(deviceKey);
    }
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    conn.sessionKey = identity.playerKey;
    conn.playerKeys = identity.aliasKeys;
    conn.gameCenterPlayerId = identity.gameCenterPlayerId ?? null;
    conn.authState = "done";
  } catch (error) {
    console.error("Could not resolve player identity:", error instanceof Error ? error.message : error);
    conn.pendingMessages = [];
    if (conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.close(1011, "Could not verify session");
    }
    return;
  }
  const queued = conn.pendingMessages;
  conn.pendingMessages = [];
  for (const queuedMessage of queued) {
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    dispatchMessage(server, conn, queuedMessage);
  }
}

function dispatchMessage(server: SocketServer, conn: PlayerConnection, msg: WsClientMessage): void {
  const { matchHub, friendHub } = server;
  switch (msg.type) {
    case "ping":
      sendMessage(conn, { type: "pong" });
      break;
    case "join_queue":
      void matchHub.joinQueue(conn);
      break;
    case "leave_queue":
      matchHub.leaveQueue(conn);
      break;
    case "create_room":
      matchHub.createRoom(conn);
      break;
    case "join_room":
      void matchHub.joinRoom(conn, msg.roomCode);
      break;
    case "resume_room":
      void matchHub.resumeRoom(conn, msg.roomCode);
      break;
    case "release_room":
      matchHub.releaseRoom(conn, msg.roomCode);
      break;
    case "leave_room":
      matchHub.leaveRoom(conn);
      break;
    case "draw_stroke":
      matchHub.drawStroke(conn, msg.stroke);
      break;
    case "draw_undo":
      matchHub.drawUndo(conn);
      break;
    case "draw_clear":
      matchHub.drawClear(conn);
      break;
    case "submit_turn":
      void matchHub.submitTurn(conn, msg.strokes);
      break;
    case "request_game_state":
      matchHub.requestGameState(conn);
      break;
    case "set_friends":
      void friendHub.setFriends(conn, msg.friendIds);
      break;
    case "invite_friend":
      void friendHub.inviteFriend(conn, msg.playerId);
      break;
    case "respond_invite":
      void friendHub.respondToInvite(conn, msg.inviteId, msg.accept);
      break;
    case "cancel_invite":
      friendHub.cancelInvite(conn, msg.inviteId);
      break;
    case "set_visibility":
      void friendHub.setVisibility(conn, msg.visibility);
      break;
    case "find_rematch_friend":
      void friendHub.findRematchFriend(conn, msg.opponentPlayerId);
      break;
  }
}

/**
 * Applies a new Game Center link to open connections, so a player who links
 * while connected (or is connected on another of their devices) is matched
 * and block-checked as the account straight away, without reconnecting.
 */
export function applyLinkedIdentity(deviceKey: string, identity: PlayerIdentity): void {
  for (const server of runningServers) {
    for (const conn of server.connections.values()) {
      if (conn.authState === "pending") {
        // Its lookup may have read the links before this one was committed.
        conn.identityStale = true;
        continue;
      }
      if (conn.authState !== "done") continue;
      if (conn.deviceKey !== deviceKey && !identity.aliasKeys.includes(conn.sessionKey)) continue;
      conn.sessionKey = identity.playerKey;
      conn.playerKeys = identity.aliasKeys;
      conn.gameCenterPlayerId = identity.gameCenterPlayerId ?? null;
    }
  }
}

/** Hides two players from each other's friend lists and closes invites between them. */
export function applyPlayerBlock(firstKeys: string[], secondKeys: string[]): void {
  for (const server of runningServers) server.friendHub.applyBlock(firstKeys, secondKeys);
}

export type WebSocketOptions = FriendHubOptions & MatchHubOptions & {
  /** How often expired rooms are closed. Defaults to 60 s. */
  roomCleanupIntervalMs?: number;
};

export function setupWebSocket(server: Server, options: WebSocketOptions = {}): WebSocketServer {
  const roomCleanupIntervalMs = options.roomCleanupIntervalMs ?? DEFAULT_ROOM_CLEANUP_INTERVAL_MS;
  const connections = new Map<string, PlayerConnection>();
  // Created below; the friend hub's invite rooms live in the match hub.
  let matchHub: MatchHub<PlayerConnection> | null = null;
  const friendHub = createFriendHub(
    {
      connections: () => connections.values(),
      isOpen: (conn) => isOpen(conn as PlayerConnection),
      send: (conn, message) => sendMessage(conn as PlayerConnection, message),
      createInviteRoom: (firstPlayerKey, secondPlayerKey) =>
        matchHub?.createInviteRoom(firstPlayerKey, secondPlayerKey) ?? null,
      storage,
    },
    options,
  );
  matchHub = createMatchHub<PlayerConnection>(
    {
      getConnection: (id) => connections.get(id),
      isOpen,
      send: sendMessage,
      playersChanged: (playerKeys) => friendHub.playersChanged(playerKeys),
      storage,
    },
    options,
  );
  const instance: SocketServer = { connections, friendHub, matchHub };
  runningServers.add(instance);

  function cleanupConnection(connId: string): void {
    const conn = connections.get(connId);
    if (!conn) return;
    instance.matchHub.disconnect(conn);
    connections.delete(connId);
    if (conn.friendIds) friendHub.playersChanged([conn.sessionKey]);
  }

  const wss = new WebSocketServer({
    server,
    path: "/ws",
    maxPayload: MAX_MESSAGE_SIZE,
    verifyClient: (info: { origin: string; req: IncomingMessage }, callback: (result: boolean, code?: number, message?: string) => void) => {
      if (!validateOrigin(info.origin)) {
        console.warn(`WebSocket connection rejected: invalid origin ${info.origin}`);
        callback(false, 403, "Forbidden");
        return;
      }
      callback(true);
    },
  });

  const heartbeatTimer = setInterval(() => {
    for (const [connId, conn] of connections) {
      if (!conn.isAlive) {
        console.log(`Heartbeat timeout: ${conn.playerName}`);
        conn.ws.terminate();
        cleanupConnection(connId);
        continue;
      }
      conn.isAlive = false;
      try {
        conn.ws.ping();
      } catch {
        conn.ws.terminate();
        cleanupConnection(connId);
      }
    }
  }, HEARTBEAT_INTERVAL);
  const matchmakingTimer = setInterval(() => instance.matchHub.sweepQueue(), MATCHMAKING_SWEEP_INTERVAL_MS);
  const roomCleanupTimer = setInterval(() => instance.matchHub.sweepRooms(), roomCleanupIntervalMs);

  wss.on("connection", (ws: WebSocket) => {
    if (connections.size >= MAX_CONNECTIONS) {
      console.warn(`Connection rejected: max connections (${MAX_CONNECTIONS}) reached`);
      ws.close(1013, "Server at capacity");
      return;
    }

    const now = Date.now();
    const connId = generateId();
    const conn: PlayerConnection = {
      ws,
      id: connId,
      playerName: generatePlayerName(),
      sessionKey: "",
      playerKeys: [],
      authState: "none",
      deviceKey: "",
      identityStale: false,
      pendingMessages: [],
      ...initialMatchState(now),
      ...initialSocialState(),
      isAlive: true,
      messageCount: 0,
      drawMessageCount: 0,
      droppedControlMessages: 0,
      droppedDrawMessages: 0,
      lastRateLimitLogAt: now,
      rateLimitReset: now + RATE_LIMIT_WINDOW,
    };

    connections.set(connId, conn);
    console.log(`WebSocket connected: ${conn.playerName} (${connId})`);

    ws.on("pong", () => {
      conn.isAlive = true;
    });

    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
      handleMessage(instance, conn, data);
    });

    ws.on("close", () => {
      console.log(`WebSocket disconnected: ${conn.playerName} (${connId})`);
      cleanupConnection(connId);
    });

    ws.on("error", (err: Error) => {
      console.error(`WebSocket error for ${conn.playerName}:`, err.message);
      cleanupConnection(connId);
    });
  });

  wss.on("error", (err: Error) => {
    console.error("WebSocket server error:", err);
  });

  wss.on("close", () => {
    clearInterval(heartbeatTimer);
    clearInterval(matchmakingTimer);
    clearInterval(roomCleanupTimer);
    runningServers.delete(instance);
    // Players still connected would otherwise talk to hubs that no longer exist.
    for (const conn of connections.values()) conn.ws.terminate();
    friendHub.closeAll();
    instance.matchHub.dispose();
    connections.clear();
  });

  console.log("WebSocket server ready on /ws");
  return wss;
}
