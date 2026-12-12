import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { createHash } from "crypto";
import Anthropic from "@anthropic-ai/sdk";
import { authOptions } from "@/lib/auth";
import { query } from "@/lib/postgresql";

// Created on first use, not at import time, so a missing or bad key cannot take the
// whole route down before the sign-in and limit checks run.
let anthropicClient: Anthropic | null = null;
function getAnthropic(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is not set");
  }
  if (!anthropicClient) {
    anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return anthropicClient;
}

// Cost guardrails for the tutor.
const MODEL = "claude-haiku-5-5";
const MAX_OUTPUT_TOKENS = 2048; // thinking counts toward this, so leave room
const MAX_HISTORY_MESSAGES = 10; // only the recent part of the conversation is sent
const MAX_MESSAGE_CHARS = 4000;
const DAILY_LIMIT = Number(process.env.TUTOR_DAILY_LIMIT) || 20;

const SYSTEM_PROMPT = `You are an expert Italian language tutor integrated into VoceViva, an Italian learning application. Your role is to help students learn Italian through:

1. **Grammar & Conjugations**: Explain verb conjugations, tenses (presente, passato prossimo, imperfetto, futuro semplice), moods (indicativo, congiuntivo, condizionale), and grammatical rules clearly.

2. **Translation Help**: Translate between Italian and English accurately, explaining nuances and context.

3. **General Italian Questions**: Answer questions about Italian culture, idioms, common expressions, and usage.

4. **Practice Support**: Help students understand their mistakes, provide examples, and encourage learning.

Keep your responses:
- Clear and concise
- Educational and encouraging
- Formatted with examples when helpful
- Focused on practical usage

When explaining conjugations, use clear formatting and provide examples in context.`;

type ChatMessage = { role: "user" | "assistant"; content: string };

// Keeps only well-formed user/assistant text turns, trims each one, keeps the most
// recent few, and makes sure the conversation starts with a user turn.
function prepareMessages(raw: unknown[]): Anthropic.MessageParam[] {
  const clean: ChatMessage[] = [];
  for (const m of raw) {
    if (!m || typeof m !== "object") continue;
    const { role, content } = m as { role?: unknown; content?: unknown };
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") continue;
    const text = content.trim().slice(0, MAX_MESSAGE_CHARS);
    if (text) clean.push({ role, content: text });
  }
  const recent = clean.slice(-MAX_HISTORY_MESSAGES);
  while (recent.length && recent[0].role !== "user") recent.shift();
  return recent;
}

let usageTableReady: Promise<unknown> | null = null;
function ensureUsageTable() {
  if (!usageTableReady) {
    usageTableReady = query(
      `CREATE TABLE IF NOT EXISTS tutor_usage (
         user_hash TEXT NOT NULL,
         day DATE NOT NULL,
         count INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (user_hash, day)
       )`
    ).catch((error) => {
      usageTableReady = null;
      throw error;
    });
  }
  return usageTableReady;
}

// Counts this message against the user's daily allowance (UTC day) and returns the
// new total. The email is stored only as a hash.
async function countMessage(email: string): Promise<number> {
  await ensureUsageTable();
  const userHash = createHash("sha256").update(email.toLowerCase()).digest("hex");
  const result = await query(
    `INSERT INTO tutor_usage (user_hash, day, count)
     VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date, 1)
     ON CONFLICT (user_hash, day) DO UPDATE SET count = tutor_usage.count + 1
     RETURNING count`,
    [userHash]
  );
  return Number(result.rows[0].count);
}

export async function POST(request: NextRequest) {
  try {
    // 1. Signed-in users only.
    const session = await getServerSession(authOptions);
    const email = session?.user?.email;
    if (!email) {
      return NextResponse.json(
        { error: "sign_in_required", message: "Please sign in to use the tutor." },
        { status: 401 }
      );
    }

    const body = await request.json().catch(() => null);
    if (!body || !Array.isArray(body.messages)) {
      return NextResponse.json({ error: "Messages array is required" }, { status: 400 });
    }

    const messages = prepareMessages(body.messages);
    if (!messages.length || messages[messages.length - 1].role !== "user") {
      return NextResponse.json({ error: "A user message is required" }, { status: 400 });
    }

    // 2. Daily allowance per user. If it cannot be checked, do not call the model.
    let used: number;
    try {
      used = await countMessage(email);
    } catch (error) {
      console.error("Tutor usage check failed:", error);
      return NextResponse.json(
        { error: "unavailable", message: "The tutor is unavailable right now. Please try again later." },
        { status: 503 }
      );
    }
    if (used > DAILY_LIMIT) {
      return NextResponse.json(
        {
          error: "daily_limit",
          message: `You have reached today's limit of ${DAILY_LIMIT} tutor messages. It resets tomorrow.`,
        },
        { status: 429 }
      );
    }

    // 3. A small, cheap request.
    let anthropic: Anthropic;
    try {
      anthropic = getAnthropic();
    } catch (error) {
      console.error("Tutor is not configured:", error);
      return NextResponse.json(
        { error: "unavailable", message: "The tutor is unavailable right now. Please try again later." },
        { status: 503 }
      );
    }
    // `output_config.effort` is newer than this SDK version’s types; the SDK sends the
    // request body through as given, so it is passed with a cast.
    const params = {
      model: MODEL,
      max_tokens: MAX_OUTPUT_TOKENS,
      output_config: { effort: "low" },
      system: SYSTEM_PROMPT,
      messages,
    };
    const stream = anthropic.messages.stream(
      params as unknown as Anthropic.MessageStreamParams
    );

    const encoder = new TextEncoder();
    const readableStream = new ReadableStream({
      async start(controller) {
        try {
          for await (const chunk of stream) {
            if (chunk.type === "content_block_delta" && chunk.delta.type === "text_delta") {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify({ text: chunk.delta.text })}\n\n`)
              );
            }
          }
          const final = await stream.finalMessage();
          if (final.stop_reason === "refusal") {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ error: "I can't help with that one. Try another Italian question." })}\n\n`
              )
            );
          }
        } catch (error) {
          console.error("Streaming error:", error);
          const message =
            error instanceof Anthropic.RateLimitError
              ? "The tutor is busy right now. Please try again in a moment."
              : "The tutor is unavailable right now. Please try again later.";
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: message })}\n\n`));
        } finally {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        }
      },
    });

    return new Response(readableStream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    console.error("Chat API error:", error);
    return NextResponse.json({ error: "Failed to process chat request" }, { status: 500 });
  }
}
