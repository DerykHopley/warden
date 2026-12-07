// Ask Warden's step in the daily Job (spec #1072, slice 4a, #1185; ADR 0009): for each Team, it deletes the
// conversations whose last message is more than CHAT_CONVERSATION_RETENTION_DAYS before the Job's `now`, and with
// them their checkpoints and writes (the tables' cascade). It runs inside `withTeam`, so row-level security keeps it
// to that Team. The step's shape is the daily Job's `DailyStep`, written here as Guard's is, so the module needn't
// import the start-up file.
import type { WithTeam } from "../../with-team.ts";

/** How long a conversation is kept after its last message: then the daily Job deletes it. */
export const CHAT_CONVERSATION_RETENTION_DAYS = 30;

const DAY_MS = 24 * 60 * 60_000;

/** The step's counts for one Team, summed over the Teams in the Job's closing line under `steps.chat`. */
export type ChatDailyCounts = { conversationsDeleted: number };

export interface ChatDailyStep {
  name: string;
  /** A delete that throws fails it whole; it never fails in part. */
  run(team: string, now: Date): Promise<{ failed: boolean; counts: ChatDailyCounts }>;
}

export function createChatDailyStep({ withTeam }: { withTeam: WithTeam }): ChatDailyStep {
  return {
    name: "chat",
    async run(team, now) {
      const before = new Date(now.getTime() - CHAT_CONVERSATION_RETENTION_DAYS * DAY_MS);
      const deleted = await withTeam(team, (tx) =>
        tx
          .deleteFrom("chat_conversations")
          .where("last_message_at", "<", before)
          .executeTakeFirst(),
      );
      return { failed: false, counts: { conversationsDeleted: Number(deleted.numDeletedRows) } };
    },
  };
}
