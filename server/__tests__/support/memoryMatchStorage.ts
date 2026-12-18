import type { Game } from "@shared/schema";
import type { MatchHubStorage } from "../../matchHub";

/** A save step a test can hold open, to stage a player leaving mid-save. */
export type Gate = { opened: Promise<void>; open: () => void };

function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/**
 * In-memory games, turns and blocks for match hub tests. `holdNextMarkActive`
 * pauses the step that marks a new game active, like a slow database write.
 */
export function createMemoryMatchStorage() {
  const games = new Map<string, Partial<Game> & { id: string }>();
  const turns: { gameId: string; playerRole: string; round: number }[] = [];
  const blockedPairs: [string, string][] = [];
  let nextId = 1;
  let markActiveGate: Gate | null = null;
  let failNextCreateGame = false;

  const storage: MatchHubStorage = {
    async createGame(_player1Id, player1SessionKey, player2SessionKey) {
      if (failNextCreateGame) {
        failNextCreateGame = false;
        throw new Error("database unavailable");
      }
      const id = `game-${nextId++}`;
      const game = { id, status: "waiting", player1SessionKey, player2SessionKey } as Game;
      games.set(id, game);
      return game;
    },
    async updateGame(id, data) {
      if (data.status === "active" && markActiveGate) {
        const held = markActiveGate;
        markActiveGate = null;
        await held.opened;
      }
      const game = games.get(id);
      if (!game) return undefined;
      Object.assign(game, data);
      return game as Game;
    },
    async createTurn(data) {
      turns.push({ gameId: data.gameId, playerRole: data.playerRole, round: data.round });
      return { id: `turn-${turns.length}`, ...data } as never;
    },
    async arePlayersBlocked(firstKeys, secondKeys) {
      return blockedPairs.some(
        ([a, b]) => (firstKeys.includes(a) && secondKeys.includes(b)) || (firstKeys.includes(b) && secondKeys.includes(a)),
      );
    },
  };

  return {
    storage,
    games,
    turns,
    block(firstKey: string, secondKey: string) {
      blockedPairs.push([firstKey, secondKey]);
    },
    /** Holds the next "mark active" write until the returned gate opens. */
    holdNextMarkActive(): Gate {
      markActiveGate = gate();
      return markActiveGate;
    },
    failNextCreateGame() {
      failNextCreateGame = true;
    },
  };
}
