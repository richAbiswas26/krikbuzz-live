# Krikbuzz Live

A mobile-first cricket match centre with a persistent live scorecard, ball replay over WebSockets, fan predictions, leaderboard, moderated chat, and grounded match Q&A.

## Run locally

Requirements: Node.js 22+ and npm.

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

Open the Vite URL printed in the terminal (normally <http://localhost:5173>). The API listens on port 3000; SQLite creates `data/krikbuzz.sqlite` automatically. The `demo` match generates a delivery every three seconds.

To configure an admin for the protected simulate endpoint, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env`. New signups always receive the `fan` role. For Gemini-powered one-line commentary and AI chat moderation, provide `GEMINI_API_KEY`; without it, the live feed uses data-derived commentary and chat uses the built-in abuse filter. The default Gemini model is `gemini-4-hydrogen`; check Google AI Studio for currently available models and account access. Match Q&A reads stored scorecard data and refuses questions it cannot answer.

Run `npm test` to build the app and exercise the API/WebSocket contracts.

## Deploy on Render

1. Push this folder to a GitHub repository.
2. In Render, choose **New → Blueprint** and select the repository. Render reads `render.yaml`; its persistent disk keeps SQLite data across restarts.
3. Set `ADMIN_EMAIL` and a strong `ADMIN_PASSWORD` in the service environment. Set `GEMINI_API_KEY` to enable Gemini features (optional).
4. Deploy. Check `https://<your-service>.onrender.com/api/health` for `{"status":"ok"}`.

The included Dockerfile can also run on any container host. Mount a persistent volume at `/var/data`, set `DATABASE_PATH=/var/data/krikbuzz.sqlite`, `NODE_ENV=production`, and a strong `JWT_SECRET`. Use a single server instance for SQLite; for multiple instances, move persistence to PostgreSQL and add a shared pub/sub layer such as Redis.

## API

- `GET /api/health`
- `POST /api/auth/signup` `{ "email", "password", "name" }`
- `POST /api/auth/login` `{ "email", "password" }`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` — all stored balls after `seq`, in order. Without `since`, returns recent balls; `limit` adjusts that initial window.
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/predictions` — bearer token; `{ "innings", "over", "bucket": "0-5" | "6-10" | "11+" }`
- `GET /api/matches/:id/chat`
- `POST /api/matches/:id/chat` — bearer token; `{ "text" }`
- `POST /api/matches/:id/ask` `{ "question" }`
- `POST /api/matches/:id/simulate` — admin bearer token only.
- WebSocket `/ws?matchId=demo&since=<seq>` — ordered replay followed by live `type: "ball"` messages; the last-seen sequence is the reconnect cursor.

Predictions lock as soon as a delivery begins an over. The exact bucket earns 10 points; either adjacent bucket earns 3; the remaining bucket earns 0. Chat is limited to five messages per user per ten seconds. Admin simulation advances the same stored match and broadcasts the ball.

## Scaling notes

The single-process WebSocket hub keeps the replay query and subscription in one synchronous upgrade handler, so live delivery cannot overtake replay. SQLite WAL is appropriate for this single-instance demo. At high fan counts, the first constraints will be per-connection memory and fan-out bandwidth; use a horizontally scaled WebSocket gateway with Redis pub/sub, a durable event log, backpressure/slow-client handling, and a managed database before targeting 100,000 concurrent connections.
