import fs from "node:fs";
import path from "node:path";
import { directRoomPeer, isGroupRoom, systemAppID } from "./content";
import { colleagueRemarkSQL, directSearchTarget, externalRemarkSQL } from "./room-remarks";
import { openDatabase, type Database } from "./sqlite";
import type { LocalConfig } from "./source";

type Person = { name: string; avatar: string };
export type Presentation = { roomid: string; name: string; avatar: string; kind: string; members: Record<string, Person> };
type RoomProfile = { senders: string; value: Presentation; searchName: string };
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
  private profilesSignature = "";
  private byRoom = new Map<string, RoomProfile>();
  constructor(private config: LocalConfig) {}
  conversationName(messages: Database, roomid: string, groups: ReadonlyMap<string, string>) {
    const peer = directRoomPeer(roomid, this.config.accountId);
    if (peer) return directSearchTarget(this.config, peer);
    const name = groups.get(roomid);
    if (!name) return "";
    this.read(messages, groups);
    const key = name.toLowerCase();
    for (const [id, profile] of this.byRoom) {
      if (id !== roomid && profile.searchName.toLowerCase() === key) throw Error("LOCAL_SEND_TARGET_AMBIGUOUS");
    }
    for (const [id, remark] of groups) {
      if (id !== roomid && remark.toLowerCase() === key) throw Error("LOCAL_SEND_TARGET_AMBIGUOUS");
    }
    const sessions = openDatabase(path.join(this.config.dataDir, "session.db"), this.config.key);
    try {
      const names = sessions.query<{ id: string; name: string }>("SELECT id,name FROM conversation_table WHERE id LIKE 'R:%' AND name<>''");
      for (const row of names.iterate()) {
        if (row.id !== roomid && text(row.name).toLowerCase() === key) throw Error("LOCAL_SEND_TARGET_AMBIGUOUS");
      }
    } finally {
      sessions.close();
    }
    return name;
  }

  read(messages: Database, groups: ReadonlyMap<string, string>): Presentation[] {
    const files = ["message.db", "user.db", "session.db", "user_extend.db"].flatMap(name => [name, name + "-wal"]);
    const stamps = files.map(name => {
      try { const s = fs.statSync(path.join(this.config.dataDir, name), { bigint: true }); return `${s.ino}:${s.size}:${s.mtimeNs}`; }
      catch { return ""; }
    });
    const groupNames = [...groups];
    const signature = JSON.stringify([stamps, groupNames]);
    const profilesSignature = JSON.stringify([stamps.slice(2), groupNames]);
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
        const colleague = rows(remarks, colleagueRemarkSQL, id)[0];
        const external = rows(users, externalRemarkSQL, id)[0];
        const robot = user ? undefined : rows(users, "SELECT name,head_url FROM room_robot WHERE robotid=?", id)[0];
        return { name: text(colleague?.remark_name) || text(external?.real_remarks) || text(external?.remarks) || text(user?.name) || text(user?.english_name) || text(robot?.name), avatar: avatar(user?.avator_url || robot?.head_url) };
      };
      const result: Presentation[] = [];
      const next = new Map<string, RoomProfile>();
      const rooms = rows(messages, "SELECT DISTINCT conversation_id AS id FROM message_table LIMIT 5000")
        .filter(({ id }) => !isGroupRoom(id) || groups.has(id));
      const sendersByRoom = new Map<string, Set<string>>(rooms.map(({ id }) => [id, new Set()]));
      const recent = messages.query<{ room: string; sender: bigint }, []>(`
        SELECT conversation_id AS room, sender_id AS sender FROM message_table
        WHERE sender_id > 0 ORDER BY message_id DESC
      `);
      let remaining = sendersByRoom.size;
      for (const row of recent.iterate()) {
        const ids = sendersByRoom.get(row.room);
        if (!ids || ids.size === 64) continue;
        ids.add(String(row.sender));
        if (ids.size === 64 && --remaining === 0) break;
      }
      for (const item of rooms) {
        if (typeof item.id !== "string" || !item.id || Buffer.byteLength(item.id) > 256 || /[\x00\r\n]/.test(item.id)) continue;
        const roomid = item.id;
        const recentSenders = Array.from(sendersByRoom.get(roomid) ?? []);
        const senders = JSON.stringify(recentSenders);
        const previous = this.byRoom.get(roomid);
        if (profilesSignature === this.profilesSignature && previous?.senders === senders) {
          next.set(roomid, previous);
          result.push(previous.value);
          continue;
        }
        const session = rows(sessions, "SELECT name,personal_room_avatar_url FROM conversation_table WHERE id=?", roomid)[0];
        const peer = directRoomPeer(roomid, this.config.accountId);
        const members: Record<string, Person> = {};
        const ids = new Set<string>([this.config.accountId, ...(peer ? [peer] : [])]);
        for (const sender of recentSenders) ids.add(sender);
        for (const row of rows(sessions, "SELECT user_id,nick_name FROM conversation_user_table WHERE conversation_id=? LIMIT 128", roomid)) ids.add(String(row.user_id));
        for (const id of ids) {
          const value = person(id);
          const nickname = rows(sessions, "SELECT nick_name FROM conversation_user_table WHERE conversation_id=? AND user_id=?", roomid, id)[0];
          const override = rows(sessions, "SELECT nickname FROM conversation_member_nickname_table WHERE room_id=? AND userid=?", roomid, id)[0];
          members[id] = { ...value, name: text(override?.nickname) || text(nickname?.nick_name) || value.name };
        }
        while (Buffer.byteLength(JSON.stringify(members)) > 200 * 1024) delete members[Object.keys(members).at(-1)!];
        const group = isGroupRoom(roomid);
        const appID = systemAppID(roomid);
        const fallback = appID ? `应用通知 · ${appID}` : "";
        const searchName = group ? groups.get(roomid)! : (peer ? members[peer]?.name : "") || text(session?.name);
        const value = { roomid, name: searchName || fallback, avatar: avatar(session?.personal_room_avatar_url) || (peer ? members[peer]?.avatar : "") || "", kind: peer ? "direct" : group ? "group" : "system", members };
        result.push(value);
        next.set(roomid, { senders, value, searchName });
      }
      this.byRoom = next;
      this.profilesSignature = profilesSignature;
      this.signature = signature;
      this.cached = result;
      return result;
    } finally { for (const db of opened) db.close(); }
  }
}
