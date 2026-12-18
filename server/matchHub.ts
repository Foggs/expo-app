import { randomInt } from "crypto";
import type { GameStatus, PlayerRole, WsClientMessage, WsServerMessage } from "@shared/protocol";
import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  ROOM_EXPIRED_WAITING_MESSAGE,
  HOST_RECONNECT_GRACE_MS,
  HOST_RECONNECTING_MESSAGE,
  ROOM_LOST_ON_DISCONNECT_MESSAGE,
  isValidRoomCode,
} from "@shared/friendRoom";
import type { IStorage } from "./storage";

/**
 * Matchmaking, friend rooms and active games: everything a player does
 * between connecting and finishing a match.
 *
 * One hub instance owns the queue, the rooms, the games and their locks, so a
 * new instance (a server restart, or a test) always starts clean. The socket
 * server feeds it validated messages and dropped connections; the hub answers
 * through `deps.send`. Storage and the clock are injected, so the races below
 * can be tested without a real server or database.
 *
 * Ordering rules:
 * - Joining and resuming a room run one at a time per room code (room lock).
 * - Releasing a room deliberately skips the room lock: a join holding it may be
 *   saving a match that the release must stop.
 * - Turn submissions run one at a time per game (game lock).
 */

/** The connection fields the match hub reads and maintains. */
export interface MatchConnection {
  id: string;
  playerName: string;
  /** Canonical player key: the Game Center account key once linked, otherwise the device key. */
  sessionKey: string;
  /** Every key whose history (games, blocks) belongs to this player. */
  playerKeys: string[];
  gameId: string | null;
  playerRole: PlayerRole | null;
  friendRoomCode: string | null;
  /** When the player last joined the matchmaking queue. */
  joinedAt: number;
  roomJoinAttempts: number;
  roomJoinReset: number;
}

export type MatchHubStorage = Pick<IStorage, "createGame" | "updateGame" | "createTurn" | "arePlayersBlocked">;

export type MatchHubDeps<C extends MatchConnection> = {
  /** The connection with this id, if it is still registered. */
  getConnection(id: string): C | undefined;
  isOpen(conn: C): boolean;
  send(conn: C, message: WsServerMessage): void;
  /** Called when players start or stop playing, so friends see their new status. */
  playersChanged(playerKeys: string[]): void;
  storage: MatchHubStorage;
  /** Current time in ms. Defaults to Date.now. */
  now?: () => number;
  /** A random room code. Defaults to a cryptographically random code. */
  generateRoomCode?: () => string;
};

export type MatchHubOptions = {
  /** How long a room-code room waits for a friend. Defaults to 10 minutes. */
  friendRoomTtlMs?: number;
  /** How long a room reserved by an accepted invite waits for both players. Defaults to 60 s. */
  inviteRoomTtlMs?: number;
  /** How long a room code waits for its host to reconnect after a dropped connection. Defaults to 30 s. */
  hostReconnectGraceMs?: number;
};

type LiveStroke = Extract<WsClientMessage, { type: "draw_stroke" }>["stroke"];
type TurnStrokes = Extract<WsClientMessage, { type: "submit_turn" }>["strokes"];

interface GameRoom<C> {
  gameId: string;
  player1: C | null;
  player2: C | null;
  matchType: "queue" | "friend";
  currentRound: number;
  currentPlayer: PlayerRole;
  totalRounds: number;
  status: GameStatus;
  completedAt: number | null;
  /**
   * True while the match is still being saved, before either player has been
   * sent match_found. A player who goes meanwhile ends the game silently, and
   * the save step marks the saved game abandoned once it finishes.
   */
  starting: boolean;
}

interface FriendRoom {
  roomCode: string;
  /** Null for a room reserved by an accepted invite until the first player arrives. */
  hostId: string | null;
  guestId: string | null;
  /** Set for invite rooms: only these accounts may join. */
  allowedPlayerKeys: string[] | null;
  /**
   * The player who created a room code. Only code rooms have one, and only
   * this player may take the room back after their connection drops.
   */
  hostPlayerKey: string | null;
  /** While the host is reconnecting: when the room closes if they have not returned. */
  hostReconnectDeadline: number | null;
  createdAt: number;
  expiresAt: number;
}

const DEFAULT_FRIEND_ROOM_TTL_MS = 10 * 60_000;
const DEFAULT_INVITE_ROOM_TTL_MS = 60_000;
const MATCHMAKING_TIMEOUT_MS = 120_000;
const FINISHED_GAME_CLEANUP_DELAY_MS = 120_000;
const MAX_ROOM_CODE_ATTEMPTS = 25;
const MAX_ROOM_JOINS_PER_MINUTE = 10;
const ROOM_JOIN_WINDOW_MS = 60_000;
const TOTAL_ROUNDS = 3;
const STROKE_PATH_PATTERN = /^[MLml\d\s,.\-]+$/;
const STROKE_COLOR_PATTERN = /^#[0-9A-Fa-f]{3,8}$|^[a-zA-Z]+$/;

/** Thrown when a match stopped being wanted while it was being saved. */
class MatchCancelledError extends Error {
  constructor() {
    super("Match cancelled while it was being saved");
    this.name = "MatchCancelledError";
  }
}

function randomRoomCode(): string {
  let code = "";
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_CODE_ALPHABET[randomInt(ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

function otherRoleOf(role: PlayerRole): PlayerRole {
  return role === "player1" ? "player2" : "player1";
}

/** Initial match fields for a new connection. */
export function initialMatchState(now: number): Pick<
  MatchConnection,
  "gameId" | "playerRole" | "friendRoomCode" | "joinedAt" | "roomJoinAttempts" | "roomJoinReset"
> {
  return {
    gameId: null,
    playerRole: null,
    friendRoomCode: null,
    joinedAt: now,
    roomJoinAttempts: 0,
    roomJoinReset: now + ROOM_JOIN_WINDOW_MS,
  };
}

export type MatchHub<C extends MatchConnection> = ReturnType<typeof createMatchHub<C>>;

export function createMatchHub<C extends MatchConnection>(deps: MatchHubDeps<C>, options: MatchHubOptions = {}) {
  const friendRoomTtlMs = options.friendRoomTtlMs ?? DEFAULT_FRIEND_ROOM_TTL_MS;
  const inviteRoomTtlMs = options.inviteRoomTtlMs ?? DEFAULT_INVITE_ROOM_TTL_MS;
  const hostReconnectGraceMs = options.hostReconnectGraceMs ?? HOST_RECONNECT_GRACE_MS;
  const now = deps.now ?? Date.now;
  const generateRoomCode = deps.generateRoomCode ?? randomRoomCode;
  const { storage, send } = deps;

  const matchmakingQueue: string[] = [];
  /**
   * Players taken from the queue whose match is being saved. A player who
   * leaves the queue meanwhile is removed, so a cancelled match does not put
   * them back.
   */
  const queueMatchesStarting = new Set<string>();
  const gameRooms = new Map<string, GameRoom<C>>();
  const friendRooms = new Map<string, FriendRoom>();
  const gameLocks = new Map<string, Promise<void>>();
  const roomLocks = new Map<string, Promise<void>>();
  let isMatchmaking = false;
  let matchmakingPending = false;
  let disposed = false;

  /** Runs `fn` after every earlier call with the same key has finished. */
  function withLock(locks: Map<string, Promise<void>>, key: string, fn: () => Promise<void>): Promise<void> {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn).catch((err) => {
      console.error(`[Lock] Error for key ${key}:`, err instanceof Error ? err.message : err);
    });
    locks.set(key, next);
    void next.finally(() => {
      if (locks.get(key) === next) locks.delete(key);
    });
    return next;
  }

  function getOpenConnection(connId: string | null | undefined): C | null {
    if (!connId) return null;
    const conn = deps.getConnection(connId);
    if (!conn || !deps.isOpen(conn)) return null;
    return conn;
  }

  function roomError(
    conn: C,
    code: Extract<WsServerMessage, { type: "room_error" }>["code"],
    message: string,
  ): void {
    send(conn, { type: "room_error", message, code });
  }

  function notInGame(conn: C): boolean {
    if (conn.gameId && conn.playerRole) return false;
    send(conn, { type: "error", message: "Not in a game", code: "NOT_IN_GAME" });
    return true;
  }

  // -------------------------------------------------------------------------
  // Queue
  // -------------------------------------------------------------------------

  function removeFromQueue(connId: string): void {
    const idx = matchmakingQueue.indexOf(connId);
    if (idx !== -1) matchmakingQueue.splice(idx, 1);
  }

  /**
   * While a player's queue match is being saved they are in neither the queue
   * nor a game yet, so requests to search again or enter a room are refused:
   * accepting them would leave the player both playing and waiting.
   */
  function refuseIfQueueMatchStarting(conn: C, reply: "queue" | "room"): boolean {
    if (!queueMatchesStarting.has(conn.id)) return false;
    if (reply === "queue") {
      send(conn, { type: "error", message: "Already in queue", code: "ALREADY_IN_QUEUE" });
    } else {
      roomError(conn, "STATE_BLOCKED", "Your match is starting.");
    }
    return true;
  }

  /** A player whose queue match was cancelled mid-save, still connected and still wanting a match. */
  function canReturnToQueue(player: C): boolean {
    return (
      getOpenConnection(player.id) === player &&
      queueMatchesStarting.has(player.id) &&
      !player.gameId &&
      !player.friendRoomCode &&
      !matchmakingQueue.includes(player.id)
    );
  }

  /** Resolves once this round of matchmaking (and any it triggered meanwhile) is done. */
  async function attemptMatchmaking(): Promise<void> {
    if (isMatchmaking) {
      matchmakingPending = true;
      return;
    }
    isMatchmaking = true;
    try {
      do {
        matchmakingPending = false;
        while (matchmakingQueue.length >= 2 && !disposed) {
          let selectedPair: [number, number, C, C] | null = null;
          const staleIds = matchmakingQueue.filter((id) => !getOpenConnection(id));
          for (const staleId of staleIds) removeFromQueue(staleId);
          const available = matchmakingQueue
            .map((id, index) => ({ id, index, conn: getOpenConnection(id) }))
            .filter((entry): entry is { id: string; index: number; conn: C } => Boolean(entry.conn));

          for (let i = 0; i < available.length && !selectedPair; i++) {
            for (let j = i + 1; j < available.length; j++) {
              const first = available[i].conn;
              const second = available[j].conn;
              if (first.sessionKey === second.sessionKey) continue;
              if (await storage.arePlayersBlocked(first.playerKeys, second.playerKeys)) continue;
              selectedPair = [available[i].index, available[j].index, first, second];
              break;
            }
          }

          if (!selectedPair) break;
          const [firstIndex, secondIndex, p1, p2] = selectedPair;
          matchmakingQueue.splice(secondIndex, 1);
          matchmakingQueue.splice(firstIndex, 1);

          queueMatchesStarting.add(p1.id);
          queueMatchesStarting.add(p2.id);
          try {
            // Either player may drop or leave the queue while the match is saved.
            const bothStillWaiting = () =>
              getOpenConnection(p1.id) === p1 &&
              getOpenConnection(p2.id) === p2 &&
              queueMatchesStarting.has(p1.id) &&
              queueMatchesStarting.has(p2.id);
            const gameId = await startGameForPlayers(p1, p2, "queue", bothStillWaiting);
            console.log(`Match created: ${p1.playerName} vs ${p2.playerName} (game ${gameId})`);
          } catch (err) {
            if (err instanceof MatchCancelledError) {
              // Whoever is still waiting goes back to the front of the queue,
              // never having heard of this match.
              const requeued = [p1, p2].filter(canReturnToQueue);
              for (const player of requeued.reverse()) matchmakingQueue.unshift(player.id);
              console.log(`Match ${p1.playerName} vs ${p2.playerName} cancelled while saving; requeued ${requeued.length}`);
              continue;
            }
            console.error("Failed to create match:", err);
            for (const player of [p2, p1]) {
              if (!matchmakingQueue.includes(player.id)) matchmakingQueue.unshift(player.id);
            }
            break;
          } finally {
            queueMatchesStarting.delete(p1.id);
            queueMatchesStarting.delete(p2.id);
          }
        }
      } while (matchmakingPending);
    } finally {
      isMatchmaking = false;
      matchmakingPending = false;
    }
  }

  function joinQueue(conn: C): Promise<void> {
    if (conn.gameId) {
      send(conn, { type: "error", message: "Already in a game", code: "ALREADY_IN_GAME" });
      return Promise.resolve();
    }
    if (conn.friendRoomCode) {
      roomError(conn, "STATE_BLOCKED", "Leave your friend room before queueing.");
      return Promise.resolve();
    }
    if (refuseIfQueueMatchStarting(conn, "queue")) return Promise.resolve();
    if (matchmakingQueue.includes(conn.id)) {
      send(conn, { type: "error", message: "Already in queue", code: "ALREADY_IN_QUEUE" });
      return Promise.resolve();
    }
    conn.joinedAt = now();
    matchmakingQueue.push(conn.id);
    send(conn, { type: "queue_joined", position: matchmakingQueue.length });
    console.log(`${conn.playerName} joined queue (position ${matchmakingQueue.length})`);
    return attemptMatchmaking();
  }

  function leaveQueue(conn: C): void {
    removeFromQueue(conn.id);
    queueMatchesStarting.delete(conn.id);
    send(conn, { type: "queue_left" });
  }

  /** Drops closed connections from the queue and tells players who waited too long. */
  function sweepQueue(): void {
    const time = now();
    for (let i = matchmakingQueue.length - 1; i >= 0; i--) {
      const conn = getOpenConnection(matchmakingQueue[i]);
      if (!conn) {
        matchmakingQueue.splice(i, 1);
        continue;
      }
      if (time - conn.joinedAt > MATCHMAKING_TIMEOUT_MS) {
        matchmakingQueue.splice(i, 1);
        send(conn, { type: "error", message: "Matchmaking timed out", code: "MATCHMAKING_TIMEOUT" });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Starting and abandoning games
  // -------------------------------------------------------------------------

  /**
   * `stillWanted` is checked after each save step: saving takes time, and a
   * player may leave meanwhile. If it returns false, or either player dropped or
   * left the game while it was being saved, the saved game is marked abandoned,
   * nobody is told about the match, and MatchCancelledError is thrown.
   */
  async function startGameForPlayers(
    player1: C,
    player2: C,
    matchType: "queue" | "friend",
    stillWanted: () => boolean = () => true,
  ): Promise<string> {
    removeFromQueue(player1.id);
    removeFromQueue(player2.id);

    let gameId: string | null = null;

    try {
      const game = await storage.createGame(undefined, player1.sessionKey, player2.sessionKey);
      gameId = game.id;
      if (disposed || !stillWanted()) throw new MatchCancelledError();

      const room: GameRoom<C> = {
        gameId,
        player1,
        player2,
        matchType,
        currentRound: 1,
        currentPlayer: "player1",
        totalRounds: TOTAL_ROUNDS,
        status: "active",
        completedAt: null,
        starting: true,
      };

      gameRooms.set(gameId, room);

      player1.gameId = gameId;
      player1.playerRole = "player1";
      player2.gameId = gameId;
      player2.playerRole = "player2";

      await storage.updateGame(gameId, { status: "active" });
      // A player who dropped or left during that write already ended the game
      // (silently, as it was still starting): it is no longer in gameRooms.
      const bothStillInGame =
        gameRooms.get(gameId) === room &&
        room.player1 === player1 &&
        room.player2 === player2 &&
        player1.gameId === gameId &&
        player2.gameId === gameId;
      if (disposed || !bothStillInGame || !stillWanted()) throw new MatchCancelledError();
      room.starting = false;
      deps.playersChanged([player1.sessionKey, player2.sessionKey]);
    } catch (err) {
      // Roll back in-memory state so players are not left in a ghost game.
      if (gameId) gameRooms.delete(gameId);
      for (const player of [player1, player2]) {
        if (player.gameId === gameId) {
          player.gameId = null;
          player.playerRole = null;
        }
      }
      if (gameId) {
        // Nobody was told about this game; make sure it is not left looking
        // like it is waiting or in play.
        const cancelledGameId = gameId;
        storage.updateGame(cancelledGameId, { status: "abandoned" }).catch((updateErr) => {
          console.error(`Failed to mark cancelled game ${cancelledGameId} as abandoned:`, updateErr);
        });
      }
      throw err;
    }

    send(player1, {
      type: "match_found",
      gameId,
      playerRole: "player1",
      opponentName: player2.playerName,
      opponentPlayerId: player2.sessionKey,
      matchType,
    });
    send(player2, {
      type: "match_found",
      gameId,
      playerRole: "player2",
      opponentName: player1.playerName,
      opponentPlayerId: player1.sessionKey,
      matchType,
    });

    const initialState: WsServerMessage = {
      type: "game_state",
      gameId,
      currentRound: 1,
      currentPlayer: "player1",
      totalRounds: TOTAL_ROUNDS,
      status: "active",
    };
    send(player1, initialState);
    send(player2, initialState);

    return gameId;
  }

  function abandonGame(conn: C, notifyOtherPlayer = true): void {
    if (!conn.gameId || !conn.playerRole) return;

    const gameId = conn.gameId;
    const playerRole = conn.playerRole;

    conn.gameId = null;
    conn.playerRole = null;

    const room = gameRooms.get(gameId);
    if (!room) return;

    const otherRole = otherRoleOf(playerRole);
    const otherConn = room[otherRole];
    // Nobody has been told about a match that is still being saved.
    const shouldNotifyOpponent = notifyOtherPlayer && !room.starting && room.status !== "completed";

    room[playerRole] = null;

    if (shouldNotifyOpponent && otherConn) {
      send(otherConn, { type: "opponent_disconnected" });
    }

    if (otherConn) {
      otherConn.gameId = null;
      otherConn.playerRole = null;
      room[otherRole] = null;
    }

    if (room.status !== "completed" && room.status !== "abandoned") {
      room.status = "abandoned";
      room.completedAt = now();
      // While the match is still being saved, the save step marks the game
      // abandoned after its own write, so that write cannot land afterwards.
      if (!room.starting) {
        storage.updateGame(gameId, { status: "abandoned" }).catch((err) => {
          console.error(`Failed to mark game ${gameId} as abandoned:`, err);
        });
      }
    }

    gameRooms.delete(gameId);
    deps.playersChanged([conn.sessionKey, otherConn?.sessionKey ?? ""]);
  }

  /** Detaches both players from a finished game and forgets it. */
  function releaseFinishedGame(gameId: string, room: GameRoom<C>): void {
    if (room.player1) {
      room.player1.gameId = null;
      room.player1.playerRole = null;
    }
    if (room.player2) {
      room.player2.gameId = null;
      room.player2.playerRole = null;
    }
    gameRooms.delete(gameId);
    deps.playersChanged([room.player1?.sessionKey ?? "", room.player2?.sessionKey ?? ""]);
  }

  // -------------------------------------------------------------------------
  // Friend rooms
  // -------------------------------------------------------------------------

  function generateUniqueRoomCode(): string | null {
    for (let i = 0; i < MAX_ROOM_CODE_ATTEMPTS; i++) {
      const code = generateRoomCode();
      if (!friendRooms.has(code)) return code;
    }
    return null;
  }

  function clearFriendRoomCode(conn: C, roomCode: string): void {
    if (conn.friendRoomCode === roomCode) conn.friendRoomCode = null;
  }

  function removeFriendRoom(roomCode: string): void {
    const room = friendRooms.get(roomCode);
    if (!room) return;

    const hostConn = room.hostId ? deps.getConnection(room.hostId) : undefined;
    if (hostConn) clearFriendRoomCode(hostConn, roomCode);

    if (room.guestId) {
      const guestConn = deps.getConnection(room.guestId);
      if (guestConn) clearFriendRoomCode(guestConn, roomCode);
    }

    friendRooms.delete(roomCode);
  }

  /**
   * Closes a room whose time ran out, telling the players still in it. A host
   * left waiting would otherwise keep sharing a code that no longer works.
   * `exceptId` skips a player who is told separately (one joining too late).
   */
  function expireFriendRoom(roomCode: string, exceptId: string | null = null): void {
    const room = friendRooms.get(roomCode);
    if (!room) return;

    const hostConn = getOpenConnection(room.hostId);
    if (hostConn && hostConn.id !== exceptId && hostConn.friendRoomCode === roomCode) {
      roomError(hostConn, "ROOM_EXPIRED", ROOM_EXPIRED_WAITING_MESSAGE);
    }
    const guestConn = getOpenConnection(room.guestId);
    if (guestConn && guestConn.id !== exceptId && guestConn.friendRoomCode === roomCode) {
      roomError(guestConn, "ROOM_EXPIRED", "Room expired or was closed by host.");
    }
    removeFriendRoom(roomCode);
  }

  /**
   * The friend who joined is gone but the host is still waiting: give the room
   * a fresh lifetime and tell the host, so the time left they see matches it.
   */
  function reopenFriendRoomForHost(room: FriendRoom, message: string): void {
    const time = now();
    room.guestId = null;
    room.expiresAt = time + friendRoomTtlMs;

    const hostConn = getOpenConnection(room.hostId);
    if (!hostConn || hostConn.friendRoomCode !== room.roomCode) return;
    send(hostConn, {
      type: "room_reopened",
      roomCode: room.roomCode,
      expiresInMs: room.expiresAt - time,
      message,
    });
  }

  /**
   * Whether a room whose host just lost their connection should wait for them
   * to come back: only a code room still waiting for a friend, with time left.
   */
  function canHoldFriendRoomForHost(room: FriendRoom): boolean {
    return (
      hostReconnectGraceMs > 0 &&
      room.hostPlayerKey !== null &&
      room.guestId === null &&
      now() <= room.expiresAt
    );
  }

  /** Keeps the room code working for a while so its host can reconnect and resume it. */
  function holdFriendRoomForHost(room: FriendRoom): void {
    if (room.hostReconnectDeadline !== null) return;
    room.hostReconnectDeadline = now() + hostReconnectGraceMs;
  }

  /** Whether this player created the code room, by player identity rather than connection. */
  function isCodeRoomHostPlayer(room: FriendRoom, conn: C): boolean {
    return (
      room.hostPlayerKey !== null &&
      (room.hostPlayerKey === conn.sessionKey || conn.playerKeys.includes(room.hostPlayerKey))
    );
  }

  function isPastHostReconnectDeadline(room: FriendRoom, time: number): boolean {
    return room.hostReconnectDeadline !== null && time > room.hostReconnectDeadline;
  }

  /**
   * The host is gone for good: close the room, and tell a friend who is joining
   * so they are not left waiting. Their join notices the room is gone and does
   * not start the match.
   */
  function closeFriendRoomForHostLeaving(room: FriendRoom, notifyGuest = true): void {
    const guestConn = room.guestId ? deps.getConnection(room.guestId) : undefined;
    if (guestConn) {
      clearFriendRoomCode(guestConn, room.roomCode);
      if (notifyGuest && deps.isOpen(guestConn)) {
        roomError(guestConn, "STATE_BLOCKED", "Host left the room.");
      }
    }
    removeFriendRoom(room.roomCode);
  }

  /**
   * `connectionLost` is set when the player's connection dropped rather than
   * them choosing to leave: a host's code room then waits for them to return.
   */
  function leaveFriendRoom(conn: C, notifyOtherPlayer = true, connectionLost = false): void {
    const roomCode = conn.friendRoomCode;
    if (!roomCode) return;

    conn.friendRoomCode = null;

    const room = friendRooms.get(roomCode);
    if (!room) return;

    if (room.hostId === conn.id) {
      if (connectionLost && canHoldFriendRoomForHost(room)) {
        holdFriendRoomForHost(room);
        return;
      }
      closeFriendRoomForHostLeaving(room, notifyOtherPlayer);
      return;
    }

    if (room.guestId === conn.id) {
      if (notifyOtherPlayer) {
        reopenFriendRoomForHost(room, "Friend left the room.");
      } else {
        room.guestId = null;
        room.expiresAt = now() + friendRoomTtlMs;
      }
    }
  }

  /** Reserves a private room only these two accounts can join. Returns its code, or null. */
  function createInviteRoom(firstPlayerKey: string, secondPlayerKey: string): string | null {
    const roomCode = generateUniqueRoomCode();
    if (!roomCode) return null;
    const time = now();
    friendRooms.set(roomCode, {
      roomCode,
      hostId: null,
      guestId: null,
      allowedPlayerKeys: [firstPlayerKey, secondPlayerKey],
      hostPlayerKey: null,
      hostReconnectDeadline: null,
      createdAt: time,
      expiresAt: time + inviteRoomTtlMs,
    });
    return roomCode;
  }

  function createRoom(conn: C): void {
    if (conn.gameId) {
      roomError(conn, "ALREADY_IN_GAME", "Already in a game.");
      return;
    }
    if (refuseIfQueueMatchStarting(conn, "room")) return;

    removeFromQueue(conn.id);
    leaveFriendRoom(conn, true);

    const roomCode = generateUniqueRoomCode();
    if (!roomCode) {
      roomError(conn, "STATE_BLOCKED", "Could not create room. Please try again.");
      return;
    }

    const time = now();
    friendRooms.set(roomCode, {
      roomCode,
      hostId: conn.id,
      guestId: null,
      allowedPlayerKeys: null,
      hostPlayerKey: conn.sessionKey,
      hostReconnectDeadline: null,
      createdAt: time,
      expiresAt: time + friendRoomTtlMs,
    });
    conn.friendRoomCode = roomCode;

    send(conn, { type: "room_created", roomCode, expiresInMs: friendRoomTtlMs });
  }

  async function joinRoomLocked(conn: C, roomCode: string): Promise<void> {
    if (conn.gameId) {
      roomError(conn, "ALREADY_IN_GAME", "Already in a game.");
      return;
    }
    if (refuseIfQueueMatchStarting(conn, "room")) return;

    const time = now();
    if (time > conn.roomJoinReset) {
      conn.roomJoinAttempts = 0;
      conn.roomJoinReset = time + ROOM_JOIN_WINDOW_MS;
    }
    conn.roomJoinAttempts++;
    if (conn.roomJoinAttempts > MAX_ROOM_JOINS_PER_MINUTE) {
      roomError(conn, "RATE_LIMITED", "Too many join attempts. Please wait a moment.");
      return;
    }

    if (!isValidRoomCode(roomCode)) {
      roomError(conn, "STATE_BLOCKED", "Invalid room code.");
      return;
    }

    removeFromQueue(conn.id);
    leaveFriendRoom(conn, true);

    const room = friendRooms.get(roomCode);
    if (!room || (room.allowedPlayerKeys && !room.allowedPlayerKeys.includes(conn.sessionKey))) {
      roomError(conn, "ROOM_NOT_FOUND", "Room not found.");
      return;
    }

    if (room.hostId === conn.id) {
      roomError(conn, "STATE_BLOCKED", "You cannot join your own room.");
      return;
    }

    if (now() > room.expiresAt) {
      expireFriendRoom(roomCode, conn.id);
      roomError(conn, "ROOM_EXPIRED", "Room has expired.");
      return;
    }

    if (room.hostId === null) {
      // First of the two invited players to arrive: wait for the other.
      room.hostId = conn.id;
      conn.friendRoomCode = roomCode;
      send(conn, { type: "room_joined", roomCode });
      return;
    }

    if (isPastHostReconnectDeadline(room, now())) {
      // The host did not come back in time; cleanup just has not run yet.
      removeFriendRoom(roomCode);
      roomError(conn, "ROOM_NOT_FOUND", "Room not found.");
      return;
    }

    const hostConn = getOpenConnection(room.hostId);
    if (!hostConn && canHoldFriendRoomForHost(room)) {
      // The host's connection dropped (or is dropping): the code still works
      // once they reconnect, so tell the friend to try again shortly.
      holdFriendRoomForHost(room);
      roomError(conn, "HOST_RECONNECTING", HOST_RECONNECTING_MESSAGE);
      return;
    }
    if (!hostConn) {
      removeFriendRoom(roomCode);
      roomError(conn, "ROOM_NOT_FOUND", "Host is no longer available.");
      return;
    }

    if (room.guestId && room.guestId !== conn.id) {
      roomError(conn, "ROOM_FULL", "Room is full.");
      return;
    }

    if (room.allowedPlayerKeys && hostConn.sessionKey === conn.sessionKey) {
      roomError(conn, "STATE_BLOCKED", "You're already joining this match on another device.");
      return;
    }

    room.guestId = conn.id;
    room.expiresAt = now() + friendRoomTtlMs;
    conn.friendRoomCode = roomCode;

    send(conn, { type: "room_joined", roomCode });
    send(hostConn, { type: "room_joined", roomCode });

    // Either player may go while the match is being saved. The host may leave
    // (release_room does not wait for this join): the friend has then been told
    // and the room is gone. The friend may drop or leave: the host has then been
    // told and the room reopened for them, and must keep that code.
    const roomIsGone = () => friendRooms.get(roomCode) !== room;
    const guestIsGone = () => room.guestId !== conn.id || getOpenConnection(conn.id) !== conn;
    try {
      const gameId = await startGameForPlayers(hostConn, conn, "friend", () => !roomIsGone() && !guestIsGone());
      console.log(`Friend match created in room ${roomCode} (game ${gameId})`);
      removeFriendRoom(roomCode);
    } catch (err) {
      if (roomIsGone()) {
        // The room closed while the match was starting (the host left, or the
        // code expired), and whoever closed it already told both players.
        const reason = err instanceof MatchCancelledError ? "cancelled" : "failed";
        console.log(`Friend match in room ${roomCode} ${reason} after the room closed`);
        return;
      }
      if (err instanceof MatchCancelledError) {
        // The friend went while the match was being saved; the host keeps the
        // code for the next friend. Usually the host was already told the room
        // reopened. If the friend's connection is closing but its cleanup has
        // not run yet, they are still the guest: let them go now.
        if (room.guestId === conn.id) {
          leaveFriendRoom(conn, true);
        } else {
          clearFriendRoomCode(conn, roomCode);
        }
        console.log(`Friend match in room ${roomCode} cancelled after the friend left`);
        return;
      }
      conn.friendRoomCode = null;
      console.error(`Failed to start friend room ${roomCode}:`, err);
      roomError(conn, "STATE_BLOCKED", "Failed to start room match.");
      if (friendRooms.get(roomCode) === room && room.hostId === hostConn.id) {
        // The host keeps the same code, now with a fresh lifetime.
        reopenFriendRoomForHost(room, "Failed to start room match.");
      } else {
        roomError(hostConn, "STATE_BLOCKED", "Failed to start room match.");
      }
    }
  }

  /**
   * A host whose connection dropped takes back the room code they created, so
   * the code they already shared keeps working. Also covers a host whose old
   * connection the server still thinks is open (it can take minutes to notice).
   */
  function resumeRoomLocked(conn: C, roomCode: string): void {
    if (conn.gameId) {
      roomError(conn, "ALREADY_IN_GAME", "Already in a game.");
      return;
    }
    if (refuseIfQueueMatchStarting(conn, "room")) return;

    const time = now();
    const room = friendRooms.get(roomCode);
    const isRoomHost = room !== undefined && isCodeRoomHostPlayer(room, conn);
    if (!room || !isRoomHost || room.guestId !== null || isPastHostReconnectDeadline(room, time)) {
      if (room && isRoomHost && isPastHostReconnectDeadline(room, time)) removeFriendRoom(roomCode);
      roomError(conn, "ROOM_NOT_FOUND", ROOM_LOST_ON_DISCONNECT_MESSAGE);
      return;
    }

    removeFromQueue(conn.id);
    if (conn.friendRoomCode && conn.friendRoomCode !== roomCode) {
      leaveFriendRoom(conn, true);
    }

    if (time > room.expiresAt) {
      expireFriendRoom(roomCode, conn.id);
      roomError(conn, "ROOM_EXPIRED", ROOM_EXPIRED_WAITING_MESSAGE);
      return;
    }

    const previousHost = room.hostId ? deps.getConnection(room.hostId) : undefined;
    if (previousHost && previousHost.id !== conn.id) {
      // The old connection no longer speaks for this room; when it finally
      // closes, its cleanup must not close the room again.
      clearFriendRoomCode(previousHost, roomCode);
    }
    room.hostId = conn.id;
    room.hostReconnectDeadline = null;
    conn.friendRoomCode = roomCode;

    send(conn, { type: "room_resumed", roomCode, expiresInMs: room.expiresAt - time });
  }

  /**
   * The host left while their app was still reconnecting (or its connection had
   * died unnoticed), so leave_room may never arrive: close the code the server
   * is holding for them now, so a friend who tries it hears it is gone. A friend
   * already joining is told the host left and their match does not start. Runs
   * without waiting for the room's lock, which a join holds while it saves the
   * match. Always answers, so the app knows it can stop asking.
   */
  function releaseRoom(conn: C, roomCode: string): void {
    const room = friendRooms.get(roomCode);
    if (room && isCodeRoomHostPlayer(room, conn)) {
      closeFriendRoomForHostLeaving(room);
    }
    send(conn, { type: "room_released", roomCode });
  }

  function leaveRoom(conn: C): void {
    leaveFriendRoom(conn, true);
    abandonGame(conn, true);
  }

  /**
   * Closes finished games after a delay, closes rooms that expired or whose
   * host is gone, and reopens rooms whose friend dropped.
   */
  function sweepRooms(): void {
    const time = now();
    for (const [gameId, room] of gameRooms) {
      if (
        room.completedAt &&
        (room.status === "completed" || room.status === "abandoned") &&
        time - room.completedAt > FINISHED_GAME_CLEANUP_DELAY_MS
      ) {
        releaseFinishedGame(gameId, room);
      }
    }

    for (const [roomCode, room] of friendRooms) {
      if (room.hostReconnectDeadline !== null) {
        // Nobody is in the room to tell; the host hears when they reconnect.
        if (time > room.hostReconnectDeadline || time > room.expiresAt) {
          removeFriendRoom(roomCode);
        }
        continue;
      }

      // A reserved invite room has no host until the first player arrives.
      const hostAlive = room.hostId === null || getOpenConnection(room.hostId) !== null;
      const guestConn = room.guestId ? deps.getConnection(room.guestId) : undefined;
      const guestAlive = Boolean(guestConn && deps.isOpen(guestConn));

      if (!hostAlive && canHoldFriendRoomForHost(room)) {
        holdFriendRoomForHost(room);
        continue;
      }
      if (!hostAlive || time > room.expiresAt) {
        expireFriendRoom(roomCode);
        continue;
      }

      if (room.guestId && !guestAlive) {
        if (guestConn) clearFriendRoomCode(guestConn, roomCode);
        reopenFriendRoomForHost(room, "Friend disconnected from room.");
      }
    }
  }

  // -------------------------------------------------------------------------
  // Playing
  // -------------------------------------------------------------------------

  function requestGameState(conn: C): void {
    if (notInGame(conn)) return;
    const room = gameRooms.get(conn.gameId!);
    if (!room) {
      send(conn, { type: "error", message: "Game room not found", code: "ROOM_NOT_FOUND" });
      return;
    }
    send(conn, {
      type: "game_state",
      gameId: room.gameId,
      currentRound: room.currentRound,
      currentPlayer: room.currentPlayer,
      totalRounds: room.totalRounds,
      status: room.status,
    });
  }

  function broadcast(room: GameRoom<C>, message: WsServerMessage): void {
    if (room.player1) send(room.player1, message);
    if (room.player2) send(room.player2, message);
  }

  async function submitTurnLocked(conn: C, strokes: TurnStrokes): Promise<void> {
    if (notInGame(conn)) return;
    const gameId = conn.gameId!;
    const playerRole = conn.playerRole!;

    const room = gameRooms.get(gameId);
    if (!room) {
      send(conn, { type: "error", message: "Game room not found", code: "ROOM_NOT_FOUND" });
      return;
    }
    if (room.status === "completed") {
      send(conn, { type: "error", message: "Game is already completed", code: "GAME_COMPLETED" });
      return;
    }
    if (room.currentPlayer !== playerRole) {
      send(conn, { type: "error", message: "Not your turn", code: "NOT_YOUR_TURN" });
      return;
    }

    try {
      await storage.createTurn({ gameId, playerRole, round: room.currentRound, strokes });

      const otherConn = room[otherRoleOf(playerRole)];
      const submitted: WsServerMessage = { type: "turn_submitted", playerRole, round: room.currentRound, strokes };
      if (otherConn) send(otherConn, submitted);
      send(conn, submitted);

      // The game ended (a player left or dropped) while the turn was saved.
      if (gameRooms.get(gameId) !== room) {
        if (room.currentPlayer === "player2" && room.currentRound >= room.totalRounds) {
          send(conn, { type: "error", message: "Game room not found", code: "ROOM_NOT_FOUND" });
        }
        return;
      }

      if (room.currentPlayer === "player2") {
        if (room.currentRound >= room.totalRounds) {
          room.status = "completed";
          room.completedAt = now();
          room.currentPlayer = "player1";

          await storage.updateGame(gameId, {
            status: "completed",
            completedAt: new Date(),
            currentRound: room.currentRound,
            currentPlayer: "player1",
          });

          broadcast(room, { type: "game_complete", gameId });
          releaseFinishedGame(gameId, room);
          console.log(`Game ${gameId} completed`);
        } else {
          const nextRound = room.currentRound + 1;
          room.currentRound = nextRound;
          room.currentPlayer = "player1";

          await storage.updateGame(gameId, { currentRound: nextRound, currentPlayer: "player1" });

          broadcast(room, { type: "round_complete", round: nextRound - 1, nextRound });
          broadcast(room, {
            type: "game_state",
            gameId,
            currentRound: nextRound,
            currentPlayer: "player1",
            totalRounds: room.totalRounds,
            status: "active",
          });
        }
      } else {
        room.currentPlayer = "player2";

        await storage.updateGame(gameId, { currentPlayer: "player2" });

        broadcast(room, {
          type: "game_state",
          gameId,
          currentRound: room.currentRound,
          currentPlayer: "player2",
          totalRounds: room.totalRounds,
          status: "active",
        });
      }
    } catch (err) {
      console.error("Failed to submit turn:", err);
      send(conn, { type: "error", message: "Failed to submit turn", code: "SUBMIT_FAILED" });
    }
  }

  /** The game room in which it is this player's turn, or null. */
  function roomForCurrentDrawer(conn: C): GameRoom<C> | null {
    const room = gameRooms.get(conn.gameId!);
    return room && room.currentPlayer === conn.playerRole ? room : null;
  }

  function drawStroke(conn: C, stroke: LiveStroke): void {
    if (notInGame(conn)) return;
    const room = roomForCurrentDrawer(conn);
    if (!room) return;
    if (!STROKE_PATH_PATTERN.test(stroke.path)) {
      send(conn, { type: "error", message: "Invalid stroke path", code: "INVALID_STROKE" });
      return;
    }
    if (!STROKE_COLOR_PATTERN.test(stroke.color)) {
      send(conn, { type: "error", message: "Invalid stroke color", code: "INVALID_STROKE" });
      return;
    }
    const otherConn = room[otherRoleOf(conn.playerRole!)];
    if (otherConn) send(otherConn, { type: "opponent_stroke", stroke });
  }

  function drawUndo(conn: C): void {
    if (notInGame(conn)) return;
    const room = roomForCurrentDrawer(conn);
    if (!room) return;
    const otherConn = room[otherRoleOf(conn.playerRole!)];
    if (otherConn) send(otherConn, { type: "opponent_undo" });
  }

  function drawClear(conn: C): void {
    if (notInGame(conn)) return;
    const room = gameRooms.get(conn.gameId!);
    if (!room) {
      send(conn, { type: "error", message: "Game room not found", code: "ROOM_NOT_FOUND" });
      return;
    }
    if (room.currentPlayer !== conn.playerRole) {
      send(conn, { type: "error", message: "Not your turn", code: "NOT_YOUR_TURN" });
      return;
    }
    const otherConn = room[otherRoleOf(conn.playerRole)];
    if (otherConn) send(otherConn, { type: "opponent_clear" });
  }

  // -------------------------------------------------------------------------
  // Interface
  // -------------------------------------------------------------------------

  return {
    joinQueue,
    leaveQueue,
    createRoom,
    /** Resolves once the join (and any match it starts) is settled. */
    joinRoom: (conn: C, roomCode: string): Promise<void> =>
      withLock(roomLocks, roomCode, () => joinRoomLocked(conn, roomCode)),
    resumeRoom: (conn: C, roomCode: string): Promise<void> =>
      withLock(roomLocks, roomCode, async () => resumeRoomLocked(conn, roomCode)),
    /** Not behind the room lock: a join holding it may be saving a match that this release must stop. */
    releaseRoom,
    leaveRoom,
    createInviteRoom,
    requestGameState,
    submitTurn: (conn: C, strokes: TurnStrokes): Promise<void> =>
      conn.gameId
        ? withLock(gameLocks, conn.gameId, () => submitTurnLocked(conn, strokes))
        : submitTurnLocked(conn, strokes),
    drawStroke,
    drawUndo,
    drawClear,
    /**
     * The player's connection is gone: they leave the queue, a host's code
     * room waits for them to reconnect, and a game they were in is abandoned.
     */
    disconnect(conn: C): void {
      removeFromQueue(conn.id);
      leaveFriendRoom(conn, true, true);
      abandonGame(conn, true);
    },
    sweepQueue,
    sweepRooms,
    /** Forgets every queue entry, room, game and lock. Saves still running are cancelled when they finish. */
    dispose(): void {
      disposed = true;
      matchmakingQueue.length = 0;
      queueMatchesStarting.clear();
      gameRooms.clear();
      friendRooms.clear();
      gameLocks.clear();
      roomLocks.clear();
    },
  };
}
