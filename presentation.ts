import fs from "node:fs";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { openDatabase } from "./sqlite";
import type { LocalConfig } from "./source";

type Person = { name: string; avatar: string };
export type Presentation = { roomid: string; name: string; avatar: string; kind: string; members: Record<string, Person> };
const text = (value: unknown) => typeof value === "string" ? value.replace(/[\x00\r\n]/g, " ").trim().slice(0, 256) : "";
function avatar(value: unknown) {
  if (typeof value !== "string" || value.length > 4096) return "";
  try {
    const url = new URL(value);
    if (url.protocol === "http:" && /(^|\.)(qpic.cn|qlogo.cn|weixin.qq.com)$/.test(url.hostname)) url.protocol = "https:";
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}
function rows(db: Database | undefined, sql: string, ...args: (string | bigint)[]): Record<string, any>[] {
  try { return db?.query(sql).all(...args) as Record<string, any>[] ?? []; }
  catch { return []; }
}
export class PresentationReader {
  private signature = "";
  private cached: Presentation[] = [];
  constructor(private config: LocalConfig) {}
  read(messages: Database): Presentation[] {
    const files = ["message.db", "user.db", "session.db", "user_extend.db"].flatMap(name => [name, name + "-wal"]);
    const signature = JSON.stringify(files.map(name => {
      try { const s = fs.statSync(path.join(this.config.dataDir, name), { bigint: true }); return `${s.ino}:${s.size}:${s.mtimeNs}`; }
      catch { return ""; }
    }));
    if (signature === this.signature) return this.cached;
    const opened: Database[] = [];
    const open = (name: string) => {
      try { const db = openDatabase(path.join(this.config.dataDir, name), this.config.key); opened.push(db); return db; }
      catch { return undefined; }
    };
    const users = open("user.db"), sessions = open("session.db"), remarks = open("user_extend.db");
    try {
      if (!users || !sessions) return this.cached;
      const person = (id: string): Person => {
        const user = rows(users, "SELECT name,english_name,avator_url FROM user_table WHERE id=?", id)[0];
        const colleague = rows(remarks, "SELECT remark_name FROM colleague_remark_table WHERE user_id=?", id)[0];
        const external = rows(users, "SELECT remarks,real_remarks FROM external_user_relation_v3 WHERE user_id=?", id)[0];
        const robot = user ? undefined : rows(users, "SELECT name,head_url FROM room_robot WHERE robotid=?", id)[0];
        return { name: text(colleague?.remark_name) || text(external?.real_remarks) || text(external?.remarks) || text(user?.name) || text(user?.english_name) || text(robot?.name), avatar: avatar(user?.avator_url || robot?.head_url) };
      };
      const result: Presentation[] = [];
      for (const item of rows(messages, "SELECT DISTINCT conversation_id AS id FROM message_table LIMIT 5000")) {
        if (typeof item.id !== "string" || !item.id || Buffer.byteLength(item.id) > 256 || /[\x00\r\n]/.test(item.id)) continue;
        const roomid = item.id;
        const session = rows(sessions, "SELECT name,personal_room_avatar_url FROM conversation_table WHERE id=?", roomid)[0];
        const direct = /^S:(\d+)_(\d+)$/.exec(roomid);
        const peer = direct?.slice(1).find(id => id !== this.config.accountId);
        const members: Record<string, Person> = {};
        const ids = new Set<string>([this.config.accountId, ...(peer ? [peer] : [])]);
        for (const row of rows(messages, "SELECT sender_id FROM message_table WHERE conversation_id=? AND sender_id>0 GROUP BY sender_id ORDER BY MAX(message_id) DESC LIMIT 64", roomid)) ids.add(String(row.sender_id));
        for (const row of rows(sessions, "SELECT user_id,nick_name FROM conversation_user_table WHERE conversation_id=? LIMIT 128", roomid)) ids.add(String(row.user_id));
        for (const id of ids) {
          const value = person(id);
          const nickname = rows(sessions, "SELECT nick_name FROM conversation_user_table WHERE conversation_id=? AND user_id=?", roomid, id)[0];
          const override = rows(sessions, "SELECT nickname FROM conversation_member_nickname_table WHERE room_id=? AND userid=?", roomid, id)[0];
          members[id] = { ...value, name: text(override?.nickname) || text(nickname?.nick_name) || value.name };
        }
        while (Buffer.byteLength(JSON.stringify(members)) > 200 * 1024) delete members[Object.keys(members).at(-1)!];
        const group = roomid.startsWith("R:");
        const fallback = Object.entries(members).filter(([id,p]) => id !== this.config.accountId && p.name).slice(0,3).map(([,p]) => p.name).join("、");
        result.push({ roomid, name: (peer ? members[peer]?.name : text(session?.name)) || text(session?.name) || (group ? fallback : ""), avatar: avatar(session?.personal_room_avatar_url) || (peer ? members[peer]?.avatar : "") || "", kind: peer ? "direct" : group ? "group" : "system", members });
      }
      this.signature = signature;
      this.cached = result;
      return result;
    } finally { for (const db of opened) db.close(); }
  }
}
