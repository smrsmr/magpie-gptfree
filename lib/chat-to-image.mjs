/**
 * Chat Completions -> ChatGPT Web image generation compatibility layer.
 *
 * Codex and Antigravity send image-model chats through `/chat/completions`
 * (Magpie translates Codex Responses to the provider's Chat endpoint).
 * This module extracts the user's prompt / attached images, recognises
 * Magpie's own zero-cost model probes, and renders a chat-completion reply
 * whose Markdown image points at a local generated file.
 */
import { randomBytes } from "node:crypto";
import { ImageHttpError, normalizeImageModelId } from "./chatgpt-web-image.mjs";

// A real, valid 1x1 transparent PNG used only to satisfy Magpie's model probes.
export const PROBE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4//8/AwAI/AL+p5qgoAAAAABJRU5ErkJggg==";

const MAX_INPUT_IMAGES = 10;
const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PROMPT_CHARS = 16000;
const STREAM_CHUNK_CHARS = 32 * 1024;

const CONTEXT_TAGS = [
  "environment_context",
  "app-context",
  "skills_instructions",
  "permissions instructions",
  "permissions",
  "apps_instructions",
  "tools",
  "collaboration_mode",
  "system-reminder",
  "user_instructions",
  "INSTRUCTIONS",
  "turn_aborted",
  "environment_details",
  "ide_opened_file",
  "attached_files",
  "image_resize_notice",
  "open_and_recently_viewed_files",
  "available_skills",
  "agents_md",
  "codex_context",
  "user_rules",
  "workspace_context",
  "project_context",
  "user_info",
  "plan_mode",
];

const UNWRAP_TAGS = ["user_message", "user-request", "USER_REQUEST"];

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CONTEXT_BLOCK_RES = CONTEXT_TAGS.map((tag) => {
  const escaped = escapeRegExp(tag);
  return new RegExp(
    `<\\s*${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\s*\\/\\s*${escaped}\\s*>`,
    "gi",
  );
});

const UNWRAP_TAG_RES = UNWRAP_TAGS.map((tag) => {
  const escaped = escapeRegExp(tag);
  return new RegExp(`<\\s*\\/?\\s*${escaped}(?:\\s[^>]*)?>`, "gi");
});

export function requestHeader(headers, name) {
  if (!headers) return "";
  const needle = String(name || "").toLowerCase();
  if (typeof headers.get === "function") {
    return String(headers.get(name) || headers.get(needle) || "").trim();
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0] || "").toLowerCase() === needle) {
        return String(pair[1] || "").trim();
      }
    }
    return "";
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === needle) return String(value || "").trim();
    }
  }
  return "";
}

export function safeDecodeHeaderValue(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try { return decodeURIComponent(raw); }
  catch { return raw; }
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

export function parseJsonBody(rawBody) {
  if (rawBody && typeof rawBody === "object" &&
      !(rawBody instanceof Uint8Array) &&
      !(rawBody instanceof ArrayBuffer) &&
      typeof rawBody.get !== "function") {
    return rawBody;
  }
  let text = "";
  if (typeof rawBody === "string") text = rawBody;
  else if (rawBody instanceof Uint8Array) text = Buffer.from(rawBody).toString("utf8");
  else if (rawBody instanceof ArrayBuffer) text = Buffer.from(rawBody).toString("utf8");
  else return null;
  if (!text.trim()) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const kind = String(part.type || "").toLowerCase();
    if ((kind === "text" || kind === "input_text" || kind === "output_text" || !kind) &&
        typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

/**
 * Magpie's Test / TestModels probes plugin providers with the smallest request
 * (`hi` + 16 tokens on chat, or `a dot` + low quality on the images API) and
 * marks it with X-Magpie-Fallback: 1, without an agent caller header. Real
 * Codex / Antigravity requests carry X-Magpie-Caller-Agent and a full prompt.
 */
export function isMagpieModelProbe(headers, rawBody, pathname = "") {
  const caller = safeDecodeHeaderValue(requestHeader(headers, "x-magpie-caller-agent"))
    .trim().toLowerCase();
  if (caller && caller !== "magpie") return false;

  const body = parseJsonBody(rawBody);
  if (!body) return false;
  const path = String(pathname || "").toLowerCase();

  if (path.endsWith("/images/generations") || path.endsWith("/images/edits")) {
    const prompt = String(body.prompt || "").trim().toLowerCase();
    const n = body.n === undefined || body.n === null || body.n === "" ? 1 : Number(body.n);
    const quality = String(body.quality || "").trim().toLowerCase();
    return prompt === "a dot" && n === 1 &&
      (quality === "low" || quality === "auto" || quality === "");
  }

  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!messages || messages.length !== 1) return false;
  const only = messages[0];
  if (!only || String(only.role || "").toLowerCase() !== "user") return false;
  if (messageText(only.content).trim().toLowerCase() !== "hi") return false;
  if (Array.isArray(body.tools) && body.tools.length > 0) return false;
  if (body.tool_choice && body.tool_choice !== "none") return false;
  if (Array.isArray(only.tool_calls) && only.tool_calls.length > 0) return false;
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (maxTokens !== undefined && maxTokens !== null && maxTokens !== "" &&
      (!Number.isFinite(Number(maxTokens)) || Number(maxTokens) > 32)) {
    return false;
  }
  return true;
}

function chatChunkFrame({ id, created, model, delta, finishReason = null, usage = undefined }) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: delta === null && finishReason === null && usage !== undefined
      ? []
      : [{ index: 0, delta: delta || {}, finish_reason: finishReason }],
    ...(usage !== undefined ? { usage } : {}),
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function chatUsage(inputTokens, outputTokens) {
  const prompt = Math.max(1, Math.trunc(Number(inputTokens) || 1));
  const completion = Math.max(1, Math.trunc(Number(outputTokens) || 1));
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
}

function splitTextChunks(text, maxChars) {
  const value = String(text || "");
  if (value.length <= maxChars) return [value];
  const chunks = [];
  let index = 0;
  while (index < value.length) {
    let end = Math.min(value.length, index + maxChars);
    if (end < value.length) {
      const code = value.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= index) end = Math.min(value.length, index + maxChars);
    chunks.push(value.slice(index, end));
    index = end;
  }
  return chunks;
}

export function buildProbeChatResponse(rawBody) {
  const body = parseJsonBody(rawBody) || {};
  const model = String(body.model || "gpt-image-2");
  const created = Math.floor(Date.now() / 1000);
  const id = `chatcmpl-probe-${randomBytes(8).toString("hex")}`;
  if (body.stream === true) {
    const usage = chatUsage(1, 1);
    const sse =
      chatChunkFrame({ id, created, model, delta: { role: "assistant", content: "" } }) +
      chatChunkFrame({ id, created, model, delta: { content: "OK" } }) +
      chatChunkFrame({ id, created, model, delta: {}, finishReason: "stop" }) +
      chatChunkFrame({ id, created, model, delta: null, finishReason: null, usage }) +
      "data: [DONE]\n\n";
    return new Response(sse, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
      },
    });
  }
  return jsonResponse({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{
      index: 0,
      message: { role: "assistant", content: "OK" },
      finish_reason: "stop",
    }],
    usage: chatUsage(1, 1),
  });
}

export function buildProbeImageResponse() {
  return jsonResponse({
    created: Math.floor(Date.now() / 1000),
    data: [{
      b64_json: PROBE_PNG_BASE64,
      media_type: "image/png",
      revised_prompt: "probe",
    }],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

function stripContextBlocks(text) {
  let out = String(text || "");
  for (const re of CONTEXT_BLOCK_RES) out = out.replace(re, "");
  for (const re of UNWRAP_TAG_RES) out = out.replace(re, "");
  return out.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
}

function decodeImageData(base64, mime, index) {
  let raw = String(base64 || "").replace(/\s+/g, "");
  if (!raw) return null;
  let buffer;
  try { buffer = Buffer.from(raw, "base64"); }
  catch { return null; }
  if (!buffer.length || buffer.length > MAX_INPUT_IMAGE_BYTES) return null;
  const type = String(mime || "image/png").trim().toLowerCase().split(";")[0] || "image/png";
  if (!type.startsWith("image/")) return null;
  const ext = type.includes("jpeg") || type.includes("jpg") ? "jpg" :
    type.includes("webp") ? "webp" :
    type.includes("gif") ? "gif" : "png";
  return {
    b64: buffer.toString("base64"),
    mime_type: type,
    filename: `input_${index}.${ext}`,
  };
}

function decodeImageUrl(rawUrl, index) {
  const value = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!value) return null;
  const dataUrl = /^data:([^;,]+)?(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(value);
  if (!dataUrl) return null;
  return decodeImageData(dataUrl[2], dataUrl[1] || "image/png", index);
}

function extractContentParts(content) {
  const textParts = [];
  const images = [];
  const pushImage = (image) => {
    if (image && images.length < MAX_INPUT_IMAGES) images.push(image);
  };
  if (typeof content === "string") {
    textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "string") {
        textParts.push(part);
        continue;
      }
      if (!part || typeof part !== "object") continue;
      const kind = String(part.type || "").toLowerCase();
      if ((kind === "text" || kind === "input_text" || kind === "output_text" || !kind) &&
          typeof part.text === "string") {
        textParts.push(part.text);
        continue;
      }
      if (kind === "image_url" || kind === "input_image") {
        const raw = typeof part.image_url === "string"
          ? part.image_url
          : (part.image_url?.url || part.url || "");
        pushImage(decodeImageUrl(raw, images.length + 1));
        continue;
      }
      if (kind === "image") {
        if (part.source && typeof part.source === "object" &&
            String(part.source.type || "").toLowerCase() === "base64") {
          pushImage(decodeImageData(part.source.data, part.source.media_type, images.length + 1));
        } else if (typeof part.data === "string") {
          pushImage(decodeImageData(part.data, part.media_type || part.mime_type, images.length + 1));
        } else if (typeof part.image_url === "string" || part.image_url?.url) {
          const raw = typeof part.image_url === "string" ? part.image_url : part.image_url.url;
          pushImage(decodeImageUrl(raw, images.length + 1));
        }
      }
    }
  }
  return { text: textParts.join("\n"), images };
}

/**
 * Extract the user's prompt and any attached data-URL images from a Chat
 * Completions request sent for an image model.
 */
export function extractChatImageRequest(rawBody) {
  const body = parseJsonBody(rawBody);
  if (!body) {
    throw new ImageHttpError(400, "Invalid chat request JSON", "invalid_request");
  }
  const requestedModel = String(body.model || "").trim();
  const model = normalizeImageModelId(requestedModel);
  if (!model) {
    throw new ImageHttpError(400, `Unsupported image model: ${requestedModel}`, "model_not_found");
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  let prompt = "";
  let images = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || typeof message !== "object") continue;
    if (String(message.role || "").toLowerCase() !== "user") continue;
    const parts = extractContentParts(message.content);
    const cleaned = stripContextBlocks(parts.text);
    if (cleaned) {
      prompt = cleaned;
      images = parts.images;
      break;
    }
    if (parts.images.length) {
      prompt = "请根据这张图片进行编辑";
      images = parts.images;
      break;
    }
  }

  if (!prompt && typeof body.prompt === "string" && body.prompt.trim()) {
    prompt = body.prompt.trim();
  }
  if (!prompt) {
    throw new ImageHttpError(
      400,
      "未找到可用的用户提示词；请在对话框输入想生成的图片描述",
      "invalid_request",
    );
  }
  if (prompt.length > MAX_PROMPT_CHARS) prompt = prompt.slice(0, MAX_PROMPT_CHARS);

  const stream = body.stream === true;
  return {
    model,
    requestedModel: requestedModel || model,
    prompt,
    images,
    masks: [],
    n: 1,
    size: "",
    quality: "auto",
    background: "auto",
    output_format: "",
    frame_count: undefined,
    frame_duration_ms: undefined,
    stream,
  };
}

/**
 * Build Markdown that Codex / Antigravity render as an inline image.
 * Codex Desktop resolves absolute local paths natively; Antigravity uses the
 * loopback media URL when the GUI service is running.
 */
export function formatGeneratedImageMarkdown(image, {
  callerAgent = "",
  mediaBaseUrl = "",
} = {}) {
  const agent = safeDecodeHeaderValue(callerAgent).trim().toLowerCase();
  const base = String(mediaBaseUrl || "").trim().replace(/\/+$/, "");
  const mediaUrl = base
    ? `${base}/media/${encodeURIComponent(image.filename)}`
    : (image.mediaUrl || "");
  const url = agent === "codex"
    ? (image.markdownPath || mediaUrl)
    : (mediaUrl || image.markdownPath);
  if (!url) throw new Error("generated image has no display path");
  return `![生成图片](${url})`;
}

export function buildChatImageResponse({
  id = `chatcmpl-${randomBytes(12).toString("hex")}`,
  model,
  content,
  stream = false,
  usage = {},
} = {}) {
  const created = Math.floor(Date.now() / 1000);
  const text = String(content || "");
  const promptTokens = Math.max(1, Math.ceil(Number(usage?.input_tokens || 1)));
  const completionTokens = Math.max(1, Math.ceil(Number(usage?.output_tokens || Math.ceil(text.length / 4))));
  const usagePayload = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
  if (!stream) {
    return jsonResponse({
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: "stop",
      }],
      usage: usagePayload,
    });
  }
  const chunks = splitTextChunks(text, STREAM_CHUNK_CHARS);
  let sse = chatChunkFrame({ id, created, model, delta: { role: "assistant", content: "" } });
  for (const chunk of chunks) {
    sse += chatChunkFrame({ id, created, model, delta: { content: chunk } });
  }
  sse += chatChunkFrame({ id, created, model, delta: {}, finishReason: "stop" });
  sse += chatChunkFrame({ id, created, model, delta: null, finishReason: null, usage: usagePayload });
  sse += "data: [DONE]\n\n";
  return new Response(sse, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
    },
  });
}
