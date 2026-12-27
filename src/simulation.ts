import { randomInt } from "node:crypto";
import type { Ball } from "./types.js";
import { db } from "./store.js";
import { fallbackCommentary } from "./ai.js";

const batters = ["R. Sharma", "S. Gill", "V. Kohli", "S. Iyer", "H. Pandya", "R. Jadeja"];
const bowlers = ["P. Cummins", "M. Starc", "J. Hazlewood", "A. Zampa"];
const runChoices = [0, 0, 0, 1, 1, 1, 2, 2, 3, 4, 4, 6];
const bucketRank: Record<string, number> = { "0-5": 0, "6-10": 1, "11+": 2 };

export function simulateBall(matchId: string): Ball {
  const ball = db.transaction(() => {
    const match = db.prepare("SELECT * FROM matches WHERE id = ?").get(matchId) as
      | { current_innings: number }
      | undefined;
    if (!match) throw new Error(`Match ${matchId} does not exist`);
    const innings = match.current_innings;
    const state = db
      .prepare(
        `SELECT COUNT(*) AS deliveries, COALESCE(SUM(legal_delivery), 0) AS legal_balls,
          COALESCE(SUM(wicket), 0) AS wickets
         FROM balls WHERE match_id = ? AND innings = ?`,
      )
      .get(matchId, innings) as { deliveries: number; legal_balls: number; wickets: number };
    const overNumber = Math.floor(state.legal_balls / 6) + 1;
    const overState = db
      .prepare(
        `SELECT COALESCE(SUM(total_runs), 0) AS runs
         FROM balls WHERE match_id = ? AND innings = ? AND over_number = ?`,
      )
      .get(matchId, innings, overNumber) as { runs: number };
    const extra = randomInt(100) < 5;
    const legal = !extra;
    const batRuns = extra ? 0 : runChoices[randomInt(runChoices.length)];
    const extraRuns = extra ? randomInt(1, 3) : 0;
    const wicket = !extra && state.wickets < 10 && randomInt(100) < 5 ? 1 : 0;
    const batter = batters[Math.min(state.wickets, batters.length - 1)];
    const bowler = bowlers[(overNumber - 1) % bowlers.length];
    const ballData = {
      match_id: matchId,
      innings,
      over_number: overNumber,
      ball_in_over: (state.legal_balls % 6) + 1,
      bat_runs: batRuns,
      extra_runs: extraRuns,
      total_runs: batRuns + extraRuns,
      wicket,
      legal_delivery: legal ? 1 : 0,
      batsman: batter,
      bowler,
      commentary: "",
      created_at: new Date().toISOString(),
    };
    const result = db
      .prepare(
        `INSERT INTO balls (
          match_id, innings, over_number, ball_in_over, bat_runs, extra_runs,
          total_runs, wicket, legal_delivery, batsman, bowler, commentary, created_at
        ) VALUES (
          @match_id, @innings, @over_number, @ball_in_over, @bat_runs, @extra_runs,
          @total_runs, @wicket, @legal_delivery, @batsman, @bowler, @commentary, @created_at
        )`,
      )
      .run({ ...ballData, commentary: "Commentary incoming…" });
    const created = { ...ballData, seq: Number(result.lastInsertRowid) } as Ball;
    created.commentary = fallbackCommentary(created);
    db.prepare("UPDATE balls SET commentary = ? WHERE seq = ?").run(created.commentary, created.seq);

    const updatedLegalBalls = state.legal_balls + (legal ? 1 : 0);
    const updatedWickets = state.wickets + wicket;
    const overFinished = updatedLegalBalls % 6 === 0;
    const inningsFinished = updatedLegalBalls >= 120 || updatedWickets >= 10;
    if (overFinished || inningsFinished) {
      const totalRuns =
        overState.runs + created.total_runs;
      const actualBucket = totalRuns <= 5 ? "0-5" : totalRuns <= 10 ? "6-10" : "11+";
      const pending = db
        .prepare(
          `SELECT id, bucket FROM predictions
           WHERE match_id = ? AND innings = ? AND over_number = ? AND points IS NULL`,
        )
        .all(matchId, innings, overNumber) as Array<{ id: number; bucket: string }>;
      const scorePrediction = db.prepare("UPDATE predictions SET points = ? WHERE id = ?");
      for (const prediction of pending) {
        const difference = Math.abs(bucketRank[prediction.bucket] - bucketRank[actualBucket]);
        scorePrediction.run(difference === 0 ? 10 : difference === 1 ? 3 : 0, prediction.id);
      }
    }

    if (inningsFinished) {
      db.prepare("UPDATE matches SET current_innings = current_innings + 1 WHERE id = ?").run(matchId);
    }
    return created;
  })();
  return ball;
}
