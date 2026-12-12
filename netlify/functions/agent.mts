// Even Realities G2 "Custom Agent" endpoint, OpenAI-compatible, answered by Google Gemini.
//
//   GET  /v1/models            -> {"object":"list","data":[{"id":"..."}]}
//   POST /v1/chat/completions  -> {"choices":[{"message":{"content":"..."}}], ...}
//
// Both paths require `Authorization: Bearer <AGENT_TOKEN>`.
// The Even app sends only the latest message, so the conversation history is
// kept server-side in Netlify Blobs and replayed to Gemini on every turn.
//
// Netlify environment variables (never put these in code):
//   GEMINI_API_KEY       required  Gemini API key from Google AI Studio
//   AGENT_TOKEN          required  the token you type into the Even app
//   GEMINI_MODEL         optional  default gemini-4-hydrogen
//   GEMINI_FALLBACK_MODELS optional comma list tried when the main model is busy (503)
//                        or out of free quota (429); each model has its own quota
//   GEMINI_THINKING      optional  MINIMAL | LOW | MEDIUM | HIGH | OFF (default LOW = fast)
//   HISTORY_TTL_MINUTES  optional  start fresh after this much silence (default 360)
//   MAX_HISTORY_TURNS    optional  question/answer pairs kept (default 20)

import { ApiError, GoogleGenAI, ThinkingLevel, type Content } from "@google/genai";
import { getStore } from "@netlify/blobs";
import type { Config } from "@netlify/functions";
import { createHash, timingSafeEqual } from "node:crypto";

const MODEL = process.env.GEMINI_MODEL || "gemini-4-hydrogen";
const FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS ?? "gemini-3.8-flash,gemini-flash-lite-latest,gemini-3.1-flash-lite,gemini-2.5-flash")
  .split(",")
  .map((m) => m.trim())
  .filter((m) => m && m !== MODEL);
const TIME_BUDGET_MS = 22_000; // stop trying more models after this, so the app gets an answer in time
const PER_MODEL_TIMEOUT_MS = 10_000; // a hung model must not use up the whole budget
const THINKING = (process.env.GEMINI_THINKING || "LOW").toUpperCase();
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

// GEMINI_BASE_URL is only for local testing against a fake server.
const gemini = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  ...(process.env.GEMINI_BASE_URL ? { httpOptions: { baseUrl: process.env.GEMINI_BASE_URL } } : {}),
});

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

// ---------- Gemini ----------

async function generate(model: string, contents: Content[], useThinking: boolean, timeoutMs: number) {
  const thinkingLevel = (ThinkingLevel as Record<string, string>)[THINKING] as ThinkingLevel | undefined;
  return gemini.models.generateContent({
    model,
    contents,
    config: {
      systemInstruction: `${SYSTEM_PROMPT}\n\n현재 한국 시각: ${nowKST()}`,
      maxOutputTokens: 4000, // the answer itself is kept short by the prompt
      abortSignal: AbortSignal.timeout(timeoutMs),
      ...(useThinking && thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
    },
  });
}

// Busy (5xx), out of quota (429), unknown model (404) or timed out: try the next model.
function shouldTryNextModel(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 429 || err.status === 404 || err.status >= 500;
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

async function askGemini(history: Turn[], question: string): Promise<string> {
  const contents: Content[] = [
    ...history.map((t) => ({ role: t.role === "assistant" ? "model" : "user", parts: [{ text: t.content }] })),
    { role: "user", parts: [{ text: question }] },
  ];

  const started = Date.now();
  const models = [MODEL, ...FALLBACK_MODELS];
  let response;
  let lastError: unknown;
  for (const [i, model] of models.entries()) {
    const remaining = TIME_BUDGET_MS - (Date.now() - started);
    if (remaining < 3_000) break;
    try {
      try {
        response = await generate(model, contents, true, Math.min(remaining, PER_MODEL_TIMEOUT_MS));
      } catch (err) {
        // Older models reject thinkingLevel: retry once without it.
        if (err instanceof ApiError && err.status === 400 && THINKING !== "OFF") {
          response = await generate(model, contents, false, Math.min(PER_MODEL_TIMEOUT_MS, Math.max(3_000, TIME_BUDGET_MS - (Date.now() - started))));
        } else {
          throw err;
        }
      }
      if (i > 0) console.log(`Answered by fallback model ${model}`);
      break;
    } catch (err) {
      lastError = err;
      console.error(`Gemini call failed on ${model}:`, err);
      if (!shouldTryNextModel(err)) throw err;
    }
  }
  if (!response) throw lastError ?? new Error("No Gemini model answered in time");

  const finish = response.candidates?.[0]?.finishReason;
  if (response.promptFeedback?.blockReason || finish === "SAFETY" || finish === "PROHIBITED_CONTENT") {
    return "그 질문에는 답하기 어려워요.";
  }
  return plain(response.text ?? "") || "답을 만들지 못했어요. 다시 말씀해 주세요.";
}

function friendlyError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 429) return "오늘 무료 사용량을 다 썼거나 요청이 너무 잦아요. 잠시 후 다시 물어봐 주세요.";
    if (err.status === 401 || err.status === 403) return "서버 설정 오류: Gemini API 키를 확인해 주세요.";
    if (err.status === 400 && /API key/i.test(err.message)) return "서버 설정 오류: Gemini API 키를 확인해 주세요.";
    if (err.status === 404) return "서버 설정 오류: GEMINI_MODEL 모델 이름을 확인해 주세요.";
    if (err.status === 400) return "요청을 처리하지 못했어요. 다시 시도해 주세요.";
    return "Gemini 서버가 잠시 응답하지 않아요. 다시 시도해 주세요.";
  }
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
    return "Gemini 응답이 너무 늦어요. 잠시 후 다시 물어봐 주세요.";
  }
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
    answer = await askGemini(history, question);
  } catch (err) {
    console.error("All Gemini attempts failed:", err);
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

  if (!process.env.AGENT_TOKEN || !process.env.GEMINI_API_KEY) {
    return openAIError("Server is missing AGENT_TOKEN or GEMINI_API_KEY.", 500, "server_error");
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
