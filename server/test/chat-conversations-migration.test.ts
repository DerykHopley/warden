// 0029_chat_conversations (#1185): Ask Warden's stored conversations, their newest checkpoint and its pending writes,
// in three Team-owned tables on the suite's shared database. Each case has Teams of its own, so files running at once
// never meet.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, inject } from "vitest";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { newTeam } from "./helpers.ts";

const TABLES = ["chat_conversations", "chat_checkpoints", "chat_checkpoint_writes"] as const;
const PERSON = "user_ada";

let app: pg.Pool;
let admin: pg.Pool;
let withTeam: WithTeam;

beforeAll(() => {
  app = poolAs("warden_app", inject("testDatabase"));
  admin = poolAs("warden_admin", inject("testDatabase"));
  withTeam = createWithTeam(app);
});

afterAll(async () => {
  await app.end();
  await admin.end();
});

/** A Team with one conversation of PERSON's, one checkpoint in it and one pending write on that checkpoint. */
async function storedConversation() {
  const team = await newTeam(withTeam);
  const conversation = randomUUID();
  await withTeam(team, async (tx) => {
    await tx
      .insertInto("chat_conversations")
      .values({ team_id: team, id: conversation, user_id: PERSON })
      .execute();
    await tx
      .insertInto("chat_checkpoints")
      .values({
        team_id: team,
        conversation_id: conversation,
        checkpoint_id: "1",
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
        conversation_id: conversation,
        checkpoint_id: "1",
        task_id: "task",
        idx: 0,
        channel: "turns",
        type: "json",
        value: Buffer.from("[]"),
        task_path: "",
      })
      .execute();
  });
  return { team, conversation };
}

const counts = (run: WithTeam, team: string) =>
  run(team, async (tx) => {
    const counted: Record<string, number> = {};
    for (const table of TABLES) {
      const { rows } = await sql<{
        count: string;
      }>`select count(*) as count from ${sql.table(table)}`.execute(tx);
      counted[table] = Number(rows[0]?.count);
    }
    return counted;
  });

describe("0029_chat_conversations", () => {
  it("keeps each Team's rows from another Team's withTeam", async () => {
    const { team } = await storedConversation();
    const other = await newTeam(withTeam);

    expect(await counts(withTeam, team)).toEqual({
      chat_conversations: 1,
      chat_checkpoints: 1,
      chat_checkpoint_writes: 1,
    });
    expect(await counts(withTeam, other)).toEqual({
      chat_conversations: 0,
      chat_checkpoints: 0,
      chat_checkpoint_writes: 0,
    });
  });

  it("refuses a row written for another Team", async () => {
    const team = await newTeam(withTeam);
    const other = await newTeam(withTeam);

    await expect(
      withTeam(team, (tx) =>
        tx
          .insertInto("chat_conversations")
          .values({ team_id: other, id: randomUUID(), user_id: PERSON })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("gives warden_app select, insert, update and delete on the three tables", async () => {
    const { rows } = await app.query<{ table_name: string; privilege_type: string }>(
      `select table_name, privilege_type from information_schema.role_table_grants
        where grantee = 'warden_app' and table_name = any($1)
        order by table_name, privilege_type`,
      [TABLES],
    );

    expect(rows).toEqual(
      [...TABLES].sort().flatMap((table_name) =>
        ["DELETE", "INSERT", "SELECT", "UPDATE"].map((privilege_type) => ({
          table_name,
          privilege_type,
        })),
      ),
    );
  });

  it("refuses warden_admin a select on each of the three tables", async () => {
    for (const table of TABLES) {
      await expect(admin.query(`select * from ${table}`)).rejects.toThrow(/permission denied/);
    }
  });

  it("deletes a conversation's checkpoints and writes with it", async () => {
    const { team, conversation } = await storedConversation();

    await withTeam(team, (tx) =>
      tx.deleteFrom("chat_conversations").where("id", "=", conversation).execute(),
    );

    expect(await counts(withTeam, team)).toEqual({
      chat_conversations: 0,
      chat_checkpoints: 0,
      chat_checkpoint_writes: 0,
    });
  });
});
