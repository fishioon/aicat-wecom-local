import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { activeIdentity, clientVersion } from "../client-profile";
import { windowsAccount } from "../windows-client";
import {
  initialize,
  loadProfile,
} from "../initialize";
import {
  parse,
  integer,
  bytes,
  encode,
  seal,
  unseal,
  type KeyContext,
} from "../key-protocol";

export async function run(fixture: string, root: string) {
  const input = JSON.parse(
    readFileSync(join(fixture, "fixture-key.json"), "utf8"),
  );
  const mode = readFileSync(join(root, "initialization-mode"), "utf8");
  const switched = mode === "switched";
  const dataDir = switched ? join(root, "database-b") : join(fixture, "database");
  const context: KeyContext = {
    vid: BigInt(input.accountId) + (switched ? 2n : 0n),
    gid: 9007199254741999n,
    corpid: switched ? 9007199254742003n : 9007199254740999n,
    device: Buffer.from("00000000-0000-0000-0000-000000000000"),
    version: clientVersion("5.0.16.95149"),
    sk2: Buffer.alloc(16, 3),
    hkey: Buffer.alloc(16, 5),
    ticket: Buffer.from("synthetic-ticket"),
    dbVersion: 7n,
    dbPath: join(dataDir, "message.db"),
    docker: Buffer.alloc(0),
    language: 0,
    gov: 0,
  };
  try {
    if (process.argv.includes("--account")) {
      if (process.env.AICAT_ACCOUNT_ID && process.env.AICAT_ACCOUNT_ID !== String(context.vid)) {
        process.stdout.write(JSON.stringify({ accountId: String(context.vid), dataDir }));
        return;
      }
      if (mode === "permission-denied") throw Error("LOCAL_PROFILE_EPERM");
      const profileRoot = join(root, "profile-home");
      const profiles = join(
        profileRoot,
        "Library/Containers/com.tencent.WeWorkMac/Data/Documents/Profiles",
      );
      const selection = switched ? "b".repeat(32) : "1234567890abcdef1234567890abcdef";
      mkdirSync(join(profiles, selection), { recursive: true, mode: 0o700 });
      if (mode === "missing-login")
        rmSync(join(profiles, "setting.json"), { force: true });
      else {
        writeFileSync(
          join(profiles, "setting.json"),
          JSON.stringify({ CurrentProfile: selection }),
        );
        const login = encode([
          [1, 0, context.vid],
          [6, 2, context.device],
          [12, 2, context.sk2],
          [14, 2, context.hkey],
          [16, 2, context.ticket],
        ]);
        const user = encode([
          [1, 0, context.vid],
          [13, 0, context.corpid],
          [24, 0, context.gid],
        ]);
        writeFileSync(
          join(profiles, selection, "io_data.json"),
          JSON.stringify({
            login_keys: login.toString("base64"),
            user_info: user.toString("base64"),
          }),
        );
      }
      const profile = loadProfile(profileRoot);
      const alternate = switched ? "1234567890abcdef1234567890abcdef" : "b".repeat(32);
      mkdirSync(join(profiles, alternate), { recursive: true, mode: 0o700 });
      writeFileSync(join(profiles, alternate, "io_data.json"), JSON.stringify({
        user_info: encode([[1, 0, context.vid + 2n], [13, 0, context.corpid + 2n], [24, 0, context.gid]]).toString("base64"),
      }));
      const data = join(root, "Documents/WXWork");
      const vid = String(profile.vid);
      mkdirSync(join(data, vid), { recursive: true });
      const config = {
        LoginCompanyId: mode === "missing-company" ? undefined : String(mode === "wrong-company" ? profile.corpid + 1n : profile.corpid),
        LoginUserGlobalId: mode === "wrong-gid" ? String(profile.gid + 1n) : mode === "empty-gid" ? "" : undefined,
      };
      writeFileSync(join(data, vid, "Config.cfg"), JSON.stringify({config}));
      windowsAccount(join(data, vid), String(profile.gid), String(profile.corpid));
      process.stdout.write(
        JSON.stringify({
          accountId: String(profile.vid),
          identity: activeIdentity(profiles),
          dataDir,
        }) + "\n",
      );
      return;
    }
    if (mode === "incompatible-client") throw Error("CONFIG_CONSTANT_NOT_FOUND");
    if (mode === "invalid-version") clientVersion("unknown");
    const result = await initialize(context, async (packet, header) => {
      appendFileSync(join(root, "initialization-calls"), "3029\n", {
        mode: 0o600,
      });
      const headLength = packet.readUInt32BE(1);
      const headWire = packet.subarray(5, 5 + headLength);
      if (headWire.toString("base64") !== header)
        throw Error("HEAD_HEADER_MISMATCH");
      const head = parse(unseal(context.hkey, headWire));
      const ciphertext = packet.subarray(5 + headLength, -1);
      const item = parse(bytes(parse(unseal(context.sk2, ciphertext)), 1));
      if (
        integer(head, 3) !== context.vid ||
        integer(head, 16) !== context.gid ||
        integer(head, 5) !== 3029n ||
        integer(head, 7) !== BigInt(ciphertext.length) ||
        integer(item, 1) !== context.vid ||
        integer(item, 2) !== context.dbVersion
      )
        throw Error("REQUEST_BINDING_FAILED");
      if (mode === "transport-failure")
        throw Error("TRANSPORT_FAILED_NO_RETRY");
      const key =
        mode === "wrong-key"
          ? Buffer.alloc(16, 255)
          : Buffer.from(input.key, "base64");
      const business = encode([
        [
          1,
          2,
          encode([
            [1, 0, mode === "wrong-account" ? context.vid + 1n : context.vid],
            [2, 0, context.dbVersion],
            [3, 2, key],
          ]),
        ],
      ]);
      const plain = encode([
        [1, 2, encode([[1, 0, 0]])],
        [2, 2, business],
      ]);
      const body = seal(
        context.sk2,
        mode === "compressed" ? deflateSync(plain) : plain,
      );
      const fields: Parameters<typeof encode>[0] = [
        [3, 0, context.vid],
        [5, 0, 3029],
        [6, 0, integer(head, 6)],
        [7, 0, 0],
        [8, 0, body.length],
      ];
      if (mode === "compressed") fields.push([10, 0, 1], [11, 0, plain.length]);
      const responseHead = seal(context.hkey, encode(fields));
      const prefix = Buffer.alloc(5);
      prefix[0] = 47;
      prefix.writeUInt32BE(responseHead.length, 1);
      return Buffer.concat([prefix, responseHead, body, Buffer.from([47])]);
    });
    writeFileSync(
      join(root, "initialization-verified"),
      "SQLite3MC message_table read ok\n",
      { mode: 0o600 },
    );
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch (error) {
    const code =
      error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
        ? error.message
        : (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "LOCAL_PROFILE_ENOENT"
          : "LOCAL_CHECK_OR_RUNTIME_ERROR";
    process.stdout.write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 1;
  }
}
