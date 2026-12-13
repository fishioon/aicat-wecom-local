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

type EmployeeProfile = { corp_id: string | null; pb_content: Uint8Array | null };
type ExternalContact = { remarks: string | null; real_remarks: string | null };
type ColleagueContact = { remark_name: string | null };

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
    if (remark.startsWith("ai.") && remark.slice(3).trim() && remark.length <= 256 && !/[\0\r\n]/.test(remark))
      groups.set(room, remark);
  }
  return groups;
}

export class GroupRemarksReader {
  unavailable = false;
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
        this.unavailable = false;
      }
      return this.groups;
    } catch (error) {
      this.previous = "";
      this.groups = new Map();
      this.unavailable = (error as NodeJS.ErrnoException).code !== "ENOENT";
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

export function directSearchTarget(config: LocalConfig, peer: string): string {
  const users = openDatabase(path.join(config.dataDir, "user.db"), config.key);
  try {
    users.exec("BEGIN");
    const external = users.query<ExternalContact, [string]>(externalRemarkSQL).get(peer);
    if (external) {
      const remark = external.real_remarks || external.remarks;
      if (!remark?.startsWith("ai.")) throw Error("LOCAL_SEND_REMARK_MISSING");
      return remark;
    }
    const profile = users.query<Pick<EmployeeProfile, "pb_content">>(
      "SELECT pb_content FROM user_table WHERE id=? AND corp_id=?",
    ).get(peer, accountCorp(users, config.accountId));
    const email = nativeWorkEmail(profile?.pb_content);
    if (!email) throw Error("LOCAL_SEND_EMAIL_MISSING");
    return email;
  } finally {
    users.close();
  }
}

export function readRoomRemarks(config: LocalConfig, roomIDs: Iterable<string>, senderIDs: Iterable<string>, groups: ReadonlyMap<string, string>) {
  const admitted = new Set<string>();
  const peers = new Map<string, string>();
  const senders = new Set(senderIDs);
  const senderRemarks = new Map<string, string>();
  const identities = new Map<string, { peer: string; authority: string; subject: string }>();
  const result = { admitted, senderRemarks, identities };
  for (const roomID of roomIDs) {
    if (groups.has(roomID) || isSystemRoom(roomID)) {
      admitted.add(roomID);
      continue;
    }
    const peer = directRoomPeer(roomID, config.accountId);
    if (peer) peers.set(roomID, peer);
  }
  if (!peers.size && !senders.size) return result;

  const contacts = new Map<string, string | null>();
  let users: Database | undefined;
  try {
    users = openDatabase(path.join(config.dataDir, "user.db"), config.key);
    const external = users.query<ExternalContact, [string]>(externalRemarkSQL);
    for (const id of new Set([...peers.values(), ...senders])) {
      const contact = external.get(id);
      if (contact) contacts.set(id, contact.real_remarks || contact.remarks);
    }
    if (peers.size) {
      const ownCorp = accountCorp(users, config.accountId);
      const employee = users.query<EmployeeProfile, [string]>(
        "SELECT CAST(corp_id AS TEXT) AS corp_id, pb_content FROM user_table WHERE id=?",
      );
      for (const [roomID, peer] of peers) {
        if (contacts.has(peer)) {
          const remark = contacts.get(peer);
          if (ownCorp && remark?.startsWith("ai.")) {
            identities.set(roomID, { peer, authority: ownCorp, subject: remark.slice(3) });
            admitted.add(roomID);
          }
          continue;
        }
        const profile = employee.get(peer);
        if (!ownCorp || profile?.corp_id !== ownCorp) continue;
        const subject = nativeUserID(profile.pb_content);
        if (!subject) continue;
        identities.set(roomID, { peer, authority: ownCorp, subject });
        admitted.add(roomID);
      }
    }
  } catch (error) {
    if (peers.size) throw error;
    return result;
  } finally {
    users?.close();
  }

  for (const id of senders) {
    const remark = contacts.get(id);
    if (remark?.trim()) senderRemarks.set(id, remark);
  }
  const colleagues = [...senders].filter(id => !contacts.has(id));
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
