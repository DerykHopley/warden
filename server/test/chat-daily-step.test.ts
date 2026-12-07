// Ask Warden's step in the daily Job (#1185): for each Team, it deletes the conversations whose last message is more
// than CHAT_CONVERSATION_RETENTION_DAYS before the Job's `now`, with their checkpoints and writes. On the suite's
// shared database, each case with Teams of its own.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, inject } from "vitest";
import {
  CHAT_CONVERSATION_RETENTION_DAYS,
  createChatDailyStep,
} from "../src/modules/chat/chat-daily-step.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { newTeam } from "./helpers.ts";

let pool: pg.Pool;
let withTeam: WithTeam;

beforeAll(() => {
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
});

afterAll(async () => {
  await pool.end();
});

const NOW = new Date("2026-12-07T03:00:00Z");
const DAY_MS = 24 * 60 * 60_000;
const daysBefore = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

/** A conversation in `team` whose last message was `days` before NOW, with one checkpoint and one pending write. */
async function conversation(team: string, id: string, days: number) {
  await withTeam(team, async (tx) => {
    await tx
      .insertInto("chat_conversations")
      .values({
        team_id: team,
        id,
        user_id: "user_ada",
        started_at: daysBefore(days + 1),
        last_message_at: daysBefore(days),
      })
      .execute();
    await tx
      .insertInto("chat_checkpoints")
      .values({
        team_id: team,
        conversation_id: id,
        checkpoint_id: `${id}-checkpoint`,
        parent_checkpoint_id: null,
        type: "json",
        checkpoint: Buffer.from("{}"),
        metadata: Buffer.from("{}"),
      })
      .execute();
    await tx
      .insertInto("chat_checkpoint_writes")
      .values({
        team_id: team,
        conversation_id: id,
        checkpoint_id: `${id}-checkpoint`,
        task_id: "task",
        idx: 0,
        channel: "turns",
        type: "json",
        value: Buffer.from("[]"),
      })
      .execute();
  });
}

/** The conversation ids each of the Team's three tables holds, read as that Team. */
const held = (team: string) =>
  withTeam(team, async (tx) => ({
    conversations: (
      await tx.selectFrom("chat_conversations").select("id").orderBy("id").execute()
    ).map((row) => row.id),
    checkpoints: (
      await tx
        .selectFrom("chat_checkpoints")
        .select("conversation_id")
        .orderBy("conversation_id")
        .execute()
    ).map((row) => row.conversation_id),
    writes: (
      await tx
        .selectFrom("chat_checkpoint_writes")
        .select("conversation_id")
        .orderBy("conversation_id")
        .execute()
    ).map((row) => row.conversation_id),
  }));

describe("Ask Warden's daily step", () => {
  it("deletes a conversation whose last message was 31 days before now, with its checkpoints and writes, and keeps one at 29 days and one at 30", async () => {
    expect(CHAT_CONVERSATION_RETENTION_DAYS).toBe(30);
    const team = await newTeam(withTeam);
    const other = await newTeam(withTeam);
    await conversation(team, "a-31-days", 31);
    await conversation(team, "b-30-days", 30);
    await conversation(team, "c-29-days", 29);
    await conversation(other, "other-31-days", 31);
    const step = createChatDailyStep({ withTeam });

    const result = await step.run(team, NOW);

    expect(step.name).toBe("chat");
    expect(result).toEqual({ failed: false, counts: { conversationsDeleted: 1 } });
    const kept = ["b-30-days", "c-29-days"];
    expect(await held(team)).toEqual({ conversations: kept, checkpoints: kept, writes: kept });
    // Another Team's is its own step's to delete.
    expect((await held(other)).conversations).toEqual(["other-31-days"]);
  });

  it("deletes nothing, counting none, for a Team with no conversation", async () => {
    const team = await newTeam(withTeam);

    expect(await createChatDailyStep({ withTeam }).run(team, NOW)).toEqual({
      failed: false,
      counts: { conversationsDeleted: 0 },
    });
  });
});
