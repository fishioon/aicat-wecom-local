import fs from "node:fs";
import path from "node:path";
import { directRoomPeer, isGroupRoom, systemAppID } from "./content";
import { colleagueRemarkSQL, directSearchTarget, externalRemarkSQL } from "./room-remarks";
import { openDatabase, type Database } from "./sqlite";
import type { LocalConfig } from "./source";

type Person = { name: string; avatar: string; remark?: string };
export type Presentation = { roomid: string; name: string; avatar: string; kind: string; members: Record<string, Person> };
type RoomProfile = { value: Presentation; searchName: string };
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
  private cached: Presentation[] = [];
  private profilesSignature = "";
  private byRoom = new Map<string, RoomProfile>();
  private recent = new Map<string, Set<string>>();
  private dirty = new Set<string>();
  private seeded = false;
  private directNames?: Set<string>;
  constructor(private config: LocalConfig) {}

  seed(messages: Database, position: bigint) {
    if (this.seeded) return;
    if (position > 0n) {
      const rows = messages.query<{ room: string; sender: bigint | null }, [bigint]>(
        "SELECT conversation_id AS room, sender_id AS sender FROM message_table WHERE message_id<=? ORDER BY message_id DESC LIMIT 5000",
      ).all(position);
      for (const row of rows.reverse()) this.observe(row.room, row.sender);
    }
    this.seeded = true;
  }

  observe(room: string, sender: bigint | null) {
    if (typeof room !== "string" || !room || Buffer.byteLength(room) > 256 || /[\x00\r\n]/.test(room)) return;
    let members = this.recent.get(room);
    if (members) {
      this.recent.delete(room);
    } else {
      members = new Set();
      if (this.recent.size >= 5000) {
        const oldest = this.recent.keys().next().value!;
        this.recent.delete(oldest);
        if (this.byRoom.has(oldest)) this.dirty.add(oldest);
        else this.dirty.delete(oldest);
      }
      this.dirty.add(room);
    }
    this.recent.set(room, members);
    if (!sender || sender <= 0n) return;
    const id = String(sender);
    if (!members.delete(id)) this.dirty.add(room);
    members.add(id);
    if (members.size > 64) members.delete(members.values().next().value!);
  }

  conversationName(roomid: string, groups: ReadonlyMap<string, string>, groupRemarkPattern: RegExp | null = null) {
    const peer = directRoomPeer(roomid, this.config.accountId);
    if (peer) return directSearchTarget(this.config, peer, roomid);
    const remark = groups.get(roomid) ?? "";
    if (groupRemarkPattern) {
      if (!remark || !groupRemarkPattern.test(remark)) throw Error("LOCAL_SEND_REMARK_MISSING");
      this.read(groups, true);
      const key = remark.toLowerCase();
      if (!this.directNames) throw Error("LOCAL_SEND_TARGET_UNKNOWN");
      if (this.directNames.has(key)) throw Error("LOCAL_SEND_TARGET_AMBIGUOUS");
      for (const [id, profile] of this.byRoom) {
        if (id !== roomid && profile.searchName.toLowerCase() === key) throw Error("LOCAL_SEND_TARGET_AMBIGUOUS");
      }
      for (const [id, other] of groups) {
        if (id !== roomid && other.toLowerCase() === key) throw Error("LOCAL_SEND_TARGET_AMBIGUOUS");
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
      return remark;
    }
    if (remark) return remark;
    const sessions = openDatabase(path.join(this.config.dataDir, "session.db"), this.config.key);
    try {
      const row = sessions.query<{ name: string | null }, [string]>(
        "SELECT name FROM conversation_table WHERE id=?",
      ).get(roomid);
      const name = text(row?.name);
      if (name) return name;
    } finally {
      sessions.close();
    }
    throw Error("LOCAL_SEND_TARGET_UNKNOWN");
  }

  read(groups: ReadonlyMap<string, string>, checkTargets = false): Presentation[] {
    const files = ["user.db", "session.db", "user_extend.db"].flatMap(name => [name, name + "-wal"]);
    const stamps = files.map(name => {
      try { const s = fs.statSync(path.join(this.config.dataDir, name), { bigint: true }); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; }
      catch { return ""; }
    });
    const profilesSignature = JSON.stringify([stamps, [...groups]]);
    const refreshAll = profilesSignature !== this.profilesSignature;
    if (refreshAll) this.directNames = undefined;
    if (!refreshAll && !this.dirty.size && (!checkTargets || this.directNames)) return this.cached;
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
        const remark = text(colleague?.remark_name) || text(external?.real_remarks) || text(external?.remarks);
        return {
          name: remark || text(user?.name) || text(user?.english_name) || text(robot?.name),
          avatar: avatar(user?.avator_url || robot?.head_url),
          ...(remark ? { remark } : {}),
        };
      };
      if (checkTargets && !this.directNames) {
        const names = new Set<string>();
        const contacts = sessions.query<{ id: string; name: string }>("SELECT id,name FROM conversation_table WHERE id LIKE 'S:%'");
        for (const {id, name} of contacts.iterate()) {
          const peer = directRoomPeer(id, this.config.accountId);
          if (peer) names.add((person(peer).name || text(name)).toLowerCase());
        }
        this.directNames = names;
      }
      if (!refreshAll && !this.dirty.size) return this.cached;
      const next = refreshAll ? new Map<string, RoomProfile>() : new Map(this.byRoom);
      for (const roomid of refreshAll ? this.recent.keys() : this.dirty) {
        const recentSenders = this.recent.get(roomid);
        if (!recentSenders) {
          next.delete(roomid);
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
        const searchName = group ? (groups.get(roomid) || text(session?.name)) : (peer ? members[peer]?.name : "") || text(session?.name);
        const value = { roomid, name: searchName || fallback, avatar: avatar(session?.personal_room_avatar_url) || (peer ? members[peer]?.avatar : "") || "", kind: peer ? "direct" : group ? "group" : "system", members };
        next.set(roomid, { value, searchName });
      }
      this.byRoom = next;
      this.profilesSignature = profilesSignature;
      this.dirty.clear();
      this.cached = Array.from(next.values(), profile => profile.value);
      return this.cached;
    } finally { for (const db of opened) db.close(); }
  }
}
