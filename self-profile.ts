import fs from "node:fs";
import path from "node:path";
import { openDatabase } from "./sqlite";
import type { LocalConfig } from "./source";
import { bytes, parse } from "./key-protocol";
import { nativeUserID } from "./content";

type Profile = { name: string; avatar: string; description: string };
type OwnUser = { name: string | null; english_name: string | null; avator_url: string | null; pb_content: Uint8Array | null };

export function accountDisplay(config: LocalConfig): { username?: string; account_name?: string } {
  if (!config.corpId) return {};
  const label = (value?: string | null) => value && value.length <= 256 && !/[\0\r\n]/.test(value) ? value.trim() || undefined : undefined;
  let db: ReturnType<typeof openDatabase> | undefined;
  try {
    db = openDatabase(path.join(config.dataDir, "user.db"), config.key);
    const own = db.query<Pick<OwnUser, "name" | "english_name" | "pb_content">, [string, string]>(
      "SELECT name,english_name,pb_content FROM user_table WHERE id=? AND corp_id=?",
    ).get(config.accountId, config.corpId);
    return {
      username: label(nativeUserID(own?.pb_content)),
      account_name: label(own?.name) || label(own?.english_name),
    };
  } catch {
    return {};
  } finally {
    db?.close();
  }
}

function personalDescription(raw: Uint8Array | null): string {
  if (!raw?.length) return "";
  const values = new Set<string>();
  try {
    const user = parse(Buffer.from(raw));
    const text = new TextDecoder("utf-8", { fatal: true });
    for (const number of [53, 90]) {
      for (const container of user.get(number) ?? []) {
        if (container.wire !== 2 || !Buffer.isBuffer(container.value)) throw Error();
        for (const item of parse(container.value).get(1) ?? []) {
          if (item.wire !== 2 || !Buffer.isBuffer(item.value)) throw Error();
          const attribute = parse(item.value);
          if (!attribute.has(1) || text.decode(bytes(attribute, 1)) !== "个人简介") continue;
          values.add(attribute.has(2) ? text.decode(bytes(attribute, 2)) : "");
        }
      }
    }
  } catch {
    throw Error("LOCAL_SELF_PROFILE_FORMAT_UNSUPPORTED");
  }
  if (values.size > 1) throw Error("LOCAL_SELF_PROFILE_AMBIGUOUS");
  return values.values().next().value ?? "";
}

export class SelfProfileReader {
  private previous = "";
  private cached: Profile | undefined;

  constructor(private config: LocalConfig) {}

  read(): Profile {
    const file = path.join(this.config.dataDir, "user.db");
    const stamp = JSON.stringify([file, file + "-wal"].map((value, index) => {
      try {
        const stat = fs.statSync(value, { bigint: true });
        return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      } catch (error) {
        if (index === 1 && error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
      }
    }));
    if (stamp === this.previous && this.cached) return this.cached;
    const db = openDatabase(file, this.config.key);
    try {
      const own = db.query<OwnUser, [string]>(
        "SELECT name,english_name,avator_url,pb_content FROM user_table WHERE id=?",
      ).get(this.config.accountId);
      if (!own) throw Error("LOCAL_SELF_PROFILE_UNAVAILABLE");
      const profile = { name: own.name || own.english_name || "", avatar: own.avator_url || "", description: personalDescription(own.pb_content) };
      this.cached = profile;
      this.previous = stamp;
      return profile;
    } finally {
      db.close();
    }
  }
}

export function profileDefaults(profile: Profile) {
  return {
    prompt: [`当前使用的企业微信账号名称是 ${JSON.stringify(profile.name)}。`, profile.description].filter(Boolean).join("\n"),
    context: { self_name: profile.name, self_avatar: profile.avatar },
  };
}
