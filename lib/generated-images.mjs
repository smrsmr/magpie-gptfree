/**
 * Local generated-image storage for chat-to-image responses.
 *
 * Images are written under `poolDir()/generated-images` with random names so
 * Codex / Antigravity can display them inline (local path or loopback URL)
 * without embedding megabytes of base64 in the conversation history.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { poolDir } from "./pool-vault.mjs";

const DIR_NAME = "generated-images";
const MAX_KEEP = 200;
const MEDIA_NAME_RE = /^chat-\d{10,}-[0-9a-f]{16,32}\.(png|jpg|jpeg|webp|gif)$/i;

const MIME_BY_EXT = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
});

const EXT_BY_MIME = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
});

let mediaBaseUrl = "";

export function defaultGeneratedImagesDir() {
  return join(poolDir(), DIR_NAME);
}

export function setGeneratedMediaBaseUrl(url) {
  const raw = String(url || "").trim().replace(/\/+$/, "");
  mediaBaseUrl = /^https?:\/\//i.test(raw) ? raw : "";
}

export function generatedMediaBaseUrl() {
  return mediaBaseUrl;
}

export function isGeneratedMediaName(name) {
  return typeof name === "string" && MEDIA_NAME_RE.test(name);
}

function sniffExtension(buffer) {
  if (buffer.length >= 8 &&
      buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "jpg";
  }
  if (buffer.length >= 12 &&
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP") {
    return "webp";
  }
  if (buffer.length >= 6 &&
      (buffer.subarray(0, 6).toString("ascii") === "GIF87a" ||
       buffer.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return "gif";
  }
  return "";
}

function extensionFor(item, buffer) {
  const sniffed = sniffExtension(buffer);
  if (sniffed) return sniffed;
  const mime = String(item?.media_type || item?.mimeType || item?.mime_type || "")
    .trim().toLowerCase().split(";")[0];
  if (EXT_BY_MIME[mime]) return EXT_BY_MIME[mime];
  const filename = String(item?.filename || item?.file_name || "").trim().toLowerCase();
  const match = /\.(png|jpe?g|webp|gif)$/.exec(filename);
  if (match) return match[1] === "jpeg" ? "jpg" : match[1];
  return "png";
}

function decodeImageBuffer(item) {
  let raw = "";
  if (typeof item === "string") raw = item;
  else if (item && typeof item === "object") {
    raw = item.b64_json || item.base64 || item.data || "";
  }
  raw = String(raw || "").trim();
  const dataUrl = /^data:([^;]+);base64,([\s\S]*)$/i.exec(raw);
  if (dataUrl) raw = dataUrl[2].trim();
  if (!raw) throw new Error("generated image data is empty");
  const buffer = Buffer.from(raw, "base64");
  if (!buffer.length) throw new Error("generated image data is invalid");
  return buffer;
}

/**
 * Encode an absolute filesystem path for Markdown image syntax.
 * Keeps the Windows drive colon (`C:`) and percent-encodes characters that
 * would break Markdown link destinations or URL parsing.
 */
export function toMarkdownImagePath(absolutePath) {
  const normalized = String(absolutePath || "").replace(/\\/g, "/");
  return normalized
    .split("/")
    .map((segment) => {
      const encoded = encodeURIComponent(segment).replace(/%3A/gi, ":");
      return encoded.replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
    })
    .join("/");
}

async function pruneOldImages(root) {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch { return; }
  const files = entries
    .filter((entry) => entry.isFile() && isGeneratedMediaName(entry.name))
    .map((entry) => entry.name);
  if (files.length <= MAX_KEEP) return;
  const withTimes = await Promise.all(files.map(async (name) => {
    try {
      const info = await stat(join(root, name));
      return { name, mtimeMs: info.mtimeMs };
    } catch {
      return { name, mtimeMs: 0 };
    }
  }));
  withTimes.sort((a, b) => b.mtimeMs - a.mtimeMs);
  await Promise.all(withTimes.slice(MAX_KEEP).map(({ name }) =>
    unlink(join(root, name)).catch(() => {})));
}

/**
 * Persist one generated image and return the paths / URLs used to display it.
 */
export async function saveGeneratedImage(item, {
  root = defaultGeneratedImagesDir(),
  now = Date.now(),
} = {}) {
  const buffer = decodeImageBuffer(item);
  const ext = extensionFor(item, buffer);
  const mimeType = MIME_BY_EXT[ext] || "image/png";
  const filename = `chat-${now}-${randomBytes(12).toString("hex")}.${ext}`;
  const directory = resolve(root);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const absolutePath = join(directory, filename);
  await writeFile(absolutePath, buffer, { mode: 0o600, flag: "wx" });
  void pruneOldImages(directory).catch(() => {});
  const base = generatedMediaBaseUrl();
  return {
    filename,
    absolutePath,
    markdownPath: toMarkdownImagePath(absolutePath),
    mediaUrl: base ? `${base}/media/${filename}` : "",
    mimeType,
    size: buffer.length,
    createdAt: now,
  };
}

export async function readGeneratedImage(name, {
  root = defaultGeneratedImagesDir(),
} = {}) {
  if (!isGeneratedMediaName(name)) return null;
  const absolutePath = join(resolve(root), name);
  let data;
  try { data = await readFile(absolutePath); }
  catch { return null; }
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return {
    filename: name,
    data,
    contentType: MIME_BY_EXT[ext] || "application/octet-stream",
  };
}
