import { open } from "node:fs/promises";
import { join } from "node:path";

const UA = "Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36";
const PREVIEW = "https://channels.weixin.qq.com/finder-preview/pages/feed";
const MAX_BYTES = 50 * 1024 * 1024;
const ENCRYPTED_PREFIX_BYTES = 131072;
const MASK64 = BigInt("0xffffffffffffffff");
const GOLDEN = BigInt("0x9e3779b97f4a7c13");
const B0 = BigInt(0);
const B1 = BigInt(1);
const B3 = BigInt(3);
const B5 = BigInt(5);
const B9 = BigInt(9);
const B11 = BigInt(11);
const B12 = BigInt(12);
const B14 = BigInt(14);
const B15 = BigInt(15);
const B17 = BigInt(17);
const B20 = BigInt(20);
const B21 = BigInt(21);
const B23 = BigInt(23);
const B33 = BigInt(33);
const B255 = BigInt(255);

class DownloadError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function buildDecryptKeystream(decodeKey: string): Uint8Array {
  let seed: bigint;
  try {
    seed = BigInt(decodeKey);
  } catch {
    throw new DownloadError("INVALID_DECODE_KEY", "视频解密密钥格式无效");
  }
  const mm = new BigUint64Array(256);
  const randrsl = new BigUint64Array(256);
  randrsl[0] = seed & MASK64;
  let aa = B0;
  let bb = B0;
  let cc = B0;

  let a = GOLDEN;
  let b = GOLDEN;
  let c = GOLDEN;
  let d = GOLDEN;
  let e = GOLDEN;
  let f = GOLDEN;
  let g = GOLDEN;
  let h = GOLDEN;

  const mix = () => {
    a = (a - e) & MASK64;
    f = (f ^ (h >> B9)) & MASK64;
    h = (h + a) & MASK64;
    b = (b - f) & MASK64;
    g = (g ^ ((a << B9) & MASK64)) & MASK64;
    a = (a + b) & MASK64;
    c = (c - g) & MASK64;
    h = (h ^ (b >> B23)) & MASK64;
    b = (b + c) & MASK64;
    d = (d - h) & MASK64;
    a = (a ^ ((c << B15) & MASK64)) & MASK64;
    c = (c + d) & MASK64;
    e = (e - a) & MASK64;
    b = (b ^ (d >> B14)) & MASK64;
    d = (d + e) & MASK64;
    f = (f - b) & MASK64;
    c = (c ^ ((e << B20) & MASK64)) & MASK64;
    e = (e + f) & MASK64;
    g = (g - c) & MASK64;
    d = (d ^ (f >> B17)) & MASK64;
    f = (f + g) & MASK64;
    h = (h - d) & MASK64;
    e = (e ^ ((g << B14) & MASK64)) & MASK64;
    g = (g + h) & MASK64;
  };

  for (let i = 0; i < 4; i++) mix();

  for (let i = 0; i < 256; i += 8) {
    a = (a + randrsl[i]) & MASK64;
    b = (b + randrsl[i + 1]) & MASK64;
    c = (c + randrsl[i + 2]) & MASK64;
    d = (d + randrsl[i + 3]) & MASK64;
    e = (e + randrsl[i + 4]) & MASK64;
    f = (f + randrsl[i + 5]) & MASK64;
    g = (g + randrsl[i + 6]) & MASK64;
    h = (h + randrsl[i + 7]) & MASK64;
    mix();
    mm[i] = a;
    mm[i + 1] = b;
    mm[i + 2] = c;
    mm[i + 3] = d;
    mm[i + 4] = e;
    mm[i + 5] = f;
    mm[i + 6] = g;
    mm[i + 7] = h;
  }

  for (let i = 0; i < 256; i += 8) {
    a = (a + mm[i]) & MASK64;
    b = (b + mm[i + 1]) & MASK64;
    c = (c + mm[i + 2]) & MASK64;
    d = (d + mm[i + 3]) & MASK64;
    e = (e + mm[i + 4]) & MASK64;
    f = (f + mm[i + 5]) & MASK64;
    g = (g + mm[i + 6]) & MASK64;
    h = (h + mm[i + 7]) & MASK64;
    mix();
    mm[i] = a;
    mm[i + 1] = b;
    mm[i + 2] = c;
    mm[i + 3] = d;
    mm[i + 4] = e;
    mm[i + 5] = f;
    mm[i + 6] = g;
    mm[i + 7] = h;
  }

  const isaac64 = () => {
    cc = (cc + B1) & MASK64;
    bb = (bb + cc) & MASK64;
    for (let i = 0; i < 256; i++) {
      const x = mm[i];
      switch (i & 3) {
        case 0:
          aa = ~(aa ^ ((aa << B21) & MASK64)) & MASK64;
          break;
        case 1:
          aa = (aa ^ (aa >> B5)) & MASK64;
          break;
        case 2:
          aa = (aa ^ ((aa << B12) & MASK64)) & MASK64;
          break;
        case 3:
          aa = (aa ^ (aa >> B33)) & MASK64;
          break;
      }
      aa = (aa + mm[(i + 128) & 255]) & MASK64;
      const y = (mm[Number((x >> B3) & B255)] + aa + bb) & MASK64;
      mm[i] = y;
      bb = (mm[Number((y >> B11) & B255)] + x) & MASK64;
      randrsl[i] = bb;
    }
  };

  const out = Buffer.alloc(ENCRYPTED_PREFIX_BYTES);
  let offset = 0;
  while (offset < ENCRYPTED_PREFIX_BYTES) {
    isaac64();
    for (let i = 255; i >= 0 && offset < ENCRYPTED_PREFIX_BYTES; i--) {
      out.writeBigUInt64BE(randrsl[i], offset);
      offset += 8;
    }
  }
  return out;
}

async function fetchHttps(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  let current = url;
  for (let redirects = 0; redirects < 5; redirects++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      throw new DownloadError("INSECURE_REDIRECT", "无效的下载地址");
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) {
      throw new DownloadError("INSECURE_REDIRECT", "拒绝非 HTTPS 下载重定向");
    }
    if (init.method === "POST" && parsed.hostname !== "channels.weixin.qq.com") throw Error("INVALID_REDIRECT");
    const response = await fetch(current, {
      ...init,
      redirect: "manual",
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new DownloadError("DOWNLOAD_FAILED", "重定向缺少目标地址");
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) {
      throw new DownloadError("HTTP_ERROR", `视频服务返回 HTTP ${response.status}`);
    }
    return response;
  }
  throw new DownloadError("DOWNLOAD_FAILED", "下载重定向次数过多");
}

type FeedInfo = {
  description?: string;
  decodeKey?: string | number | null;
  videoUrl?: string;
  h264VideoInfo?: {
    decodeKey?: string | number | null;
    videoUrl?: string;
  };
};

async function fetchFeedInfo(playUrl: string, signal: AbortSignal): Promise<{ videoUrl: string; decodeKey?: string }> {
  const parsed = new URL(playUrl);
  if (parsed.protocol !== "https:" || parsed.hostname !== "channels.weixin.qq.com") {
    throw new DownloadError("RESOLUTION_FAILED", "服务器未返回预期的视频号播放链接");
  }
  const token = parsed.searchParams.get("token") ?? "";
  const eid = parsed.searchParams.get("eid") ?? "";
  if (!token || token === "0" || !eid) {
    throw new DownloadError("RESOLUTION_FAILED", "播放链接缺少有效 token 或 eid");
  }
  const api =
    "https://channels.weixin.qq.com/finder-preview/api/feed/get_feed_info?" +
    new URLSearchParams({ _rid: String(Date.now()), _pageUrl: PREVIEW }).toString();
  const response = await fetchHttps(api, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Referer: playUrl,
      Origin: "https://channels.weixin.qq.com",
      "User-Agent": UA,
    },
    body: JSON.stringify({ baseReq: { generalToken: token }, exportId: eid }),
  }, signal);
  const raw = Buffer.from(await response.arrayBuffer());
  if (raw.length > 4 * 1024 * 1024) {
    throw new DownloadError("INVALID_FEED_INFO", "视频信息响应超出大小限制");
  }
  const payload = JSON.parse(raw.toString("utf8")) as { data?: { feedInfo?: FeedInfo } };
  const info = payload.data?.feedInfo ?? {};
  const h264 = info.h264VideoInfo ?? {};
  const videoUrl = info.videoUrl || h264.videoUrl || "";
  let parsedVideo: URL;
  try {
    parsedVideo = new URL(videoUrl);
  } catch {
    throw new DownloadError("NO_VIDEO_URL", "未取得可用的 HTTPS 视频文件地址");
  }
  if (parsedVideo.protocol !== "https:") {
    throw new DownloadError("NO_VIDEO_URL", "未取得可用的 HTTPS 视频文件地址");
  }
  const rawKey = info.decodeKey ?? h264.decodeKey;
  const decodeKey = rawKey !== null && rawKey !== undefined && String(rawKey) !== "" && String(rawKey) !== "0"
    ? String(rawKey)
    : undefined;
  return { videoUrl, decodeKey };
}

async function downloadVideo(
  videoUrl: string,
  outDir: string,
  decodeKey: string | undefined,
  signal: AbortSignal,
) {
  const destination = join(outDir, "video.mp4");
  const keystream = decodeKey ? buildDecryptKeystream(decodeKey) : undefined;
  const response = await fetchHttps(
    videoUrl,
    { headers: { "User-Agent": UA, Referer: "https://channels.weixin.qq.com/" } },
    signal,
  );
  const lengthHeader = response.headers.get("content-length");
  const expectedLength = lengthHeader ? Number(lengthHeader) : undefined;
  if (expectedLength !== undefined && (!Number.isFinite(expectedLength) || expectedLength > MAX_BYTES)) {
    throw new DownloadError("VIDEO_TOO_LARGE", "视频超过本次大小限制");
  }
  if (!response.body) {
    throw new DownloadError("INCOMPLETE_DOWNLOAD", "视频下载响应为空");
  }

  let count = 0;
  const headerProbe = Buffer.alloc(12);
  let headerChecked = false;
  const file = await open(destination, "wx", 0o600);
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value: rawChunk } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(rawChunk);
      if (count + chunk.length > MAX_BYTES) {
        throw new DownloadError("VIDEO_TOO_LARGE", "视频超过本次大小限制");
      }
      if (keystream && count < ENCRYPTED_PREFIX_BYTES) {
        const limit = Math.min(chunk.length, ENCRYPTED_PREFIX_BYTES - count);
        for (let i = 0; i < limit; i++) {
          chunk[i] ^= keystream[count + i];
        }
      }
      if (!headerChecked) {
        const take = Math.min(chunk.length, 12 - count);
        chunk.copy(headerProbe, count, 0, take);
        if (count + take >= 12) {
          headerChecked = true;
          if (headerProbe.subarray(4, 8).toString("ascii") !== "ftyp") {
            throw new DownloadError(
              decodeKey ? "DECRYPTION_FAILED" : "NOT_MP4",
              decodeKey ? "视频解密后不是可识别的 MP4" : "下载响应不是可识别的 MP4，可能需要解密",
            );
          }
        }
      }
      count += chunk.length;
      await file.writeFile(chunk);
    }
    if (count === 0 || !headerChecked || (expectedLength !== undefined && count !== expectedLength)) {
      throw new DownloadError("INCOMPLETE_DOWNLOAD", "视频文件为空或未下载完整");
    }
  } finally {
    await file.close();
    await reader.cancel().catch(() => {});
  }
}

export async function downloadChannelsVideo(url: string, output: string, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(55_000)]);
  const { videoUrl, decodeKey } = await fetchFeedInfo(url, deadline);
  await downloadVideo(videoUrl, output, decodeKey, deadline);
  return "video.mp4";
}
