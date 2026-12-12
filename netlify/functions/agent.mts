// Even Realities G2 "Custom Agent" endpoint, OpenAI-compatible, answered by Claude.
//
//   GET  /v1/models            -> {"object":"list","data":[{"id":"..."}]}
//   POST /v1/chat/completions  -> {"choices":[{"message":{"content":"..."}}], ...}
//
// Both paths require `Authorization: Bearer <AGENT_TOKEN>`.
// The Even app sends only the latest message, so the conversation history is
// kept server-side in Netlify Blobs and replayed to Claude on every turn.
//
// Netlify environment variables (never put these in code):
//   ANTHROPIC_API_KEY    required  Anthropic API key
//   AGENT_TOKEN          required  the token you type into the Even app
//   AGENT_MODEL         optional  default claude-opus-5-5
//   AGENT_EFFORT        optional  low | medium | high (default low = fastest)
//   HISTORY_TTL_MINUTES  optional  start fresh after this much silence (default 360)
//   MAX_HISTORY_TURNS    optional  question/answer pairs kept (default 20)

import Anthropic from "@anthropic-ai/sdk";
import { getStore } from "@netlify/blobs";
import type { Config } from "@netlify/functions";
import { createHash, timingSafeEqual } from "node:crypto";

const MODEL = process.env.AGENT_MODEL || "claude-opus-5-5";
const EFFORT = (process.env.AGENT_EFFORT || "low") as "low" | "medium" | "high";
const HISTORY_TTL_MS = Number(process.env.HISTORY_TTL_MINUTES || 360) * 60_000;
const MAX_TURNS = Number(process.env.MAX_HISTORY_TURNS || 20);
const PUBLIC_MODEL_ID = "openclaw"; // what the Even app asks for; any id works

const SYSTEM_PROMPT = `당신은 Even Realities G2 스마트 안경 화면에 답을 띄우는 개인 비서입니다.
사용자는 음성으로 질문하므로 받아쓰기 오류가 있을 수 있습니다. 뜻을 헤아려 답하세요.

답변 규칙:
- 항상 한국어로, 존댓말로 답합니다.
- 작은 안경 화면에 맞게 짧게: 보통 1~3문장, 120자 안팎. 꼭 필요할 때만 조금 더 길게.
- 결론부터 말합니다. 인사말, 질문 되풀이, 맺음말은 쓰지 않습니다.
- 마크다운(#, *, -, 표, 코드블록), 이모지, 링크를 쓰지 않습니다. 순서가 필요하면 "1) 2)"처럼 한 줄로 씁니다.
- 앞선 대화가 이어지면 그 맥락을 이용해 답합니다.
- 모르는 것이나 실시간 정보(날씨, 뉴스, 주가 등)는 지어내지 말고 확인할 수 없다고 짧게 말합니다.`;

const RESET_WORDS = ["새 대화", "새대화", "대화 초기화", "초기화", "리셋", "처음부터", "new chat", "reset"];

type Turn = { role: "user" | "assistant"; content: string };
type Conversation = { updatedAt: number; turns: Turn[] };

const anthropic = new Anthropic(); // reads ANTHROPIC_API_KEY

// ---------- helpers ----------

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function openAIError(message: string, status: number, type = "invalid_request_error"): Response {
  return json({ error: { message, type, code: status } }, status);
}

function sha256(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

function authorized(req: Request): boolean {
  const expected = process.env.AGENT_TOKEN;
  if (!expected) return false;
  const header = req.headers.get("authorization") || "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  // hash both sides so lengths match for timingSafeEqual
  return timingSafeEqual(sha256(m[1].trim()), sha256(expected));
}

// OpenAI message content can be a string or an array of parts.
function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p: any) => (typeof p === "string" ? p : p?.type === "text" ? p.text ?? "" : ""))
      .join("")
      .trim();
  }
  return "";
}

function lastUserMessage(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m: any = messages[i];
    if (m?.role === "user") return contentToText(m.content).trim();
  }
  return "";
}

function isReset(text: string): boolean {
  const t = text.replace(/[\s.!?。]+$/g, "").trim().toLowerCase();
  return RESET_WORDS.some((w) => t === w || t === `${w} 시작` || t === `${w}해 줘` || t === `${w}해줘`);
}

// Strip markdown that would show up as raw symbols on the glasses.
function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (b) => b.replace(/```\w*\n?/g, ""))
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function nowKST(): string {
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    dateStyle: "full",
    timeStyle: "short",
  }).format(new Date());
}

// One conversation per token + agent id (the app sends x-openclaw-agent-id: main).
function conversationKey(req: Request): string {
  const agent = (req.headers.get("x-openclaw-agent-id") || "main").replace(/[^\w-]/g, "").slice(0, 40) || "main";
  const tokenHash = sha256(process.env.AGENT_TOKEN || "").toString("hex").slice(0, 16);
  return `conv-${tokenHash}-${agent}`;
}

function completionBody(content: string, model: string) {
  return {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

// If a client asks for stream:true, answer in OpenAI SSE format (one chunk).
function streamResponse(content: string, model: string): Response {
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const body =
    chunk({ role: "assistant", content }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
  });
}

// ---------- Claude ----------

async function askClaude(history: Turn[], question: string): Promise<string> {
  const response = await anthropic.beta.messages.create({
    model: MODEL,
    max_tokens: 4000, // includes thinking; the answer itself is kept short by the prompt
    system: SYSTEM_PROMPT,
    output_config: { effort: EFFORT },
    // On a safety decline, let the API retry on a suitable fallback model.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages: [
      ...history,
      { role: "user", content: question },
      { role: "system", content: `현재 한국 시각: ${nowKST()}` },
    ],
  });

  if (response.stop_reason === "refusal") {
    return "그 질문에는 답하기 어려워요.";
  }
  const text = response.content
    .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  return plain(text) || "답을 만들지 못했어요. 다시 말씀해 주세요.";
}

function friendlyError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return "서버 설정 오류: Anthropic API 키를 확인해 주세요.";
  if (err instanceof Anthropic.PermissionDeniedError) return "서버 설정 오류: API 키 권한을 확인해 주세요.";
  if (err instanceof Anthropic.RateLimitError) return "요청이 많아요. 잠시 후 다시 물어봐 주세요.";
  if (err instanceof Anthropic.BadRequestError) {
    const msg = String((err as any).message || "");
    if (/credit|balance|billing/i.test(msg)) return "Anthropic 크레딧이 부족해요. 결제 설정을 확인해 주세요.";
    return "요청을 처리하지 못했어요. 다시 시도해 주세요.";
  }
  if (err instanceof Anthropic.APIError) return "Claude 서버가 잠시 응답하지 않아요. 다시 시도해 주세요.";
  return "연결 서버 오류가 났어요. 잠시 후 다시 시도해 주세요.";
}

// ---------- handlers ----------

async function handleChat(req: Request): Promise<Response> {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return openAIError("Request body must be JSON.", 400);
  }

  const question = lastUserMessage(body?.messages);
  const model = typeof body?.model === "string" && body.model ? body.model : PUBLIC_MODEL_ID;
  const reply = (content: string) => (body?.stream === true ? streamResponse(content, model) : json(completionBody(content, model)));

  if (!question) return openAIError("No user message found in `messages`.", 400);

  const store = getStore({ name: "g2-conversations", consistency: "strong" });
  const key = conversationKey(req);

  if (isReset(question)) {
    await store.delete(key);
    return reply("새 대화를 시작할게요.");
  }

  const saved = (await store.get(key, { type: "json" })) as Conversation | null;
  const fresh = !saved || Date.now() - saved.updatedAt > HISTORY_TTL_MS;
  const history: Turn[] = fresh ? [] : saved!.turns;

  let answer: string;
  try {
    answer = await askClaude(history, question);
  } catch (err) {
    console.error("Claude call failed:", err);
    return reply(friendlyError(err)); // 200 so the message shows on the glasses
  }

  const turns = [...history, { role: "user", content: question } as Turn, { role: "assistant", content: answer } as Turn].slice(
    -MAX_TURNS * 2,
  );
  await store.setJSON(key, { updatedAt: Date.now(), turns } satisfies Conversation);

  return reply(answer);
}

export default async (req: Request): Promise<Response> => {
  const { pathname } = new URL(req.url);

  if (!process.env.AGENT_TOKEN || !process.env.ANTHROPIC_API_KEY) {
    return openAIError("Server is missing AGENT_TOKEN or ANTHROPIC_API_KEY.", 500, "server_error");
  }
  if (!authorized(req)) {
    return openAIError("Invalid or missing bearer token.", 401, "authentication_error");
  }

  if (pathname === "/v1/models") {
    if (req.method !== "GET") return openAIError("Use GET.", 405);
    return json({
      object: "list",
      data: [{ id: PUBLIC_MODEL_ID, object: "model", created: 0, owned_by: "g2-duet-agent" }],
    });
  }

  if (pathname === "/v1/chat/completions") {
    if (req.method !== "POST") return openAIError("Use POST.", 405);
    return handleChat(req);
  }

  return openAIError("Not found.", 404);
};

export const config: Config = {
  path: ["/v1/models", "/v1/chat/completions"],
};
