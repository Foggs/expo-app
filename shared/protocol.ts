import { z } from "zod";
import { isValidRoomCode, normalizeRoomCode } from "./friendRoom";

/**
 * The WebSocket protocol between the app and the server, defined once.
 *
 * The server validates what the app sends with wsClientMessageSchema and types
 * what it sends with WsServerMessage. The app validates what the server sends
 * with gameServerMessageSchema (game socket) and friendsServerMessageSchema
 * (friends socket), and types what it sends with WsClientMessageInput.
 *
 * Keep this file free of database code: the app bundles it.
 */

// ---------------------------------------------------------------------------
// Shared building blocks
// ---------------------------------------------------------------------------

export const playerRoleSchema = z.enum(["player1", "player2"]);
export type PlayerRole = z.infer<typeof playerRoleSchema>;

export const matchTypeSchema = z.enum(["queue", "friend"]);
export type MatchType = z.infer<typeof matchTypeSchema>;

/** A game's lifecycle status, as stored in the games table and sent in game_state. */
export const gameStatusSchema = z.enum(["waiting", "active", "completed", "abandoned"]);
export type GameStatus = z.infer<typeof gameStatusSchema>;

/** An account key: the server's random per-player identifier. */
const accountKeySchema = z.string().regex(/^[a-f0-9]{64}$/);

/** Game Center team-scoped player IDs, as uploaded by the app (e.g. "T:_abc123"). */
export const gameCenterPlayerIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9:_.\-]+$/);
export const MAX_UPLOADED_FRIENDS = 500;
export const friendInviteIdSchema = z.string().regex(/^[a-f0-9]{32}$/);

/** How a player appears to Game Center friends. */
export const friendVisibilitySchema = z.enum(["visible", "appear_offline", "do_not_disturb"]);
export type FriendVisibility = z.infer<typeof friendVisibilitySchema>;

/** "busy" is a friend with Do Not Disturb on. Appear Offline shows as "offline". */
export const friendPresenceStatusSchema = z.enum(["online", "in_game", "busy", "offline"]);
export type FriendPresenceStatus = z.infer<typeof friendPresenceStatusSchema>;

export const friendInviteClosedReasonSchema = z.enum([
  "declined",
  "expired",
  "cancelled",
  "unavailable",
  "answered_elsewhere",
  "busy",
]);
export type FriendInviteClosedReason = z.infer<typeof friendInviteClosedReasonSchema>;

export const friendInviteErrorCodeSchema = z.enum([
  "NOT_LINKED",
  "RATE_LIMITED",
  "ALREADY_INVITING",
  "FRIEND_UNAVAILABLE",
  "FRIEND_BUSY",
  "IN_GAME",
  "INVITE_NOT_FOUND",
]);
export type FriendInviteErrorCode = z.infer<typeof friendInviteErrorCodeSchema>;

export const friendsErrorCodeSchema = z.enum(["NOT_LINKED", "RATE_LIMITED", "FAILED"]);
export type FriendsErrorCode = z.infer<typeof friendsErrorCodeSchema>;

export const roomErrorCodeSchema = z.enum([
  "ALREADY_IN_GAME",
  "ROOM_NOT_FOUND",
  "ROOM_FULL",
  "ROOM_EXPIRED",
  "HOST_RECONNECTING",
  "STATE_BLOCKED",
  "RATE_LIMITED",
]);
export type RoomErrorCode = z.infer<typeof roomErrorCodeSchema>;

/** A room code as typed or pasted: normalized, then checked. */
const roomCodeInputSchema = z
  .string()
  .transform((value) => normalizeRoomCode(value))
  .refine((value) => isValidRoomCode(value), {
    error: "Invalid room code",
  });

/** A finished stroke inside a submitted turn. */
export const turnStrokeSchema = z.object({
  points: z.array(z.object({
    x: z.number(),
    y: z.number(),
  }).strict()).max(5000),
  color: z.string().max(20),
  width: z.number().min(1).max(50),
}).strict();

/** A stroke as drawn live, sent from the drawer and relayed to the opponent. */
const liveStrokeFields = {
  id: z.string().max(50),
  path: z.string().max(50000),
  color: z.string().max(20),
  strokeWidth: z.number().min(1).max(50),
};

// ---------------------------------------------------------------------------
// App -> server
// ---------------------------------------------------------------------------

/** Everything the app may send. Strict: unknown keys are rejected by the server. */
export const wsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("authenticate"),
    sessionToken: z.string().regex(/^[a-f0-9]{64}$/i),
  }).strict(),
  z.object({ type: z.literal("join_queue") }).strict(),
  z.object({ type: z.literal("leave_queue") }).strict(),
  z.object({ type: z.literal("create_room") }).strict(),
  z.object({ type: z.literal("join_room"), roomCode: roomCodeInputSchema }).strict(),
  z.object({ type: z.literal("leave_room") }).strict(),
  /** After a dropped connection: the host takes back the room code they created. */
  z.object({ type: z.literal("resume_room"), roomCode: roomCodeInputSchema }).strict(),
  /**
   * The host left while their app was still reconnecting: close the code the
   * server is holding for them instead of waiting out the reconnect window.
   */
  z.object({ type: z.literal("release_room"), roomCode: roomCodeInputSchema }).strict(),
  z.object({
    type: z.literal("draw_stroke"),
    stroke: z.object(liveStrokeFields).strict(),
  }).strict(),
  z.object({ type: z.literal("draw_clear") }).strict(),
  z.object({ type: z.literal("draw_undo") }).strict(),
  z.object({
    type: z.literal("submit_turn"),
    strokes: z.array(turnStrokeSchema).max(500),
  }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
  z.object({ type: z.literal("request_game_state") }).strict(),
  z.object({
    type: z.literal("set_friends"),
    friendIds: z.array(gameCenterPlayerIdSchema).max(MAX_UPLOADED_FRIENDS),
  }).strict(),
  z.object({ type: z.literal("invite_friend"), playerId: gameCenterPlayerIdSchema }).strict(),
  z.object({
    type: z.literal("respond_invite"),
    inviteId: friendInviteIdSchema,
    accept: z.boolean(),
  }).strict(),
  z.object({ type: z.literal("cancel_invite"), inviteId: friendInviteIdSchema }).strict(),
  z.object({ type: z.literal("set_visibility"), visibility: friendVisibilitySchema }).strict(),
  /** After a match: is this opponent (the account key from match_found) one of my friends? */
  z.object({ type: z.literal("find_rematch_friend"), opponentPlayerId: accountKeySchema }).strict(),
]);

/** A message as the server handles it, after validation (room codes normalized). */
export type WsClientMessage = z.output<typeof wsClientMessageSchema>;
/** A message as the app sends it. */
export type WsClientMessageInput = z.input<typeof wsClientMessageSchema>;

// ---------------------------------------------------------------------------
// Server -> app
// ---------------------------------------------------------------------------
// Not strict: the app strips keys it does not know, so the server can add
// fields without breaking installed apps. A message that does not match is
// ignored by the app.

/** Messages for matchmaking, friend rooms and games, handled on the game socket. */
export const gameServerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pong") }),
  z.object({ type: z.literal("queue_joined"), position: z.number() }),
  z.object({ type: z.literal("queue_left") }),
  z.object({
    type: z.literal("match_found"),
    gameId: z.string(),
    playerRole: playerRoleSchema,
    opponentName: z.string(),
    /** The opponent's account key, used to look them up as a rematch friend. */
    opponentPlayerId: accountKeySchema,
    matchType: matchTypeSchema,
  }),
  z.object({
    type: z.literal("game_state"),
    gameId: z.string(),
    currentRound: z.number(),
    currentPlayer: playerRoleSchema,
    totalRounds: z.number(),
    status: gameStatusSchema,
  }),
  z.object({
    type: z.literal("turn_submitted"),
    playerRole: playerRoleSchema,
    round: z.number(),
    strokes: z.array(z.unknown()),
  }),
  z.object({ type: z.literal("round_complete"), round: z.number(), nextRound: z.number() }),
  z.object({ type: z.literal("game_complete"), gameId: z.string() }),
  z.object({
    type: z.literal("opponent_stroke"),
    stroke: z.object({
      id: z.string(),
      path: z.string(),
      color: z.string(),
      strokeWidth: z.number(),
    }),
  }),
  z.object({ type: z.literal("opponent_clear") }),
  z.object({ type: z.literal("opponent_undo") }),
  z.object({ type: z.literal("opponent_disconnected") }),
  /** expiresInMs: how long the new code keeps working, so the host can see the time left. */
  z.object({
    type: z.literal("room_created"),
    roomCode: z.string(),
    expiresInMs: z.number().nonnegative(),
  }),
  z.object({ type: z.literal("room_joined"), roomCode: z.string() }),
  /**
   * The friend who joined left before the match started. The host is still in
   * the room with the same code, whose time was reset to expiresInMs.
   */
  z.object({
    type: z.literal("room_reopened"),
    roomCode: z.string(),
    expiresInMs: z.number().nonnegative(),
    message: z.string(),
  }),
  /** The host reconnected in time and is back in their room, with expiresInMs left on the code. */
  z.object({
    type: z.literal("room_resumed"),
    roomCode: z.string(),
    expiresInMs: z.number().nonnegative(),
  }),
  /** Answer to release_room: the server no longer holds this code for the player. */
  z.object({ type: z.literal("room_released"), roomCode: z.string() }),
  z.object({
    type: z.literal("room_error"),
    message: z.string(),
    code: roomErrorCodeSchema.optional(),
  }),
  z.object({
    type: z.literal("error"),
    message: z.string(),
    code: z.string().optional(),
  }),
]);
export type GameServerMessage = z.infer<typeof gameServerMessageSchema>;

/** Messages for friends, presence and invites, handled on the friends socket. */
export const friendsServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("friends_status"),
    friends: z.array(z.object({ playerId: z.string(), status: friendPresenceStatusSchema })),
  }),
  z.object({ type: z.literal("friend_presence"), playerId: z.string(), status: friendPresenceStatusSchema }),
  z.object({ type: z.literal("friend_removed"), playerId: z.string() }),
  z.object({
    type: z.literal("friends_error"),
    // An unknown code from a newer server still shows its message, as a general failure.
    code: friendsErrorCodeSchema.catch("FAILED"),
    message: z.string(),
  }),
  z.object({ type: z.literal("invite_sent"), inviteId: z.string(), playerId: z.string(), expiresInMs: z.number() }),
  z.object({ type: z.literal("invite_received"), inviteId: z.string(), playerId: z.string(), expiresInMs: z.number() }),
  z.object({ type: z.literal("invite_accepted"), inviteId: z.string(), roomCode: z.string() }),
  z.object({ type: z.literal("invite_closed"), inviteId: z.string(), reason: friendInviteClosedReasonSchema }),
  z.object({
    type: z.literal("invite_error"),
    // An unknown code from a newer server still shows its message, as an unavailable friend.
    code: friendInviteErrorCodeSchema.catch("FRIEND_UNAVAILABLE"),
    message: z.string(),
  }),
  z.object({ type: z.literal("visibility_status"), visibility: friendVisibilitySchema }),
  /** The opponent's Game Center ID when they are a visible mutual friend; otherwise null. */
  z.object({ type: z.literal("rematch_friend"), opponentPlayerId: z.string(), playerId: z.string().nullable() }),
]);
export type FriendsServerMessage = z.infer<typeof friendsServerMessageSchema>;

/** Everything the server may send. */
export type WsServerMessage = GameServerMessage | FriendsServerMessage;
