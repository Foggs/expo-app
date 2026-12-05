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
import {
  HOST_RECONNECT_GRACE_MS,
  ROOM_CODE_LENGTH,
  ROOM_LOST_ON_DISCONNECT_MESSAGE,
  isValidRoomCode,
  normalizeRoomCode,
} from "@shared/friendRoom";
import { createMachine } from "@/lib/state";
import type { FlowError, ErrorClass } from "@/lib/state";
import { classifyError, toFlowError } from "@/lib/state";
import {
  matchFlowStates,
  INITIAL_MATCH_FLOW_MODEL,
} from "@/lib/state/matchFlow";
import { resolveNativeWsUrl } from "@/lib/network/endpoints";
import { wsServerMessageSchema } from "@/lib/network/serverMessages";
import { releaseHeldRoom, roomCodeToReleaseOnLeave } from "@/lib/network/releaseHeldRoom";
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
/**
 * "reconnecting": this player created the code, their connection dropped, and
 * they are getting the same code back (the server holds it for a short while).
 */
export type FriendRoomStatus =
  | "idle"
  | "creating"
  | "joining"
  | "waiting_for_friend"
  | "reconnecting";

export interface MatchInfo {
  gameId: string;
  playerRole: "player1" | "player2";
  opponentName: string;
  opponentPlayerId: string;
  matchType: MatchType;
}

export interface GameStateFromServer {
  gameId: string;
  currentRound: number;
  currentPlayer: "player1" | "player2";
  totalRounds: number;
  status: "active" | "completed" | "abandoned" | "waiting";
}

export interface StrokeData {
  id: string;
  path: string;
  color: string;
  strokeWidth: number;
}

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
  /** Local time (ms) when the code this player is sharing stops working; null when unknown. */
  friendRoomExpiresAt: number | null;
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
/** First retry delay while a host gets their room code back; doubles up to the max. */
const HOST_RESUME_FIRST_DELAY_MS = 500;
const HOST_RESUME_MAX_DELAY_MS = 5_000;
/** Time after the server's hold ends to wait for an answer already on its way. */
const HOST_RESUME_ANSWER_MARGIN_MS = 5_000;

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
  const [friendRoomStatus, setFriendRoomStatus] =
    useState<FriendRoomStatus>("idle");
  const [friendRoomCode, setFriendRoomCode] = useState<string | null>(null);
  const [friendRoomError, setFriendRoomError] = useState<string | null>(null);
  // Tied to the code it was reported for, so it never outlives that room.
  const [friendRoomExpiry, setFriendRoomExpiry] = useState<{
    roomCode: string;
    expiresAt: number;
  } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const openingSocketRef = useRef(false);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null); // TIMER-KEY: playing/queueing (active connection)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); // TIMER-KEY: error_recoverable
  const backoffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); // TIMER-KEY: error_backoff
  const pendingRoomActionRef = useRef<Record<string, unknown> | null>(null);
  const activeMatchTypeRef = useRef<MatchType | null>(null);
  const friendRoomCodeRef = useRef<string | null>(null);
  /** The code this player created and is waiting in, so a dropped connection can resume it. */
  const hostedRoomCodeRef = useRef<string | null>(null);
  /** Set while getting a hosted room code back after the connection dropped. */
  const hostResumeRef = useRef<{ roomCode: string; deadline: number; attempts: number } | null>(null);
  const hostResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hostResumeGiveUpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Stops for short-lived connections releasing codes the host left while reconnecting. */
  const heldRoomReleasesRef = useRef<Set<() => void>>(new Set());
  const openSocketRef = useRef<() => void>(() => {});
  const closeSocketRef = useRef<() => void>(() => {});
  const mountedRef = useRef(true);
  const callbacksRef = useRef<WebSocketCallbacks>({});
  const backgroundedAtRef = useRef<number | null>(null);
  const machineRef = useRef<ReturnType<typeof createMachine<MatchFlowModel, MatchFlowEvent, MatchFlowEffect>> | null>(null);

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

  const clearHostResume = useCallback(() => {
    hostResumeRef.current = null;
    if (hostResumeTimerRef.current) {
      clearTimeout(hostResumeTimerRef.current);
      hostResumeTimerRef.current = null;
    }
    if (hostResumeGiveUpTimerRef.current) {
      clearTimeout(hostResumeGiveUpTimerRef.current);
      hostResumeGiveUpTimerRef.current = null;
    }
  }, []);

  /** The hosted code could not be recovered in time: back to the start, saying why. */
  const giveUpHostResume = useCallback(() => {
    clearHostResume();
    hostedRoomCodeRef.current = null;
    pendingRoomActionRef.current = null;
    setFriendRoomStatus("idle");
    setFriendRoomCode(null);
    setFriendRoomError(ROOM_LOST_ON_DISCONNECT_MESSAGE);
  }, [clearHostResume]);

  /** Opens a new connection that asks for the hosted room code back. */
  const attemptHostResume = useCallback(() => {
    const resume = hostResumeRef.current;
    if (!resume || !mountedRef.current) return;
    if (hostResumeTimerRef.current) {
      clearTimeout(hostResumeTimerRef.current);
      hostResumeTimerRef.current = null;
    }
    pendingRoomActionRef.current = { type: "resume_room", roomCode: resume.roomCode };
    openSocketRef.current();
  }, []);

  /** Retries with growing delays until the server's hold on the code runs out. */
  const scheduleHostResume = useCallback(() => {
    const resume = hostResumeRef.current;
    if (!resume || !mountedRef.current) return;
    const msLeft = resume.deadline - Date.now();
    if (msLeft <= 0) {
      giveUpHostResume();
      return;
    }
    const delay = Math.min(
      HOST_RESUME_FIRST_DELAY_MS * 2 ** resume.attempts,
      HOST_RESUME_MAX_DELAY_MS,
      msLeft,
    );
    resume.attempts += 1;
    if (hostResumeTimerRef.current) clearTimeout(hostResumeTimerRef.current);
    hostResumeTimerRef.current = setTimeout(() => {
      hostResumeTimerRef.current = null;
      if (hostResumeRef.current === resume) attemptHostResume();
    }, delay);
  }, [attemptHostResume, giveUpHostResume]);

  const sendRaw = useCallback((msg: Record<string, unknown>): boolean => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  const handleWsMessage = useCallback((data: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      if (__DEV__) console.warn("[WS] Failed to parse message:", data.slice(0, 200));
      return;
    }

    const result = wsServerMessageSchema.safeParse(parsed);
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
        activeMatchTypeRef.current = msg.matchType;
        pendingRoomActionRef.current = null;
        hostedRoomCodeRef.current = null;
        clearHostResume();
        setFriendRoomStatus("idle");
        setFriendRoomCode(null);
        setFriendRoomError(null);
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
        pendingRoomActionRef.current = null;
        hostedRoomCodeRef.current = msg.roomCode;
        setFriendRoomStatus("waiting_for_friend");
        setFriendRoomCode(msg.roomCode);
        setFriendRoomExpiry({ roomCode: msg.roomCode, expiresAt: Date.now() + msg.expiresInMs });
        setFriendRoomError(null);
        break;

      case "room_joined":
        pendingRoomActionRef.current = null;
        hostedRoomCodeRef.current = null;
        setFriendRoomStatus("waiting_for_friend");
        setFriendRoomCode(msg.roomCode);
        setFriendRoomExpiry(null);
        setFriendRoomError(null);
        break;

      case "room_reopened":
        // The friend who joined is gone; keep waiting with the same code,
        // whose time the server just reset.
        pendingRoomActionRef.current = null;
        hostedRoomCodeRef.current = msg.roomCode;
        setFriendRoomStatus("waiting_for_friend");
        setFriendRoomCode(msg.roomCode);
        setFriendRoomExpiry({ roomCode: msg.roomCode, expiresAt: Date.now() + msg.expiresInMs });
        setFriendRoomError(msg.message);
        break;

      case "room_resumed":
        // Reconnected in time: the code already shared keeps working.
        pendingRoomActionRef.current = null;
        clearHostResume();
        hostedRoomCodeRef.current = msg.roomCode;
        setFriendRoomStatus("waiting_for_friend");
        setFriendRoomCode(msg.roomCode);
        setFriendRoomExpiry({ roomCode: msg.roomCode, expiresAt: Date.now() + msg.expiresInMs });
        setFriendRoomError(null);
        break;

      case "room_error":
        pendingRoomActionRef.current = null;
        hostedRoomCodeRef.current = null;
        clearHostResume();
        setFriendRoomStatus("idle");
        setFriendRoomCode(null);
        setFriendRoomError(msg.message);
        cb.onError?.(msg.message, msg.code ?? "ROOM_ERROR");
        break;

      case "flow_error": {
        const flowError = toFlowError(
          { message: msg.message, code: msg.code },
          "server",
          machine?.model.stateVersion ?? 0,
        );
        machine?.dispatch({ type: "ERROR_RAISED", error: flowError });
        break;
      }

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
  }, [sendRaw, clearHostResume]);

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
        if (pendingRoomActionRef.current) {
          const action = pendingRoomActionRef.current;
          pendingRoomActionRef.current = null;
          try {
            ws.send(JSON.stringify(action));
          } catch {
            setFriendRoomStatus("idle");
            setFriendRoomCode(null);
            setFriendRoomError("Failed to send friend room request.");
          }
        }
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
        const inFriendRoom =
          friendRoomCodeRef.current !== null && machineRef.current?.currentStateId === "idle";
        if (hostResumeRef.current) {
          // A reconnect attempt failed; try again while the code is held.
          scheduleHostResume();
        } else if (
          inFriendRoom &&
          hostedRoomCodeRef.current !== null &&
          hostedRoomCodeRef.current === friendRoomCodeRef.current
        ) {
          // This player's code is already shared: the server holds it for a
          // short while, so reconnect and take it back.
          const resume = {
            roomCode: hostedRoomCodeRef.current,
            deadline: Date.now() + HOST_RECONNECT_GRACE_MS,
            attempts: 0,
          };
          hostResumeRef.current = resume;
          pendingRoomActionRef.current = null;
          setFriendRoomStatus("reconnecting");
          setFriendRoomError(null);
          hostResumeGiveUpTimerRef.current = setTimeout(() => {
            hostResumeGiveUpTimerRef.current = null;
            if (hostResumeRef.current !== resume) return;
            closeSocketRef.current();
            giveUpHostResume();
          }, HOST_RECONNECT_GRACE_MS + HOST_RESUME_ANSWER_MARGIN_MS);
          scheduleHostResume();
        } else if (inFriendRoom) {
          pendingRoomActionRef.current = null;
          setFriendRoomStatus("idle");
          setFriendRoomCode(null);
          setFriendRoomError("Connection lost while in friend room.");
        }
        machineRef.current?.dispatch({ type: "WS_CLOSED", code: event.code });
      };

      ws.onerror = () => {
        if (!mountedRef.current) return;
        if (
          !hostResumeRef.current &&
          friendRoomCodeRef.current &&
          machineRef.current?.currentStateId === "idle"
        ) {
          setFriendRoomError("Friend room connection failed.");
        }
        callbacksRef.current.onError?.(
          "WebSocket connection error",
          "WS_ERROR",
        );
      };
    } catch {
      machineRef.current?.dispatch({ type: "WS_CLOSED" });
      if (hostResumeRef.current) scheduleHostResume();
    } finally {
      openingSocketRef.current = false;
    }
  }, [clearPingTimer, sendRaw, handleWsMessage, scheduleHostResume, giveUpHostResume]);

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

  openSocketRef.current = openSocket;
  closeSocketRef.current = closeSocket;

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
    });

    return () => {
      unsubscribe();
      machineRef.current = null;
    };
  }, [effectRunner]);

  useEffect(() => {
    friendRoomCodeRef.current = friendRoomCode;
  }, [friendRoomCode]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingRoomActionRef.current = null;
      activeMatchTypeRef.current = null;
      clearPingTimer();
      clearReconnectTimer();
      clearBackoffTimer();
      clearHostResume();
      for (const stopRelease of heldRoomReleasesRef.current) stopRelease();
      heldRoomReleasesRef.current.clear();
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [clearPingTimer, clearReconnectTimer, clearBackoffTimer, clearHostResume]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "background" || nextState === "inactive") {
        backgroundedAtRef.current = Date.now();
      } else if (nextState === "active") {
        if (backgroundedAtRef.current !== null && machineRef.current?.currentStateId === "playing") {
          sendRaw({ type: "request_game_state" });
        }
        // Back in the app while getting a hosted code back: retry now rather
        // than after the remaining delay.
        if (hostResumeRef.current && !wsRef.current && !openingSocketRef.current) {
          attemptHostResume();
        }
        backgroundedAtRef.current = null;
      }
    });
    return () => subscription.remove();
  }, [sendRaw, attemptHostResume]);

  const connectionStatus = flowStateToConnectionStatus(flowSnapshot.stateId);
  const matchStatus = flowStateToMatchStatus(flowSnapshot.stateId);
  const lastError = flowSnapshot.model.lastError;
  const errorState = flowStateToErrorState(flowSnapshot.stateId, flowSnapshot.model);
  const friendRoomExpiresAt =
    (friendRoomStatus === "waiting_for_friend" || friendRoomStatus === "reconnecting") &&
    friendRoomCode !== null &&
    friendRoomExpiry?.roomCode === friendRoomCode
      ? friendRoomExpiry.expiresAt
      : null;
  const canRetry = flowSnapshot.stateId === "error_recoverable" || flowSnapshot.stateId === "error_backoff";

  const dispatchFlow = useCallback((event: MatchFlowEvent) => {
    machineRef.current?.dispatch(event);
  }, []);

  const clearLocalSessionState = useCallback(
    (options?: { clearFriendError?: boolean }) => {
      setMatchInfo(null);
      setGameState(null);
      setFriendRoomStatus("idle");
      setFriendRoomCode(null);
      if (options?.clearFriendError ?? true) {
        setFriendRoomError(null);
      }
    },
    [],
  );

  /**
   * The host left a code they created. leave_room may never arrive (the app is
   * reconnecting, or its connection died without the app noticing yet), so
   * also ask the server to drop the code on a separate, short-lived connection.
   */
  const releaseHeldRoomCode = useCallback((roomCode: string) => {
    let url: string;
    try {
      url = getWsUrl();
    } catch {
      return;
    }
    const releases = heldRoomReleasesRef.current;
    const stopRelease: () => void = releaseHeldRoom({
      roomCode,
      url,
      getSessionToken,
      giveUpAt: Date.now() + HOST_RECONNECT_GRACE_MS + HOST_RESUME_ANSWER_MARGIN_MS,
      onFinished: () => releases.delete(stopRelease),
    });
    releases.add(stopRelease);
  }, []);

  const stopCurrentMode = useCallback(
    (options?: { clearFriendError?: boolean }) => {
      pendingRoomActionRef.current = null;
      const heldRoomCode = roomCodeToReleaseOnLeave({
        resumingRoomCode: hostResumeRef.current?.roomCode ?? null,
        hostedRoomCode: hostedRoomCodeRef.current,
      });
      hostedRoomCodeRef.current = null;
      clearHostResume();
      if (heldRoomCode) releaseHeldRoomCode(heldRoomCode);
      const shouldLeaveQueue =
        flowSnapshot.stateId === "queueing" || flowSnapshot.stateId === "matched";
      if (shouldLeaveQueue) {
        sendRaw({ type: "leave_queue" });
      }

      const shouldLeaveRoom =
        activeMatchTypeRef.current === "friend" ||
        friendRoomCodeRef.current !== null ||
        friendRoomStatus !== "idle";
      if (shouldLeaveRoom) {
        sendRaw({ type: "leave_room" });
      }

      activeMatchTypeRef.current = null;
      machineRef.current?.dispatch({ type: "DISCONNECT_REQUESTED" });
      closeSocket();
      clearLocalSessionState(options);
    },
    [
      flowSnapshot.stateId,
      friendRoomStatus,
      sendRaw,
      closeSocket,
      clearLocalSessionState,
      clearHostResume,
      releaseHeldRoomCode,
    ],
  );

  type SwitchTarget = "queue" | "friend_create" | "friend_join";

  const switchToMode = useCallback(
    (target: SwitchTarget, roomCode?: string): boolean => {
      if (flowSnapshot.stateId === "playing") {
        setFriendRoomError("Finish the current game before starting a new one.");
        return false;
      }

      stopCurrentMode({ clearFriendError: false });

      if (target === "queue") {
        setFriendRoomError(null);
        machineRef.current?.dispatch({ type: "FIND_MATCH_CLICKED" });
        return true;
      }

      const nextStatus: FriendRoomStatus =
        target === "friend_create" ? "creating" : "joining";
      const action: Record<string, unknown> =
        target === "friend_create"
          ? { type: "create_room" }
          : { type: "join_room", roomCode };

      setFriendRoomStatus(nextStatus);
      setFriendRoomCode(target === "friend_join" ? roomCode ?? null : null);
      setFriendRoomError(null);
      pendingRoomActionRef.current = action;

      if (wsRef.current?.readyState === WebSocket.OPEN) {
        const sent = sendRaw(action);
        if (sent) {
          pendingRoomActionRef.current = null;
          return true;
        }
        pendingRoomActionRef.current = null;
        setFriendRoomStatus("idle");
        setFriendRoomCode(null);
        setFriendRoomError("Unable to send friend room request.");
        return false;
      }

      openSocket();
      return true;
    },
    [flowSnapshot.stateId, stopCurrentMode, sendRaw, openSocket],
  );

  const connect = useCallback(() => {
    switchToMode("queue");
  }, [switchToMode]);

  const disconnect = useCallback(() => {
    stopCurrentMode();
  }, [stopCurrentMode]);

  const resetState = useCallback(() => {
    stopCurrentMode();
  }, [stopCurrentMode]);

  const joinQueue = useCallback(() => {
    switchToMode("queue");
  }, [switchToMode]);

  const leaveQueue = useCallback(() => {
    machineRef.current?.dispatch({ type: "CANCEL_SEARCH" });
  }, []);

  const createFriendRoom = useCallback((): boolean => {
    return switchToMode("friend_create");
  }, [switchToMode]);

  const joinFriendRoom = useCallback(
    (roomInput: string): boolean => {
      const roomCode = normalizeRoomCode(roomInput);
      if (!isValidRoomCode(roomCode)) {
        setFriendRoomError(
          `Enter a valid ${ROOM_CODE_LENGTH}-character room code.`,
        );
        return false;
      }
      return switchToMode("friend_join", roomCode);
    },
    [switchToMode],
  );

  // When the device identity is replaced (the Game Center player signed out
  // or changed), stop waiting for a match under the old identity. A game
  // already in progress finishes; the next connection uses the new token.
  const { tokenGeneration } = usePlayerIdentity();
  const seenTokenGenerationRef = useRef(tokenGeneration);
  useEffect(() => {
    if (seenTokenGenerationRef.current === tokenGeneration) return;
    seenTokenGenerationRef.current = tokenGeneration;
    const waitingForMatch =
      flowSnapshot.stateId === "queueing" || friendRoomStatus !== "idle";
    if (waitingForMatch) stopCurrentMode();
  }, [tokenGeneration, flowSnapshot.stateId, friendRoomStatus, stopCurrentMode]);

  const leaveFriendRoom = useCallback(() => {
    stopCurrentMode();
  }, [stopCurrentMode]);

  const clearFriendRoomError = useCallback(() => {
    setFriendRoomError(null);
  }, []);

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
      friendRoomStatus,
      friendRoomCode,
      friendRoomError,
      friendRoomExpiresAt,
      lastError,
      errorState,
      canRetry,
      retryDelayMs: flowSnapshot.model.retryDelayMs,
      connect,
      disconnect,
      resetState,
      joinQueue,
      leaveQueue,
      createFriendRoom,
      joinFriendRoom,
      leaveFriendRoom,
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
      friendRoomStatus,
      friendRoomCode,
      friendRoomError,
      friendRoomExpiresAt,
      lastError,
      errorState,
      canRetry,
      connect,
      disconnect,
      resetState,
      joinQueue,
      leaveQueue,
      createFriendRoom,
      joinFriendRoom,
      leaveFriendRoom,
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
