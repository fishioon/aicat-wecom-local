import fs from "node:fs";
import path from "node:path";

const md5Pattern = /^[a-f0-9]{32}$/i;
const mediaPattern = /^(\d{4}-(?:0[1-9]|1[0-2])):([a-f0-9]{32})$/;
const maxImageBytes = 10 << 20;
const maxFileBytes = 50 << 20;
const imageCacheWaitMillis = 12_000;
const imageCachePollMillis = 500;

export function imageMediaID(millis: number, md5sum: string): string | undefined {
  if (!md5Pattern.test(md5sum)) return;
  const date = new Date(millis);
  const year = date.getFullYear();
  if (!Number.isInteger(year) || year < 1 || year > 9999) return;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${String(year).padStart(4, "0")}-${month}:${md5sum.toLowerCase()}`;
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
  const media = mediaPattern.exec(mediaID);
  if (!media) throw Error("INVALID_MEDIA_ID");
  const [, month, md5sum] = media;
  const monthly = path.join(root, month);
  const original = path.join(monthly, md5sum + "_HD");
  try {
    if (!fs.lstatSync(monthly).isDirectory() || !fs.lstatSync(original).isDirectory()) return;
    const entries = fs.readdirSync(original, { withFileTypes: true })
      .sort((left, right) => Number(left.name === md5sum) - Number(right.name === md5sum));
    for (const entry of entries) {
      const name = entry.name;
      if (!entry.isFile() || name === ".DS_Store" || name.endsWith(".wxworkdownload")) continue;
      const file = path.join(original, name);
      if (supportedImage(fs.lstatSync(file, { throwIfNoEntry: false }))) yield { file, name, md5sum };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function supportedImage(info: fs.Stats | undefined): boolean {
  return !!info && info.isFile() && info.size > 0 && info.size <= maxImageBytes;
}

async function copyOriginal(filename: string, directory: string, name: string): Promise<string | undefined> {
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
    const header = Buffer.alloc(6);
    const length = fs.readSync(file, header, 0, header.length, 0);
    const format = header.subarray(0, length).toString("ascii");
    const staged = (format === "GIF87a" || format === "GIF89a") && !/\.gif$/i.test(name) ? name + ".gif" : name;
    const destination = path.join(directory, staged);
    const copied = await Bun.write(destination, Bun.file(file), { mode: 0o600, createPath: false });
    if (copied === info.size) return staged;
    fs.unlinkSync(destination);
  } finally {
    fs.closeSync(file);
  }
}
