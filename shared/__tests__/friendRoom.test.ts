import { describe, expect, it } from "vitest";
import { describeRoomTimeLeft } from "../friendRoom";

describe("time left on a shared invite code", () => {
  it("shows a fresh 10-minute code as 10:00", () => {
    expect(describeRoomTimeLeft(10 * 60_000)).toEqual({
      text: "Code expires in 10:00",
      accessibilityLabel: "Code expires in about 10 minutes",
    });
  });

  it("rounds partial seconds up so the countdown never shows 0:00 early", () => {
    expect(describeRoomTimeLeft(9 * 60_000 + 41_200).text).toBe("Code expires in 9:42");
    expect(describeRoomTimeLeft(400).text).toBe("Code expires in 0:01");
  });

  it("speaks the last minute in seconds", () => {
    expect(describeRoomTimeLeft(59_000).accessibilityLabel).toBe("Code expires in 59 seconds");
    expect(describeRoomTimeLeft(1_000).accessibilityLabel).toBe("Code expires in 1 second");
    expect(describeRoomTimeLeft(61_000).accessibilityLabel).toBe("Code expires in about 2 minutes");
  });

  it("says the code has expired once time runs out", () => {
    for (const msLeft of [0, -5_000, Number.NaN]) {
      expect(describeRoomTimeLeft(msLeft).text).toBe("This code has expired");
    }
  });
});
