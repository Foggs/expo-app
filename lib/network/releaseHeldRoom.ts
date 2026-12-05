/**
 * When a host leaves a code room they created, leave_room on the main
 * connection may never arrive: the app may still be reconnecting, or the
 * connection may have died without the app noticing yet (a phone switching
 * networks). The server would then keep holding the code for the rest of its
 * reconnect window and tell friends the host is reconnecting. This opens a
 * short-lived connection that asks the server to let that code go, retrying
 * with growing delays until the server answers or the hold would have ended
 * anyway. The release is harmless when leave_room did arrive.
 */

/**
 * Which code, if any, to release on a separate connection when the player
 * leaves: the code being taken back after a dropped connection, otherwise the
 * code this player created and is waiting in.
 */
export function roomCodeToReleaseOnLeave(state: {
  resumingRoomCode: string | null;
  hostedRoomCode: string | null;
}): string | null {
  return state.resumingRoomCode ?? state.hostedRoomCode;
}

const FIRST_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 5_000;
/** How long one connection may take to answer before it is dropped and retried. */
const ANSWER_TIMEOUT_MS = 8_000;

type ReleaseSocket = Pick<WebSocket, "send" | "close"> & {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
};

export interface ReleaseHeldRoomOptions {
  roomCode: string;
  url: string;
  getSessionToken: () => Promise<string>;
  /** Stop trying after this time: the server lets the code go by itself by then. */
  giveUpAt: number;
  createSocket?: (url: string) => ReleaseSocket;
  /** Called once when it stops: answered, gave up, or stopped by the caller. */
  onFinished?: () => void;
}

/** Starts releasing the held code; returns a function that stops trying. */
export function releaseHeldRoom(options: ReleaseHeldRoomOptions): () => void {
  const { roomCode, url, getSessionToken, giveUpAt } = options;
  const createSocket = options.createSocket ?? ((socketUrl: string) => new WebSocket(socketUrl));

  let stopped = false;
  let attempts = 0;
  let socket: ReleaseSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let answerTimer: ReturnType<typeof setTimeout> | null = null;

  const dropSocket = () => {
    if (answerTimer) {
      clearTimeout(answerTimer);
      answerTimer = null;
    }
    const current = socket;
    socket = null;
    if (!current) return;
    current.onopen = null;
    current.onmessage = null;
    current.onclose = null;
    current.onerror = null;
    try {
      current.close();
    } catch {
      // Already closed.
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    dropSocket();
    options.onFinished?.();
  };

  const retry = () => {
    dropSocket();
    if (stopped) return;
    const msLeft = giveUpAt - Date.now();
    if (msLeft <= 0) {
      stop();
      return;
    }
    const delay = Math.min(FIRST_RETRY_DELAY_MS * 2 ** attempts, MAX_RETRY_DELAY_MS, msLeft);
    attempts += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void attempt();
    }, delay);
  };

  const attempt = async () => {
    if (stopped) return;
    let sessionToken: string;
    let ws: ReleaseSocket;
    try {
      sessionToken = await getSessionToken();
      if (stopped) return;
      ws = createSocket(url);
    } catch {
      retry();
      return;
    }
    socket = ws;

    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({ type: "authenticate", sessionToken }));
        ws.send(JSON.stringify({ type: "release_room", roomCode }));
      } catch {
        if (socket === ws) retry();
      }
    };
    ws.onmessage = (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (
        typeof message === "object" &&
        message !== null &&
        (message as { type?: unknown }).type === "room_released" &&
        (message as { roomCode?: unknown }).roomCode === roomCode
      ) {
        stop();
      }
    };
    ws.onclose = () => {
      if (socket === ws) retry();
    };
    // A failed connection also closes; the retry happens there.
    ws.onerror = () => {};
    answerTimer = setTimeout(() => {
      answerTimer = null;
      if (socket === ws) retry();
    }, ANSWER_TIMEOUT_MS);
  };

  void attempt();
  return stop;
}
