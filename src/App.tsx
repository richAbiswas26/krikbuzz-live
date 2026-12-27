import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowDown,
  ArrowRight,
  Award,
  Check,
  ChevronDown,
  CircleUserRound,
  Clock3,
  Crosshair,
  Flame,
  Globe2,
  LogOut,
  Menu,
  MessageCircle,
  Send,
  Sparkles,
  Trophy,
  Wifi,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import type {
  Ball,
  ChatMessage,
  LeaderboardEntry,
  Match,
  SocketMessage,
  User,
} from "./types";

const MATCH_ID = "demo";
const initialUser = (): User | null => {
  try {
    const stored = localStorage.getItem("krikbuzz-user");
    return stored ? (JSON.parse(stored) as User) : null;
  } catch {
    return null;
  }
};

const initialToken = (): string | null => {
  try {
    return localStorage.getItem("krikbuzz-token");
  } catch {
    return null;
  }
};

async function request<T>(
  path: string,
  options: RequestInit = {},
  token?: string | null,
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body) headers.set("content-type", "application/json");
  if (token) headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(path, { ...options, headers });
  const result = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
  return result;
}

function overText(match: Match): string {
  return `${Math.floor(match.legal_balls / 6)}.${match.legal_balls % 6}`;
}

function currentPredictionOver(match: Match): number {
  return match.over_started ? match.current_over + 1 : match.current_over;
}

function ordinal(value: number): string {
  const lastTwo = value % 100;
  const suffix = lastTwo >= 11 && lastTwo <= 13
    ? "TH"
    : value % 10 === 1
      ? "ST"
      : value % 10 === 2
        ? "ND"
        : value % 10 === 3
          ? "RD"
          : "TH";
  return `${value}${suffix}`;
}

function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function AuthDialog({
  onClose,
  onAuthenticated,
}: {
  onClose: () => void;
  onAuthenticated: (token: string, user: User) => void;
}) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      const result = await request<{ token: string; user: User }>(
        `/api/auth/${mode === "signup" ? "signup" : "login"}`,
        {
          method: "POST",
          body: JSON.stringify(
            mode === "signup" ? { name, email, password } : { email, password },
          ),
        },
      );
      onAuthenticated(result.token, result.user);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t sign you in.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section
        aria-labelledby="auth-title"
        aria-modal="true"
        className="auth-modal"
        role="dialog"
      >
        <button aria-label="Close" className="icon-button modal-close" onClick={onClose}>
          <X size={19} />
        </button>
        <span className="eyebrow"><span className="live-dot" /> YOUR SEAT IS WAITING</span>
        <h2 id="auth-title">{mode === "signup" ? "Join the stands." : "Good to have you back."}</h2>
        <p>Make your calls, climb the leaderboard and get in on the conversation.</p>
        <form className="auth-form" onSubmit={submit}>
          {mode === "signup" && (
            <label>
              Your name
              <input
                autoComplete="name"
                onChange={(event) => setName(event.target.value)}
                placeholder="What should we call you?"
                required
                value={name}
              />
            </label>
          )}
          <label>
            Email
            <input
              autoComplete="email"
              onChange={(event) => setEmail(event.target.value)}
              placeholder="you@example.com"
              required
              type="email"
              value={email}
            />
          </label>
          <label>
            Password
            <input
              autoComplete={mode === "signup" ? "new-password" : "current-password"}
              minLength={mode === "signup" ? 8 : 1}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={mode === "signup" ? "At least 8 characters" : "Your password"}
              required
              type="password"
              value={password}
            />
          </label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="button button-primary button-full" disabled={loading} type="submit">
            {loading ? "One moment…" : mode === "signup" ? "Create your account" : "Sign in"}
            {!loading && <ArrowRight size={17} />}
          </button>
        </form>
        <div className="auth-switch">
          {mode === "signup" ? "Already one of us?" : "New to Krikbuzz?"}
          <button
            className="text-button"
            onClick={() => {
              setMode(mode === "signup" ? "login" : "signup");
              setError("");
            }}
          >
            {mode === "signup" ? "Sign in" : "Create an account"}
          </button>
        </div>
      </section>
    </div>
  );
}

export default function App() {
  const [match, setMatch] = useState<Match | null>(null);
  const [balls, setBalls] = useState<Ball[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [user, setUser] = useState<User | null>(initialUser);
  const [token, setToken] = useState<string | null>(initialToken);
  const [authOpen, setAuthOpen] = useState(false);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [prediction, setPrediction] = useState("");
  const [predictionState, setPredictionState] = useState("");
  const [chatText, setChatText] = useState("");
  const [chatError, setChatError] = useState("");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [asking, setAsking] = useState(false);
  const [sending, setSending] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const latestSeq = useRef(0);
  const feedRef = useRef<HTMLDivElement>(null);
  const chatRef = useRef<HTMLDivElement>(null);

  const loadMatch = useCallback(async () => {
    try {
      const result = await request<{ matches: Match[] }>("/api/matches");
      setMatch(result.matches[0] ?? null);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t load the match.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLeaderboard = useCallback(async () => {
    try {
      const result = await request<{ leaderboard: LeaderboardEntry[] }>(
        `/api/matches/${MATCH_ID}/leaderboard`,
      );
      setLeaderboard(result.leaderboard);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t load the leaderboard.");
    }
  }, []);

  const loadChat = useCallback(async () => {
    try {
      const result = await request<{ messages: ChatMessage[] }>(
        `/api/matches/${MATCH_ID}/chat`,
      );
      setMessages(result.messages);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t load chat.");
    }
  }, []);

  useEffect(() => {
    void Promise.all([loadMatch(), loadLeaderboard(), loadChat()]);
  }, [loadChat, loadLeaderboard, loadMatch]);

  useEffect(() => {
    let socket: WebSocket | undefined;
    let supabaseChannel: RealtimeChannel | undefined;
    let realtimeClient: SupabaseClient | undefined;
    let retryTimer = 0;
    let refreshTimer = 0;
    let stopped = false;
    let retry = 0;

    const mergeBalls = (incoming: Ball[]) => {
      if (incoming.length === 0) return;
      latestSeq.current = incoming.reduce(
        (max, ball) => Math.max(max, ball.seq),
        latestSeq.current,
      );
      setBalls((current) => {
        const bySequence = new Map(current.map((ball) => [ball.seq, ball]));
        for (const ball of incoming) bySequence.set(ball.seq, ball);
        return [...bySequence.values()].sort((left, right) => left.seq - right.seq).slice(-14);
      });
    };
    const handleBall = (ball: Ball) => {
      const sequence = Number(ball.seq);
      if (!Number.isSafeInteger(sequence) || sequence <= latestSeq.current) return;
      const normalized = { ...ball, seq: sequence };
      latestSeq.current = sequence;
      mergeBalls([normalized]);
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        void loadMatch();
        if (normalized.ball_in_over === 6 || normalized.wicket) void loadLeaderboard();
      }, 100);
      window.setTimeout(() => feedRef.current?.scrollTo({ top: 0, behavior: "smooth" }), 50);
    };
    const handleCommentary = (ball: Ball) => {
      setBalls((current) => current.map((item) =>
        item.seq === Number(ball.seq) ? { ...item, commentary: ball.commentary } : item,
      ));
    };
    const handleCommentaryUpdate = (seq: number, commentary: string) => {
      setBalls((current) => current.map((item) =>
        item.seq === seq ? { ...item, commentary } : item,
      ));
    };
    const handleChat = (message: ChatMessage) => {
      const normalized = { ...message, id: Number(message.id) };
      setMessages((current) =>
        [...current.filter((item) => item.id !== normalized.id), normalized].slice(-40),
      );
    };
    const syncReplay = async () => {
      const path = latestSeq.current === 0
        ? `/api/matches/${MATCH_ID}/balls?limit=14`
        : `/api/matches/${MATCH_ID}/balls?since=${latestSeq.current}`;
      const result = await request<{ balls: Ball[] }>(path);
      if (!stopped) mergeBalls(result.balls);
    };

    const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
    const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
    if (supabaseUrl && supabaseAnonKey) {
      realtimeClient = createClient(supabaseUrl, supabaseAnonKey);
      supabaseChannel = realtimeClient
        .channel(`match-${MATCH_ID}`)
        .on(
          "postgres_changes",
          { event: "INSERT", schema: "public", table: "balls", filter: `match_id=eq.${MATCH_ID}` },
          (payload) => handleBall(payload.new as Ball),
        )
        .on(
          "postgres_changes",
          { event: "UPDATE", schema: "public", table: "balls", filter: `match_id=eq.${MATCH_ID}` },
          (payload) => handleCommentary(payload.new as Ball),
        )
        .on(
          "postgres_changes",
          { event: "INSERT", schema: "public", table: "chat_messages", filter: `match_id=eq.${MATCH_ID}` },
          (payload) => handleChat(payload.new as ChatMessage),
        )
        .subscribe((status) => {
          setConnected(status === "SUBSCRIBED");
          if (status === "SUBSCRIBED") {
            void syncReplay().catch((reason: unknown) => {
              if (!stopped) setError(reason instanceof Error ? reason.message : "Couldn’t replay the live feed.");
            });
          }
        });
    } else {
      async function connect() {
        try {
          if (latestSeq.current === 0) await syncReplay();
        } catch (reason) {
          if (!stopped) setError(reason instanceof Error ? reason.message : "Couldn’t load the ball feed.");
        }
        if (stopped) return;
        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        socket = new WebSocket(
          `${protocol}//${window.location.host}/ws?matchId=${MATCH_ID}&since=${latestSeq.current}`,
        );
        socket.onopen = () => {
          retry = 0;
          setConnected(true);
        };
        socket.onmessage = (event) => {
          const message = JSON.parse(event.data as string) as SocketMessage;
          if (message.type === "ball") handleBall(message);
          else if (message.type === "commentary") handleCommentaryUpdate(message.seq, message.commentary);
          else if (message.type === "chat") handleChat(message);
        };
        socket.onclose = () => {
          setConnected(false);
          if (!stopped) {
            const delay = Math.min(1000 * 2 ** retry, 10_000);
            retry += 1;
            retryTimer = window.setTimeout(() => void connect(), delay);
          }
        };
        socket.onerror = () => socket?.close();
      }
      void connect();
    }

    return () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      window.clearTimeout(refreshTimer);
      socket?.close();
      if (supabaseChannel && realtimeClient) {
        void realtimeClient.removeChannel(supabaseChannel);
      }
    };
  }, [loadLeaderboard, loadMatch]);

  useEffect(() => {
    if (chatRef.current) chatRef.current.scrollTop = chatRef.current.scrollHeight;
  }, [messages]);

  function authenticateUser(newToken: string, newUser: User) {
    localStorage.setItem("krikbuzz-token", newToken);
    localStorage.setItem("krikbuzz-user", JSON.stringify(newUser));
    setToken(newToken);
    setUser(newUser);
    setAuthOpen(false);
  }

  function signOut() {
    localStorage.removeItem("krikbuzz-token");
    localStorage.removeItem("krikbuzz-user");
    setToken(null);
    setUser(null);
    setPredictionState("");
    setChatError("");
  }

  async function submitPrediction(event: FormEvent) {
    event.preventDefault();
    if (!match || !prediction || !token) return;
    setPredictionState("");
    try {
      await request(`/api/matches/${MATCH_ID}/predictions`, {
        method: "POST",
        body: JSON.stringify({
          innings: match.current_innings,
          over: currentPredictionOver(match),
          bucket: prediction,
        }),
      }, token);
      setPredictionState(`You’re locked in for over ${currentPredictionOver(match)}.`);
      setPrediction("");
    } catch (reason) {
      setPredictionState(reason instanceof Error ? reason.message : "Prediction didn’t go through.");
    }
  }

  async function submitChat(event: FormEvent) {
    event.preventDefault();
    if (!chatText.trim() || !token || sending) return;
    setSending(true);
    setChatError("");
    try {
      const message = await request<ChatMessage>(`/api/matches/${MATCH_ID}/chat`, {
        method: "POST",
        body: JSON.stringify({ text: chatText }),
      }, token);
      setMessages((current) =>
        [...current.filter((item) => item.id !== message.id), message].slice(-40),
      );
      setChatText("");
    } catch (reason) {
      setChatError(reason instanceof Error ? reason.message : "Message couldn’t be sent.");
    } finally {
      setSending(false);
    }
  }

  async function submitQuestion(event: FormEvent) {
    event.preventDefault();
    if (!question.trim() || asking) return;
    setAsking(true);
    setAnswer("");
    try {
      const result = await request<{ answer: string }>(`/api/matches/${MATCH_ID}/ask`, {
        method: "POST",
        body: JSON.stringify({ question }),
      });
      setAnswer(result.answer);
    } catch (reason) {
      setAnswer(reason instanceof Error ? reason.message : "I couldn’t check that just now.");
    } finally {
      setAsking(false);
    }
  }

  const inningLabel = match
    ? `${match.batting_team.toUpperCase()} INNINGS · ${ordinal(match.current_innings)}`
    : "LIVE MATCH";
  const predictionOver = match ? currentPredictionOver(match) : null;
  const predictionClosed = predictionOver === null || predictionOver > 20;
  const recentBalls = balls.slice(-8);

  return (
    <div className="app-shell">
      <header className="topbar">
        <a aria-label="Krikbuzz Live home" className="brand" href="#top">
          <span className="brand-mark"><span /></span>
          <span className="brand-word">krik<span>buzz</span><small>LIVE</small></span>
        </a>
        <nav aria-label="Main navigation" className={`main-nav ${mobileNavOpen ? "nav-open" : ""}`}>
          <a className="nav-link active" href="#match" onClick={() => setMobileNavOpen(false)}>Match centre</a>
          <a className="nav-link" href="#predictions" onClick={() => setMobileNavOpen(false)}>Predict</a>
          <a className="nav-link" href="#chat" onClick={() => setMobileNavOpen(false)}>Fan zone</a>
        </nav>
        <div className="topbar-actions">
          <span className={`connection-pill ${connected ? "connected" : ""}`} aria-live="polite">
            {connected ? <Wifi size={14} /> : <WifiOff size={14} />}
            <span>{connected ? "LIVE" : "RECONNECTING"}</span>
          </span>
          {user ? (
            <div className="user-control">
              <span className="user-avatar" aria-hidden="true">{user.name.slice(0, 1).toUpperCase()}</span>
              <span className="user-name">{user.name}</span>
              <button aria-label="Sign out" className="icon-button signout-button" onClick={signOut} title="Sign out">
                <LogOut size={17} />
              </button>
            </div>
          ) : (
            <button className="button button-dark signin-button" onClick={() => setAuthOpen(true)}>
              <CircleUserRound size={17} /> <span>Sign in</span>
            </button>
          )}
          <button
            aria-expanded={mobileNavOpen}
            aria-label={mobileNavOpen ? "Close navigation" : "Open navigation"}
            className="icon-button mobile-menu"
            onClick={() => setMobileNavOpen(!mobileNavOpen)}
          >
            {mobileNavOpen ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>
      </header>

      <main id="top" className="page">
        <section className="match-heading" id="match">
          <div>
            <div className="eyebrow match-kicker"><span className="live-dot" /> {inningLabel}</div>
            <h1>Match centre<span className="heading-period">.</span></h1>
            <p className="match-subtitle">The match, the moment, the conversation.</p>
          </div>
          <div className="demo-stamp"><Zap size={14} fill="currentColor" /> DEMO MATCH <span>·</span> AUTO-UPDATES</div>
        </section>

        {error && (
          <div className="notice notice-error" role="alert">
            <span>{error}</span>
            <button className="text-button" onClick={() => { void loadMatch(); void loadLeaderboard(); void loadChat(); }}>Try again</button>
          </div>
        )}

        <section aria-label="Live score" className="score-card">
          <div className="score-card-top">
            <div className="score-card-label"><span className="live-dot" /> LIVE NOW <span className="label-divider">/</span> {match?.current_innings === 2 ? "2ND INNINGS" : "T20 INTERNATIONAL"}</div>
            <div className="match-meta"><Globe2 size={14} /> DEMO · GENERATED LIVE</div>
          </div>
          <div className="scoreline">
            <div className="team-identity">
              <span aria-label="India flag" className="flag flag-india"><i /><i /><i /></span>
              <span>{match?.home_team ?? "India"}<small>{match && match.current_innings % 2 === 1 ? "BATTING" : "BOWLING"}</small></span>
            </div>
            <div className="score-center">
              {loading ? (
                <div className="score-loading" aria-label="Loading score" />
              ) : (
                <>
                  <div className="score-total">
                    <strong>{match?.innings_runs ?? 0}<span>/</span>{match?.wickets ?? 0}</strong>
                    <span className="overs-label">({match ? overText(match) : "0.0"} ov)</span>
                  </div>
                  <div className="score-vs">IND <span>·</span> AUS</div>
                </>
              )}
            </div>
            <div className="team-identity team-away">
              <span>{match?.away_team ?? "Australia"}<small>{match && match.current_innings % 2 === 0 ? "BATTING" : "BOWLING"}</small></span>
              <span aria-label="Australia flag" className="flag flag-australia"><i /><i /><i /></span>
            </div>
          </div>
          <div className="score-divider" />
          <div className="score-bottom">
            <div className="score-fact">
              <span className="fact-icon"><Crosshair size={15} /></span>
              <span>RUN RATE <strong>{match?.run_rate.toFixed(2) ?? "0.00"}</strong></span>
            </div>
            <div className="score-fact">
              <span className="fact-icon"><Clock3 size={15} /></span>
              <span>OVERS <strong>{match ? overText(match) : "0.0"} <small>/ 20</small></strong></span>
            </div>
            <div className="score-fact score-status">
              <span className="score-status-dot" />
              <span>ALL THE ACTION, <strong>AS IT HAPPENS</strong></span>
            </div>
            <a className="score-scroll" href="#commentary">FOLLOW THE BALL <ArrowDown size={14} /></a>
          </div>
        </section>

        <div className="content-grid">
          <section aria-labelledby="commentary-title" className="panel commentary-panel" id="commentary">
            <div className="panel-heading">
              <div>
                <span className="eyebrow"><span className="live-dot" /> LIVE FEED</span>
                <h2 id="commentary-title">Ball by ball</h2>
              </div>
              <span className="feed-count">{balls.length ? `${balls.length} RECENT` : "WAITING FOR PLAY"}</span>
            </div>
            <div aria-label="Live ball-by-ball commentary" aria-live="polite" className="ball-feed" ref={feedRef} role="log">
              {loading && balls.length === 0 ? (
                <div className="empty-state"><span className="loader-dot" /> Loading the latest from the middle…</div>
              ) : balls.length === 0 ? (
                <div className="empty-state">First ball is just around the corner. Stay tuned.</div>
              ) : (
                [...balls].reverse().map((ball, index) => (
                  <article className={`ball-row ${index === 0 ? "ball-latest" : ""}`} key={ball.seq}>
                    <div className="ball-time">{formatTime(ball.created_at)}</div>
                    <div className={`ball-chip ${ball.wicket ? "chip-wicket" : ball.total_runs === 4 || ball.total_runs === 6 ? "chip-boundary" : ""}`}>
                      {ball.wicket ? "W" : ball.total_runs === 0 ? "·" : ball.total_runs}
                    </div>
                    <div className="ball-copy">
                      <div className="ball-over">{ball.over_number}.{ball.ball_in_over}{ball.legal_delivery ? "" : " wd"} <span>·</span> {ball.bowler} to {ball.batsman}</div>
                      <p>{ball.commentary || "A moment in the making…"}</p>
                    </div>
                    {index === 0 && <span className="just-now">JUST IN</span>}
                  </article>
                ))
              )}
            </div>
            <div className="feed-footer"><span><Sparkles size={14} /> BALL-BY-BALL, NO SPOILERS.</span><span>SEQ #{balls.at(-1)?.seq ?? "—"}</span></div>
          </section>

          <section aria-labelledby="ask-title" className="panel ask-panel">
            <div className="ask-glow" />
            <span className="ai-mark"><Sparkles size={16} /></span>
            <span className="eyebrow">YOUR MATCH, IN THE KNOW</span>
            <h2 id="ask-title">Ask the<br /><em>match.</em></h2>
            <p>Real answers from the live scorecard. No guesswork, just the game.</p>
            <div className="question-chips">
              {["Who's the top scorer?", "What's the run rate?"].map((prompt) => (
                <button className="question-chip" key={prompt} onClick={() => setQuestion(prompt)}>{prompt}</button>
              ))}
            </div>
            <form className="ask-form" onSubmit={submitQuestion}>
              <label className="sr-only" htmlFor="ask-input">Ask a question about the match</label>
              <input
                id="ask-input"
                onChange={(event) => setQuestion(event.target.value)}
                placeholder="Ask about this match…"
                value={question}
              />
              <button aria-label="Ask question" disabled={asking || !question.trim()} type="submit">
                {asking ? <span className="mini-spinner" /> : <ArrowRight size={17} />}
              </button>
            </form>
            {answer && <div aria-live="polite" className="answer-card"><Sparkles size={15} /><span>{answer}</span></div>}
            <div className="grounded-note"><Check size={13} /> GROUNDED IN THE LIVE SCORECARD</div>
          </section>

          <section aria-labelledby="predictions-title" className="panel predictions-panel" id="predictions">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">CALL YOUR SHOT</span>
                <h2 id="predictions-title">Over predictor <span className="heading-period">.</span></h2>
              </div>
              <span className="prediction-points"><Zap size={13} fill="currentColor" /> 10 PTS</span>
            </div>
            <div className="prediction-prompt">
              <span className="prediction-icon"><Crosshair size={17} /></span>
              <span>How many runs in the next over?</span>
              <strong>{predictionClosed ? "INNINGS BREAK" : `OVER ${predictionOver}`}</strong>
            </div>
            <form onSubmit={submitPrediction}>
              <div aria-label="Select predicted runs" className="bucket-options" role="group">
                {[
                  { value: "0-5", label: "0 – 5", hint: "quiet over" },
                  { value: "6-10", label: "6 – 10", hint: "steady runs" },
                  { value: "11+", label: "11+", hint: "big over" },
                ].map((bucket) => (
                  <button
                    aria-pressed={prediction === bucket.value}
                    className={`bucket-option ${prediction === bucket.value ? "bucket-selected" : ""}`}
                    disabled={predictionClosed}
                    key={bucket.value}
                    onClick={() => setPrediction(bucket.value)}
                    type="button"
                  >
                    <span>{bucket.label}</span><small>{bucket.hint}</small>
                  </button>
                ))}
              </div>
              <div className="prediction-bottom">
                <span><Award size={14} /> 3 pts for a near miss</span>
                <button
                  className="button button-primary predict-button"
                  disabled={!prediction || !match || predictionClosed}
                  onClick={(event) => {
                    if (!token) {
                      event.preventDefault();
                      setAuthOpen(true);
                    }
                  }}
                  type="submit"
                >
                  Lock it in <ArrowRight size={15} />
                </button>
              </div>
            </form>
            {predictionState && <p aria-live="polite" className="inline-feedback">{predictionState}</p>}
            {predictionClosed && <p className="auth-hint">The next call opens when the new innings begins.</p>}
            {!user && <p className="auth-hint">Sign in to save your prediction.</p>}
          </section>

          <section aria-labelledby="leaderboard-title" className="panel leaderboard-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">THE STANDS ARE TALKING</span>
                <h2 id="leaderboard-title">Fan leaderboard</h2>
              </div>
              <Trophy className="panel-heading-icon" size={19} />
            </div>
            <div className="leaderboard-list">
              {leaderboard.length === 0 ? (
                <div className="leaderboard-empty">
                  <span className="trophy-placeholder"><Trophy size={18} /></span>
                  <span>First prediction. First place.<small>Make a call to get on the board.</small></span>
                </div>
              ) : (
                leaderboard.slice(0, 5).map((entry, index) => (
                  <div className={`leader-row ${index === 0 ? "leader-first" : ""}`} key={`${entry.name}-${index}`}>
                    <span className={`leader-rank ${index < 3 ? `rank-${index + 1}` : ""}`}>
                      {index === 0 ? <Trophy size={14} /> : `0${index + 1}`}
                    </span>
                    <span className="leader-avatar">{entry.name.slice(0, 1).toUpperCase()}</span>
                    <span className="leader-name">{entry.name}<small>{entry.correct} spot-on · {entry.predictions} calls</small></span>
                    <strong className="leader-points">{entry.points}<small> pts</small></strong>
                  </div>
                ))
              )}
            </div>
            <div className="leader-footer"><Flame size={15} /> EVERY OVER IS A NEW CHANCE.</div>
          </section>

          <section aria-labelledby="chat-title" className="panel chat-panel" id="chat">
            <div className="panel-heading">
              <div>
                <span className="eyebrow"><MessageCircle size={13} /> THE FAN ZONE</span>
                <h2 id="chat-title">Around the boundary</h2>
              </div>
              <span className="chat-live"><span className="live-dot" /> LIVE</span>
            </div>
            <div aria-label="Fan chat messages" aria-live="polite" className="chat-messages" ref={chatRef} role="log">
              {messages.length === 0 ? (
                <div className="chat-empty">
                  <span><MessageCircle size={21} /></span>
                  <strong>It’s quiet in the stands.</strong>
                  <p>Start the conversation. Keep it kind.</p>
                </div>
              ) : messages.map((message) => (
                <article className={`chat-message ${message.name === user?.name ? "own-message" : ""}`} key={message.id}>
                  <span className="chat-avatar">{message.name.slice(0, 1).toUpperCase()}</span>
                  <div className="chat-bubble">
                    <div className="chat-message-meta"><strong>{message.name}</strong><time>{formatTime(message.created_at)}</time></div>
                    <p>{message.text}</p>
                  </div>
                </article>
              ))}
            </div>
            {chatError && <p className="form-error chat-error" role="alert">{chatError}</p>}
            <form className="chat-form" onSubmit={submitChat}>
              <label className="sr-only" htmlFor="chat-input">Write a message to the fans</label>
              <input
                id="chat-input"
                maxLength={500}
                onChange={(event) => setChatText(event.target.value)}
                onFocus={() => !user && setAuthOpen(true)}
                placeholder={user ? "Say something about the match…" : "Sign in to join the chat"}
                value={chatText}
              />
              <button aria-label="Send message" disabled={!user || !chatText.trim() || sending} type="submit">
                <Send size={16} />
              </button>
            </form>
            <div className="chat-footnote"><Sparkles size={13} /> GOOD VIBES ONLY · 5 MESSAGES / 10 SEC</div>
          </section>
        </div>

        <footer className="page-footer">
          <a aria-label="Krikbuzz Live home" className="brand brand-footer" href="#top">
            <span className="brand-mark"><span /></span>
            <span className="brand-word">krik<span>buzz</span><small>LIVE</small></span>
          </a>
          <span>MADE FOR THE LOVE OF THE GAME <span className="footer-ball">●</span> DEMO SCORES ARE SIMULATED</span>
          <a className="footer-top" href="#top">BACK TO TOP <ChevronDown size={14} /></a>
        </footer>
      </main>
      {authOpen && (
        <AuthDialog
          onAuthenticated={authenticateUser}
          onClose={() => setAuthOpen(false)}
        />
      )}
    </div>
  );
}
