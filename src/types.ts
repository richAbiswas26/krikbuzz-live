export type User = {
  id: string;
  email: string;
  name: string;
  role: "fan" | "admin";
};

export type Ball = {
  seq: number;
  match_id: string;
  innings: number;
  over_number: number;
  ball_in_over: number;
  bat_runs: number;
  extra_runs: number;
  total_runs: number;
  wicket: number;
  legal_delivery: number;
  batsman: string;
  bowler: string;
  commentary: string;
  created_at: string;
};

export type Match = {
  id: string;
  status: string;
  home_team: string;
  away_team: string;
  current_innings: number;
  current_over: number;
  over_started: boolean;
  innings_runs: number;
  wickets: number;
  legal_balls: number;
  run_rate: number;
  batting_team: string;
  bowling_team: string;
};

export type ChatMessage = {
  id: number;
  name: string;
  text: string;
  created_at: string;
};

export type LeaderboardEntry = {
  name: string;
  points: number;
  predictions: number;
  correct: number;
};

export type SocketMessage =
  | ({ type: "ball" } & Ball)
  | { type: "commentary"; seq: number; commentary: string }
  | ({ type: "chat" } & ChatMessage);
