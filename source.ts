import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { openDatabase } from "./sqlite";
import { PresentationReader } from "./presentation";
const maxImage = 128 << 20;
const mediaTypes = new Set(["image", "voice", "file", "video", "emotion"]);
import { conversationType, messageBody, replyClientID } from "./content";
import { emotionMediaID, imageMediaID } from "./image-cache";

export type LocalConfig = {
  accountId: string;
  dataDir: string;
  key: string;
};
export type Position = { position: string };
type Message = {
  roomid: string;
  from: string;
  self: boolean;
  sender_kind?: "room";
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
export const digest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
const stamp = (files: string[]) =>
  files.map((file, index) => {
    try {
      const st = fs.statSync(file, { bigint: true });
      if (!st.isFile() || st.size > BigInt(maxImage))
        throw Error("SOURCE_FILE_TOO_LARGE_OR_NOT_REGULAR");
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
      const result = next.query("PRAGMA quick_check").all() as Record<
        string,
        unknown
      >[];
      if (result.length !== 1 || Object.values(result[0])[0] !== "ok")
        throw Error("DATABASE_INTEGRITY_CHECK_FAILED");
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
  updates(cursor: Position) {
    this.refresh();
    if (
      !/^(0|[1-9][0-9]*)$/.test(cursor.position) ||
      BigInt(cursor.position) > 9223372036854775807n
    )
      throw Error("INVALID_CURSOR");
    this.db!.exec("BEGIN");
    try {
      const position = BigInt(cursor.position);
      const extra = this.hasReplyColumns ? "CAST(extra_content AS BLOB)" : "NULL";
      const rows = this.db!.query(
        `SELECT message_id,server_id,sequence,sender_id,conversation_id,content_type,send_time,flag,content,${extra} AS extra_content FROM message_table WHERE message_id>? ORDER BY message_id LIMIT 500`,
      ).iterate(position) as Iterable<Row>;
      const result: { message?: Message; cursor: Position }[] = [];
      let bytes = 0;
      for (const row of rows) {
        if (row.message_id <= position) throw Error("INVALID_MESSAGE_OR_OVERSIZED_CONTENT");
        const next = { position: String(row.message_id) };
        if (!row.conversation_id) {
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
        const { type, text, fields, segments, mediaKey } = messageBody(contentType, Buffer.from(row.content));
        const clientID = type === "text" && row.extra_content?.length ? replyClientID(row.extra_content) : undefined;
        const replyTo = clientID ? this.parentMessageID(row, clientID) : undefined;
        const image = fields.image as { md5sum?: string } | undefined;
        const mediaID = type === "image" && image?.md5sum ? imageMediaID(millis, image.md5sum, mediaKey) : undefined;
        const file = fields.file as { md5sum?: string } | undefined;
        const fileMediaID = type === "file" && file?.md5sum ? imageMediaID(millis, file.md5sum) : undefined;
        const video = fields.video as { md5sum?: string } | undefined;
        const videoKey = mediaKey || video?.md5sum;
        const videoMediaID = type === "video" && videoKey ? imageMediaID(millis, videoKey) : undefined;
        const emotion = fields.emotion as { md5sum?: string } | undefined;
        const emotionMedia = type === "emotion" && emotion?.md5sum ? emotionMediaID(millis, emotion.md5sum, mediaKey) : undefined;
        const message: Message = {
          msgid: `wecom-local:${row.message_id}`,
          ...(replyTo && { reply_to: replyTo }),
          action: "send",
          from: own
            ? this.config.accountId
            : row.sender_id && row.sender_id !== 0n
              ? String(row.sender_id)
              : row.conversation_id,
          tolist: [],
          roomid: row.conversation_id,
          msgtime: millis,
          msgtype: type,
          ...(type === "text" ? { text: { content: text ?? "" } } : {}),
          ...fields,
          ...(mediaID ? { image: { ...image, media_id: mediaID } } : {}),
          ...(fileMediaID ? { file: { ...file, media_id: fileMediaID } } : {}),
          ...(videoMediaID ? { video: { ...video, media_id: videoMediaID } } : {}),
          ...(emotionMedia ? { emotion: { ...emotion, media_id: emotionMedia } } : {}),
          local_id: String(row.message_id),
          server_id: String(row.server_id ?? 0n),
          sequence: String(row.sequence ?? 0n),
          content_type: contentType,
          flag: Number(row.flag),
          self: own,
          room_type: conversationType(
            row.conversation_id,
            this.config.accountId,
          ),
          ...(type === "text"
            ? {
                mention_status: segments ? "parsed" : "unknown",
                ...(segments?.mentionIds.length
                  ? { mention_ids: segments.mentionIds }
                  : {}),
              }
            : {}),
          ...(!row.sender_id ? { sender_kind: "room" } : {}),
          ...(mediaTypes.has(type) ? { media_status: "metadata_only" } : {}),
        };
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

  presentations() {
    this.refresh();
    return this.presentation.read(this.db!);
  }

  conversationName(roomid: string) {
    return this.presentations().find((item) => item.roomid === roomid)?.name.trim() ?? "";
  }

  latestCursor(): Position {
    return { position: this.latestPosition() };
  }

  confirmedImage(roomID: string, after: Position) {
    this.refresh();
    const rows = this.db!.query(
      "SELECT message_id,content_type,content FROM message_table WHERE message_id>? AND conversation_id=? AND sender_id=? AND server_id<>0 ORDER BY message_id",
    ).iterate(BigInt(after.position), roomID, BigInt(this.config.accountId)) as Iterable<Pick<Row, "message_id" | "content_type" | "content">>;
    for (const row of rows) {
      if (messageBody(Number(row.content_type), Buffer.from(row.content)).type === "image")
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

  validateRoom(room: string): void {
    this.refresh();
    if (
      !this.db!.query(
        "SELECT 1 FROM message_table WHERE conversation_id=? LIMIT 1",
      ).get(room)
    )
      throw Error("UNKNOWN_SEND_TARGET");
  }
}
