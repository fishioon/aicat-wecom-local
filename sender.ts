import { fileURLToPath } from "node:url";
import path from "node:path";

type Payload = { text: string } | { imagePath: string };

export class Sender {
  private closed = false;
  private process?: ReturnType<typeof Bun.spawn>;
  private opening?: { roomid: string; done: Promise<void> };
  constructor(
    private resolve: (roomid: string) => string,
    private script = "",
  ) {}
  close() {
    this.closed = true;
    this.process?.kill();
  }
  openConversation(roomid: string) {
    if (this.closed) return;
    if (this.opening) return this.opening.roomid === roomid ? this.opening.done : undefined;
    const done = Promise.resolve().then(() => {
      const target = this.resolve(roomid);
      if (target && !/[\r\n\0]/.test(target)) return this.run(target);
    }).finally(() => { this.opening = undefined; });
    this.opening = { roomid, done };
    return done;
  }

  async send(event: any) {
    if (this.closed) throw Error("LOCAL_SENDER_CLOSED");
    const data = event?.data;
    if (
      event?.type !== "org.aicat.message.send.requested.v1" ||
      typeof data?.roomid !== "string" || !data.roomid
    )
      throw Error("INVALID_SEND_REQUEST");
    let payloads: Payload[];
    if (data.msgtype === "text" && typeof data.text?.content === "string" && data.text.content.trim()) {
      payloads = segments(data.text.content, 4000).map((text) => ({ text }));
    } else if (data.msgtype === "image" && typeof data.image?.path === "string" && path.isAbsolute(data.image.path)) {
      payloads = [{ imagePath: data.image.path }];
    } else {
      throw Error("INVALID_SEND_REQUEST");
    }
    const target = this.resolve(data.roomid);
    if (!target || /[\r\n\0]/.test(target)) throw Error("LOCAL_SEND_TARGET_UNKNOWN");
    await this.opening?.done.catch(() => {});
    for (const payload of payloads) await this.run(target, payload);
    if (this.closed) throw Error("LOCAL_SENDER_CLOSED");
    return {
      chatId: data.roomid,
      channel: "wecom-local",
      confirmation: "client_script",
    };
  }

  private async run(target: string, payload?: Payload) {
    if (this.closed) throw Error("LOCAL_SENDER_CLOSED");
    const command = this.script
      ? [this.script]
      : [
          "/usr/bin/osascript",
          fileURLToPath(new URL("./send.applescript", import.meta.url)),
        ];
    if (this.script && !path.isAbsolute(this.script))
      throw Error("INVALID_SEND_SCRIPT");
    const child = Bun.spawn(command, {
      stdin: new Response(JSON.stringify({ searchName: target, ...payload })),
      stdout: "ignore",
      stderr: "pipe",
    });
    const diagnostics = new Response(child.stderr).text();
    this.process = child;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 12_000);
    try {
      if ((await child.exited) !== 0) {
        let detail = await diagnostics;
        if (payload) {
          const isText = "text" in payload;
          detail = detail.split(isText ? payload.text : payload.imagePath).join(isText ? "<text>" : "<image>");
        }
        detail = detail.split(target)
          .join("<target>")
          .trim()
          .slice(0, 1000);
        throw Error(
          timedOut
            ? "LOCAL_SEND_SCRIPT_TIMEOUT"
            : "LOCAL_SEND_SCRIPT_FAILED" + (detail ? ": " + detail : ""),
        );
      }
    } finally {
      clearTimeout(timeout);
      this.process = undefined;
    }
  }
}

function segments(text: string, limit: number) {
  const parts: string[] = [];
  let part = "",
    size = 0;
  for (const character of text) {
    const length = Buffer.byteLength(character);
    if (size + length > limit && part) {
      parts.push(part);
      part = "";
      size = 0;
    }
    part += character;
    size += length;
  }
  parts.push(part);
  return parts;
}
