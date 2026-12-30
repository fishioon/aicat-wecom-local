import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { transferMedia } from "./media";
import { imageMediaID } from "./image-cache";

function classify(type: number): string {
  if ([0, 2, 6, 1001, 1002, 1003, 1006].includes(type)) return "text";
  if ([7, 101].includes(type)) return "image";
  if (type === 29) return "emotion";
  if (type === 14) return "image";
  if ([15, 16, 102].includes(type)) return "file";
  if ([23, 103].includes(type)) return "video";
  if (type === 40) return "voip";
  if ([38, 501, 503, 1011].includes(type)) return "system";
  if ([1018, 1022, 1051, 1052].includes(type)) return "event";
  if ([13, 78, 539, 597].includes(type)) return "mixed";
  return "unknown";
}

export function xmlElement(text: string, tag: string): string {
  const start = text.indexOf(`<${tag}>`);
  if (start < 0) return "";
  const body = text.slice(start + tag.length + 2);
  if (body.startsWith("<![CDATA[")) {
    const end = body.indexOf("]]>", 9);
    return end < 0 ? "" : body.slice(9, end);
  }
  const end = body.indexOf(`</${tag}>`);
  return end < 0 ? "" : body.slice(0, end);
}
const printable = (text: string) => {
  const chars = [...text];
  return (
    chars.length > 0 &&
    chars.filter((c) => /^[\t\n\r]|[^\x00-\x1f\x7f\ufffd]$/u.test(c)).length *
      100 >=
      chars.length * 99
  );
};
const sanitize = (text: string) =>
  text.replace(/[\x00-\x08\x0b-\x1f]/g, "").trim();
function varint(data: Buffer, offset: number): [bigint, number] {
  let value = 0n;
  for (let shift = 0n; shift < 64n && offset < data.length; shift += 7n) {
    const byte = data[offset++];
    value |= BigInt(byte & 127) << shift;
    if (!(byte & 128)) return [value, offset];
  }
  throw Error("INVALID_VARINT");
}

type ProtoField = { number: number; value?: bigint; data?: Buffer };
function protobuf(data: Buffer, maxFieldNumber = 1024): ProtoField[] | undefined {
  const result: ProtoField[] = [];
  let offset = 0;
  try {
    while (offset < data.length) {
      if (result.length >= 4096) return;
      let tag: bigint;
      [tag, offset] = varint(data, offset);
      const number = Number(tag >> 3n);
      if (number < 1 || number > maxFieldNumber) return;
      switch (Number(tag & 7n)) {
        case 0: {
          let value: bigint;
          [value, offset] = varint(data, offset);
          result.push({ number, value });
          break;
        }
        case 2: {
          let length: bigint;
          [length, offset] = varint(data, offset);
          if (length > BigInt(data.length - offset)) return;
          const end = offset + Number(length);
          result.push({ number, data: data.subarray(offset, end) });
          offset = end;
          break;
        }
        case 1:
        case 5:
          offset += Number(tag & 7n) === 1 ? 8 : 4;
          result.push({ number });
          break;
        default:
          return;
      }
      if (offset > data.length) return;
    }
    return result;
  } catch {
    return;
  }
}

export function replyClientID(extra: Uint8Array): string | undefined {
  const refs = protobuf(Buffer.from(extra), 0x1fffffff)?.filter(field => field.number === 1002);
  if (refs?.length !== 1 || !refs[0].data) return;
  const ids = protobuf(refs[0].data, 0x1fffffff)?.filter(field => field.number === 2);
  if (ids?.length !== 1) return;
  const id = ids[0].data;
  if (id?.length && isUtf8(id) && !id.includes(0)) return id.toString();
}

export function nativeUserID(data: Uint8Array | null | undefined): string {
  if (!data?.length) return "";
  const value = protobuf(Buffer.from(data))?.find(field => field.number === 32 && field.data?.length)?.data;
  return value && isUtf8(value) ? value.toString().trim() : "";
}

export function nativeWorkEmail(data: Uint8Array | null | undefined): string {
  if (!data?.length) return "";
  const value = protobuf(Buffer.from(data))?.find(field => field.number === 84 && field.data?.length)?.data;
  return value?.toString("utf8") ?? "";
}

export function textSegments(data: Buffer):
  | {
      text: string;
      mentionIds: string[];
    }
  | undefined {
  const root = protobuf(data);
  if (!root?.length || root.some((field) => field.number !== 1 || !field.data))
    return;
  const text: string[] = [];
  const fallbackMentions: string[] = [];
  const ids = new Set<string>();
  for (const field of root) {
    const segment = protobuf(field.data!);
    if (!segment || segment.length !== 2) return;
    const kind = segment.find((entry) => entry.number === 1)?.value;
    const payload = segment.find((entry) => entry.number === 2)?.data;
    if (!payload) return;
    const values = protobuf(payload);
    if (!values) return;
    if (kind === 0n || kind === 3n) {
      if (
        values.length !== 1 ||
        values[0].number !== 1 ||
        !values[0].data ||
        !isUtf8(values[0].data)
      )
        return;
      text.push(values[0].data.toString());
    } else if (kind === 5n || kind === 10n) {
      const id = values.find((entry) => entry.number === 1)?.value;
      const label = values.find((entry) => entry.number === 2)?.data;
      if (
        id === undefined ||
        id > 9223372036854775807n ||
        (label && !isUtf8(label))
      )
        return;
      if (id !== 0n) ids.add(String(id));
      const display =
        "@" + (label?.toString() || (id === 0n ? "所有人" : String(id)));
      if (kind === 5n) text.push(display);
      else fallbackMentions.push(display);
    } else return;
  }
  const combined = sanitize(text.join(""));
  return {
    text: combined || sanitize(fallbackMentions.join(" ")),
    mentionIds: [...ids],
  };
}

export function directRoomPeer(room: string, account: string) {
  const direct = /^S:(\d+)_(\d+)$/.exec(room);
  if (direct?.[1] === account && direct[2] !== account) return direct[2];
  if (direct?.[2] === account && direct[1] !== account) return direct[1];
}

export function isSystemRoom(room: string) {
  return room === "MAIL" || systemAppID(room) !== undefined;
}

export function systemAppID(room: string) {
  return /^Y:(\d+)$/.exec(room)?.[1];
}

export function acceptsMessage(room: string, sender: bigint | null, account: string): boolean {
  if (isGroupRoom(room) || isSystemRoom(room)) return true;
  const peer = directRoomPeer(room, account);
  return !!peer && !!sender && (String(sender) === account || String(sender) === peer);
}

export function isGroupRoom(room: string) {
  return /^R:\d+$/.test(room);
}
export function extractText(data: Buffer): string {
  if (data[0] === 60) {
    const xml = data.toString();
    if (/<(?:appmsg|msg|sysmsg)/.test(xml)) {
      for (const tag of ["title", "content", "des"]) {
        const value = xmlElement(xml, tag);
        if (value) return value;
      }
    }
  }
  let best = "",
    score = 0;
  const consider = (text: string) => {
    text = sanitize(text);
    const chars = [...text];
    const cjk = chars.filter((c) =>
      /[\u2e80-\u9fff\uf900-\ufaff]/u.test(c),
    ).length;
    const value =
      chars.length +
      cjk * 2 -
      (chars.length < 4 && /^[\x00-\x7f]*$/.test(text) ? 4 : 0);
    if (value > score) {
      best = text;
      score = value;
    }
  };
  const fields = (body: Buffer): Buffer[] | undefined => {
    const result: Buffer[] = [];
    let offset = 0;
    try {
      while (offset < body.length) {
        let tag: bigint;
        [tag, offset] = varint(body, offset);
        if (tag >> 3n < 1n || tag >> 3n > 1024n) return;
        switch (Number(tag & 7n)) {
          case 0:
            [, offset] = varint(body, offset);
            break;
          case 1:
            offset += 8;
            break;
          case 5:
            offset += 4;
            break;
          case 2: {
            let length: bigint;
            [length, offset] = varint(body, offset);
            if (length > BigInt(body.length - offset)) return;
            result.push(body.subarray(offset, offset + Number(length)));
            offset += Number(length);
            break;
          }
          default:
            return;
        }
        if (offset > body.length) return;
      }
      return result;
    } catch {
      return;
    }
  };
  const walk = (body: Buffer, depth: number): boolean => {
    if (depth > 3 || body.length < 2) return false;
    const children = fields(body);
    if (!children?.length) return false;
    for (const payload of children) {
      if (
        !walk(payload, depth + 1) &&
        isUtf8(payload) &&
        printable(payload.toString())
      )
        consider(payload.toString());
    }
    return true;
  };
  walk(data, 0);
  if (best) return best;
  if (isUtf8(data) && printable(data.toString()))
    return sanitize(data.toString());
  let start = 0,
    length = 0,
    bestStart = 0,
    bestLength = 0;
  for (let offset = 0; offset < data.length;) {
    const byte = data[offset];
    const size =
      byte < 128
        ? 1
        : byte >= 194 && byte <= 223
          ? 2
          : byte <= 239 && byte >= 224
            ? 3
            : byte >= 240 && byte <= 244
              ? 4
              : 0;
    const chunk = data.subarray(offset, offset + size);
    if (
      size &&
      chunk.length === size &&
      isUtf8(chunk) &&
      printable(chunk.toString())
    ) {
      if (!length) start = offset;
      length += size;
      offset += size;
      if (length > bestLength) {
        bestStart = start;
        bestLength = length;
      }
    } else {
      length = 0;
      offset++;
    }
  }
  consider(data.subarray(bestStart, bestStart + bestLength).toString());
  return best;
}

const fileMessageTypes = new Set([8, 15, 20, 49, 102, 221, 651, 654]);
const linkMessageTypes = new Set([13, 78, 141, 146]);
const mailCardExtension = 1003;
const maxWireFieldNumber = 0x1fffffff;

function stringField(fields: ProtoField[], number: number): string {
  const bytes = fields.find(field => field.number === number && field.data)?.data;
  if (!bytes || !isUtf8(bytes)) return "";
  const value = bytes.toString();
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) ? "" : value.trim();
}

function uintField(fields: ProtoField[], number: number): number | undefined {
  const value = fields.find(field => field.number === number && field.value !== undefined)?.value;
  return value !== undefined && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
}

function httpURL(value: string): URL | undefined {
  if (!/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return;
  const url = URL.parse(value);
  return url?.hostname && !url.username && !url.password ? url : undefined;
}

function cardURL(value: string): URL | null {
  const url = URL.parse(value);
  if (!url?.hostname || url.username || url.password || /\s/.test(value)) return null;
  return ["https:", "http:", "wxwork:"].includes(url.protocol) ? url : null;
}

function isSharedMailURL(value: string): boolean {
  const url = cardURL(value);
  if (!url) return false;
  const readMail = (target: URL | null) => target?.protocol === "https:" &&
    target.hostname === "exmail.qq.com" && target.pathname === "/cgi-bin/readmail" &&
    !!target.searchParams.get("mailcode");
  if (readMail(url)) return true;
  for (const parameter of url.searchParams.values()) {
    const target = cardURL(parameter);
    if (readMail(target) && target?.searchParams.get("t") === "wxwork_normal_sharemail") return true;
  }
  return false;
}

function forwardedMail(contentType: number, content: Buffer) {
  const file = fileMessageTypes.has(contentType);
  if (!file && !linkMessageTypes.has(contentType)) return;
  const fields = protobuf(content, maxWireFieldNumber);
  if (!fields) return;
  if (!file) {
    const url = stringField(fields, 1);
    if (!isSharedMailURL(url)) return;
    return { title: stringField(fields, 3), description: stringField(fields, 4), link_url: url };
  }
  const extension = fields.find(field => field.number === mailCardExtension && field.data)?.data;
  const mail = extension && protobuf(extension, maxWireFieldNumber);
  if (!mail) return;
  const url = stringField(mail, 9);
  return {
    title: stringField(mail, 1) || stringField(mail, 10),
    description: stringField(mail, 4) || stringField(mail, 11),
    link_url: cardURL(url) ? url : "",
  };
}

function xmlLink(content: Buffer) {
  if (content[0] !== 60) return;
  const xml = content.toString();
  if (!/<appmsg[\s>]/.test(xml)) return;
  const linkURL = xmlElement(xml, "url").trim();
  const title = xmlElement(xml, "title").trim();
  const description = xmlElement(xml, "des").trim();
  const imageURL = xmlElement(xml, "thumburl").trim();
  if (!linkURL && !imageURL) return;
  return {
    type: "link",
    fields: { link: { title, description, link_url: linkURL, image_url: imageURL } },
  };
}

function sharedCard(content: Buffer) {
  const fields = protobuf(content, 0x1fffffff);
  if (!fields) return;
  const one = (fields: ProtoField[], number: number) => {
    const matches = fields.filter(field => field.number === number);
    return matches.length === 1 ? matches[0].data : undefined;
  };
  const text = (bytes?: Buffer) => {
    if (!bytes || !isUtf8(bytes)) return "";
    const value = bytes.toString();
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) ? "" : value.trim();
  };
  const http = (value: string) => {
    if (!/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return;
    const url = URL.parse(value);
    return url?.hostname && !url.username && !url.password ? url : undefined;
  };
  const raw = text(one(fields, 1));
  const target = http(raw);
  if (target?.origin === "https://channels.weixin.qq.com" && target.pathname === "/finder-preview/pages/feed") {
    const ids = target.searchParams.getAll("eid");
    const description = one(fields, 3);
    const author = text(one(fields, 4));
    if (ids.length !== 1 || !/^export\/\S+$/.test(ids[0])) return;
    const feedDesc = description && isUtf8(description) ? description.toString().trim() : "";
    const cover = text(one(fields, 2));
    const link = {
      title: feedDesc.split("\n", 1)[0].replace(/^\[视频号\]/, "").trim(),
      description: feedDesc, link_url: raw, image_url: http(cover) ? cover : "",
    };
    if (!author && !feedDesc) return { type: "link", fields: { link } };
    const media = /^export\/[A-Za-z0-9_+=/-]{8,2048}$/.test(ids[0]) ? { media_id: ids[0] } : {};
    const item = [
      { msgtype: "sphfeed", sphfeed: { sph_name: author, feed_desc: feedDesc, ...media } },
      { msgtype: "link", link },
    ];
    return { type: "mixed", fields: { mixed: { item } } };
  }
  const preview = one(fields, 7);
  const metadata = preview && protobuf(preview, 0x1fffffff);
  const cover = metadata ? text(one(metadata, 1)) : "";
  const icon = text(one(fields, 2));
  const imageTarget = target && (
    /(^|\.)qpic\.cn$/i.test(target.hostname) ||
    /\.(png|jpe?g|gif|webp|avif)$/i.test(target.pathname)
  );
  const imageURL = http(cover) ? cover : http(icon) ? icon : imageTarget ? raw : "";
  if (!target && !imageURL) return;
  const linkURL = target ? raw : "";
  const title = text(one(fields, 3));
  const description = text(one(fields, 4));
  return {
    type: "link",
    fields: { link: { title, description, link_url: linkURL, image_url: imageURL } },
    segments: undefined,
  };
}

function payment(contentType: number, content: Buffer) {
  if (contentType !== 26 && contentType !== 588 && contentType !== 589) return;
  const fields = protobuf(content);
  if (!fields) return;
  const one = (number: number) => {
    const matches = fields.filter(field => field.number === number);
    return matches.length === 1 ? matches[0] : undefined;
  };
  if (contentType === 26) {
    const wish = one(2)?.data;
    if (!wish || !isUtf8(wish) || /[\x00-\x1f\x7f]/.test(wish.toString())) return;
    return { type: "redpacket", fields: { redpacket: { wish: wish.toString() } } };
  }
  const state = one(3)?.value;
  const amount = one(11)?.value;
  const pending = contentType === 588 && state === 1n;
  const received = contentType === 589 && state === 2n;
  if ((!pending && !received) || amount === undefined || amount > BigInt(Number.MAX_SAFE_INTEGER)) return;
  return {
    type: "transfer",
    fields: { transfer: {
      amount_fen: Number(amount),
      status: pending ? "pending" : "received",
    } },
  };
}

function weappCard(contentType: number, content: Buffer) {
  if (contentType !== 78) return;
  const fields = protobuf(content, maxWireFieldNumber);
  const raw = fields?.find(field => field.number === 107 && field.data)?.data;
  const app = raw && protobuf(raw, maxWireFieldNumber);
  if (!fields || !app) return;
  const username = stringField(app, 1);
  if (!username) return;
  return {
    type: "weapp",
    fields: {
      weapp: {
        title: stringField(app, 7) || stringField(fields, 3),
        description: stringField(app, 8),
        username,
        displayname: stringField(app, 10),
      },
    },
  };
}

function shopCard(contentType: number, content: Buffer) {
  if (contentType !== 597) return;
  const fields = protobuf(content, maxWireFieldNumber);
  const extra = fields?.find(field => field.number === 50 && field.data)?.data;
  const shop = extra && protobuf(extra, maxWireFieldNumber);
  if (!fields || !shop) return;
  const title = stringField(fields, 9);
  const linkURL = stringField(shop, 2);
  if (!title || !httpURL(linkURL)) return;
  const cover = stringField(fields, 8);
  return {
    type: "link",
    fields: {
      link: {
        title,
        description: stringField(fields, 13),
        link_url: linkURL,
        image_url: httpURL(cover) ? cover : "",
      },
    },
  };
}

function wedriveFile(contentType: number, content: Buffer) {
  if (contentType !== 221) return;
  const fields = protobuf(content, maxWireFieldNumber);
  const raw = fields?.find(field => field.number === 34 && field.data)?.data;
  const ext = raw && protobuf(raw, maxWireFieldNumber);
  const cardRaw = ext?.find(field => field.number === 2 && field.data)?.data;
  const card = cardRaw && protobuf(cardRaw, maxWireFieldNumber);
  if (!fields || !card) return;
  const linkURL = stringField(card, 1);
  if (!httpURL(linkURL)) return;
  const title = stringField(card, 3) || stringField(fields, 2);
  const icon = stringField(card, 2) || stringField(fields, 33);
  return {
    type: "link",
    fields: {
      link: {
        title,
        description: stringField(card, 4),
        link_url: linkURL,
        image_url: httpURL(icon) ? icon : "",
      },
    },
  };
}

type ParseContext = { millis?: number; depth: number };
export type MessageBody = {
  type: string;
  text?: string;
  fields: Record<string, unknown>;
  segments?: ReturnType<typeof textSegments>;
  mediaKey?: string;
};

function unparsed(contentType: number): MessageBody {
  return { type: "unknown", fields: { unknown: { msgtype: String(contentType) } } };
}

function nestedMessages(contentType: number, content: Buffer, context: ParseContext): MessageBody | undefined {
  if (![4, 123, 673].includes(contentType)) return;
  const fields = protobuf(content, maxWireFieldNumber);
  if (!fields) return unparsed(contentType);
  const items = [];
  for (const field of fields) {
    if (field.number !== 1) continue;
    const entry = field.data && protobuf(field.data, maxWireFieldNumber);
    const subType = entry ? uintField(entry, 5) : undefined;
    const payloads = entry?.filter(value => value.number >= 100 && value.number < 200 && value.data);
    const payload = payloads?.length === 1 ? payloads[0].data : undefined;
    const msgtime = entry ? uintField(entry, 2) ?? 0 : 0;
    const body = subType !== undefined && payload
      ? messageBody(subType, payload, { millis: context.millis, depth: context.depth + 1 })
      : unparsed(subType ?? -1);
    const data = body.type === "text" ? { content: body.text ?? "" }
      : body.fields[body.type] ?? {};
    items.push({
      msgtype: body.type,
      ...(contentType === 4 && msgtime ? { msgtime: msgtime * 1000 } : {}),
      [body.type]: data,
    });
  }
  if (!items.length) return unparsed(contentType);
  const type = contentType === 4 ? "chatrecord" : "mixed";
  return { type, fields: {
    [type]: { ...(type === "chatrecord" ? { title: stringField(fields, 2) } : {}), item: items },
  } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function object(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

function newsNotification(contentType: number, content: Buffer) {
  if (contentType !== 31 && contentType !== 676) return;
  const fields = protobuf(content, maxWireFieldNumber);
  if (!fields?.length) return;
  if (contentType === 31) {
    const items = [];
    for (const field of fields) {
      if (field.number !== 1) continue;
      const card = field.data && protobuf(field.data, maxWireFieldNumber);
      const title = card ? stringField(card, 1) : "";
      const description = card ? stringField(card, 3) : "";
      const url = card ? stringField(card, 5) || stringField(card, 6) : "";
      const pic = card ? stringField(card, 2) : "";
      if (!card) return unparsed(contentType);
      items.push({ title, description, url: httpURL(url) ? url : "", picurl: httpURL(pic) ? pic : "" });
    }
    if (!items.length) return;
    return { type: "news", fields: { news: { item: items } } };
  }
  const raw = fields.find(field => field.number === 4 && field.data)?.data;
  const card = raw && protobuf(raw, maxWireFieldNumber);
  if (!card) return;
  const title = stringField(card, 1);
  const url = stringField(card, 4) || stringField(card, 5);
  if (!title && !httpURL(url)) return;
  const pic = stringField(card, 3);
  return {
    type: "news",
    fields: { news: { item: [{ title, description: stringField(card, 2), url, picurl: httpURL(pic) ? pic : "" }] } },
  };
}

function systemNotification(contentType: number, content: Buffer) {
  if (![10, 38, 40, 111, 539, 547, 565, 573].includes(contentType)) return;
  const fields = protobuf(content, maxWireFieldNumber);
  if (!fields?.length) return;
  if (contentType === 565) {
    const title = stringField(fields, 4);
    if (!title) return;
    return { type: "system", fields: { system: { title, filename: stringField(fields, 5), size_description: stringField(fields, 6) } } };
  }
  if (contentType === 40) {
    const description = stringField(fields, 3);
    if (description) return { type: "voip", fields: { voip: { description } } };
    return;
  }
  if (contentType === 573) {
    const raw = fields.find(field => field.number === 2 && field.data)?.data;
    if (!raw || !isUtf8(raw)) return;
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw.toString());
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      payload = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const textOf = (value: unknown) => (typeof value === "string" ? value.trim() : "");
    const objOf = (value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    const header = objOf(payload.header);
    const cardTitle = objOf(payload.card_title);
    const body = objOf(payload.content);
    const collect = objOf(payload.collect_account_desc);
    const title = stringField(fields, 1) || textOf(cardTitle?.title) || textOf(header?.title);
    const collectDesc = collect ? [textOf(collect.title), textOf(collect.sub_title)].filter(Boolean).join(" ") : "";
    const description = textOf(body?.title) || collectDesc;
    const items: { title: string; value: string }[] = [];
    for (const key of ["data_list", "info_list", "remark_list"]) {
      const list = payload[key];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const row = objOf(entry);
        if (!row) continue;
        const label = textOf(row.title);
        const value = textOf(row.sub_title);
        if (label || value) items.push({ title: label, value });
      }
    }
    const button = objOf(payload.button);
    const buttonList = Array.isArray(payload.button_list) ? objOf(payload.button_list[0]) : undefined;
    const rawURL = textOf(objOf(button?.interaction)?.url) || textOf(objOf(buttonList?.interaction)?.url);
    const url = httpURL(rawURL) ? rawURL : "";
    if (!title && !description && !items.length) return;
    return {
      type: "system",
      fields: {
        system: {
          title,
          ...(description ? { description } : {}),
          ...(items.length ? { item: items } : {}),
          ...(url ? { url } : {}),
        },
      },
    };
  }
  if (contentType === 539) {
    const title = stringField(fields, 14);
    const description = stringField(fields, 6);
    if (!title && !description) return;
    const amount = uintField(fields, 3);
    const source = stringField(fields, 16);
    return {
      type: "system",
      fields: {
        system: {
          title,
          ...(description ? { description } : {}),
          ...(amount !== undefined ? { amount_fen: amount } : {}),
          ...(source ? { source } : {}),
        },
      },
    };
  }
  if (contentType === 10) {
    const from = stringField(fields, 1);
    const title = stringField(fields, 3);
    if (!from && !title) return;
    const description = stringField(fields, 4);
    const to = stringField(fields, 9);
    return {
      type: "system",
      fields: {
        system: {
          title,
          ...(description ? { description } : {}),
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
        },
      },
    };
  }
  if (contentType === 547) {
    const title = stringField(fields, 1);
    const amount = uintField(fields, 4);
    if (!title || amount === undefined) return;
    return { type: "system", fields: { system: { title, amount_fen: amount } } };
  }
  const title = stringField(fields, 1);
  if (!title) return;
  const description = stringField(fields, 2);
  return { type: "system", fields: { system: { title, ...(description ? { description } : {}) } } };
}

export function matchesOutgoingFile(contentType: number, content: Buffer, filename: string, md5: string): boolean {
  const body = decodeBody(contentType, content, { depth: 0 });
  if (!["file", "image", "emotion", "video"].includes(body.type)) return false;
  const media = object(body.fields[body.type]);
  if (body.type === "file" && media.filename !== filename) return false;
  return typeof media.md5sum === "string" && media.md5sum.toLowerCase() === md5;
}

export function messageBody(contentType: number, content: Buffer, context: ParseContext = { depth: 0 }): MessageBody {
  if (context.depth > 16) return unparsed(contentType);
  if (!content.length) return unparsed(contentType);
  const body = decodeBody(contentType, content, context);
  if (body.type === "unknown" || (body.type !== "text" && !Object.keys(body.fields).length)) {
    return unparsed(contentType);
  }
  if (["image", "voice", "file", "video", "emotion"].includes(body.type)) {
    const media = object(body.fields[body.type]);
    const md5 = typeof media.md5sum === "string" ? media.md5sum : "";
    const mediaID = context.millis === undefined ? undefined : imageMediaID(context.millis, body.type === "video" ? body.mediaKey || md5 : md5, body.type === "video" ? undefined : body.mediaKey);
    delete media.md5sum;
    if (mediaID) media.media_id = mediaID;
  }
  return body;
}

function decodeBody(contentType: number, content: Buffer, context: ParseContext): MessageBody {
  const transfer = payment(contentType, content);
  if (transfer) return transfer;
  const mail = forwardedMail(contentType, content);
  if (mail) {
    return {
      type: "link",
      fields: { link: { ...mail, image_url: "" } },
    };
  }
  if (contentType === 13) {
    const card = sharedCard(content);
    if (card) return card;
  }
  const weapp = weappCard(contentType, content);
  if (weapp) return weapp;
  const shop = shopCard(contentType, content);
  if (shop) return shop;
  const wedrive = wedriveFile(contentType, content);
  if (wedrive) return wedrive;
  const container = nestedMessages(contentType, content, context);
  if (container) return container;
  const news = newsNotification(contentType, content);
  if (news) return news;
  if (contentType === 1022 || contentType === 1988) {
    const fields = protobuf(content, maxWireFieldNumber);
    if (fields && contentType === 1988 && stringField(fields, 14)) {
      return { type: "event", fields: { event: { event: stringField(fields, 14), description: stringField(fields, 16) } } };
    }
    if (fields && contentType === 1022) {
      const items = fields.filter(field => field.number === 1 && field.data).map(field => {
        const entry = protobuf(field.data!, maxWireFieldNumber);
        return { user_id: entry?.find(value => value.number === 1)?.value?.toString() ?? "", description: entry ? stringField(entry, 2) : "" };
      });
      if (items.length && items.every(item => item.description)) return { type: "event", fields: { event: { item: items } } };
    }
  }
  if (contentType === 1011 && isUtf8(content) && printable(content.toString())) {
    return { type: "system", fields: { system: { description: content.toString() } } };
  }
  const notice = systemNotification(contentType, content);
  if (notice) return notice;
  const video = protobufVideo(contentType, content);
  if (video) return video;
  const emotion = protobufEmotion(contentType, content);
  if (emotion) return emotion;
  if (contentType === 14 || contentType === 16) {
    const fields = protobuf(content, maxWireFieldNumber);
    const descriptor = fields ? stringField(fields, 1) : "";
    const media = transferMedia(contentType, descriptor || extractText(content));
    if (media) return { type: media.type, fields: { [media.type]: { md5sum: media.md5sum, ...(media.type === "image" ? { filesize: fields ? uintField(fields, 4) ?? 0 : 0 } : {}) } } };
  }
  const image = protobufImage(contentType, content);
  if (image) return image;
  const type = classify(contentType);
  if (type === "unknown") {
    const link = xmlLink(content);
    if (link) return link;
  }
  if (type === "text") {
    const segments = textSegments(content);
    return { type, text: segments?.text ?? extractText(content), fields: {}, segments };
  }
  return { type, fields: bodyFields(type, content) };
}

function fileExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return "";
  const ext = filename.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,16}$/.test(ext) ? ext : "";
}

function protobufVideo(contentType: number, content: Buffer) {
  if (contentType !== 23 && contentType !== 103) return;
  if (!content.length || content[0] === 60) return;
  const fields = protobuf(content, maxWireFieldNumber);
  if (!fields?.length) return;
  const rawSize = fields.find(field => field.number === 3 && field.value !== undefined)?.value;
  const filesize = rawSize !== undefined && rawSize >= 0n && rawSize <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rawSize) : 0;
  const rawDuration = fields.find(field => field.number === 4 && field.value !== undefined)?.value;
  const playLength = rawDuration !== undefined && rawDuration >= 0n && rawDuration <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rawDuration) : 0;
  const rawMD5 = stringField(fields, 9).toLowerCase();
  const md5sum = /^[a-f0-9]{32}$/.test(rawMD5) ? rawMD5 : "";
  const fileID = contentType === 23 ? stringField(fields, 2) : "";
  const mediaKey = fileID ? createHash("md5").update(fileID).digest("hex") : md5sum;
  if (!filesize && !playLength && !md5sum && !mediaKey) return;
  return {
    type: "video",
    fields: {
      video: {
        filesize,
        play_length: playLength,
        md5sum,
      },
    },
    mediaKey,
  };
}

function protobufEmotion(contentType: number, content: Buffer) {
  if (contentType !== 29) return;
  if (!content.length || content[0] === 60) return;
  const fields = protobuf(content, maxWireFieldNumber);
  if (!fields?.length) return;
  const rawMD5 = stringField(fields, 6).toLowerCase();
  const md5sum = /^[a-f0-9]{32}$/.test(rawMD5) ? rawMD5 : "";
  if (!md5sum) return;
  const positiveInt = (number: number) => {
    const raw = fields.find(field => field.number === number && field.value !== undefined)?.value;
    return raw !== undefined && raw > 0n && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : 0;
  };
  const imagesize = positiveInt(4);
  const width = positiveInt(7);
  const height = positiveInt(8);
  const url = stringField(fields, 1);
  const urlMD5 = /^https?:\/\//i.test(url) ? createHash("md5").update(url).digest("hex") : "";
  return {
    type: "emotion",
    fields: {
      emotion: {
        ...(width > 0 ? { width } : {}),
        ...(height > 0 ? { height } : {}),
        ...(imagesize > 0 ? { imagesize } : {}),
        md5sum,
      },
    },
    ...(urlMD5 && urlMD5 !== md5sum ? { mediaKey: urlMD5 } : {}),
  };
}

function protobufImage(contentType: number, content: Buffer) {
  if (contentType !== 101 && contentType !== 14) return;
  if (!content.length || content[0] === 60) return;
  const fields = protobuf(content, maxWireFieldNumber);
  if (!fields?.length) return;
  const rawMD5 = stringField(fields, 10).toLowerCase();
  const md5sum = /^[a-f0-9]{32}$/.test(rawMD5) ? rawMD5 : "";
  const rawSize = fields.find(field => field.number === 4 && field.value !== undefined)?.value;
  const filesize = rawSize !== undefined && rawSize >= 0n && rawSize <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rawSize) : 0;
  const previewURL = stringField(fields, 26);
  const previewMD5 = /^https?:\/\//i.test(previewURL) ? createHash("md5").update(previewURL).digest("hex") : "";
  const primary = md5sum || previewMD5;
  if (!primary) return;
  return {
    type: "image",
    fields: {
      image: {
        md5sum: primary,
        filesize,
      },
    },
    ...(previewMD5 && previewMD5 !== primary ? { mediaKey: previewMD5 } : {}),
  };
}

function protobufFile(content: Buffer) {
  if (!content.length || content[0] === 60) return;
  const fields = protobuf(content, maxWireFieldNumber);
  if (!fields?.length) return;
  const filename = stringField(fields, 2);
  const rawSize = fields.find(field => field.number === 4 && field.value !== undefined)?.value;
  const filesize = rawSize !== undefined && rawSize >= 0n && rawSize <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rawSize) : 0;
  const rawMD5 = stringField(fields, 10).toLowerCase();
  const md5sum = /^[a-f0-9]{32}$/.test(rawMD5) ? rawMD5 : "";
  if (!filename && !md5sum && !filesize) return;
  return {
    filename,
    fileext: fileExtension(filename),
    md5sum,
    filesize,
  };
}

function bodyFields(
  type: string,
  content: Buffer,
): Record<string, unknown> {
  const text = content.toString();
  const attr = (name: string) =>
    text.match(new RegExp(`${name}=["']([^"']*)["']`))?.[1] ?? "";
  const size = () => {
    const n = Number(attr("length"));
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  };
  switch (type) {
    case "image":
      return { image: { md5sum: attr("md5"), filesize: size() } };
    case "emotion":
      return { emotion: {} };
    case "voice":
      return { voice: {} };
    case "video":
      return { video: {} };
    case "file": {
      const parsed = protobufFile(content);
      if (parsed) return { file: parsed };
      const filename = attr("filename") || xmlElement(text, "title");
      return {
        file: {
          filename,
          fileext: fileExtension(filename),
          md5sum: attr("md5"),
          filesize: size(),
        },
      };
    }
    default:
      return {};
  }
}
