/**
 * Whether the results screen, which normally refuses to be popped back into a
 * finished game, should let a navigation action remove it. Replacements are
 * deliberate exits; an accepted invite must reach home to start its match.
 */
export function resultsMayClose(input: { actionType: string; inviteAccepted: boolean }): boolean {
  return input.actionType === "REPLACE" || input.inviteAccepted;
}
