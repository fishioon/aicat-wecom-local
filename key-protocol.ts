import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { inflateSync } from "node:zlib";

export const MAX = 4 * 1024 * 1024;
type Field = [number, 0 | 2, bigint | number | Buffer];
type Fields = Map<number, { wire: number; value: bigint | Buffer }[]>;
export function fail(code: string): never {
  throw Error(code);
}
function varint(value: bigint): Buffer {
  if (value < 0n || value >= 1n << 64n) fail("INTEGER_RANGE");
  const out: number[] = [];
  while (value >= 128n) {
    out.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  return Buffer.from([...out, Number(value)]);
}
export function encode(fields: Field[]): Buffer {
  const parts: Buffer[] = [];
  for (const [number, wire, value] of fields) {
    if (!Number.isInteger(number) || number <= 0 || number >= 2 ** 29)
      fail("FIELD_NUMBER");
    parts.push(varint(BigInt(number * 8 + wire)));
    if (wire === 0 && !Buffer.isBuffer(value))
      parts.push(varint(BigInt(value)));
    else if (wire === 2 && Buffer.isBuffer(value))
      parts.push(varint(BigInt(value.length)), value);
    else fail("FIELD_TYPE");
  }
  const out = Buffer.concat(parts);
  if (out.length > MAX) fail("MESSAGE_SIZE");
  return out;
}
export function parse(data: Buffer): Fields {
  if (data.length > MAX) fail("MESSAGE_SIZE");
  let cursor = 0;
  const result: Fields = new Map();
  function read(): bigint {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (cursor === data.length) fail("TRUNCATED_VARINT");
      const byte = data[cursor++];
      if (shift === 63n && byte > 1) fail("VARINT_OVERFLOW");
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    return fail("VARINT_OVERFLOW");
  }
  while (cursor < data.length) {
    const tag = read();
    const number = Number(tag >> 3n),
      wire = Number(tag & 7n);
    if (number <= 0 || number >= 2 ** 29) fail("FIELD_NUMBER");
    let value: bigint | Buffer;
    if (wire === 0) value = read();
    else if ([1, 2, 5].includes(wire)) {
      const length = wire === 2 ? read() : BigInt(wire === 1 ? 8 : 4);
      if (length > BigInt(data.length - cursor)) fail("TRUNCATED_FIELD");
      value = data.subarray(cursor, cursor + Number(length));
      cursor += Number(length);
    } else return fail("UNSUPPORTED_WIRE_TYPE");
    result.set(number, [...(result.get(number) ?? []), { wire, value }]);
  }
  return result;
}
export function integer(
  fields: Fields,
  number: number,
  fallback?: bigint,
): bigint {
  if (!fields.has(number) && fallback !== undefined) return fallback;
  const values = fields.get(number);
  if (values?.length !== 1 || values[0].wire !== 0) fail("FIELD_TYPE");
  return values[0].value as bigint;
}
export function bytes(fields: Fields, number: number): Buffer {
  const values = fields.get(number);
  if (values?.length !== 1 || values[0].wire !== 2) fail("FIELD_TYPE");
  return values[0].value as Buffer;
}
function fnv(data: Buffer): number {
  let value = 0x811c9dc5;
  for (const byte of data) value = Math.imul(value ^ byte, 0x01000193) >>> 0;
  return value;
}
export function seal(key: Buffer, plain: Buffer): Buffer {
  const iv = randomBytes(16),
    nonce = randomBytes(4);
  nonce[3] &= 127;
  const input = Buffer.concat([plain, nonce]),
    checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(fnv(input));
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([
    iv,
    cipher.update(Buffer.concat([input, checksum])),
    cipher.final(),
  ]);
}
export function unseal(key: Buffer, sealed: Buffer): Buffer {
  if (sealed.length < 32 || sealed.length % 16) fail("IV_HEAD_LENGTH");
  const cipher = createDecipheriv("aes-128-cbc", key, sealed.subarray(0, 16));
  const plain = Buffer.concat([
    cipher.update(sealed.subarray(16)),
    cipher.final(),
  ]);
  if (
    plain.length < 8 ||
    fnv(plain.subarray(0, -4)) !== plain.readUInt32BE(plain.length - 4)
  )
    fail("FRAME_CHECKSUM");
  return plain.subarray(0, -8);
}
export interface KeyContext {
  protocolVersion?: number;
  vid: bigint;
  gid: bigint;
  corpid: bigint;
  device: Buffer;
  version: Buffer;
  sk2: Buffer;
  hkey: Buffer;
  ticket: Buffer;
  dbVersion: bigint;
  dbPath: string;
  docker: Buffer;
  language: number;
  gov: number;
}
export function request(context: KeyContext, sequence: number) {
  const c = context;
  const body = seal(
    c.sk2,
    encode([
      [
        1,
        2,
        encode([
          [1, 0, c.vid],
          [2, 0, c.dbVersion],
        ]),
      ],
    ]),
  );
  const head = seal(
    c.hkey,
    encode([
      [1, 0, 1],
      [2, 0, 6],
      [3, 0, c.vid],
      [4, 0, c.protocolVersion ?? 65538],
      [5, 0, 3029],
      [6, 0, sequence],
      [7, 0, body.length],
      [8, 2, c.device],
      [9, 2, c.version],
      [10, 0, c.corpid],
      [11, 2, c.ticket],
      [12, 0, 1],
      [14, 2, c.docker],
      [15, 0, c.language],
      [16, 0, c.gid],
      [17, 0, c.gov],
    ]),
  );
  const prefix = Buffer.alloc(5);
  prefix[0] = 47;
  prefix.writeUInt32BE(head.length, 1);
  return {
    packet: Buffer.concat([prefix, head, body, Buffer.from([47])]),
    head: head.toString("base64"),
  };
}
export function response(
  packet: Buffer,
  c: KeyContext,
  sequence: number,
): Buffer {
  if (
    packet.length < 6 ||
    packet.length > MAX ||
    ![31, 47].includes(packet[0]) ||
    ![31, 47].includes(packet.at(-1)!)
  )
    fail("FRAME_FORMAT");
  const length = packet.readUInt32BE(1);
  if (!length || length > packet.length - 6) fail("FRAME_HEAD_LENGTH");
  const raw = packet.subarray(5, 5 + length),
    ciphertext = packet.subarray(5 + length, -1);
  const head = parse(packet[0] === 47 ? unseal(c.hkey, raw) : raw);
  if (integer(head, 7, 0n) !== 0n) fail("SERVER_REJECTED");
  if (
    integer(head, 3) !== c.vid ||
    integer(head, 5) !== 3029n ||
    integer(head, 6) !== BigInt(sequence) ||
    integer(head, 8) !== BigInt(ciphertext.length)
  )
    fail("RESPONSE_CONTEXT_MISMATCH");
  let body = unseal(c.sk2, ciphertext);
  const compressed = integer(head, 10, 0n);
  if (compressed === 1n) {
    const size = integer(head, 11);
    if (size > BigInt(MAX)) fail("DECOMPRESSED_SIZE");
    const result = inflateSync(body, {
      maxOutputLength: MAX,
      info: true,
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    if (
      result.buffer.length !== Number(size) ||
      result.engine.bytesWritten !== body.length
    )
      fail("DECOMPRESSED_SIZE");
    body = result.buffer;
  } else if (compressed !== 0n) fail("RESPONSE_COMPRESSION_FLAG");
  const wrapper = parse(body);
  if (integer(parse(bytes(wrapper, 1)), 1, 0n) !== 0n) fail("SERVER_REJECTED");
  const item = parse(bytes(parse(bytes(wrapper, 2)), 1));
  if (integer(item, 1) !== c.vid || integer(item, 2) !== c.dbVersion)
    fail("KEY_IDENTITY_MISMATCH");
  const key = bytes(item, 3);
  if (key.length !== 16) fail("DB_KEY_LENGTH");
  return key;
}
