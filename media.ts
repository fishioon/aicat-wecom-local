const integer = 0x02;
const octetString = 0x04;
const sequence = 0x30;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function derFields(data: Buffer, tags: number[]): Buffer[] | undefined {
  let offset = 0;
  const fields: Buffer[] = [];
  for (const tag of tags) {
    if (offset + 2 > data.length || data[offset++] !== tag) return;
    let length = data[offset++];
    if (length === 0x81) {
      if (offset === data.length || data[offset] < 0x80) return;
      length = data[offset++];
    } else if (length > 0x7f) return;
    if (offset + length > data.length) return;
    const value = data.subarray(offset, offset + length);
    if (tag === integer && (
      value.length === 0 ||
      (value[0] === 0 && value.length > 1 && value[1] < 0x80) ||
      (value[0] === 0xff && value.length > 1 && value[1] >= 0x80)
    )) return;
    fields.push(value);
    offset += length;
  }
  if (offset === data.length) return fields;
}

export function transferMedia(contentType: number, text: string):
  | { type: "image" | "voice"; md5sum: string }
  | undefined {
  if (contentType !== 14 && contentType !== 16) return;
  if (text.length > 512 || !/^(?:[0-9a-f]{2})+$/i.test(text)) return;
  const outer = derFields(Buffer.from(text, "hex"), [sequence]);
  const envelope = outer && derFields(outer[0], [integer, octetString, octetString]);
  if (!envelope || envelope[0].length !== 1 || envelope[0][0] !== 2 || envelope[2].length) return;
  const inner = derFields(envelope[1], [sequence]);
  const fields = inner && derFields(inner[0], [
    integer, integer, integer, integer, integer, octetString,
    integer, integer, octetString, integer, integer,
  ]);
  if (!fields || fields[8].length !== 16 || fields[9].length !== 1 ||
    !uuid.test(fields[5].toString("utf8"))) return;
  const md5sum = fields[8].toString("hex");
  if (contentType === 14 && fields[9][0] === 1) return { type: "image", md5sum };
  if (contentType === 16 && fields[9][0] === 5) return { type: "voice", md5sum };
}
