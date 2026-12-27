import "dotenv/config";
import express, { type NextFunction, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createServer, type IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { generateCommentary, moderateChat } from "./ai.js";
import { db, getBallsSince, getMatch, latestBalls } from "./store.js";
import { simulateBall } from "./simulation.js";
import type { Ball, User } from "./types.js";

const app = express();
const server = createServer(app);
const websocketServer = new WebSocketServer({ noServer: true });
const clients = new Map<string, Set<WebSocket>>();
const JWT_SECRET =
  process.env.JWT_SECRET ||
  (process.env.NODE_ENV === "production"
    ? (() => {
        throw new Error("JWT_SECRET must be set in production");
      })()
    : randomUUID());

app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));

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

type AuthenticatedRequest = Request & { user?: User };

function userFromToken(token: string): User {
  const payload = jwt.verify(token, JWT_SECRET) as jwt.JwtPayload & User;
  if (
    typeof payload.id !== "string" ||
    typeof payload.email !== "string" ||
    typeof payload.name !== "string" ||
    (payload.role !== "fan" && payload.role !== "admin")
  ) {
    throw new Error("Invalid token payload");
  }
  return { id: payload.id, email: payload.email, name: payload.name, role: payload.role };
}

function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const header = req.header("authorization");
  if (!header?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Sign in to continue." });
    return;
  }
  try {
    req.user = userFromToken(header.slice(7));
    next();
  } catch {
    res.status(401).json({ error: "Your session is invalid or has expired." });
  }
}

function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (req.user?.role !== "admin") {
    res.status(403).json({ error: "Admin access is required." });
    return;
  }
  next();
}

function validMatch(matchId: string, res: Response): boolean {
  if (!getMatch(matchId)) {
    res.status(404).json({ error: "Match not found." });
    return false;
  }
  return true;
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown, res: Response): T | undefined {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request." });
    return undefined;
  }
  return parsed.data;
}

function broadcast(matchId: string, message: object): void {
  const matchClients = clients.get(matchId);
  if (!matchClients) return;
  const payload = JSON.stringify(message);
  for (const socket of matchClients) {
    if (socket.readyState === WebSocket.OPEN) socket.send(payload);
  }
}

let commentaryFailureLogged = false;
function publishBall(ball: Ball): void {
  broadcast(ball.match_id, { type: "ball", ...ball });
  void generateCommentary(ball)
    .then((commentary) => {
      commentaryFailureLogged = false;
      db.prepare("UPDATE balls SET commentary = ? WHERE seq = ?").run(commentary, ball.seq);
      broadcast(ball.match_id, { type: "commentary", seq: ball.seq, commentary });
    })
    .catch((error: unknown) => {
      if (process.env.GEMINI_API_KEY && !commentaryFailureLogged) {
        commentaryFailureLogged = true;
        console.error("AI commentary failed; continuing with delivery-based commentary:", error);
      }
    });
}

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

app.post("/api/auth/signup", async (req, res, next) => {
  try {
    const input = parseBody(signupSchema, req.body, res);
    if (!input) return;
    const email = input.email.toLowerCase();
    const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
    if (existing) {
      res.status(409).json({ error: "An account with that email already exists." });
      return;
    }
    const user: User = { id: randomUUID(), email, name: input.name, role: "fan" };
    const passwordHash = await bcrypt.hash(input.password, 12);
    db.prepare(
      "INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, 'fan', ?)",
    ).run(user.id, user.email, user.name, passwordHash, new Date().toISOString());
    res.status(201).json({ token: jwt.sign(user, JWT_SECRET, { expiresIn: "7d" }), user });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/login", async (req, res, next) => {
  try {
    const input = parseBody(loginSchema, req.body, res);
    if (!input) return;
    const record = db
      .prepare("SELECT id, email, name, password_hash, role FROM users WHERE email = ?")
      .get(input.email.toLowerCase()) as
      | (User & { password_hash: string })
      | undefined;
    if (!record || !(await bcrypt.compare(input.password, record.password_hash))) {
      res.status(401).json({ error: "Email or password is incorrect." });
      return;
    }
    const user: User = { id: record.id, email: record.email, name: record.name, role: record.role };
    res.json({ token: jwt.sign(user, JWT_SECRET, { expiresIn: "7d" }), user });
  } catch (error) {
    next(error);
  }
});

app.get("/api/matches", (_req, res) => {
  const match = getMatch("demo");
  res.json({ matches: match ? [match] : [] });
});

app.get("/api/matches/:id/balls", (req, res) => {
  if (!validMatch(req.params.id, res)) return;
  const hasCursor = req.query.since !== undefined;
  const rawSince = req.query.since;
  const since = rawSince === undefined ? 0 : Number(rawSince);
  if (!Number.isSafeInteger(since) || since < 0) {
    res.status(400).json({ error: "since must be a non-negative integer." });
    return;
  }
  if (hasCursor) {
    res.json({ balls: getBallsSince(req.params.id, since) });
    return;
  }
  const requestedLimit = req.query.limit === undefined ? 30 : Number(req.query.limit);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
    res.status(400).json({ error: "limit must be an integer between 1 and 100." });
    return;
  }
  res.json({ balls: latestBalls(req.params.id, requestedLimit) });
});

app.post("/api/matches/:id/predictions", authenticate, (req: AuthenticatedRequest, res) => {
  if (!validMatch(req.params.id, res)) return;
  const input = parseBody(predictionSchema, req.body, res);
  if (!input) return;
  const match = getMatch(req.params.id);
  if (!match || input.innings !== match.current_innings) {
    res.status(409).json({ error: "Predictions are only open for the current innings." });
    return;
  }
  const predictionOver = match.over_started ? match.current_over + 1 : match.current_over;
  if (input.over !== predictionOver || predictionOver > 20) {
    res.status(409).json({ error: `Predictions are only open for the next available over (${predictionOver}).` });
    return;
  }
  const started = db
    .prepare(
      "SELECT 1 FROM balls WHERE match_id = ? AND innings = ? AND over_number = ? LIMIT 1",
    )
    .get(req.params.id, input.innings, input.over);
  if (started) {
    res.status(409).json({ error: "This over has already started. Get your prediction in before the first ball!" });
    return;
  }
  try {
    db.prepare(
      `INSERT INTO predictions (match_id, user_id, innings, over_number, bucket, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      req.params.id,
      req.user!.id,
      input.innings,
      input.over,
      input.bucket,
      new Date().toISOString(),
    );
    res.status(201).json({ message: "Prediction locked in." });
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
      res.status(409).json({ error: "You already predicted this over." });
      return;
    }
    throw error;
  }
});

app.get("/api/matches/:id/leaderboard", (req, res) => {
  if (!validMatch(req.params.id, res)) return;
  const leaderboard = db
    .prepare(
      `SELECT u.name, COALESCE(SUM(p.points), 0) AS points, COUNT(*) AS predictions,
        SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS correct
       FROM predictions p JOIN users u ON u.id = p.user_id
       WHERE p.match_id = ?
       GROUP BY u.id ORDER BY points DESC, predictions DESC, u.name ASC LIMIT 20`,
    )
    .all(req.params.id);
  res.json({ leaderboard });
});

const recentMessages = new Map<string, number[]>();
app.get("/api/matches/:id/chat", (req, res) => {
  if (!validMatch(req.params.id, res)) return;
  const messages = db
    .prepare(
      `SELECT c.id, u.name, c.text, c.created_at FROM chat_messages c
       JOIN users u ON u.id = c.user_id
       WHERE c.match_id = ? ORDER BY c.id DESC LIMIT 40`,
    )
    .all(req.params.id)
    .reverse();
  res.json({ messages });
});

app.post("/api/matches/:id/chat", authenticate, async (req: AuthenticatedRequest, res, next) => {
  try {
    if (!validMatch(req.params.id, res)) return;
    const input = parseBody(chatSchema, req.body, res);
    if (!input) return;
    const now = Date.now();
    const userHistory = (recentMessages.get(req.user!.id) ?? []).filter((time) => now - time < 10_000);
    if (userHistory.length >= 5) {
      res.status(429).json({ error: "Easy there — you can send 5 messages every 10 seconds." });
      return;
    }
    userHistory.push(now);
    recentMessages.set(req.user!.id, userHistory);
    let abusive: boolean;
    try {
      abusive = await moderateChat(input.text);
    } catch (error) {
      console.error("Chat moderation failed:", error);
      res.status(503).json({ error: "Chat moderation is temporarily unavailable. Please try again." });
      return;
    }
    if (abusive) {
      res.status(422).json({ error: "Keep it friendly — that message can’t be posted." });
      return;
    }
    const createdAt = new Date().toISOString();
    const result = db
      .prepare(
        "INSERT INTO chat_messages (match_id, user_id, text, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(req.params.id, req.user!.id, input.text, createdAt);
    const message = {
      type: "chat",
      id: Number(result.lastInsertRowid),
      name: req.user!.name,
      text: input.text,
      created_at: createdAt,
    };
    broadcast(req.params.id, message);
    res.status(201).json(message);
  } catch (error) {
    next(error);
  }
});

app.post("/api/matches/:id/ask", (req, res) => {
  if (!validMatch(req.params.id, res)) return;
  const input = parseBody(askSchema, req.body, res);
  if (!input) return;
  const question = input.question.toLowerCase();
  const match = getMatch(req.params.id)!;
  let answer: string;

  if (/\b(top scorer|most runs|highest scorer|leading scorer)\b/.test(question)) {
    const scorer = db
      .prepare(
        `SELECT batsman, SUM(bat_runs) AS runs FROM balls
         WHERE match_id = ? AND innings = ? GROUP BY batsman
         ORDER BY runs DESC, batsman ASC LIMIT 1`,
      )
      .get(req.params.id, match.current_innings) as { batsman: string; runs: number } | undefined;
    answer = scorer
      ? `${scorer.batsman} is the top scorer this innings with ${scorer.runs} run${scorer.runs === 1 ? "" : "s"}.`
      : "There are no batting stats for this innings yet.";
  } else if (/\b(score|how many runs|total runs|wickets)\b/.test(question)) {
    answer = `${match.batting_team} are ${match.innings_runs}/${match.wickets} after ${Math.floor(match.legal_balls / 6)}.${match.legal_balls % 6} overs.`;
  } else if (/\b(run rate|scoring rate)\b/.test(question)) {
    answer = `The run rate is ${match.run_rate.toFixed(2)} runs per over.`;
  } else if (/\b(overs|how many overs)\b/.test(question)) {
    answer = `${match.batting_team} have faced ${Math.floor(match.legal_balls / 6)}.${match.legal_balls % 6} overs (legal deliveries only).`;
  } else {
    answer = "I can answer from this match’s live data: ask for the current score, run rate, overs, or top scorer.";
  }
  res.json({ answer });
});

app.post(
  "/api/matches/:id/simulate",
  authenticate,
  requireAdmin,
  (req: AuthenticatedRequest, res) => {
    if (!validMatch(req.params.id, res)) return;
    const ball = simulateBall(req.params.id);
    publishBall(ball);
    res.status(201).json({ ball });
  },
);

const clientBuild = resolve(process.cwd(), "dist");
if (existsSync(resolve(clientBuild, "index.html"))) {
  app.use(express.static(clientBuild));
  app.get("*", (_req, res) => res.sendFile(resolve(clientBuild, "index.html")));
}

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error("Request failed:", error);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }
  const matchId = url.searchParams.get("matchId") || "demo";
  if (!getMatch(matchId)) {
    socket.destroy();
    return;
  }
  const rawSince = url.searchParams.get("since") ?? "0";
  const since = Number(rawSince);
  if (!Number.isSafeInteger(since) || since < 0) {
    socket.destroy();
    return;
  }
  websocketServer.handleUpgrade(request, socket, head, (websocket) => {
    websocketServer.emit("connection", websocket, request, matchId, since);
  });
});

websocketServer.on(
  "connection",
  (socket: WebSocket, _request: IncomingMessage, matchId: string, since: number) => {
    let matchClients = clients.get(matchId);
    if (!matchClients) {
      matchClients = new Set();
      clients.set(matchId, matchClients);
    }
    matchClients.add(socket);
    for (const ball of getBallsSince(matchId, since)) {
      socket.send(JSON.stringify({ type: "ball", ...ball }));
    }
    socket.on("close", () => {
      matchClients?.delete(socket);
      if (matchClients?.size === 0) clients.delete(matchId);
    });
    socket.on("error", (error) => console.error("WebSocket failed:", error));
  },
);

const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const adminPassword = process.env.ADMIN_PASSWORD;
if (adminEmail && adminPassword) {
  const passwordHash = bcrypt.hashSync(adminPassword, 12);
  db.transaction(() => {
    db.prepare("UPDATE users SET role = 'fan' WHERE role = 'admin' AND email != ?").run(adminEmail);
    db.prepare(
      `INSERT INTO users (id, email, name, password_hash, role, created_at)
       VALUES (?, ?, 'Match Admin', ?, 'admin', ?)
       ON CONFLICT(email) DO UPDATE SET
         name = 'Match Admin', password_hash = excluded.password_hash, role = 'admin'`,
    ).run(randomUUID(), adminEmail, passwordHash, new Date().toISOString());
  })();
} else {
  db.prepare("UPDATE users SET role = 'fan' WHERE role = 'admin'").run();
  if (process.env.NODE_ENV === "production") {
    console.warn("ADMIN_EMAIL and ADMIN_PASSWORD are unset; no admin account was seeded.");
  }
}

const port = Number(process.env.PORT || 3000);
server.listen(port, "0.0.0.0", () => {
  console.log(`Krikbuzz Live listening on port ${port}`);
});

setInterval(() => {
  try {
    publishBall(simulateBall("demo"));
  } catch (error) {
    console.error("Demo ball simulation failed:", error);
  }
}, 3000);
