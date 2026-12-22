import fs from "node:fs";
import path from "node:path";

const md5Pattern = /^[a-f0-9]{32}$/i;
const mediaPattern = /^(\d{4}-(?:0[1-9]|1[0-2])):([a-f0-9]{32})$/;
const emotionMediaPattern = /^(\d{4}-(?:0[1-9]|1[0-2])):([a-f0-9]{32})(?::([a-f0-9]{32}))?$/;
const maxImageBytes = 10 << 20;
const maxFileBytes = 50 << 20;
const imageCacheWaitMillis = 12_000;
const imageCachePollMillis = 500;

export function imageMediaID(millis: number, md5sum: string, fallbackMD5?: string): string | undefined {
  if (!md5Pattern.test(md5sum)) return;
  const date = new Date(millis);
  const year = date.getFullYear();
  if (!Number.isInteger(year) || year < 1 || year > 9999) return;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const base = `${String(year).padStart(4, "0")}-${month}:${md5sum.toLowerCase()}`;
  if (fallbackMD5 && md5Pattern.test(fallbackMD5) && fallbackMD5.toLowerCase() !== md5sum.toLowerCase()) {
    return `${base}:${fallbackMD5.toLowerCase()}`;
  }
  return base;
}

export function emotionMediaID(millis: number, md5sum: string, fallbackMD5?: string): string | undefined {
  return imageMediaID(millis, md5sum, fallbackMD5);
}

export function hasCachedImage(root: string, mediaID: string): boolean {
  try {
    return !cachedImages(root, mediaID).next().done;
  } catch {
    return false;
  }
}

export async function waitForImage(root: string, mediaID: string, signal: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + imageCacheWaitMillis;
  while (!signal.aborted) {
    if (!cachedImages(root, mediaID).next().done) return true;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await Bun.sleep(Math.min(remaining, imageCachePollMillis));
  }
  return false;
}

export async function stageImage(root: string, mediaID: string, destination: string) {
  try {
    for (const { file, name, md5sum } of cachedImages(root, mediaID)) {
      const staged = await copyOriginal(file, destination, name);
      if (staged) return { path: staged, md5sum };
    }
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function waitForEmotion(root: string, mediaID: string, signal: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + imageCacheWaitMillis;
  while (!signal.aborted) {
    if (!cachedEmotions(root, mediaID).next().done) return true;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await Bun.sleep(Math.min(remaining, imageCachePollMillis));
  }
  return false;
}

export async function stageEmotion(root: string, mediaID: string, destination: string) {
  try {
    for (const { file, name, md5sum } of cachedEmotions(root, mediaID)) {
      const staged = await copyOriginal(file, destination, name, true);
      if (staged) return { path: staged, md5sum };
    }
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function waitForFile(root: string, mediaID: string, signal: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + imageCacheWaitMillis;
  while (!signal.aborted) {
    if (!cachedFiles(root, mediaID).next().done) return true;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await Bun.sleep(Math.min(remaining, imageCachePollMillis));
  }
  return false;
}

export async function stageFile(root: string, mediaID: string, destination: string) {
  try {
    for (const { file, name, md5sum } of cachedFiles(root, mediaID)) {
      const staged = await copyCachedFile(file, destination, name);
      if (staged) return { path: staged, md5sum };
    }
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function* cachedFiles(root: string, mediaID: string) {
  const media = mediaPattern.exec(mediaID);
  if (!media) throw Error("INVALID_MEDIA_ID");
  const [, month, md5sum] = media;
  const monthly = path.join(root, month);
  const original = path.join(monthly, md5sum);
  try {
    if (!fs.lstatSync(monthly).isDirectory() || !fs.lstatSync(original).isDirectory()) return;
    const entries = fs.readdirSync(original, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      if (!entry.isFile() || name === ".DS_Store" || name.endsWith(".wxworkdownload")) continue;
      const file = path.join(original, name);
      if (supportedFile(fs.lstatSync(file, { throwIfNoEntry: false }))) yield { file, name, md5sum };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function supportedFile(info: fs.Stats | undefined): boolean {
  return !!info && info.isFile() && info.size > 0 && info.size <= maxFileBytes;
}

async function copyCachedFile(filename: string, directory: string, name: string): Promise<string | undefined> {
  let file: number;
  try {
    file = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return;
    throw error;
  }
  try {
    const info = fs.fstatSync(file);
    if (!supportedFile(info)) return;
    const destination = path.join(directory, name);
    const copied = await Bun.write(destination, Bun.file(file), { mode: 0o600, createPath: false });
    if (copied === info.size) return name;
    fs.unlinkSync(destination);
  } finally {
    fs.closeSync(file);
  }
}

function* cachedImages(root: string, mediaID: string) {
  const media = emotionMediaPattern.exec(mediaID);
  if (!media) throw Error("INVALID_MEDIA_ID");
  const [, month, md5sum, fallbackMD5] = media;
  const monthly = path.join(root, month);
  try {
    if (!fs.lstatSync(monthly).isDirectory()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const directories = fallbackMD5
    ? [path.join(monthly, md5sum + "_HD"), path.join(monthly, fallbackMD5)]
    : [path.join(monthly, md5sum + "_HD")];
  for (const original of directories) {
    try {
      if (!fs.lstatSync(original).isDirectory()) continue;
      const entries = fs.readdirSync(original, { withFileTypes: true })
        .sort((left, right) => Number(left.name === md5sum) - Number(right.name === md5sum));
      for (const entry of entries) {
        const name = entry.name;
        if (!entry.isFile() || name === ".DS_Store" || name.endsWith(".wxworkdownload")) continue;
        const file = path.join(original, name);
        if (supportedImage(fs.lstatSync(file, { throwIfNoEntry: false }))) yield { file, name, md5sum };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}

function* cachedEmotions(root: string, mediaID: string) {
  const media = emotionMediaPattern.exec(mediaID);
  if (!media) throw Error("INVALID_MEDIA_ID");
  const [, month, md5sum, fallbackMD5] = media;
  const monthly = path.join(root, month);
  try {
    if (!fs.lstatSync(monthly).isDirectory()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const key of fallbackMD5 ? [md5sum, fallbackMD5] : [md5sum]) {
    const directory = path.join(monthly, key);
    try {
      if (!fs.lstatSync(directory).isDirectory()) continue;
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      for (const entry of entries) {
        const name = entry.name;
        if (!entry.isFile() || name === ".DS_Store" || name.endsWith(".wxworkdownload")) continue;
        const file = path.join(directory, name);
        if (supportedImage(fs.lstatSync(file, { throwIfNoEntry: false }))) yield { file, name, md5sum };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}

function supportedImage(info: fs.Stats | undefined): boolean {
  return !!info && info.isFile() && info.size > 0 && info.size <= maxImageBytes;
}

function detectedImageExtension(header: Buffer): string {
  if (header.length >= 6) {
    const magic = header.subarray(0, 6).toString("ascii");
    if (magic === "GIF87a" || magic === "GIF89a") return ".gif";
  }
  if (header.length >= 8 && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return ".png";
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return ".jpg";
  }
  if (header.length >= 12 && header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP") {
    return ".webp";
  }
  return "";
}

async function copyOriginal(filename: string, directory: string, name: string, normalizeExtension = false): Promise<string | undefined> {
  let file: number;
  try {
    file = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return;
    throw error;
  }
  try {
    const info = fs.fstatSync(file);
    if (!supportedImage(info)) return;
    const header = Buffer.alloc(12);
    const length = fs.readSync(file, header, 0, header.length, 0);
    const ext = detectedImageExtension(header.subarray(0, length));
    let staged = name;
    if (normalizeExtension && ext) {
      const stripped = name.replace(/\.(?:gif|png|jpe?g|webp)$/i, "");
      staged = stripped.toLowerCase().endsWith(ext) ? stripped : stripped + ext;
    } else if (ext === ".gif" && !/\.gif$/i.test(name)) {
      staged = name + ".gif";
    }
    const destination = path.join(directory, staged);
    const copied = await Bun.write(destination, Bun.file(file), { mode: 0o600, createPath: false });
    if (copied === info.size) return staged;
    fs.unlinkSync(destination);
  } finally {
    fs.closeSync(file);
  }
}
