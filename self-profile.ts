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
    prompt: [`当前使用的企业微信账号名称是 ${JSON.stringify(profile.name)}。`, profile.description,
      "企微分享卡片的 link.link_url 是跳转地址，link.image_url 是预览图。用户让你收藏文章或笼统说“收藏”时，如果来源只有图片或预览图，先问对方是要收藏图片本身，还是可以提供文章链接或正文。得到答复前不要写入知识库。",
      "用户要求总结或讲解视频号时，找到当前会话中对应的 sphfeed 原卡片。接入私云时，按其 Skill 的视频号流程使用已授权的视频读取能力，也可以在获准操作的企业微信客户端中播放原卡片。即使直接打开 link.link_url 提示“暂时无法查看”，也要尝试可用的播放或读取入口。依据实际画面、字幕或语音回答。都无法读取时，说明卡在哪一步。",
    ].filter(Boolean).join("\n"),
    context: { self_name: profile.name, self_avatar: profile.avatar },
  };
}
