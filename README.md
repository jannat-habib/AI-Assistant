# AI Assistant

A full-stack AI chat and voice web application powered by **Google Gemini**, a **Python Flask** backend, **SQLite** conversation storage, and a **HTML / CSS / JavaScript** frontend.

---

## Features

- **User Accounts & Isolation:** Email + password registration/login with hashed passwords (`werkzeug.security`), `HttpOnly` server-side sessions, and strict per-user chat ownership.
- **Smart AI Chat:** Real-time conversations powered by the Google Gemini API (`google-genai` SDK).
- **Voice Assistant:**
  - Speech-to-Text microphone dictation & hands-free Voice Conversation Mode (Web Speech API with automatic `MediaRecorder` + Gemini `/api/transcribe` fallback).
  - Text-to-Speech playback with **Play / Stop** buttons and **Auto-Read: On/Off** toggle (errors are never auto-read).
- **ChatGPT-Style Chat Management:**
  - **New Chat** button to start fresh conversations without deleting old ones.
  - Scrollable **Chat History** sidebar with active-chat highlighting and per-user persistence.
  - Automatic conversation titles generated from the first user message.
  - Inline **Rename** and confirmed **Delete** actions.
  - Multi-turn context preserved per conversation (up to the last 20 messages).
- **Security Hardening:** CSP meta policy, safe DOM markdown rendering (no `innerHTML`), rate limiting, `LIKE` wildcard escaping, pagination, MIME allowlist, security headers, and env-driven CORS.

---

## Technologies Used

- **Frontend:** HTML5, CSS3, Vanilla JavaScript (Fetch API, Web Speech API, MediaRecorder)
- **Backend:** Python 3, Flask, Flask-CORS, python-dotenv, Gunicorn (production)
- **AI Model:** Google Gemini via `google-genai`
- **Database:** SQLite 3 (with foreign keys and indexes)

---

## Project Structure

```text
AI voice assistant/
├── .vscode/
│   └── settings.json         # Live Server restricted to /frontend on 127.0.0.1
├── backend/
│   └── app.py                # Flask API server, auth, Gemini, & SQLite logic
├── frontend/
│   └── Index/
│       ├── Index.html        # Single-page responsive frontend UI + CSP
│       └── app.js            # Safe DOM, auth, chat history, & voice logic
├── .env.example              # Placeholder environment variables
├── .gitignore                # Excludes secrets, DB files, backups, and .venv
├── requirements.txt          # Python dependencies (includes gunicorn)
└── README.md                 # Project & deployment documentation
```

*(Files such as `.env`, `.venv/`, `__pycache__/`, `backend/voicemate.db`, and `backups/` stay local and are excluded from Git by `.gitignore`.)*

---

## Local Installation & Running

### 1. Create and activate a virtual environment
**Windows (PowerShell):**
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
```

### 2. Install dependencies
```bash
pip install -r requirements.txt
```

### 3. Configure `.env`
Copy `.env.example` to `.env` and fill in your real `GEMINI_API_KEY` and a strong `FLASK_SECRET_KEY`:
```powershell
Copy-Item .env.example .env
```

### 4. Start the Flask backend
```powershell
python backend/app.py
```
Backend runs at `http://127.0.0.1:5000`. Health check: `http://127.0.0.1:5000/api/health`.

### 5. Start the frontend
Open the project root in VS Code and click **Go Live** (serves `frontend/` on `http://127.0.0.1:5500/Index/Index.html`), or run:
```powershell
python -m http.server 5500 --directory frontend
```

---

## Deploying the Flask Backend to Render

### Important: Database Persistence on Render
Render's default filesystem is **ephemeral** — any data written to `backend/voicemate.db` is wiped on every redeploy, restart, or spin-down. Choose one of these options:
- **Option A — Render Persistent Disk (quickest, paid plan):** Mount a disk at `/var/data` and set `DB_PATH=/var/data/voicemate.db`. Your existing SQLite code works as-is with `--workers 1 --threads 4` (recommended for SQLite write locking).
- **Option B — Render PostgreSQL (recommended for free tier / multi-worker scaling):** Requires migrating `backend/app.py` from `sqlite3` to PostgreSQL (`psycopg`).

### Render Web Service Settings

| Setting | Value |
| :--- | :--- |
| **Environment / Runtime** | Python 3 |
| **Root Directory** | *(leave blank — project root)* |
| **Build Command** | `pip install -r requirements.txt` |
| **Start Command** | `gunicorn backend.app:app --bind 0.0.0.0:$PORT --workers 1 --threads 4 --timeout 120` |
| **Health Check Path** | `/api/health` |

> Why `--workers 1 --threads 4`? SQLite handles concurrent threads cleanly with locking, whereas multiple gunicorn worker processes can hit `database is locked` errors on concurrent writes. Once migrated to PostgreSQL, you can increase `--workers`.

### Required Render Environment Variables

| Variable | Value |
| :--- | :--- |
| `GEMINI_API_KEY` | Your real Google Gemini API key |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` |
| `FLASK_SECRET_KEY` | Strong random hex string (`python -c "import secrets; print(secrets.token_hex(32))"`) |
| `FLASK_DEBUG` | `false` |
| `FLASK_ENV` | `production` |
| `ALLOWED_ORIGINS` | Exact deployed frontend origin(s), e.g. `https://your-frontend.onrender.com` (NO trailing slash, NO `*`) |
| `SESSION_COOKIE_SECURE` | `true` |
| `SESSION_COOKIE_SAMESITE` | `None` *(required if frontend and backend are on different domains over HTTPS; use `Lax` if same-site)* |
| `DB_PATH` | `/var/data/voicemate.db` *(only if using a Render Persistent Disk)* |

### Connecting Your Deployed Frontend
In `frontend/Index/Index.html`, set the `api-base-url` meta tag to your Render backend URL:
```html
<meta name="api-base-url" content="https://your-service.onrender.com">
```
*(The Content Security Policy already allows `https://*.onrender.com` in `connect-src`. If you host the backend on a custom domain instead, add that domain to `connect-src` too.)*

---

## API Overview

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/` | No | Basic backend status JSON |
| `GET` | `/api/health` | No | Health check (`{"status": "online", "database": "connected"}`) |
| `POST` | `/api/auth/register` | No | Register with name, email, and password |
| `POST` | `/api/auth/login` | No | Sign in with email and password |
| `POST` | `/api/auth/logout` | No | Invalidate session cookie |
| `GET` | `/api/auth/me` | Session | Check current signed-in user |
| `GET` | `/api/chats` | Required | List signed-in user's chats (paginated) |
| `POST` | `/api/chats` | Required | Create a new chat |
| `GET` | `/api/chats/search?q=<q>` | Required | Search user's chats (`LIKE` escaped, paginated) |
| `GET` | `/api/chats/<chat_id>` | Required | Load messages for user's chat (paginated) |
| `PATCH` | `/api/chats/<chat_id>` | Required | Rename user's chat |
| `DELETE` | `/api/chats/<chat_id>` | Required | Delete user's chat and messages |
| `DELETE` | `/api/chats/<chat_id>/messages` | Required | Clear messages in user's chat |
| `POST` | `/api/chat` | Required | Send message to Gemini (rate-limited) |
| `POST` | `/api/transcribe` | Required | Transcribe uploaded audio (rate-limited) |

---

## Security & Data Notes

- `.env`, API keys, SQLite database files (`*.db*`), `.venv/`, `__pycache__/`, logs, and `backups/` are excluded via `.gitignore`.
- Before pushing to GitHub, run `git status` and confirm no `.env`, `*.db`, or backup files are staged.
