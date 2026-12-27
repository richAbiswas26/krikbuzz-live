import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";

let child;
let baseUrl;
let websocketUrl;
let testDirectory;
let startupOutput = "";

async function reservePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve a test port");
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function api(path, options = {}, token) {
  const headers = {
    ...(options.body ? { "content-type": "application/json" } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  const port = await reservePort();
  testDirectory = await mkdtemp(join(tmpdir(), "krikbuzz-live-test-"));
  baseUrl = `http://127.0.0.1:${port}`;
  websocketUrl = `ws://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["dist/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "production",
      DATABASE_PATH: join(testDirectory, "test.sqlite"),
      JWT_SECRET: "test-only-secret-with-adequate-length",
      ADMIN_EMAIL: "admin@krikbuzz.test",
      ADMIN_PASSWORD: "admin-test-password",
      GEMINI_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (data) => { startupOutput += data.toString(); });
  child.stderr.on("data", (data) => { startupOutput += data.toString(); });

  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`API server exited early:\n${startupOutput}`);
    try {
      const health = await api("/api/health");
      if (health.status === 200 && health.body.status === "ok") return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`API server did not become ready:\n${startupOutput}`);
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
  }
  if (testDirectory) await rm(testDirectory, { recursive: true, force: true });
});

test("auth, roles, live replay, predictions, chat, and grounded Q&A", async () => {
  const health = await api("/api/health");
  assert.deepEqual(health.body, { status: "ok" });

  const email = `fan-${Date.now()}@test.example`;
  const signup = await api("/api/auth/signup", {
    method: "POST",
    body: JSON.stringify({ email, password: "valid-pass-123", name: "Test Fan" }),
  });
  assert.equal(signup.status, 201);
  assert.equal(signup.body.user.role, "fan");

  const login = await api("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password: "valid-pass-123" }),
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.id, signup.body.user.id);

  const deniedSimulation = await api(
    "/api/matches/demo/simulate",
    { method: "POST", body: "{}" },
    signup.body.token,
  );
  assert.equal(deniedSimulation.status, 403);

  const adminLogin = await api("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "admin@krikbuzz.test", password: "admin-test-password" }),
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.body.user.role, "admin");

  let match;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const simulated = await api(
      "/api/matches/demo/simulate",
      { method: "POST", body: "{}" },
      adminLogin.body.token,
    );
    assert.equal(simulated.status, 201);
    match = (await api("/api/matches")).body.matches[0];
    if (match.over_started) break;
  }
  assert.ok(match.over_started, "simulation begins the current over");

  const locked = await api(
    "/api/matches/demo/predictions",
    {
      method: "POST",
      body: JSON.stringify({
        innings: match.current_innings,
        over: match.current_over,
        bucket: "6-10",
      }),
    },
    signup.body.token,
  );
  assert.equal(locked.status, 409, "predictions lock once the over has started");

  const nextOver = match.current_over + 1;
  const predictionBody = {
    innings: match.current_innings,
    over: nextOver,
    bucket: "6-10",
  };
  const prediction = await api(
    "/api/matches/demo/predictions",
    { method: "POST", body: JSON.stringify(predictionBody) },
    signup.body.token,
  );
  assert.equal(prediction.status, 201);
  const duplicate = await api(
    "/api/matches/demo/predictions",
    { method: "POST", body: JSON.stringify(predictionBody) },
    signup.body.token,
  );
  assert.equal(duplicate.status, 409, "a fan cannot predict the same over twice");

  const abusive = await api(
    "/api/matches/demo/chat",
    { method: "POST", body: JSON.stringify({ text: "you shit" }) },
    signup.body.token,
  );
  assert.equal(abusive.status, 422);
  for (let index = 0; index < 4; index += 1) {
    const message = await api(
      "/api/matches/demo/chat",
      { method: "POST", body: JSON.stringify({ text: `Great over ${index}!` }) },
      signup.body.token,
    );
    assert.equal(message.status, 201);
  }
  const rateLimited = await api(
    "/api/matches/demo/chat",
    { method: "POST", body: JSON.stringify({ text: "One more message" }) },
    signup.body.token,
  );
  assert.equal(rateLimited.status, 429);

  const scoreAnswer = await api("/api/matches/demo/ask", {
    method: "POST",
    body: JSON.stringify({ question: "What is the current score?" }),
  });
  assert.equal(scoreAnswer.status, 200);
  assert.match(scoreAnswer.body.answer, /\d+\/\d+/);
  const unknownAnswer = await api("/api/matches/demo/ask", {
    method: "POST",
    body: JSON.stringify({ question: "What color is the umpire wearing?" }),
  });
  assert.match(unknownAnswer.body.answer, /can answer from this match/i);

  const allBalls = await api("/api/matches/demo/balls?since=0");
  const sequences = allBalls.body.balls.map((ball) => ball.seq);
  assert.ok(sequences.length > 0);
  assert.ok(sequences.every((seq, index) => index === 0 || seq > sequences[index - 1]));
  const lastSequence = sequences.at(-1);
  const replay = await api(`/api/matches/demo/balls?since=${lastSequence - 1}`);
  assert.ok(replay.body.balls.length > 0);
  assert.ok(replay.body.balls.every((ball) => ball.seq > lastSequence - 1));

  const liveReplay = await new Promise((resolve, reject) => {
    const socket = new WebSocket(`${websocketUrl}/ws?matchId=demo&since=${lastSequence - 1}`);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("WebSocket replay timed out"));
    }, 2500);
    socket.once("message", (raw) => {
      clearTimeout(timer);
      const message = JSON.parse(raw.toString());
      socket.close();
      resolve(message);
    });
    socket.once("error", reject);
  });
  assert.equal(liveReplay.type, "ball");
  assert.ok(liveReplay.seq > lastSequence - 1);
});
