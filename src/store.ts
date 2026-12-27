import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Ball, Match } from "./types.js";

const databasePath = resolve(process.env.DATABASE_PATH || "./data/krikbuzz.sqlite");
mkdirSync(dirname(databasePath), { recursive: true });

export const db = new Database(databasePath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'fan' CHECK(role IN ('fan', 'admin')),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'live',
    home_team TEXT NOT NULL,
    away_team TEXT NOT NULL,
    current_innings INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS balls (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    match_id TEXT NOT NULL REFERENCES matches(id),
    innings INTEGER NOT NULL,
    over_number INTEGER NOT NULL,
    ball_in_over INTEGER NOT NULL,
    bat_runs INTEGER NOT NULL,
    extra_runs INTEGER NOT NULL,
    total_runs INTEGER NOT NULL,
    wicket INTEGER NOT NULL,
    legal_delivery INTEGER NOT NULL,
    batsman TEXT NOT NULL,
    bowler TEXT NOT NULL,
    commentary TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS balls_match_seq ON balls(match_id, seq);
  CREATE INDEX IF NOT EXISTS balls_innings_over ON balls(match_id, innings, over_number);
  CREATE TABLE IF NOT EXISTS predictions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    match_id TEXT NOT NULL REFERENCES matches(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    innings INTEGER NOT NULL,
    over_number INTEGER NOT NULL,
    bucket TEXT NOT NULL CHECK(bucket IN ('0-5', '6-10', '11+')),
    points INTEGER,
    created_at TEXT NOT NULL,
    UNIQUE(match_id, user_id, innings, over_number)
  );
  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    match_id TEXT NOT NULL REFERENCES matches(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chat_match_id ON chat_messages(match_id, id);
`);

db.prepare(
  "INSERT OR IGNORE INTO matches (id, status, home_team, away_team) VALUES ('demo', 'live', 'India', 'Australia')",
).run();

export function getMatch(matchId: string): Match | undefined {
  const match = db
    .prepare("SELECT * FROM matches WHERE id = ?")
    .get(matchId) as
    | { id: string; status: string; home_team: string; away_team: string; current_innings: number }
    | undefined;
  if (!match) return undefined;

  const innings = db
    .prepare(
      `SELECT COALESCE(SUM(total_runs), 0) AS runs,
        COALESCE(SUM(wicket), 0) AS wickets,
        COALESCE(SUM(legal_delivery), 0) AS legal_balls
       FROM balls WHERE match_id = ? AND innings = ?`,
    )
    .get(matchId, match.current_innings) as { runs: number; wickets: number; legal_balls: number };
  const currentOver = Math.floor(innings.legal_balls / 6) + 1;
  const overStarted = Boolean(
    db
      .prepare("SELECT 1 FROM balls WHERE match_id = ? AND innings = ? AND over_number = ? LIMIT 1")
      .get(matchId, match.current_innings, currentOver),
  );
  const battingTeam =
    match.current_innings % 2 === 1 ? match.home_team : match.away_team;

  return {
    ...match,
    current_over: currentOver,
    over_started: overStarted,
    innings_runs: innings.runs,
    wickets: innings.wickets,
    legal_balls: innings.legal_balls,
    run_rate: innings.legal_balls === 0 ? 0 : innings.runs / (innings.legal_balls / 6),
    batting_team: battingTeam,
    bowling_team: battingTeam === match.home_team ? match.away_team : match.home_team,
  };
}

export function getBallsSince(matchId: string, since: number): Ball[] {
  return db
    .prepare("SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC")
    .all(matchId, since) as Ball[];
}

export function latestBalls(matchId: string, limit: number): Ball[] {
  return (
    db
      .prepare("SELECT * FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT ?")
      .all(matchId, limit) as Ball[]
  ).reverse();
}
