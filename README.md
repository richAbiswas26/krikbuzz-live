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

## Deploy the full app with Vercel and Supabase

The Vercel deployment uses Supabase for persistent PostgreSQL data, live updates, and the three-second demo simulator. Local development continues to use SQLite and the app's WebSocket server. The free tiers have limits; a Supabase project may pause after inactivity, and sustained three-second scheduling or many live fans may exceed free quotas.

### 1. Push the project to GitHub

Create a GitHub repository and push this project to it. Do not upload `.env` or share API keys, passwords, or generated secrets.

### 2. Create and prepare Supabase

1. Sign in at <https://supabase.com> and create a project. Save its database password somewhere private.
2. In the Supabase dashboard, open **SQL Editor → New query**.
3. Open `supabase\schema.sql` on your computer, copy all its contents into the query, and click **Run**. This creates the tables, security policies, and database functions.
4. Create another query, paste the contents of `supabase\cron.sql`, and click **Run**. This starts the demo simulator, which inserts a ball about every three seconds while the database project is active.
5. In **Project Settings → API**, copy the Project URL, the publishable/anon key, and the service-role/secret key. Keep the service-role/secret key private.

### 3. Import the repository into Vercel

1. Sign in at <https://vercel.com> with GitHub.
2. Choose **Add New → Project**, select this repository, and click **Import**.
3. Before deploying, add these under **Environment Variables**:

   | Name | Value |
   | --- | --- |
   | `SUPABASE_URL` | Supabase Project URL |
   | `SUPABASE_SERVICE_ROLE_KEY` | Supabase service-role/secret key |
   | `VITE_SUPABASE_URL` | The same Supabase Project URL |
   | `VITE_SUPABASE_ANON_KEY` | Supabase publishable/anon key |
   | `JWT_SECRET` | A new, long random secret |
   | `ADMIN_EMAIL` | The email you will use to sign in as admin |
   | `ADMIN_PASSWORD` | A unique password of at least 8 characters |
   | `GEMINI_API_KEY` | Optional; add your Gemini key for AI moderation and admin-triggered commentary |
   | `GEMINI_MODEL` | Optional; model available to your Gemini API key |

   Generate a JWT secret on your Windows computer with `node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"`. Paste it directly into Vercel; do not post it in chat or commit it to GitHub. Never use the JWT secret previously shared in chat.

   `SUPABASE_SERVICE_ROLE_KEY`, `JWT_SECRET`, `ADMIN_PASSWORD`, and `GEMINI_API_KEY` are server secrets. Do not prefix them with `VITE_`. Add the variables to the **Production** environment (and Preview too if you want preview deployments to work).

4. Click **Deploy**. Vercel uses the included `vercel.json` to build the website and API.

### 4. Check that it works

After deployment, open `https://YOUR-PROJECT.vercel.app/api/health`. It should show `{"status":"ok"}`. Then open the main Vercel URL and check that the score changes as the simulator adds balls. Sign up for a fan account, then sign in with the configured admin email and password to test the admin-only simulate action.

On Vercel, live ball/chat updates use Supabase Realtime rather than the local `/ws` endpoint. The SQL simulator writes delivery-based commentary immediately. Gemini is optional; its API key enables AI moderation and commentary when an admin manually simulates a ball. Do not expect a model-generated Gemini line for every scheduled ball in this free setup.

You do not need to enter card details in this project or share any secret with me. If a provider asks you to add a payment method or upgrade, stop and review its current plan and limits before proceeding. Free-tier limits can change.

The included Dockerfile remains available for a single-instance container deployment. Mount a persistent volume at `/var/data` and set `DATABASE_PATH=/var/data/krikbuzz.sqlite`, `NODE_ENV=production`, and a strong `JWT_SECRET`. For multiple instances, use a shared database and pub/sub layer.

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
