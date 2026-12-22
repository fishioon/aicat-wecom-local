import path from "node:path";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { signature, stable } from "./client-profile";
import { MAX, bytes, integer, parse } from "./key-protocol";
import { directRoomPeer, isSystemRoom, nativeUserID, nativeWorkEmail } from "./content";
import type { LocalConfig } from "./source";
import { openDatabase, type Database } from "./sqlite";

export const colleagueRemarkSQL = "SELECT remark_name FROM colleague_remark_table WHERE user_id=?";
export const externalRemarkSQL = "SELECT remarks,real_remarks FROM external_user_relation_v3 WHERE user_id=?";
export const defaultGroupRemarkPattern = "^ai\\.";

type EmployeeProfile = { corp_id: string | null; pb_content: Uint8Array | null };
type UserDisplay = { corp_id: string | null; name: string | null; english_name: string | null; pb_content: Uint8Array | null };
type ExternalContact = { remarks: string | null; real_remarks: string | null };
type ColleagueContact = { remark_name: string | null };

const cleanTarget = (value: unknown) =>
  typeof value === "string" ? value.replace(/[\x00\r\n]/g, " ").trim().slice(0, 256) : "";

export function compileRemarkPattern(raw: unknown, kind: "direct" | "group" = "group"): RegExp | null {
  if (raw === undefined) return kind === "group" ? new RegExp(defaultGroupRemarkPattern) : null;
  const code = kind === "group" ? "INVALID_GROUP_REMARK_PATTERN" : "INVALID_DIRECT_REMARK_PATTERN";
  if (typeof raw !== "string") throw Error(code);
  const pattern = raw.trim();
  if (!pattern) return null;
  if (pattern.length > 256 || /[\0\r\n]/.test(pattern)) throw Error(code);
  try {
    return new RegExp(pattern);
  } catch {
    throw Error(code);
  }
}

export function matchesRemark(remark: string | undefined, pattern: RegExp | null): boolean {
  return !!remark && !!pattern?.test(remark);
}

function groupRemarks(snapshot: Buffer) {
  const payload = snapshot.subarray(40);
  if (snapshot.length < 40 || snapshot.readUInt32LE(0) !== 32 ||
      snapshot.readUInt32LE(36) !== payload.length ||
      createHash("md5").update(payload).digest("hex") !== snapshot.toString("utf8", 4, 36))
    throw Error("LOCAL_GROUP_REMARKS_UNAVAILABLE");
  const groups = new Map<string, string>();
  const seen = new Set<string>();
  for (const entry of parse(payload).get(1) ?? []) {
    if (entry.wire !== 2 || !Buffer.isBuffer(entry.value)) continue;
    const conversation = parse(entry.value);
    if (integer(conversation, 12, 0n) !== 1n) continue;
    const id = integer(conversation, 2, 0n);
    if (!id) continue;
    const room = "R:" + id;
    if (seen.has(room)) {
      groups.delete(room);
      continue;
    }
    seen.add(room);
    if (!conversation.has(15)) continue;
    const info = parse(bytes(conversation, 15));
    if (!info.has(104)) continue;
    const data = bytes(info, 104);
    if (!isUtf8(data)) continue;
    const remark = data.toString();
    if (remark.trim() && remark.length <= 256 && !/[\0\r\n]/.test(remark))
      groups.set(room, remark);
  }
  return groups;
}

export class GroupRemarksReader {
  private previous = "";
  private groups = new Map<string, string>();
  constructor(private file?: string) {}

  read(): ReadonlyMap<string, string> {
    if (!this.file) return this.groups;
    try {
      const stamp = signature(this.file);
      if (stamp !== this.previous) {
        this.groups = groupRemarks(stable(this.file, MAX + 40));
        this.previous = stamp;
      }
      return this.groups;
    } catch (error) {
      this.previous = "";
      this.groups = new Map();
      if (error instanceof Error && error.message === "SOURCE_CHANGED_NO_RETRY")
        throw Error("SOURCE_CHANGED_DURING_SNAPSHOT");
      return this.groups;
    }
  }
}

function accountCorp(users: Database, accountId: string) {
  const id = users.query<{ corp_id: string | null }, [string]>(
    "SELECT CAST(corp_id AS TEXT) AS corp_id FROM user_table WHERE id=?",
  ).get(accountId)?.corp_id;
  return id && /^[1-9][0-9]*$/.test(id) ? id : "";
}

export function directSearchTarget(config: LocalConfig, peer: string, roomID?: string): string {
  const users = openDatabase(path.join(config.dataDir, "user.db"), config.key);
  try {
    users.exec("BEGIN");
    const external = users.query<ExternalContact, [string]>(externalRemarkSQL).get(peer);
    if (external) {
      const remark = cleanTarget(external.real_remarks || external.remarks);
      if (remark) return remark;
    }
    const ownCorp = accountCorp(users, config.accountId);
    const profile = users.query<UserDisplay, [string]>(
      "SELECT CAST(corp_id AS TEXT) AS corp_id, name, english_name, pb_content FROM user_table WHERE id=?",
    ).get(peer);
    if (!external && ownCorp && profile?.corp_id === ownCorp) {
      const email = nativeWorkEmail(profile.pb_content);
      if (!email) throw Error("LOCAL_SEND_EMAIL_MISSING");
      return email;
    }
    const name = cleanTarget(profile?.name) || cleanTarget(profile?.english_name);
    if (name) return name;
  } finally {
    users.close();
  }
  if (roomID) {
    let sessions: Database | undefined;
    try {
      sessions = openDatabase(path.join(config.dataDir, "session.db"), config.key);
      const row = sessions.query<{ name: string | null }, [string]>(
        "SELECT name FROM conversation_table WHERE id=?",
      ).get(roomID);
      const name = cleanTarget(row?.name);
      if (name) return name;
    } catch {
    } finally {
      sessions?.close();
    }
  }
  throw Error("LOCAL_SEND_TARGET_UNKNOWN");
}

export function readRoomRemarks(config: LocalConfig, roomIDs: Iterable<string>, senderIDs: Iterable<string>, groups: ReadonlyMap<string, string>) {
  const peers = new Map<string, string>();
  const senders = new Set(senderIDs);
  const senderRemarks = new Map<string, string>();
  const identities = new Map<string, { authority: string; subject: string }>();
  const result = { peers, senderRemarks, identities };
  for (const roomID of roomIDs) {
    if (groups.has(roomID) || isSystemRoom(roomID)) continue;
    const peer = directRoomPeer(roomID, config.accountId);
    if (peer) peers.set(roomID, peer);
  }
  if (!peers.size && !senders.size) return result;

  const contacts = new Map<string, string | null>();
  const userIDs = new Set([...peers.values(), ...senders]);
  let users: Database | undefined;
  try {
    users = openDatabase(path.join(config.dataDir, "user.db"), config.key);
    const external = users.query<ExternalContact, [string]>(externalRemarkSQL);
    for (const id of userIDs) {
      const contact = external.get(id);
      if (contact) contacts.set(id, contact.real_remarks || contact.remarks);
    }
    const ownCorp = accountCorp(users, config.accountId);
    if (ownCorp) {
      const employee = users.query<EmployeeProfile, [string]>(
        "SELECT CAST(corp_id AS TEXT) AS corp_id, pb_content FROM user_table WHERE id=?",
      );
      for (const id of userIDs) {
        if (contacts.has(id)) {
          const remark = contacts.get(id);
          if (remark?.startsWith("ai.") && remark.slice(3).trim()) {
            identities.set(id, { authority: ownCorp, subject: remark.slice(3) });
          }
          continue;
        }
        const profile = employee.get(id);
        if (profile?.corp_id !== ownCorp) continue;
        const subject = nativeUserID(profile.pb_content);
        if (!subject) continue;
        identities.set(id, { authority: ownCorp, subject });
      }
    }
  } catch (error) {
    if (peers.size) throw error;
    return result;
  } finally {
    users?.close();
  }

  for (const id of peers.values()) {
    const remark = contacts.get(id);
    if (remark?.trim()) senderRemarks.set(id, remark);
  }
  const colleagues = [...peers.values()].filter(id => !contacts.has(id));
  if (!colleagues.length) return result;

  let remarks: Database | undefined;
  try {
    remarks = openDatabase(path.join(config.dataDir, "user_extend.db"), config.key);
    const lookup = remarks.query<ColleagueContact, [string]>(colleagueRemarkSQL);
    for (const id of colleagues) {
      const remark = lookup.get(id)?.remark_name;
      if (remark?.trim()) senderRemarks.set(id, remark);
    }
  } catch {
    return result;
  } finally {
    remarks?.close();
  }
  return result;
}
