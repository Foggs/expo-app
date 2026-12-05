export const ROOM_CODE_LENGTH = 6;
export const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Sent to a player still waiting in a room that expired before their friend joined. */
export const ROOM_EXPIRED_WAITING_MESSAGE =
  "This invite code has expired. Create a new code to play with your friend.";

const ROOM_CODE_PATTERN = new RegExp(
  `^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`
);
const ROOM_CODE_SANITIZE_PATTERN = new RegExp(
  `[^${ROOM_CODE_ALPHABET}]`,
  "g"
);

export function normalizeRoomCode(input: string): string {
  return input
    .toUpperCase()
    .replace(ROOM_CODE_SANITIZE_PATTERN, "")
    .slice(0, ROOM_CODE_LENGTH);
}

export function isValidRoomCode(code: string): boolean {
  return ROOM_CODE_PATTERN.test(code);
}


/**
 * How the time left on a shared invite code is shown while waiting for a
 * friend. Seconds round up, so a fresh 10-minute code reads "10:00".
 */
export function describeRoomTimeLeft(msLeft: number): { text: string; accessibilityLabel: string } {
  if (!(msLeft > 0)) {
    return { text: "This code has expired", accessibilityLabel: "This code has expired" };
  }
  const totalSeconds = Math.ceil(msLeft / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const text = `Code expires in ${minutes}:${String(seconds).padStart(2, "0")}`;
  const spokenMinutes = Math.ceil(totalSeconds / 60);
  const accessibilityLabel =
    totalSeconds < 60
      ? `Code expires in ${totalSeconds} ${totalSeconds === 1 ? "second" : "seconds"}`
      : `Code expires in about ${spokenMinutes} ${spokenMinutes === 1 ? "minute" : "minutes"}`;
  return { text, accessibilityLabel };
}
