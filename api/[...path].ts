import type { IncomingMessage, ServerResponse } from "node:http";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { generateCommentary, moderateChat } from "../src/ai.js";
import type { Ball, ChatMessage, Match, User } from "../src/types.js";

type VercelRequest = IncomingMessage & { body?: unknown };
type VercelResponse = ServerResponse & {
  status(code: number): VercelResponse;
  json(body: unknown): VercelResponse;
};

type UserRecord = User & { password_hash: string };

const signupSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(60),
});
const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});
const predictionSchema = z.object({
  innings: z.number().int().positive(),
  over: z.number().int().min(1).max(20),
  bucket: z.enum(["0-5", "6-10", "11+"]),
});
const chatSchema = z.object({ text: z.string().trim().min(1).max(500) });
const askSchema = z.object({ question: z.string().trim().min(1).max(500) });

let client: SupabaseClient | undefined;
let configuredAdminHash: Promise<string> | undefined;
let adminSyncPromise: Promise<User | undefined> | undefined;

function database(): SupabaseClient {
  if (client) return client;
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured");
  }
  client = createClient(url, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  return client;
}

function jwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET must be configured in Vercel");
  return secret;
}

function safeParse<T>(schema: z.ZodType<T>, value: unknown): T | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function getUser(req: VercelRequest): User | undefined {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return undefined;
  try {
    const payload = jwt.verify(header.slice(7), jwtSecret()) as jwt.JwtPayload & User;
    if (
      typeof payload.id !== "string" ||
      typeof payload.email !== "string" ||
      typeof payload.name !== "string" ||
      (payload.role !== "fan" && payload.role !== "admin")
    ) return undefined;
    return { id: payload.id, email: payload.email, name: payload.name, role: payload.role };
  } catch {
    return undefined;
  }
}

function respondError(res: VercelResponse, status: number, error: string): void {
  res.status(status).json({ error });
}

function statusFromDatabaseError(error: { code?: string; message?: string }): number {
  if (error.code === "23505") return 409;
  if (error.code === "23503") return 404;
  return 500;
}

async function syncConfiguredAdmin(db: SupabaseClient): Promise<User | undefined> {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) {
    const { error } = await db.from("users").update({ role: "fan" }).eq("role", "admin");
    if (error) throw error;
    return undefined;
  }

  const { error: demoteError } = await db
    .from("users")
    .update({ role: "fan" })
    .eq("role", "admin")
    .neq("email", email);
  if (demoteError) throw demoteError;

  configuredAdminHash ??= bcrypt.hash(password, 12);
  const password_hash = await configuredAdminHash;
  const { data: prior, error: lookupError } = await db
    .from("users")
    .select("id")
    .eq("email", email)
    .maybeSingle();
  if (lookupError) throw lookupError;
  const user: User = {
    id: prior?.id ?? randomUUID(),
    email,
    name: "Match Admin",
    role: "admin",
  };
  if (prior) {
    const { error } = await db
      .from("users")
      .update({ name: user.name, role: user.role, password_hash })
      .eq("id", prior.id);
    if (error) throw error;
  } else {
    const { error } = await db.from("users").upsert(
      { ...user, password_hash, created_at: new Date().toISOString() },
      { onConflict: "email", ignoreDuplicates: true },
    );
    if (error) throw error;
    const { data: created, error: createdLookupError } = await db
      .from("users")
      .select("id")
      .eq("email", email)
      .single();
    if (createdLookupError) throw createdLookupError;
    user.id = created.id;
  }
  return user;
}

async function getMatch(matchId: string): Promise<Match | null> {
  const { data, error } = await database().rpc("get_demo_match_state", {
    p_match_id: matchId,
  });
  if (error) throw error;
  return (data as Match | null) ?? null;
}

async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const pathname = new URL(req.url ?? "/", `https://${req.headers.host ?? "localhost"}`).pathname;
  const route = pathname.replace(/^\/api\/?/, "").replace(/\/+$/, "");
  const method = req.method ?? "GET";
  const db = database();
  adminSyncPromise ??= syncConfiguredAdmin(db);
  const configuredAdmin = await adminSyncPromise;

  if (route === "health" && method === "GET") {
    res.status(200).json({ status: "ok" });
    return;
  }

  if (route === "auth/signup" && method === "POST") {
    const input = safeParse(signupSchema, req.body);
    if (!input) {
      respondError(res, 400, "Enter a valid email, name, and password of at least 8 characters.");
      return;
    }
    const email = input.email.toLowerCase();
    const { data: existing, error: lookupError } = await db
      .from("users")
      .select("id")
      .eq("email", email)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (existing) {
      respondError(res, 409, "An account with that email already exists.");
      return;
    }
    const user: User = { id: randomUUID(), email, name: input.name, role: "fan" };
    const password_hash = await bcrypt.hash(input.password, 12);
    const { error } = await db.from("users").insert({
      ...user,
      password_hash,
      created_at: new Date().toISOString(),
    });
    if (error) {
      respondError(res, statusFromDatabaseError(error), error.code === "23505"
        ? "An account with that email already exists."
        : "Could not create your account.");
      return;
    }
    res.status(201).json({ token: jwt.sign(user, jwtSecret(), { expiresIn: "7d" }), user });
    return;
  }

  if (route === "auth/login" && method === "POST") {
    const input = safeParse(loginSchema, req.body);
    if (!input) {
      respondError(res, 400, "Enter a valid email and password.");
      return;
    }
    const email = input.email.toLowerCase();
    const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
    if (adminEmail && configuredAdmin && email === adminEmail) {
      const passwordHash = await configuredAdminHash;
      if (!passwordHash || !(await bcrypt.compare(input.password, passwordHash))) {
        respondError(res, 401, "Email or password is incorrect.");
        return;
      }
      res.status(200).json({
        token: jwt.sign(configuredAdmin, jwtSecret(), { expiresIn: "7d" }),
        user: configuredAdmin,
      });
      return;
    }

    const { data: record, error } = await db
      .from("users")
      .select("id,email,name,password_hash,role")
      .eq("email", email)
      .maybeSingle();
    if (error) throw error;
    const userRecord = record as UserRecord | null;
    if (!userRecord || !(await bcrypt.compare(input.password, userRecord.password_hash))) {
      respondError(res, 401, "Email or password is incorrect.");
      return;
    }
    const user: User = {
      id: userRecord.id,
      email: userRecord.email,
      name: userRecord.name,
      role: userRecord.role,
    };
    res.status(200).json({ token: jwt.sign(user, jwtSecret(), { expiresIn: "7d" }), user });
    return;
  }

  if (route === "matches" && method === "GET") {
    const match = await getMatch("demo");
    res.status(200).json({ matches: match ? [match] : [] });
    return;
  }

  const matchRoute = route.match(/^matches\/([^/]+)\/(.+)$/);
  if (!matchRoute) {
    respondError(res, 404, "Route not found.");
    return;
  }
  const matchId = decodeURIComponent(matchRoute[1]);
  const resource = matchRoute[2];
  const match = await getMatch(matchId);
  if (!match) {
    respondError(res, 404, "Match not found.");
    return;
  }

  if (resource === "balls" && method === "GET") {
    const params = new URL(req.url ?? "/", `https://${req.headers.host ?? "localhost"}`).searchParams;
    const hasCursor = params.has("since");
    const since = Number(params.get("since") ?? "0");
    if (!Number.isSafeInteger(since) || since < 0) {
      respondError(res, 400, "since must be a non-negative integer.");
      return;
    }
    const base = db.from("balls").select("*").eq("match_id", matchId);
    const query = hasCursor
      ? base.gt("seq", since).order("seq", { ascending: true })
      : base.order("seq", { ascending: false }).limit(Number(params.get("limit") ?? "30"));
    const limit = Number(params.get("limit") ?? "30");
    if (!hasCursor && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) {
      respondError(res, 400, "limit must be an integer between 1 and 100.");
      return;
    }
    const { data, error } = await query;
    if (error) throw error;
    const balls = (data ?? []) as Ball[];
    res.status(200).json({ balls: hasCursor ? balls : balls.reverse() });
    return;
  }

  if (resource === "leaderboard" && method === "GET") {
    const { data, error } = await db.rpc("get_match_leaderboard", { p_match_id: matchId });
    if (error) throw error;
    res.status(200).json({ leaderboard: data ?? [] });
    return;
  }

  if (resource === "chat" && method === "GET") {
    const { data, error } = await db
      .from("chat_messages")
      .select("id,name,text,created_at")
      .eq("match_id", matchId)
      .order("id", { ascending: false })
      .limit(40);
    if (error) throw error;
    res.status(200).json({ messages: (data ?? []).reverse() });
    return;
  }

  if (resource === "predictions" && method === "POST") {
    const user = getUser(req);
    if (!user) {
      respondError(res, 401, "Sign in to continue.");
      return;
    }
    const input = safeParse(predictionSchema, req.body);
    if (!input) {
      respondError(res, 400, "Provide an innings, over, and valid runs bucket.");
      return;
    }
    const { data, error } = await db.rpc("submit_match_prediction", {
      p_match_id: matchId,
      p_user_id: user.id,
      p_innings: input.innings,
      p_over: input.over,
      p_bucket: input.bucket,
    });
    if (error) throw error;
    const result = data as string;
    if (result !== "OK") {
      const messages: Record<string, string> = {
        WRONG_INNINGS: "Predictions are only open for the current innings.",
        PREDICTION_CLOSED: "Predictions are not open for that over.",
        OVER_STARTED: "This over has already started.",
        DUPLICATE: "You already predicted this over.",
        MATCH_NOT_FOUND: "Match not found.",
        INVALID_BUCKET: "Choose a valid runs bucket.",
      };
      const status = result === "MATCH_NOT_FOUND" ? 404 : result === "DUPLICATE" || result === "OVER_STARTED" || result === "PREDICTION_CLOSED" || result === "WRONG_INNINGS" ? 409 : 400;
      respondError(res, status, messages[result] ?? "Prediction could not be saved.");
      return;
    }
    res.status(201).json({ message: "Prediction locked in." });
    return;
  }

  if (resource === "chat" && method === "POST") {
    const user = getUser(req);
    if (!user) {
      respondError(res, 401, "Sign in to continue.");
      return;
    }
    const input = safeParse(chatSchema, req.body);
    if (!input) {
      respondError(res, 400, "Enter a message of up to 500 characters.");
      return;
    }
    const { data: allowed, error: limitError } = await db.rpc("consume_chat_rate_limit", {
      p_user_id: user.id,
    });
    if (limitError) throw limitError;
    if (!allowed) {
      respondError(res, 429, "Easy there — you can send 5 messages every 10 seconds.");
      return;
    }
    let abusive: boolean;
    try {
      abusive = await moderateChat(input.text);
    } catch (error) {
      console.error("Chat moderation failed:", error);
      respondError(res, 503, "Chat moderation is temporarily unavailable. Please try again.");
      return;
    }
    if (abusive) {
      respondError(res, 422, "Keep it friendly — that message can’t be posted.");
      return;
    }
    const { data, error } = await db
      .from("chat_messages")
      .insert({ match_id: matchId, user_id: user.id, name: user.name, text: input.text })
      .select("id,name,text,created_at")
      .single();
    if (error) throw error;
    res.status(201).json(data as ChatMessage);
    return;
  }

  if (resource === "ask" && method === "POST") {
    const input = safeParse(askSchema, req.body);
    if (!input) {
      respondError(res, 400, "Enter a question about the match.");
      return;
    }
    const question = input.question.toLowerCase();
    let answer: string;
    if (/\b(top scorer|most runs|highest scorer|leading scorer)\b/.test(question)) {
      const { data, error } = await db
        .from("balls")
        .select("batsman,bat_runs")
        .eq("match_id", matchId)
        .eq("innings", match.current_innings);
      if (error) throw error;
      const totals = new Map<string, number>();
      for (const ball of data ?? []) {
        totals.set(ball.batsman, (totals.get(ball.batsman) ?? 0) + ball.bat_runs);
      }
      const topScorer = [...totals].sort((left, right) => right[1] - left[1])[0];
      answer = topScorer
        ? `${topScorer[0]} is the top scorer this innings with ${topScorer[1]} run${topScorer[1] === 1 ? "" : "s"}.`
        : "There are no batting stats for this innings yet.";
    } else if (/\b(run rate|scoring rate)\b/.test(question)) {
      answer = `The run rate is ${Number(match.run_rate).toFixed(2)} runs per over.`;
    } else if (/\b(overs|how many overs)\b/.test(question)) {
      answer = `${match.batting_team} have faced ${Math.floor(match.legal_balls / 6)}.${match.legal_balls % 6} overs (legal deliveries only).`;
    } else if (/\b(score|how many runs|total runs|wickets)\b/.test(question)) {
      answer = `${match.batting_team} are ${match.innings_runs}/${match.wickets} after ${Math.floor(match.legal_balls / 6)}.${match.legal_balls % 6} overs.`;
    } else {
      answer = "I can answer from this match’s live data: ask for the current score, run rate, overs, or top scorer.";
    }
    res.status(200).json({ answer });
    return;
  }

  if (resource === "simulate" && method === "POST") {
    const user = getUser(req);
    if (!user) {
      respondError(res, 401, "Sign in to continue.");
      return;
    }
    if (user.role !== "admin") {
      respondError(res, 403, "Admin access is required.");
      return;
    }
    const { data, error } = await db.rpc("simulate_demo_ball");
    if (error) throw error;
    let ball = data as Ball;
    if (process.env.GEMINI_API_KEY) {
      try {
        const commentary = await generateCommentary(ball);
        const { error: updateError } = await db
          .from("balls")
          .update({ commentary })
          .eq("seq", ball.seq);
        if (updateError) throw updateError;
        ball = { ...ball, commentary };
      } catch (error) {
        console.error("AI commentary failed; continuing with delivery-based commentary:", error);
      }
    }
    res.status(201).json({ ball });
    return;
  }

  respondError(res, 404, "Route not found.");
}

export default async function apiHandler(req: VercelRequest, res: VercelResponse): Promise<void> {
  try {
    await handler(req, res);
  } catch (error) {
    console.error("Vercel API request failed:", error);
    if (!res.headersSent) respondError(res, 500, "Something went wrong. Please try again.");
  }
}

export const config = { maxDuration: 30 };
