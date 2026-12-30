import fs from "node:fs";
import path from "node:path";
import { openDatabase, type Database } from "./sqlite";
import { PresentationReader } from "./presentation";
import { acceptsMessage, matchesOutgoingFile, messageBody, replyClientID } from "./content";

export type LocalConfig = {
  accountId: string;
  corpId?: string;
  gid?: string;
  dataDir: string;
  key: string;
};
export type Position = { position: string };
type Message = {
  roomid: string;
  from?: string;
} & Record<string, unknown>;
type Row = {
  message_id: bigint;
  server_id: bigint | null;
  sequence: bigint | null;
  sender_id: bigint | null;
  conversation_id: string;
  content_type: bigint;
  send_time: bigint;
  flag: bigint;
  content: Uint8Array;
  extra_content: Uint8Array | null;
};
function* mediaFields(message: Record<string, unknown>): Generator<{ msgtype: string; body: { media_id: string } }> {
  const msgtype = message.msgtype;
  if (typeof msgtype !== "string") return;
  const body = message[msgtype] as { item?: Record<string, unknown>[]; media_id?: string } | undefined;
  if (msgtype === "mixed" || msgtype === "chatrecord") {
    for (const child of body?.item ?? []) yield* mediaFields(child);
  } else if (body?.media_id) {
    yield { msgtype, body: body as { media_id: string } };
  }
}

type MediaRef = { v: 2; roomid: string; msgid: string; type?: string; key?: string };

function assignMediaIDs(message: Message, msgid: string) {
  const fields = [...mediaFields(message)];
  for (const { msgtype, body } of fields) {
    const ref: MediaRef = { v: 2, roomid: message.roomid, msgid };
    if (fields.length > 1) {
      ref.type = msgtype;
      ref.key = body.media_id;
    }
    body.media_id = Buffer.from(JSON.stringify(ref)).toString("base64url");
  }
}

function parseMediaID(input: string): MediaRef | undefined {
  if (!/^[A-Za-z0-9_-]{1,4096}$/.test(input)) return;
  try {
    const { v, roomid, msgid, type, key } = JSON.parse(Buffer.from(input, "base64url").toString());
    if (v !== 2 || typeof roomid !== "string" || !roomid || typeof msgid !== "string" ||
        !/^[1-9][0-9]{0,18}$/.test(msgid) || BigInt(msgid) > 9223372036854775807n) return;
    if ((type !== undefined || key !== undefined) && (typeof type !== "string" || typeof key !== "string")) return;
    return { v, roomid, msgid, type, key };
  } catch {}
}

const stamp = (files: string[]) =>
  files.map((file, index) => {
    try {
      const st = fs.statSync(file, { bigint: true });
      if (!st.isFile()) throw Error("DATABASE_NOT_REGULAR");
      if (index === 1 && st.size === 0n) return null;
      return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    } catch (error) {
      if (index === 1 && (error as NodeJS.ErrnoException).code === "ENOENT")
        return null;
      throw error;
    }
  });
export function validateConfig(config: LocalConfig) {
  if (
    !config.accountId?.trim() ||
    config.accountId.length > 256 ||
    /[\r\n\0]/.test(config.accountId)
  )
    throw Error("INVALID_ACCOUNT_ID");
  for (const file of [config.dataDir])
    if (!file || !path.isAbsolute(file) || /[\r\n\0]/.test(file))
      throw Error("ABSOLUTE_LOCAL_PATH_REQUIRED");
}
export class Source {
  private db?: Database;
  private previous = "";
  private hasReplyColumns = false;
  private presentation: PresentationReader;
  constructor(readonly config: LocalConfig) {
    validateConfig(config);
    this.presentation = new PresentationReader(config);
  }
  close() {
    this.db?.close();
    this.db = undefined;
    this.previous = "";
  }
  refresh() {
    const dbFile = path.join(this.config.dataDir, "message.db");
    const files = [dbFile, dbFile + "-wal"];
    const before = stamp(files),
      signature = JSON.stringify(before);
    if (this.db && this.previous === signature) return;
    this.close();
    let next: Database | undefined;
    let reading = false;
    try {
      next = openDatabase(dbFile, this.config.key);
      next.exec("BEGIN");
      reading = true;
      next
        .query(
          "SELECT message_id,server_id,sequence,sender_id,conversation_id,content_type,send_time,flag,content FROM message_table LIMIT 0",
        )
        .all();
      const replyColumns = next.query<{ name: string }, []>(
        "SELECT name FROM pragma_table_info('message_table') WHERE name IN ('client_id','extra_content')",
      ).all();
      const after = stamp(files);
      if (
        before.some(
          (value, index) =>
            value?.split(":").slice(0, 2).join(":") !==
            after[index]?.split(":").slice(0, 2).join(":"),
        )
      )
        throw Error("SOURCE_CHANGED_DURING_SNAPSHOT");
      next.exec("ROLLBACK");
      reading = false;
      this.hasReplyColumns = replyColumns.length === 2;
      this.db = next;
      next = undefined;
      this.previous = JSON.stringify(after);
    } finally {
      if (reading) next?.exec("ROLLBACK");
      next?.close();
    }
  }
  presentations(groups: ReadonlyMap<string, string>) {
    this.poll(this.latestCursor());
    return this.presentation.read(groups);
  }

  poll(cursor: Position) {
    const accepts = (room: string, sender: bigint | null) => acceptsMessage(room, sender, this.config.accountId);
    this.refresh();
    if (
      !/^(0|[1-9][0-9]*)$/.test(cursor.position) ||
      BigInt(cursor.position) > 9223372036854775807n
    )
      throw Error("INVALID_CURSOR");
    this.db!.exec("BEGIN");
    try {
      const position = BigInt(cursor.position);
      this.presentation.seed(this.db!, position, accepts);
      const extra = this.hasReplyColumns ? "CAST(extra_content AS BLOB)" : "NULL";
      const rows = this.db!.query(
        `SELECT message_id,server_id,sequence,sender_id,conversation_id,content_type,send_time,flag,content,${extra} AS extra_content FROM message_table WHERE message_id>? ORDER BY message_id LIMIT 500`,
      ).iterate(position) as Iterable<Row>;
      const result: { message?: Message; cursor: Position }[] = [];
      let bytes = 0;
      for (const row of rows) {
        if (row.message_id <= position) throw Error("INVALID_MESSAGE_OR_OVERSIZED_CONTENT");
        const next = { position: String(row.message_id) };
        if (!accepts(row.conversation_id, row.sender_id)) {
          result.push({ cursor: next });
          continue;
        }
        if (row.content.length > 8 << 20) throw Error("INVALID_MESSAGE_OR_OVERSIZED_CONTENT");
        const extraSize = row.extra_content?.byteLength ?? 0;
        if (extraSize > 8 << 20) throw Error("INVALID_MESSAGE_OR_OVERSIZED_CONTENT");
        bytes += row.content.length + extraSize;
        if (bytes > 32 << 20) break;
        const own = String(row.sender_id ?? 0n) === this.config.accountId;
        const contentType = Number(row.content_type);
        const millis = Number(row.send_time * 1000n);
        if (!Number.isSafeInteger(millis))
          throw Error("INVALID_MESSAGE_TIMESTAMP");
        const body = messageBody(contentType, Buffer.from(row.content), { millis, depth: 0 });
        const { type, segments } = body;
        const clientID = row.extra_content?.length ? replyClientID(row.extra_content) : undefined;
        const replyTo = clientID ? this.parentMessageID(row, clientID) : undefined;
        const sender = own
          ? this.config.accountId
          : row.sender_id && row.sender_id !== 0n
            ? String(row.sender_id)
            : undefined;
        const message: Message = {
          msgid: `wecom-local:${row.message_id}`,
          ...(replyTo && { reply_to: replyTo }),
          ...(sender && { from: sender }),
          roomid: row.conversation_id,
          msgtime: millis,
          msgtype: type,
          ...(type === "text" ? { text: { content: body.text ?? "" } } : {}),
          ...body.fields,
          ...(type === "text" && segments?.mentionIds.length
            ? { mention_ids: segments.mentionIds }
            : {}),
        };
        assignMediaIDs(message, String(row.message_id));
        this.presentation.observe(row.conversation_id, row.sender_id);
        result.push({
          message,
          cursor: next,
        });
      }
      return result;
    } finally {
      this.db!.exec("ROLLBACK");
    }
  }

  private parentMessageID(row: Row, clientID: string): string | undefined {
    const parents = this.db!.query<{ message_id: bigint }, [string, string, bigint]>(
      "SELECT message_id FROM message_table WHERE conversation_id=? AND client_id=? AND message_id>0 AND message_id<? LIMIT 2",
    ).all(row.conversation_id, clientID, row.message_id);
    if (parents.length === 1) return `wecom-local:${parents[0].message_id}`;
  }

  conversationName(roomid: string, groups: ReadonlyMap<string, string>, groupRemarkPattern: RegExp | null) {
    this.refresh();
    return this.presentation.conversationName(roomid, groups, groupRemarkPattern);
  }

  latestCursor(): Position {
    return { position: this.latestPosition() };
  }

  resolveMedia(reference: string) {
    const ref = parseMediaID(reference);
    if (!ref) return;
    this.refresh();
    const row = this.db!.query(
      "SELECT message_id,conversation_id,sender_id,send_time,content_type,content FROM message_table WHERE message_id=? AND conversation_id=?",
    ).get(BigInt(ref.msgid), ref.roomid) as Row | null;
    if (!row || !acceptsMessage(row.conversation_id, row.sender_id, this.config.accountId) || row.content.length > 8 << 20) return;
    const millis = Number(row.send_time * 1000n);
    const parsed = messageBody(Number(row.content_type), Buffer.from(row.content), { millis, depth: 0 });
    const fields = [...mediaFields({ msgtype: parsed.type, ...parsed.fields })];
    const match = ref.key === undefined
      ? fields.length === 1 && fields[0]
      : fields.find(({ msgtype, body }) => msgtype === ref.type && body.media_id === ref.key);
    if (match) return { roomid: row.conversation_id, msgtype: match.msgtype, mediaID: match.body.media_id };
  }

  confirmedFile(roomid: string, after: bigint, filename: string, md5: string) {
    this.refresh();
    const rows = this.db!.query<Pick<Row, "message_id" | "content_type" | "content">>(
      `SELECT message_id,content_type,content FROM message_table
       WHERE message_id>? AND conversation_id=? AND sender_id=? AND server_id>0
       AND length(content) BETWEEN 1 AND 8388608 ORDER BY message_id DESC LIMIT 50`,
    ).iterate(after, roomid, BigInt(this.config.accountId));
    for (const row of rows) {
      if (matchesOutgoingFile(Number(row.content_type), Buffer.from(row.content), filename, md5))
        return `wecom-local:${row.message_id}`;
    }
  }

  latestPosition(): string {
    this.refresh();
    return String(
      (
        this.db!.query(
          "SELECT COALESCE(MAX(message_id),0) AS id FROM message_table",
        ).get() as { id: bigint }
      ).id,
    );
  }

}
