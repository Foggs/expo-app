import { describe, expect, it } from "vitest";
import { resultsMayClose } from "@/lib/social/resultsNavigation";

describe("leaving the results screen", () => {
  it("lets an accepted invite take the player home", () => {
    expect(resultsMayClose({ actionType: "POP_TO_TOP", inviteAccepted: true })).toBe(true);
  });

  it("still refuses to pop back into a finished game otherwise", () => {
    for (const actionType of ["POP_TO_TOP", "GO_BACK", "POP"]) {
      expect(resultsMayClose({ actionType, inviteAccepted: false })).toBe(false);
    }
    expect(resultsMayClose({ actionType: "REPLACE", inviteAccepted: false })).toBe(true);
  });
});
