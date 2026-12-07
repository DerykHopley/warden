// Ask Warden's stored conversations (spec #1072, story 6; #1185; ADR 0006, 0012): each person's conversations in a
// Team, and a LangGraph checkpointer of Warden's own that stores them in Postgres. The checkpointer is built per
// question, bound to the Team and the asking person, the way the agent's tools are: its thread is the conversation,
// and it neither loads nor writes a conversation that isn't that person's, so no one else reads it, Admins included.
// It reads and writes only through `withTeam`, and keeps each conversation's newest checkpoint alone, with that
// checkpoint's pending writes: an older one is deleted in the transaction that writes a newer one. The person starts a
// new conversation ("New chat") or deletes all of theirs in the Team ("Clear chat") through `start` and `clear` (#1188).
// An answer still open when its conversation is cleared isn't stored, so the cleared turns never come back.
import { randomUUID } from "node:crypto";
import type { RunnableConfig } from "@langchain/core/runnables";
import {
  BaseCheckpointSaver,
  type Checkpoint,
  type CheckpointMetadata,
  type CheckpointTuple,
} from "@langchain/langgraph";
import { sql, type Transaction } from "kysely";
import type { Database } from "../../schema.ts";
import type { WithTeam } from "../../with-team.ts";

/**
 * LangGraph's special write channels, each at its own negative index so a newer write replaces the one before it
 * (`WRITES_IDX_MAP` in @langchain/langgraph-checkpoint 1.2.3, which @langchain/langgraph doesn't re-export).
 */
const SPECIAL_WRITES: Readonly<Record<string, number>> = {
  __error__: -1,
  __scheduled__: -2,
  __interrupt__: -3,
  __resume__: -4,
};

// The checkpoint package's own types, which @langchain/langgraph doesn't re-export, read off the saver's methods.
type PendingWrites = Parameters<BaseCheckpointSaver["putWrites"]>[1];
type ChannelVersions = Parameters<BaseCheckpointSaver["put"]>[3];
type ListOptions = Parameters<BaseCheckpointSaver["list"]>[1];

/** A write to a conversation that isn't the bound person's: nothing is written. */
export class NotYourConversation extends Error {
  override name = "NotYourConversation";
  constructor() {
    super("This conversation belongs to another person");
  }
}

/** The conversation a config names: its thread id, in the graph's own (root) namespace only. */
function conversationOf(config: RunnableConfig): string {
  const thread = config.configurable?.thread_id as unknown;
  const namespace = (config.configurable?.checkpoint_ns as unknown) ?? "";
  if (typeof thread !== "string" || thread.trim() === "") {
    throw new Error("Ask Warden's checkpointer needs a conversation as its thread id");
  }
  if (namespace !== "") {
    throw new Error("Ask Warden's checkpointer keeps the graph's own namespace only");
  }
  return thread;
}

const checkpointIdOf = (config: RunnableConfig): string | undefined => {
  const id = config.configurable?.checkpoint_id as unknown;
  return typeof id === "string" && id !== "" ? id : undefined;
};

/**
 * The checkpointer for Team `team`'s person `person` (a Clerk user id). Every operation runs after the one before it
 * has finished, in the order LangGraph called them, so a write never races the checkpoint it follows.
 */
export function createChatCheckpointer({
  withTeam,
  team,
  person,
}: {
  withTeam: WithTeam;
  team: string;
  person: string;
}): BaseCheckpointSaver {
  return new ChatCheckpointer(withTeam, team, person);
}

class ChatCheckpointer extends BaseCheckpointSaver {
  #queue: Promise<unknown> = Promise.resolve();
  /** The conversations this checkpointer has read or written as the person's. */
  readonly #seen = new Set<string>();
  private readonly withTeam: WithTeam;
  private readonly team: string;
  private readonly person: string;

  constructor(withTeam: WithTeam, team: string, person: string) {
    super();
    this.withTeam = withTeam;
    this.team = team;
    this.person = person;
  }

  /** Runs `work` after every operation called before it has settled. */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  /** Whether `conversation` is the person's: "mine", "theirs" (another person's), or "none" (not stored). */
  async #owner(tx: Transaction<Database>, conversation: string) {
    const row = await tx
      .selectFrom("chat_conversations")
      .select("user_id")
      .where("id", "=", conversation)
      .executeTakeFirst();
    if (row === undefined) return "none" as const;
    return row.user_id === this.person ? ("mine" as const) : ("theirs" as const);
  }

  /**
   * Whether to write to the conversation. One not stored yet is made the person's (a first question's). One this
   * checkpointer has already seen as the person's and is gone now (Clear chat deleted it while an answer was still
   * open) is never made again, so its cleared turns don't come back: false, and nothing is written. Throws, writing
   * nothing, when it's another's. Its row is locked until the write commits, so a Clear chat waits for it.
   */
  async #claim(tx: Transaction<Database>, conversation: string): Promise<boolean> {
    if (!this.#seen.has(conversation)) {
      await tx
        .insertInto("chat_conversations")
        .values({ team_id: this.team, id: conversation, user_id: this.person })
        .onConflict((conflict) => conflict.columns(["team_id", "id"]).doNothing())
        .execute();
    }
    const row = await tx
      .selectFrom("chat_conversations")
      .select("user_id")
      .where("id", "=", conversation)
      .forKeyShare()
      .executeTakeFirst();
    if (row === undefined) return false;
    if (row.user_id !== this.person) throw new NotYourConversation();
    this.#seen.add(conversation);
    return true;
  }

  override getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const conversation = conversationOf(config);
    const wanted = checkpointIdOf(config);
    return this.#inTurn(() =>
      this.withTeam(this.team, async (tx) => {
        if ((await this.#owner(tx, conversation)) !== "mine") return undefined;
        this.#seen.add(conversation);
        let query = tx
          .selectFrom("chat_checkpoints")
          .selectAll()
          .where("conversation_id", "=", conversation);
        if (wanted !== undefined) query = query.where("checkpoint_id", "=", wanted);
        const row = await query.orderBy("checkpoint_id", "desc").limit(1).executeTakeFirst();
        if (row === undefined) return undefined;
        const writes = await tx
          .selectFrom("chat_checkpoint_writes")
          .selectAll()
          .where("conversation_id", "=", conversation)
          .where("checkpoint_id", "=", row.checkpoint_id)
          .execute();
        // writesSortKey's order: task path, task id, then index, each string by code point.
        const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
        writes.sort(
          (a, b) =>
            byCodePoint(a.task_path, b.task_path) ||
            byCodePoint(a.task_id, b.task_id) ||
            a.idx - b.idx,
        );
        const tuple: CheckpointTuple = {
          config: {
            configurable: {
              thread_id: conversation,
              checkpoint_ns: "",
              checkpoint_id: row.checkpoint_id,
            },
          },
          checkpoint: (await this.serde.loadsTyped(row.type, row.checkpoint)) as Checkpoint,
          metadata: (await this.serde.loadsTyped(row.type, row.metadata)) as CheckpointMetadata,
          pendingWrites: await Promise.all(
            writes.map(
              async (write) =>
                [
                  write.task_id,
                  write.channel,
                  await this.serde.loadsTyped(write.type, write.value),
                ] as [string, string, unknown],
            ),
          ),
        };
        if (row.parent_checkpoint_id !== null) {
          tuple.parentConfig = {
            configurable: {
              thread_id: conversation,
              checkpoint_ns: "",
              checkpoint_id: row.parent_checkpoint_id,
            },
          };
        }
        return tuple;
      }),
    );
  }

  /** The conversation's one stored checkpoint, when it's the person's and passes `options`' filter. */
  override async *list(
    config: RunnableConfig,
    options?: ListOptions,
  ): AsyncGenerator<CheckpointTuple> {
    if (options?.limit !== undefined && options.limit <= 0) return;
    const tuple = await this.getTuple({
      configurable: {
        thread_id: config.configurable?.thread_id as unknown,
        checkpoint_ns: config.configurable?.checkpoint_ns as unknown,
        ...(checkpointIdOf(config) === undefined ? {} : { checkpoint_id: checkpointIdOf(config) }),
      },
    });
    if (tuple === undefined) return;
    const before = options?.before === undefined ? undefined : checkpointIdOf(options.before);
    const id = tuple.config.configurable?.checkpoint_id as string;
    if (before !== undefined && id >= before) return;
    const metadata = (tuple.metadata ?? {}) as Record<string, unknown>;
    const filter = options?.filter ?? {};
    if (!Object.entries(filter).every(([key, value]) => metadata[key] === value)) return;
    yield tuple;
  }

  override async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    const conversation = conversationOf(config);
    const [type, body] = await this.serde.dumpsTyped(checkpoint);
    const [metadataType, metadataBody] = await this.serde.dumpsTyped(metadata);
    if (metadataType !== type) {
      throw new Error("Ask Warden's checkpointer stores a checkpoint and its metadata in one type");
    }
    await this.#inTurn(() =>
      this.withTeam(this.team, async (tx) => {
        if (!(await this.#claim(tx, conversation))) return;
        await tx
          .insertInto("chat_checkpoints")
          .values({
            team_id: this.team,
            conversation_id: conversation,
            checkpoint_id: checkpoint.id,
            parent_checkpoint_id: checkpointIdOf(config) ?? null,
            type,
            checkpoint: Buffer.from(body),
            metadata: Buffer.from(metadataBody),
          })
          .onConflict((conflict) =>
            conflict.columns(["team_id", "conversation_id", "checkpoint_id"]).doUpdateSet({
              type,
              checkpoint: Buffer.from(body),
              metadata: Buffer.from(metadataBody),
            }),
          )
          .execute();
        // Only the newest checkpoint is kept, with its own pending writes.
        await tx
          .deleteFrom("chat_checkpoints")
          .where("conversation_id", "=", conversation)
          .where("checkpoint_id", "<>", checkpoint.id)
          .execute();
        await tx
          .deleteFrom("chat_checkpoint_writes")
          .where("conversation_id", "=", conversation)
          .where("checkpoint_id", "<>", checkpoint.id)
          .execute();
        // A checkpoint that stores a turn is the conversation's newest message.
        if ("turns" in newVersions) {
          await tx
            .updateTable("chat_conversations")
            .set({ last_message_at: sql`now()` })
            .where("id", "=", conversation)
            .execute();
        }
      }),
    );
    return {
      configurable: { thread_id: conversation, checkpoint_ns: "", checkpoint_id: checkpoint.id },
    };
  }

  override async putWrites(
    config: RunnableConfig,
    writes: PendingWrites,
    taskId: string,
    taskPath = "",
  ): Promise<void> {
    const conversation = conversationOf(config);
    const checkpointId = checkpointIdOf(config);
    if (checkpointId === undefined) {
      throw new Error("Ask Warden's checkpointer writes only against a checkpoint");
    }
    const rows = await Promise.all(
      writes.map(async ([channel, value], i) => {
        const [type, body] = await this.serde.dumpsTyped(value);
        return { channel, idx: SPECIAL_WRITES[channel] ?? i, type, value: Buffer.from(body) };
      }),
    );
    await this.#inTurn(() =>
      this.withTeam(this.team, async (tx) => {
        if (!(await this.#claim(tx, conversation))) return;
        // A write for a checkpoint older than the one stored would never be read again.
        const newer = await tx
          .selectFrom("chat_checkpoints")
          .select("checkpoint_id")
          .where("conversation_id", "=", conversation)
          .where("checkpoint_id", ">", checkpointId)
          .executeTakeFirst();
        if (newer !== undefined) return;
        for (const row of rows) {
          const insert = tx.insertInto("chat_checkpoint_writes").values({
            team_id: this.team,
            conversation_id: conversation,
            checkpoint_id: checkpointId,
            task_id: taskId,
            task_path: taskPath,
            ...row,
          });
          const key = ["team_id", "conversation_id", "checkpoint_id", "task_id", "idx"] as const;
          // A special write replaces the one before it; a task's ordinary write is kept as first written.
          await (
            row.idx < 0
              ? insert.onConflict((conflict) =>
                  conflict
                    .columns(key)
                    .doUpdateSet({ channel: row.channel, type: row.type, value: row.value }),
                )
              : insert.onConflict((conflict) => conflict.columns(key).doNothing())
          ).execute();
        }
      }),
    );
  }

  /** Deletes the conversation when it's the person's, with its checkpoint and writes (the cascade). */
  override deleteThread(threadId: string): Promise<void> {
    return this.#inTurn(() =>
      this.withTeam(this.team, async (tx) => {
        await tx
          .deleteFrom("chat_conversations")
          .where("id", "=", threadId)
          .where("user_id", "=", this.person)
          .execute();
      }),
    );
  }
}

/** Each person's conversations in a Team. */
export interface ChatConversations {
  /** The id of person `person`'s latest conversation in Team `team` (the newest start), or undefined with none. */
  latest(team: string, person: string): Promise<string | undefined>;
  /** The checkpointer for one question of `person`'s in `team`, bound to them. */
  checkpointer(team: string, person: string): BaseCheckpointSaver;
  /** Starts a new conversation for `person` in `team` ("New chat"), which becomes their latest. */
  start(team: string, person: string): Promise<void>;
  /** Deletes every conversation of `person`'s in `team` ("Clear chat"), with its checkpoints and writes. */
  clear(team: string, person: string): Promise<void>;
}

export function createChatConversations({ withTeam }: { withTeam: WithTeam }): ChatConversations {
  return {
    start: (team, person) =>
      withTeam(team, async (tx) => {
        await tx
          .insertInto("chat_conversations")
          .values({ team_id: team, id: randomUUID(), user_id: person })
          .execute();
      }),
    // The cascade deletes each one's checkpoints and writes.
    clear: (team, person) =>
      withTeam(team, async (tx) => {
        await tx.deleteFrom("chat_conversations").where("user_id", "=", person).execute();
      }),
    latest: (team, person) =>
      withTeam(team, async (tx) => {
        const row = await tx
          .selectFrom("chat_conversations")
          .select("id")
          .where("user_id", "=", person)
          .orderBy("started_at", "desc")
          .orderBy("id", "desc")
          .limit(1)
          .executeTakeFirst();
        return row?.id;
      }),
    checkpointer: (team, person) => createChatCheckpointer({ withTeam, team, person }),
  };
}
