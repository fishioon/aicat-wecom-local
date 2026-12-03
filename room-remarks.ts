import path from "node:path";
import type { Database } from "bun:sqlite";
import { directRoomPeer, isGroupRoom, isSystemRoom, nativeUserID } from "./content";
import type { LocalConfig } from "./source";
import { openDatabase } from "./sqlite";

export const colleagueRemarkSQL = "SELECT remark_name FROM colleague_remark_table WHERE user_id=?";
export const externalRemarkSQL = "SELECT remarks,real_remarks FROM external_user_relation_v3 WHERE user_id=?";

type EmployeeProfile = { corp_id: string | null; pb_content: Uint8Array | null };
type ExternalContact = { remarks: string | null; real_remarks: string | null };
type ColleagueContact = { remark_name: string | null };

export function readRoomRemarks(config: LocalConfig, roomIDs: Iterable<string>, senderIDs: Iterable<string>) {
  const admitted = new Set<string>();
  const peers = new Map<string, string>();
  const senders = new Set(senderIDs);
  const senderRemarks = new Map<string, string>();
  const identities = new Map<string, { peer: string; authority: string; subject: string }>();
  const result = { admitted, senderRemarks, identities };
  for (const roomID of roomIDs) {
    if (isGroupRoom(roomID) || isSystemRoom(roomID)) {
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
      const account = users.query<{ corp_id: string | null }, [string]>(
        "SELECT CAST(corp_id AS TEXT) AS corp_id FROM user_table WHERE id=?",
      ).get(config.accountId);
      const ownCorp = account?.corp_id ?? "";
      const sameCorp = /^[1-9][0-9]*$/.test(ownCorp);
      const employee = users.query<EmployeeProfile, [string]>(
        "SELECT CAST(corp_id AS TEXT) AS corp_id, pb_content FROM user_table WHERE id=?",
      );
      for (const [roomID, peer] of peers) {
        if (contacts.has(peer)) {
          const remark = contacts.get(peer);
          if (sameCorp && remark?.startsWith("ai.")) {
            identities.set(roomID, { peer, authority: ownCorp, subject: remark.slice(3) });
            admitted.add(roomID);
          }
          continue;
        }
        const profile = employee.get(peer);
        if (!sameCorp || profile?.corp_id !== ownCorp) continue;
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
