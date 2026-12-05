import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseHeldRoom, roomCodeToReleaseOnLeave } from "../releaseHeldRoom";

class FakeSocket {
  sent: unknown[] = [];
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.({} as Event);
  }
  answer(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }
  fail() {
    this.onclose?.({} as CloseEvent);
  }
}

describe("releaseHeldRoom", () => {
  let sockets: FakeSocket[];
  const createSocket = () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks the server to release the code and stops once it answers", async () => {
    const onFinished = vi.fn();
    releaseHeldRoom({
      roomCode: "DUEL42",
      url: "ws://test/ws",
      getSessionToken: async () => "token",
      giveUpAt: Date.now() + 30_000,
      createSocket,
      onFinished,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(sockets).toHaveLength(1);
    sockets[0].open();
    expect(sockets[0].sent).toEqual([
      { type: "authenticate", sessionToken: "token" },
      { type: "release_room", roomCode: "DUEL42" },
    ]);

    // An answer about another code is not this one.
    sockets[0].answer({ type: "room_released", roomCode: "OTHER1" });
    expect(onFinished).not.toHaveBeenCalled();

    sockets[0].answer({ type: "room_released", roomCode: "DUEL42" });
    expect(sockets[0].closed).toBe(true);
    expect(onFinished).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });

  it("retries a failed connection until the hold would have ended", async () => {
    const onFinished = vi.fn();
    releaseHeldRoom({
      roomCode: "DUEL42",
      url: "ws://test/ws",
      getSessionToken: async () => "token",
      giveUpAt: Date.now() + 3_000,
      createSocket,
      onFinished,
    });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].fail();
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);

    // A connection that never answers is dropped and retried too.
    sockets[1].open();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(sockets[1].closed).toBe(true);
    expect(onFinished).toHaveBeenCalledTimes(1);

    const count = sockets.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(count);
  });

  it("stops when the caller stops it", async () => {
    const stop = releaseHeldRoom({
      roomCode: "DUEL42",
      url: "ws://test/ws",
      getSessionToken: async () => "token",
      giveUpAt: Date.now() + 30_000,
      createSocket,
    });
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(sockets[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });
});

describe("roomCodeToReleaseOnLeave", () => {
  it("releases a code the host created even when the connection still looks open", () => {
    // The connection may have died silently, so leave_room may never arrive.
    expect(roomCodeToReleaseOnLeave({ resumingRoomCode: null, hostedRoomCode: "DUEL42" })).toBe("DUEL42");
  });

  it("releases the code being taken back after a dropped connection", () => {
    expect(roomCodeToReleaseOnLeave({ resumingRoomCode: "DUEL42", hostedRoomCode: null })).toBe("DUEL42");
    expect(roomCodeToReleaseOnLeave({ resumingRoomCode: "DUEL42", hostedRoomCode: "DUEL42" })).toBe("DUEL42");
  });

  it("releases nothing for a player who did not create the room", () => {
    expect(roomCodeToReleaseOnLeave({ resumingRoomCode: null, hostedRoomCode: null })).toBeNull();
  });
});
