/*
 * ─── MATCH FLOW TRANSITION MAP (current baseline) ───
 *
 * Now driven by MatchFlowMachine from lib/state/matchFlow.
 * See lib/state/matchFlow/states.ts for the full transition table.
 *
 * Legacy MatchStatus is derived from MatchFlowStateId for backward compatibility.
 * ConnectionStatus is derived from machine state (idle/connecting/connected mapping).
 * ────────────────────────────────────────────────────────────────────────────────
 */

import {
  createContext,
  useContext,
  useState,
  useRef,
  useCallback,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";
import { Platform, AppState } from "react-native";
import { createMachine } from "@/lib/state";
import type { FlowError, ErrorClass } from "@/lib/state";
import { classifyError, toFlowError } from "@/lib/state";
import {
  matchFlowStates,
  INITIAL_MATCH_FLOW_MODEL,
} from "@/lib/state/matchFlow";
import { resolveNativeWsUrl } from "@/lib/network/endpoints";
import {
  gameServerMessageSchema,
  type GameServerMessage,
  type WsClientMessageInput,
} from "@shared/protocol";
import { releaseHeldRoom } from "@/lib/network/releaseHeldRoom";
import {
  INITIAL_FRIEND_ROOM_STATE,
  createFriendRoomSession,
  type FriendRoomClock,
  type FriendRoomSession,
  type FriendRoomState,
  type FriendRoomStatus,
  type InviteJoin,
} from "@/lib/network/friendRoomSession";
import { getSessionToken } from "@/lib/sessionToken";
import { usePlayerIdentity } from "@/contexts/PlayerIdentityContext";
import type {
  MatchFlowStateId,
  MatchFlowEvent,
  MatchFlowEffect,
  MatchFlowModel,
} from "@/lib/state/matchFlow";

export type ConnectionStatus = "disconnected" | "connecting" | "connected";
export type MatchStatus =
  | "idle"
  | "queueing"
  | "matched"
  | "playing"
  | "opponent_disconnected"
  | "completed";
export type MatchType = "queue" | "friend";
export type { FriendRoomStatus } from "@/lib/network/friendRoomSession";

type ServerMessage<T extends GameServerMessage["type"]> = Extract<GameServerMessage, { type: T }>;

export type MatchInfo = Omit<ServerMessage<"match_found">, "type">;

export type GameStateFromServer = Omit<ServerMessage<"game_state">, "type">;

export type StrokeData = ServerMessage<"opponent_stroke">["stroke"];

export interface WebSocketCallbacks {
  onMatchFound?: (info: MatchInfo) => void;
  onGameState?: (state: GameStateFromServer) => void;
  onTurnSubmitted?: (data: {
    playerRole: "player1" | "player2";
    round: number;
    strokes: unknown[];
  }) => void;
  onRoundComplete?: (data: { round: number; nextRound: number }) => void;
  onGameComplete?: (gameId: string) => void;
  onOpponentStroke?: (stroke: StrokeData) => void;
  onOpponentClear?: () => void;
  onOpponentUndo?: () => void;
  onOpponentDisconnected?: () => void;
  onError?: (message: string, code?: string) => void;
}

function flowStateToMatchStatus(stateId: MatchFlowStateId): MatchStatus {
  switch (stateId) {
    case "idle":
    case "connecting":
    case "error_fatal":
      return "idle";
    case "queueing":
    case "reconnecting":
    case "error_recoverable":
    case "error_backoff":
      return "queueing";
    case "matched":
      return "matched";
    case "playing":
      return "playing";
    case "completed":
      return "completed";
    case "opponent_disconnected":
      return "opponent_disconnected";
  }
}

function flowStateToConnectionStatus(stateId: MatchFlowStateId): ConnectionStatus {
  switch (stateId) {
    case "idle":
    case "completed":
    case "opponent_disconnected":
    case "error_fatal":
      return "disconnected";
    case "connecting":
    case "reconnecting":
    case "error_recoverable":
    case "error_backoff":
      return "connecting";
    case "queueing":
    case "matched":
    case "playing":
      return "connected";
  }
}

function flowStateToErrorState(stateId: MatchFlowStateId, model: MatchFlowModel): ErrorClass | null {
  if (!model.lastError) return null;
  switch (stateId) {
    case "error_recoverable":
      return "recoverable";
    case "error_backoff":
      return "backoff";
    case "error_fatal":
      return model.lastError.code && ["ORIGIN_VIOLATION", "TOKEN_INVALID", "TOKEN_EXPIRED", "REPLAY_DETECTED", "AUTH_FAILED"].includes(model.lastError.code)
        ? "security"
        : "fatal";
    default:
      return null;
  }
}

interface WebSocketContextValue {
  connectionStatus: ConnectionStatus;
  matchStatus: MatchStatus;
  flowState: MatchFlowStateId;
  matchInfo: MatchInfo | null;
  gameState: GameStateFromServer | null;
  queuePosition: number;
  friendRoomStatus: FriendRoomStatus;
  friendRoomCode: string | null;
  friendRoomError: string | null;
  /** The code this player was sharing expired: offer a fresh one. */
  friendRoomCodeExpired: boolean;
  /** Local time (ms) when the code this player is sharing stops working; null when unknown. */
  friendRoomExpiresAt: number | null;
  /** Joining the room an accepted friend invite reserved; null when not doing so. */
  inviteJoin: InviteJoin | null;
  lastError: FlowError | null;
  errorState: ErrorClass | null;
  canRetry: boolean;
  retryDelayMs: number;
  connect: () => void;
  disconnect: () => void;
  resetState: () => void;
  joinQueue: () => void;
  leaveQueue: () => void;
  createFriendRoom: () => boolean;
  joinFriendRoom: (roomCode: string) => boolean;
  /** Joins an accepted invite's room; "Starting match" ends on success, failure or timeout. */
  joinInviteRoom: (roomCode: string, friendName: string) => void;
  /** Leaves the invited match, whether it was still starting or had failed. */
  cancelInviteJoin: () => void;
  /** The invited match opened. */
  finishInviteJoin: () => void;
  /**
   * True from the moment an invite join starts until it is finished or
   * cancelled. Read straight from the session, so it is already true in a
   * match callback that fires before the next render.
   */
  isJoiningInvite: () => boolean;
  leaveFriendRoom: () => void;
  clearFriendRoomError: () => void;
  requestGameState: () => boolean;
  submitTurn: (
    strokes: Array<{
      points: Array<{ x: number; y: number }>;
      color: string;
      width: number;
    }>
  ) => boolean;
  sendStroke: (stroke: StrokeData) => void;
  sendClear: () => void;
  sendUndo: () => void;
  setCallbacks: (callbacks: WebSocketCallbacks) => void;
  dispatchFlow: (event: MatchFlowEvent) => void;
  canAction: (action: "findMatch" | "cancelSearch" | "submitTurn" | "draw") => boolean;
}

const WebSocketContext = createContext<WebSocketContextValue | null>(null);

const PING_INTERVAL = 25_000;

const SYSTEM_CLOCK: FriendRoomClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function getWsUrl(): string {
  if (Platform.OS === "web" && typeof window !== "undefined") {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const host =
      window.location.hostname === "localhost"
        ? "127.0.0.1"
        : window.location.hostname;
    const port = process.env.EXPO_PUBLIC_SERVER_PORT || "5050";
    return `${protocol}//${host}:${port}/ws`;
  }

  const domain = process.env.EXPO_PUBLIC_DOMAIN;
  if (!domain) throw new Error("EXPO_PUBLIC_DOMAIN not set");
  return resolveNativeWsUrl(domain);
}

export function WebSocketProvider({ children }: { children: ReactNode }) {
  const [flowSnapshot, setFlowSnapshot] = useState<{
    stateId: MatchFlowStateId;
    model: MatchFlowModel;
  }>({ stateId: "idle", model: INITIAL_MATCH_FLOW_MODEL });

  const [matchInfo, setMatchInfo] = useState<MatchInfo | null>(null);
  const [gameState, setGameState] = useState<GameStateFromServer | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const openingSocketRef = useRef(false);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null); // TIMER-KEY: playing/queueing (active connection)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); // TIMER-KEY: error_recoverable
  const backoffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); // TIMER-KEY: error_backoff
  const mountedRef = useRef(true);
  const callbacksRef = useRef<WebSocketCallbacks>({});
  const backgroundedAtRef = useRef<number | null>(null);
  const machineRef = useRef<ReturnType<typeof createMachine<MatchFlowModel, MatchFlowEvent, MatchFlowEffect>> | null>(null);
  const friendRoomSessionRef = useRef<FriendRoomSession | null>(null);
  const [friendRoomState, setFriendRoom] = useState<FriendRoomState>(INITIAL_FRIEND_ROOM_STATE);

  const sendRaw = useCallback((msg: WsClientMessageInput): boolean => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  const clearPingTimer = useCallback(() => {
    if (pingTimerRef.current) {
      clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
    }
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const clearBackoffTimer = useCallback(() => {
    if (backoffTimerRef.current) {
      clearTimeout(backoffTimerRef.current);
      backoffTimerRef.current = null;
    }
  }, []);

  const closeSocket = useCallback(() => {
    clearPingTimer();
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.onerror = null;
      wsRef.current.onmessage = null;
      wsRef.current.close();
      wsRef.current = null;
    }
  }, [clearPingTimer]);

  const handleWsMessage = useCallback((data: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      if (__DEV__) console.warn("[WS] Failed to parse message:", data.slice(0, 200));
      return;
    }

    const result = gameServerMessageSchema.safeParse(parsed);
    if (!result.success) {
      if (__DEV__) console.warn("[WS] Unknown message schema:", result.error.message);
      return;
    }

    const msg = result.data;
    const cb = callbacksRef.current;
    const machine = machineRef.current;

    switch (msg.type) {
      case "pong":
        break;

      case "queue_joined":
        machine?.dispatch({ type: "QUEUE_JOINED", position: msg.position });
        break;

      case "queue_left":
        machine?.dispatch({ type: "CANCEL_SEARCH" });
        break;

      case "match_found":
        friendRoomSessionRef.current?.handleMessage(msg);
        machine?.dispatch({
          type: "MATCH_FOUND",
          gameId: msg.gameId,
          playerRole: msg.playerRole,
          opponentName: msg.opponentName,
          opponentPlayerId: msg.opponentPlayerId,
          matchType: msg.matchType,
        });
        if (msg.matchType === "friend") {
          sendRaw({ type: "request_game_state" });
        }
        break;

      case "game_state":
        machine?.dispatch({
          type: "GAME_STATE_RECEIVED",
          gameId: msg.gameId,
          currentRound: msg.currentRound,
          currentPlayer: msg.currentPlayer,
          totalRounds: msg.totalRounds,
          status: msg.status,
        });
        break;

      case "turn_submitted":
        cb.onTurnSubmitted?.({
          playerRole: msg.playerRole,
          round: msg.round,
          strokes: msg.strokes,
        });
        break;

      case "round_complete":
        cb.onRoundComplete?.({
          round: msg.round,
          nextRound: msg.nextRound,
        });
        break;

      case "game_complete":
        machine?.dispatch({ type: "GAME_COMPLETE_RECEIVED", gameId: msg.gameId });
        break;

      case "opponent_stroke":
        cb.onOpponentStroke?.(msg.stroke);
        break;

      case "opponent_clear":
        cb.onOpponentClear?.();
        break;

      case "opponent_undo":
        cb.onOpponentUndo?.();
        break;

      case "opponent_disconnected":
        machine?.dispatch({ type: "OPPONENT_DISCONNECTED_RECEIVED" });
        break;

      case "room_created":
      case "room_joined":
      case "room_reopened":
      case "room_resumed":
        friendRoomSessionRef.current?.handleMessage(msg);
        break;

      case "room_error":
        friendRoomSessionRef.current?.handleMessage(msg);
        cb.onError?.(msg.message, msg.code ?? "ROOM_ERROR");
        break;

      case "error":
        if (msg.code === "MATCHMAKING_TIMEOUT") {
          machine?.dispatch({ type: "MATCHMAKING_TIMEOUT" });
        } else {
          const flowError = toFlowError(
            { message: msg.message, code: msg.code },
            "server",
            machine?.model.stateVersion ?? 0,
          );
          const errorClass = classifyError(msg.code);
          if (errorClass === "fatal" || errorClass === "security" || errorClass === "validation") {
            machine?.dispatch({ type: "ERROR_RAISED", error: flowError });
          }
        }
        cb.onError?.(msg.message, msg.code);
        break;
    }
  }, [sendRaw]);

  const openSocket = useCallback(async () => {
    if (
      openingSocketRef.current ||
      wsRef.current?.readyState === WebSocket.OPEN ||
      wsRef.current?.readyState === WebSocket.CONNECTING
    ) {
      return;
    }

    openingSocketRef.current = true;
    try {
      const sessionToken = await getSessionToken();
      if (!mountedRef.current) return;
      const ws = new WebSocket(getWsUrl());
      wsRef.current = ws;

      ws.onopen = () => {
        if (!mountedRef.current) return;
        try {
          ws.send(JSON.stringify({ type: "authenticate", sessionToken }));
        } catch {
          ws.close(1008, "Session authentication failed");
          return;
        }
        clearPingTimer();
        pingTimerRef.current = setInterval(() => { // TIMER-KEY: playing/queueing
          sendRaw({ type: "ping" });
        }, PING_INTERVAL);
        machineRef.current?.dispatch({ type: "WS_OPENED" });
        friendRoomSessionRef.current?.socketOpened();
      };

      ws.onmessage = (event: MessageEvent) => {
        if (typeof event.data === "string") {
          handleWsMessage(event.data);
        }
      };

      ws.onclose = (event: CloseEvent) => {
        clearPingTimer();
        wsRef.current = null;
        if (!mountedRef.current) return;
        friendRoomSessionRef.current?.socketClosed();
        machineRef.current?.dispatch({ type: "WS_CLOSED", code: event.code });
      };

      ws.onerror = () => {
        if (!mountedRef.current) return;
        friendRoomSessionRef.current?.socketErrored();
        callbacksRef.current.onError?.(
          "WebSocket connection error",
          "WS_ERROR",
        );
      };
    } catch {
      machineRef.current?.dispatch({ type: "WS_CLOSED" });
      friendRoomSessionRef.current?.socketOpenFailed();
    } finally {
      openingSocketRef.current = false;
    }
  }, [clearPingTimer, sendRaw, handleWsMessage]);

  // Friend rooms (hosting, reconnecting, invites) live in a React-free session;
  // this provider only connects it to the socket, the match flow and the clock.
  const getFriendRoomSession = useCallback((): FriendRoomSession => {
    if (!friendRoomSessionRef.current) {
      friendRoomSessionRef.current = createFriendRoomSession({
        socket: {
          isOpen: () => wsRef.current?.readyState === WebSocket.OPEN,
          isActive: () => wsRef.current !== null || openingSocketRef.current,
          send: (message) => {
            try {
              return sendRaw(message);
            } catch {
              return false;
            }
          },
          open: () => {
            if (mountedRef.current) openSocket();
          },
          close: closeSocket,
        },
        clock: SYSTEM_CLOCK,
        releaseHeldRoom: ({ roomCode, giveUpAt, onFinished }) => {
          let url: string;
          try {
            url = getWsUrl();
          } catch {
            return null;
          }
          return releaseHeldRoom({ roomCode, url, getSessionToken, giveUpAt, onFinished });
        },
        endMatchFlow: () => {
          const stateId = machineRef.current?.currentStateId;
          if (stateId === "queueing" || stateId === "matched") {
            sendRaw({ type: "leave_queue" });
          }
          machineRef.current?.dispatch({ type: "DISCONNECT_REQUESTED" });
          closeSocket();
          setMatchInfo(null);
          setGameState(null);
        },
        onChange: (state) => {
          if (mountedRef.current) setFriendRoom(state);
        },
      });
    }
    return friendRoomSessionRef.current;
  }, [sendRaw, openSocket, closeSocket]);
  const effectRunner = useCallback(
    (effect: MatchFlowEffect, dispatch: (event: MatchFlowEvent) => void) => {
      switch (effect.type) {
        case "OPEN_SOCKET":
          openSocket();
          break;
        case "SEND_JOIN_QUEUE":
          sendRaw({ type: "join_queue" });
          break;
        case "SEND_LEAVE_QUEUE":
          sendRaw({ type: "leave_queue" });
          break;
        case "CLOSE_SOCKET":
          closeSocket();
          break;
        case "SCHEDULE_RECONNECT":
          clearReconnectTimer();
          reconnectTimerRef.current = setTimeout(() => { // TIMER-KEY: error_recoverable
            dispatch({ type: "RETRY_TIMER_EXPIRED" });
          }, effect.delayMs);
          break;
        case "CLEAR_RECONNECT":
          clearReconnectTimer(); // TIMER-KEY: error_recoverable (clear)
          break;
        case "SCHEDULE_BACKOFF_TIMER":
          clearBackoffTimer();
          backoffTimerRef.current = setTimeout(() => { // TIMER-KEY: error_backoff
            dispatch({ type: "RETRY_TIMER_EXPIRED" });
          }, effect.delayMs);
          break;
        case "CLEAR_BACKOFF_TIMER":
          clearBackoffTimer();
          break;
        case "SET_CALLBACK_PAYLOAD": {
          const cb = callbacksRef.current;
          switch (effect.event) {
            case "matchFound": {
              const info = effect.payload as MatchInfo;
              setMatchInfo(info);
              cb.onMatchFound?.(info);
              break;
            }
            case "gameState": {
              const gs = effect.payload as GameStateFromServer;
              setGameState(gs);
              cb.onGameState?.(gs);
              break;
            }
            case "gameComplete":
              setGameState((prev) => prev ? { ...prev, status: "completed" } : null);
              cb.onGameComplete?.(effect.payload as string);
              break;
            case "opponentDisconnected":
              cb.onOpponentDisconnected?.();
              break;
            case "error": {
              const err = effect.payload as { message: string; code?: string };
              cb.onError?.(err.message, err.code);
              break;
            }
          }
          break;
        }
        case "SEND_REQUEST_GAME_STATE":
          sendRaw({ type: "request_game_state" });
          break;
        case "CLEAR_SESSION":
          setMatchInfo(null);
          setGameState(null);
          break;
        case "EMIT_ERROR_UI":
          callbacksRef.current.onError?.(effect.error.message, effect.error.code);
          break;
      }
    },
    [openSocket, closeSocket, sendRaw, clearReconnectTimer, clearBackoffTimer],
  );


  useEffect(() => {
    const session = getFriendRoomSession();
    const machine = createMachine<MatchFlowModel, MatchFlowEvent, MatchFlowEffect>(
      "MatchFlow",
      matchFlowStates,
      "idle",
      INITIAL_MATCH_FLOW_MODEL,
      effectRunner,
    );

    machineRef.current = machine;

    const unsubscribe = machine.subscribe((snapshot) => {
      if (!mountedRef.current) return;
      setFlowSnapshot({
        stateId: snapshot.stateId as MatchFlowStateId,
        model: snapshot.model,
      });
      session.setFlowState(snapshot.stateId);
    });

    return () => {
      unsubscribe();
      machineRef.current = null;
    };
  }, [effectRunner, getFriendRoomSession]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPingTimer();
      clearReconnectTimer();
      clearBackoffTimer();
      friendRoomSessionRef.current?.dispose();
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [clearPingTimer, clearReconnectTimer, clearBackoffTimer]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "background" || nextState === "inactive") {
        backgroundedAtRef.current = Date.now();
      } else if (nextState === "active") {
        if (backgroundedAtRef.current !== null && machineRef.current?.currentStateId === "playing") {
          sendRaw({ type: "request_game_state" });
        }
        friendRoomSessionRef.current?.appForegrounded();
        backgroundedAtRef.current = null;
      }
    });
    return () => subscription.remove();
  }, [sendRaw]);

  const connectionStatus = flowStateToConnectionStatus(flowSnapshot.stateId);
  const matchStatus = flowStateToMatchStatus(flowSnapshot.stateId);
  const lastError = flowSnapshot.model.lastError;
  const errorState = flowStateToErrorState(flowSnapshot.stateId, flowSnapshot.model);
  const canRetry = flowSnapshot.stateId === "error_recoverable" || flowSnapshot.stateId === "error_backoff";

  const dispatchFlow = useCallback((event: MatchFlowEvent) => {
    machineRef.current?.dispatch(event);
  }, []);

  const leaveEverything = useCallback(() => {
    getFriendRoomSession().leave();
  }, [getFriendRoomSession]);

  const joinQueue = useCallback(() => {
    const session = getFriendRoomSession();
    if (session.refuseWhilePlaying()) return;
    session.leave();
    machineRef.current?.dispatch({ type: "FIND_MATCH_CLICKED" });
  }, [getFriendRoomSession]);

  const leaveQueue = useCallback(() => {
    machineRef.current?.dispatch({ type: "CANCEL_SEARCH" });
  }, []);

  const createFriendRoom = useCallback(() => getFriendRoomSession().create(), [getFriendRoomSession]);
  const joinFriendRoom = useCallback((roomInput: string) => getFriendRoomSession().join(roomInput), [getFriendRoomSession]);
  const joinInviteRoom = useCallback(
    (roomCode: string, friendName: string) => getFriendRoomSession().joinInvite(roomCode, friendName),
    [getFriendRoomSession],
  );
  const cancelInviteJoin = useCallback(() => getFriendRoomSession().cancelInviteJoin(), [getFriendRoomSession]);
  const finishInviteJoin = useCallback(() => getFriendRoomSession().finishInviteJoin(), [getFriendRoomSession]);
  const isJoiningInvite = useCallback(
    () => friendRoomSessionRef.current !== null && friendRoomSessionRef.current.getState().invite !== null,
    [],
  );
  const clearFriendRoomError = useCallback(() => getFriendRoomSession().clearError(), [getFriendRoomSession]);

  // When the device identity is replaced (the Game Center player signed out
  // or changed), stop waiting for a match under the old identity. A game
  // already in progress finishes; the next connection uses the new token.
  const { tokenGeneration } = usePlayerIdentity();
  const seenTokenGenerationRef = useRef(tokenGeneration);
  useEffect(() => {
    if (seenTokenGenerationRef.current === tokenGeneration) return;
    seenTokenGenerationRef.current = tokenGeneration;
    const waitingForMatch =
      flowSnapshot.stateId === "queueing" || friendRoomState.status !== "idle";
    if (waitingForMatch) getFriendRoomSession().leave();
  }, [tokenGeneration, flowSnapshot.stateId, friendRoomState.status, getFriendRoomSession]);
  const requestGameState = useCallback((): boolean => {
    return sendRaw({ type: "request_game_state" });
  }, [sendRaw]);

  const submitTurn = useCallback(
    (
      strokes: Array<{
        points: Array<{ x: number; y: number }>;
        color: string;
        width: number;
      }>
    ): boolean => {
      if (flowSnapshot.stateId !== "playing") return false;
      return sendRaw({ type: "submit_turn", strokes });
    },
    [flowSnapshot.stateId, sendRaw],
  );

  const sendStroke = useCallback(
    (stroke: StrokeData) => {
      if (flowSnapshot.stateId !== "playing") return;
      sendRaw({ type: "draw_stroke", stroke });
    },
    [flowSnapshot.stateId, sendRaw],
  );

  const sendClear = useCallback(() => {
    if (flowSnapshot.stateId !== "playing") return;
    sendRaw({ type: "draw_clear" });
  }, [flowSnapshot.stateId, sendRaw]);

  const sendUndo = useCallback(() => {
    if (flowSnapshot.stateId !== "playing") return;
    sendRaw({ type: "draw_undo" });
  }, [flowSnapshot.stateId, sendRaw]);

  const setCallbacks = useCallback((callbacks: WebSocketCallbacks) => {
    callbacksRef.current = callbacks;
  }, []);

  const canAction = useCallback(
    (action: "findMatch" | "cancelSearch" | "submitTurn" | "draw"): boolean => {
      switch (action) {
        case "findMatch":
          return flowSnapshot.stateId !== "playing";
        case "cancelSearch":
          return flowSnapshot.stateId === "queueing" || flowSnapshot.stateId === "matched";
        case "submitTurn":
        case "draw":
          return flowSnapshot.stateId === "playing";
      }
    },
    [flowSnapshot.stateId],
  );

  const value = useMemo(
    () => ({
      connectionStatus,
      matchStatus,
      flowState: flowSnapshot.stateId,
      matchInfo,
      gameState,
      queuePosition: flowSnapshot.model.queuePosition,
      friendRoomStatus: friendRoomState.status,
      friendRoomCode: friendRoomState.roomCode,
      friendRoomError: friendRoomState.error?.message ?? null,
      friendRoomCodeExpired: friendRoomState.error?.codeExpired ?? false,
      friendRoomExpiresAt: friendRoomState.expiresAt,
      inviteJoin: friendRoomState.invite,
      lastError,
      errorState,
      canRetry,
      retryDelayMs: flowSnapshot.model.retryDelayMs,
      connect: joinQueue,
      disconnect: leaveEverything,
      resetState: leaveEverything,
      joinQueue,
      leaveQueue,
      createFriendRoom,
      joinFriendRoom,
      joinInviteRoom,
      cancelInviteJoin,
      finishInviteJoin,
      isJoiningInvite,
      leaveFriendRoom: leaveEverything,
      clearFriendRoomError,
      requestGameState,
      submitTurn,
      sendStroke,
      sendClear,
      sendUndo,
      setCallbacks,
      dispatchFlow,
      canAction,
    }),
    [
      connectionStatus,
      matchStatus,
      flowSnapshot,
      matchInfo,
      gameState,
      friendRoomState,
      lastError,
      errorState,
      canRetry,
      joinQueue,
      leaveEverything,
      leaveQueue,
      createFriendRoom,
      joinFriendRoom,
      joinInviteRoom,
      cancelInviteJoin,
      finishInviteJoin,
      isJoiningInvite,
      clearFriendRoomError,
      requestGameState,
      submitTurn,
      sendStroke,
      sendClear,
      sendUndo,
      setCallbacks,
      dispatchFlow,
      canAction,
    ],
  );

  return (
    <WebSocketContext.Provider value={value}>
      {children}
    </WebSocketContext.Provider>
  );
}

export function useGameWebSocket() {
  const context = useContext(WebSocketContext);
  if (!context) {
    throw new Error("useGameWebSocket must be used within a WebSocketProvider");
  }
  return context;
}
