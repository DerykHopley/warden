// Ask Warden's checkpointer (#1185): bound to one person in one Team, it stores that person's conversations through
// withTeam on the suite's shared database, keeps only each conversation's newest checkpoint, and neither loads nor
// writes another person's. Each case has a Team of its own, so files running at once never meet.
import { randomUUID } from "node:crypto";
import { emptyCheckpoint } from "@langchain/langgraph";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, inject } from "vitest";
import {
  createChatAgent,
  storedTurns,
  type AgentCall,
  type ChatTurn,
} from "../src/modules/chat/chat-agent.ts";
import {
  createChatCheckpointer,
  createChatConversations,
} from "../src/modules/chat/chat-conversations.ts";
import type { AgentMessage } from "../src/modules/guard/judge-model.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { newTeam } from "./helpers.ts";

const ADA = "user_ada";
const BEN = "user_ben";

let pool: pg.Pool;
let withTeam: WithTeam;

beforeAll(() => {
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
});

afterAll(async () => {
  await pool.end();
});

const threadOf = (conversation: string) => ({
  configurable: { thread_id: conversation, checkpoint_ns: "" },
});

/** Every row of the three tables in `team`, read as that Team. */
const rowsIn = (team: string) =>
  withTeam(team, async (tx) => ({
    conversations: await tx.selectFrom("chat_conversations").selectAll().execute(),
    checkpoints: await tx.selectFrom("chat_checkpoints").selectAll().execute(),
    writes: await tx.selectFrom("chat_checkpoint_writes").selectAll().execute(),
  }));

/** A checkpoint holding `turns`, as the graph would store one. */
function checkpointWith(turns: ChatTurn[]) {
  const checkpoint = emptyCheckpoint();
  checkpoint.channel_values = { turns };
  checkpoint.channel_versions = { turns: 1 };
  return checkpoint;
}

/** Ada's conversation in a new Team, stored through her own checkpointer with one turn. */
async function adasConversation() {
  const team = await newTeam(withTeam);
  const conversation = randomUUID();
  const ada = createChatCheckpointer({ withTeam, team, person: ADA });
  const turn = { question: "Why Open?", finding: "f-1", answer: "Nobody fixed it." };
  await ada.put(
    threadOf(conversation),
    checkpointWith([turn]),
    { source: "update", step: 1, parents: {} },
    {
      turns: 1,
    },
  );
  return { team, conversation, turn };
}

describe("createChatCheckpointer: another person's conversation", () => {
  it("loads Ada's own conversation for Ada", async () => {
    const { team, conversation, turn } = await adasConversation();
    const ada = createChatCheckpointer({ withTeam, team, person: ADA });

    expect(await storedTurns(ada, conversation)).toEqual([turn]);
  });

  it("loads nothing of Ada's for Ben in the same Team: getTuple is undefined", async () => {
    const { team, conversation } = await adasConversation();
    const ben = createChatCheckpointer({ withTeam, team, person: BEN });

    expect(await ben.getTuple(threadOf(conversation))).toBeUndefined();
    const listed = [];
    for await (const tuple of ben.list(threadOf(conversation))) listed.push(tuple);
    expect(listed).toEqual([]);
  });

  it("refuses Ben's put to Ada's conversation, writing nothing", async () => {
    const { team, conversation } = await adasConversation();
    const before = await rowsIn(team);
    const ben = createChatCheckpointer({ withTeam, team, person: BEN });

    await expect(
      ben.put(
        threadOf(conversation),
        checkpointWith([{ question: "Mine now?", finding: "f-1", answer: "No." }]),
        { source: "update", step: 2, parents: {} },
        { turns: 2 },
      ),
    ).rejects.toThrow();
    await expect(
      ben.putWrites(
        { configurable: { ...threadOf(conversation).configurable, checkpoint_id: "x" } },
        [["turns", []]],
        "task",
      ),
    ).rejects.toThrow();

    expect(await rowsIn(team)).toEqual(before);
  });

  it("refuses a checkpoint namespace other than the graph's own", async () => {
    const team = await newTeam(withTeam);
    const ada = createChatCheckpointer({ withTeam, team, person: ADA });

    await expect(
      ada.put(
        { configurable: { thread_id: randomUUID(), checkpoint_ns: "child:1" } },
        checkpointWith([]),
        { source: "loop", step: 0, parents: {} },
        {},
      ),
    ).rejects.toThrow(/namespace/);
  });
});

describe("createChatConversations", () => {
  it("names the person's latest conversation, by newest start, and none of another person's", async () => {
    const team = await newTeam(withTeam);
    const conversations = createChatConversations({ withTeam });
    expect(await conversations.latest(team, ADA)).toBeUndefined();
    await withTeam(team, (tx) =>
      tx
        .insertInto("chat_conversations")
        .values([
          {
            team_id: team,
            id: "older",
            user_id: ADA,
            started_at: new Date("2026-12-01T00:00:00Z"),
          },
          {
            team_id: team,
            id: "newer",
            user_id: ADA,
            started_at: new Date("2026-12-02T00:00:00Z"),
          },
          { team_id: team, id: "bens", user_id: BEN, started_at: new Date("2026-12-03T00:00:00Z") },
        ])
        .execute(),
    );

    expect(await conversations.latest(team, ADA)).toBe("newer");
    expect(await conversations.latest(team, BEN)).toBe("bens");
    expect(await conversations.latest(await newTeam(withTeam), ADA)).toBeUndefined();
  });
});

describe("createChatCheckpointer under the agent", () => {
  it("after three questions in one conversation, holds one checkpoint row, with each turn and the newest last message time", async () => {
    const team = await newTeam(withTeam);
    const conversation = randomUUID();
    const checkpointer = createChatCheckpointer({ withTeam, team, person: ADA });
    const sent: AgentMessage[][] = [];
    const lastMessages: Date[] = [];

    for (const n of [1, 2, 3]) {
      const call: AgentCall = (messages) => {
        sent.push(messages);
        return Promise.resolve({ refusal: false, content: `Answer ${n}.` });
      };
      const agent = createChatAgent({ call, tools: new Map(), checkpointer, conversation });
      await agent.run([
        { role: "system", content: "Answer." },
        { role: "user", content: `Question ${n}?` },
      ]);
      await agent.remember({ question: `Question ${n}?`, finding: "f-1", answer: `Answer ${n}.` });
      const rows = await rowsIn(team);
      expect(rows.checkpoints).toHaveLength(1);
      lastMessages.push(rows.conversations[0]!.last_message_at);
    }

    const rows = await rowsIn(team);
    expect(rows.conversations).toEqual([
      expect.objectContaining({ id: conversation, user_id: ADA }),
    ]);
    expect(rows.checkpoints).toHaveLength(1);
    expect(new Set(rows.writes.map((write) => write.checkpoint_id))).toEqual(
      new Set(rows.writes.length === 0 ? [] : [rows.checkpoints[0]!.checkpoint_id]),
    );
    expect(await storedTurns(checkpointer, conversation)).toEqual(
      [1, 2, 3].map((n) => ({
        question: `Question ${n}?`,
        finding: "f-1",
        answer: `Answer ${n}.`,
      })),
    );
    // Each stored turn moves the conversation's last message on.
    expect(lastMessages[1]!.getTime()).toBeGreaterThan(lastMessages[0]!.getTime());
    expect(lastMessages[2]!.getTime()).toBeGreaterThan(lastMessages[1]!.getTime());
    // Each question's own call got its own messages only: the agent doesn't add the turns itself.
    expect(sent.map((messages) => messages.length)).toEqual([2, 2, 2]);
  });

  it("deleteThread deletes the person's own conversation, and not another person's", async () => {
    const { team, conversation } = await adasConversation();
    const ben = createChatCheckpointer({ withTeam, team, person: BEN });
    await ben.deleteThread(conversation);
    expect((await rowsIn(team)).conversations).toHaveLength(1);

    await createChatCheckpointer({ withTeam, team, person: ADA }).deleteThread(conversation);
    expect(await rowsIn(team)).toEqual({ conversations: [], checkpoints: [], writes: [] });
  });
});
