# AI Assistant

A full-stack AI chat web application powered by **Google Gemini**, a **Python Flask** backend, **SQLite** conversation storage, and a clean **HTML / CSS / JavaScript** frontend.

---

## Features

- **Smart AI Chat:** Real-time conversations powered by the Google Gemini API (`google-genai` SDK).
- **ChatGPT-Style Chat Management:**
  - **New Chat** button to start fresh conversations without deleting old ones.
  - Scrollable **Chat History** sidebar with active-chat highlighting and automatic persistence across reloads.
  - Automatic conversation titles generated from the first user message.
  - Full conversation loading in chronological order with a loading state.
  - Inline **Rename** and confirmed **Delete** actions for conversations.
  - Multi-turn context preserved per conversation (up to the last 20 messages).
- **Safe Markdown Formatting:** Escapes HTML special characters before rendering headings, bold, italics, and line breaks.
- **Responsive Dark UI:** Galaxy-inspired dark interface with a collapsible mobile sidebar and mobile history drawer.
- **REST API Endpoints:** Health check, chat creation, listing, search, retrieval, rename, clear messages, delete, and AI chat completion.
- **Ready-to-Extend Sections:** UI placeholders for Voice and Settings pages for future integration.

---

## Technologies Used

- **Frontend:** HTML5, CSS3, Vanilla JavaScript (Fetch API, LocalStorage)
- **Backend:** Python 3, Flask, Flask-CORS, python-dotenv
- **AI Model:** Google Gemini via `google-genai`
- **Database:** SQLite 3 (with foreign keys and indexes)

---

## Project Structure

```text
AI voice assistant/
├── .vscode/
│   └── settings.json         # Live Server ignore rules (prevents DB write reloads)
├── backend/
│   └── app.py                # Flask API server & SQLite database logic
├── frontend/
│   └── Index/
│       └── Index.html        # Single-file responsive frontend UI
├── .env.example              # Placeholder environment variables
├── .gitignore                # Excludes secrets, DB files, backups, and .venv
├── requirements.txt          # Python dependencies
└── README.md                 # Project documentation
```

*(Files such as `.env`, `.venv/`, `__pycache__/`, `backend/voicemate.db`, and `*.bak` backups stay local and are excluded from Git by `.gitignore`.)*

---

## Installation

### 1. Clone the repository
```bash
git clone https://github.com/<your-username>/<your-repo-name>.git
cd "<your-repo-name>"
```

### 2. Create and activate a virtual environment
**Windows (PowerShell):**
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
```

**macOS / Linux:**
```bash
python3 -m venv .venv
source .venv/bin/activate
```

### 3. Install dependencies
```bash
pip install -r requirements.txt
```

### 4. Configure the Gemini API key
1. Get an API key from [Google AI Studio](https://aistudio.google.com/apikey).
2. Copy `.env.example` to `.env`:
   - **Windows (PowerShell):** `Copy-Item .env.example .env`
   - **macOS / Linux:** `cp .env.example .env`
3. Open `.env` and replace `your_gemini_api_key_here` with your real API key:
   ```env
   GEMINI_API_KEY=your_actual_gemini_api_key
   GEMINI_MODEL=gemini-3.5-flash-lite
   ```
   > **Security note:** Never commit `.env` or share your real API key publicly.

---

## Running the Application

### 1. Start the Flask backend
From the project root (with `.venv` activated):
```powershell
python backend/app.py
```
The backend runs at `http://127.0.0.1:5000`. The SQLite database (`backend/voicemate.db`) is created automatically on first run.

Check health status at: `http://127.0.0.1:5000/api/health`

### 2. Start the frontend
The backend CORS policy allows `http://127.0.0.1:5500` and `http://localhost:5500`.

- **Option A — VS Code Live Server (recommended):**
  Open the project root in VS Code, right-click `frontend/Index/Index.html`, and click **Open with Live Server**.
  > `.vscode/settings.json` is preconfigured so Live Server ignores `backend/` and `*.db*` writes and does not auto-reload when messages are saved.

- **Option B — Python HTTP server:**
  ```powershell
  python -m http.server 5500 --directory frontend
  ```
  Then open `http://127.0.0.1:5500/Index/Index.html` in your browser.

---

## API Overview

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Basic backend status JSON |
| `GET` | `/api/health` | Database & Gemini configuration health check |
| `GET` | `/api/chats` | List all conversations (newest first) |
| `POST` | `/api/chats` | Create a new conversation |
| `GET` | `/api/chats/search?q=<query>` | Search conversations by title or message content |
| `GET` | `/api/chats/<chat_id>` | Load a conversation and all its messages |
| `PATCH` | `/api/chats/<chat_id>` | Rename a conversation |
| `DELETE` | `/api/chats/<chat_id>` | Delete a conversation and its messages |
| `DELETE` | `/api/chats/<chat_id>/messages` | Clear all messages inside a conversation |
| `POST` | `/api/chat` | Send a message to Gemini and save both turns |

---

## Roadmap

- Live speech recognition & text-to-speech on the Voice page
- Persistent preferences on the Settings page

---

## Security & Data Notes

- `.env`, API keys, SQLite database files (`*.db`, `*.db-journal`, `*.db-wal`, `*.db-shm`), `.venv/`, `__pycache__/`, logs, and backup files (`*.bak`) are excluded via `.gitignore`.
- Before pushing to GitHub, run `git status` and confirm no `.env`, `*.db`, or `*.bak` files are staged.
