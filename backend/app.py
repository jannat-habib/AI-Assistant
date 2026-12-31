import hashlib
import os
import re
import secrets
import sqlite3
import sys
import threading
import time

from datetime import datetime, timedelta, timezone
from functools import wraps
from pathlib import Path
from urllib.parse import urlparse
from flask import Flask, g, jsonify, make_response, request
from flask_cors import CORS
from dotenv import load_dotenv
from google import genai
from google.genai import types
from google.oauth2 import id_token as google_id_token
from google.auth.transport import requests as google_auth_requests
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import check_password_hash, generate_password_hash


# ==================================================
# 1. PROJECT CONFIGURATION
# ==================================================

BASE_DIR = Path(__file__).resolve().parent
PROJECT_DIR = BASE_DIR.parent

load_dotenv(PROJECT_DIR / ".env")

API_KEY = os.getenv("GEMINI_API_KEY")

MODEL_NAME = os.getenv(
    "GEMINI_MODEL",
    "gemini-3.5-flash-lite"
)

IS_RENDER = os.getenv("RENDER", "").strip().lower() in ("1", "true", "yes")
IS_PRODUCTION = IS_RENDER or os.getenv("FLASK_ENV", "").strip().lower() == "production"

DB_PATH = Path(os.getenv("DB_PATH", str(BASE_DIR / "voicemate.db")))
DB_PATH.parent.mkdir(parents=True, exist_ok=True)

FLASK_DEBUG = (
    False
    if IS_PRODUCTION
    else os.getenv("FLASK_DEBUG", "false").strip().lower() in ("1", "true", "yes")
)

_default_origins = "" if IS_PRODUCTION else "http://127.0.0.1:5500,http://localhost:5500"
_raw_origins = os.getenv("ALLOWED_ORIGINS", _default_origins)
ALLOWED_ORIGINS = [
    origin.strip().rstrip("/")
    for origin in _raw_origins.split(",")
    if origin.strip() and origin.strip() != "*"
]
if not ALLOWED_ORIGINS and not IS_PRODUCTION:
    ALLOWED_ORIGINS = ["http://127.0.0.1:5500", "http://localhost:5500"]
if IS_PRODUCTION and not ALLOWED_ORIGINS:
    print("WARNING: ALLOWED_ORIGINS is not set for production; cross-origin API requests will be blocked.")

SESSION_COOKIE_NAME = "voicemate_sid"
SESSION_TTL_SECONDS = 7 * 24 * 60 * 60
SESSION_COOKIE_SECURE = os.getenv(
    "SESSION_COOKIE_SECURE",
    "true" if IS_PRODUCTION else "false"
).strip().lower() in ("1", "true", "yes")
_samesite = os.getenv("SESSION_COOKIE_SAMESITE", "Lax").strip().capitalize()
SESSION_COOKIE_SAMESITE = _samesite if _samesite in ("Lax", "Strict", "None") else "Lax"

TRUST_PROXY = os.getenv("TRUST_PROXY", "true" if IS_RENDER else "false").strip().lower() in ("1", "true", "yes")

GOOGLE_CLIENT_ID = os.getenv("GOOGLE_CLIENT_ID", "").strip()

USERNAME_PATTERN = re.compile(r"^[a-zA-Z0-9_.-]{3,30}$")
EMAIL_PATTERN = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
LANGUAGE_PATTERN = re.compile(r"^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,4})?$")
ALLOWED_AUDIO_MIMES = {
    "audio/webm",
    "audio/wav",
    "audio/x-wav",
    "audio/ogg",
    "audio/mp4",
    "audio/mpeg",
    "audio/aac",
}

RATE_LIMIT_LOCK = threading.Lock()
CHAT_RATE_LIMIT = int(os.getenv("CHAT_RATE_LIMIT", "20"))
TRANSCRIBE_RATE_LIMIT = int(os.getenv("TRANSCRIBE_RATE_LIMIT", "20"))
AUTH_RATE_LIMIT = int(os.getenv("AUTH_RATE_LIMIT", "15"))
RATE_LIMIT_WINDOW = 60


# ==================================================
# 2. FLASK APPLICATION
# ==================================================

app = Flask(__name__)

if TRUST_PROXY:
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

_secret_key = os.getenv("FLASK_SECRET_KEY", "").strip()
if not _secret_key:
    _secret_key = secrets.token_hex(32)
    print("WARNING: FLASK_SECRET_KEY not set in .env; using ephemeral in-memory secret key.")

app.config["SECRET_KEY"] = _secret_key
app.config["MAX_CONTENT_LENGTH"] = 5 * 1024 * 1024

CORS(app, resources={
    r"/api/*": {
        "origins": ALLOWED_ORIGINS,
        "supports_credentials": True,
        "methods": ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        "allow_headers": ["Content-Type"],
    }
})


# ==================================================
# 3. GEMINI AI CLIENT
# ==================================================

client = None

if API_KEY:
    client = genai.Client(api_key=API_KEY)


# ==================================================
# 4. SECURITY HELPERS
# ==================================================

def log_safe_error(context, error):
    """Log error category without leaking secrets, keys, or user payloads."""
    print(f"{context}: {type(error).__name__}")


def hash_session_token(raw_token):
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def parse_pagination(default_limit=50, max_limit=100):
    try:
        limit = int(request.args.get("limit", default_limit))
    except (ValueError, TypeError):
        limit = default_limit
    try:
        offset = int(request.args.get("offset", 0))
    except (ValueError, TypeError):
        offset = 0
    limit = max(1, min(limit, max_limit))
    offset = max(0, offset)
    return limit, offset


def escape_like_pattern(term):
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


@app.before_request
def enforce_origin_on_mutations():
    if request.method in ("POST", "PUT", "PATCH", "DELETE") and request.path.startswith("/api/"):
        origin = request.headers.get("Origin")
        if origin:
            if origin.rstrip("/") not in ALLOWED_ORIGINS:
                return jsonify({"error": "Request origin is not allowed"}), 403
        else:
            referer = request.headers.get("Referer")
            if referer:
                parsed = urlparse(referer)
                ref_origin = f"{parsed.scheme}://{parsed.netloc}".rstrip("/")
                if ref_origin not in ALLOWED_ORIGINS:
                    return jsonify({"error": "Request referer is not allowed"}), 403


@app.after_request
def apply_security_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    if request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


# ==================================================
# 5. DATABASE CONNECTION & MIGRATION
# ==================================================

def get_db_connection():

    connection = sqlite3.connect(DB_PATH, timeout=10.0)

    connection.row_factory = sqlite3.Row

    connection.execute("PRAGMA foreign_keys = ON")

    return connection


def init_db():

    connection = get_db_connection()

    connection.execute("""
        CREATE TABLE IF NOT EXISTS users (

            id INTEGER PRIMARY KEY AUTOINCREMENT,

            username TEXT NOT NULL UNIQUE COLLATE NOCASE,

            email TEXT UNIQUE COLLATE NOCASE,

            auth_provider TEXT NOT NULL DEFAULT 'local',

            google_sub TEXT UNIQUE,

            password_hash TEXT NOT NULL,

            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP

        )
    """)

    # Non-destructive migration for existing users table
    user_columns = {
        row["name"]
        for row in connection.execute("PRAGMA table_info(users)").fetchall()
    }
    if "email" not in user_columns:
        connection.execute("ALTER TABLE users ADD COLUMN email TEXT")
    if "auth_provider" not in user_columns:
        connection.execute("ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'local'")
    if "google_sub" not in user_columns:
        connection.execute("ALTER TABLE users ADD COLUMN google_sub TEXT")
    connection.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL"
    )
    connection.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL"
    )

    connection.execute("""
        CREATE TABLE IF NOT EXISTS user_sessions (

            id INTEGER PRIMARY KEY AUTOINCREMENT,

            token_hash TEXT NOT NULL UNIQUE,

            user_id INTEGER NOT NULL,

            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

            expires_at TEXT NOT NULL,

            FOREIGN KEY (user_id)
            REFERENCES users(id)
            ON DELETE CASCADE

        )
    """)

    connection.execute("""
        CREATE TABLE IF NOT EXISTS rate_limits (

            id INTEGER PRIMARY KEY AUTOINCREMENT,

            bucket TEXT NOT NULL,

            created_at REAL NOT NULL

        )
    """)

    connection.execute("""
        CREATE TABLE IF NOT EXISTS chats (

            id INTEGER PRIMARY KEY AUTOINCREMENT,

            title TEXT NOT NULL,

            user_id INTEGER,

            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

            FOREIGN KEY (user_id)
            REFERENCES users(id)
            ON DELETE CASCADE

        )
    """)

    # Non-destructive migration for existing chats table
    chat_columns = {
        row["name"]
        for row in connection.execute("PRAGMA table_info(chats)").fetchall()
    }
    if "user_id" not in chat_columns:
        connection.execute(
            "ALTER TABLE chats ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE"
        )

    connection.execute("""
        CREATE TABLE IF NOT EXISTS messages (

            id INTEGER PRIMARY KEY AUTOINCREMENT,

            chat_id INTEGER NOT NULL,

            role TEXT NOT NULL
                CHECK(role IN ('user', 'assistant')),

            content TEXT NOT NULL,

            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

            FOREIGN KEY (chat_id)
            REFERENCES chats(id)
            ON DELETE CASCADE

        )
    """)

    connection.execute("""
        CREATE INDEX IF NOT EXISTS idx_messages_chat_id
        ON messages(chat_id)
    """)

    connection.execute("""
        CREATE INDEX IF NOT EXISTS idx_chats_updated_at
        ON chats(updated_at)
    """)

    connection.execute("""
        CREATE INDEX IF NOT EXISTS idx_chats_user_id
        ON chats(user_id)
    """)

    connection.execute("""
        CREATE INDEX IF NOT EXISTS idx_sessions_token_hash
        ON user_sessions(token_hash)
    """)

    connection.execute("""
        CREATE INDEX IF NOT EXISTS idx_rate_limits_bucket_time
        ON rate_limits(bucket, created_at)
    """)

    connection.commit()
    connection.close()


init_db()


# ==================================================
# 6. AUTHENTICATION & RATE LIMITING HELPERS
# ==================================================

def get_authenticated_user():
    raw_token = request.cookies.get(SESSION_COOKIE_NAME)
    if not raw_token:
        return None

    token_hash = hash_session_token(raw_token)
    now_iso = datetime.now(timezone.utc).isoformat()

    connection = get_db_connection()
    row = connection.execute("""
        SELECT u.id, u.username, u.email, s.expires_at
        FROM user_sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?
    """, (token_hash,)).fetchone()

    if row is None:
        connection.close()
        return None

    if row["expires_at"] <= now_iso:
        connection.execute("DELETE FROM user_sessions WHERE token_hash = ?", (token_hash,))
        connection.commit()
        connection.close()
        return None

    connection.close()
    return {"id": row["id"], "username": row["username"], "email": row["email"]}


def issue_session_cookie(response, user_id):
    raw_token = secrets.token_urlsafe(32)
    token_hash = hash_session_token(raw_token)
    expires_at = (datetime.now(timezone.utc) + timedelta(seconds=SESSION_TTL_SECONDS)).isoformat()

    connection = get_db_connection()
    now_iso = datetime.now(timezone.utc).isoformat()
    connection.execute("DELETE FROM user_sessions WHERE expires_at <= ?", (now_iso,))
    connection.execute(
        "INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
        (token_hash, user_id, expires_at)
    )
    connection.commit()
    connection.close()

    response.set_cookie(
        SESSION_COOKIE_NAME,
        raw_token,
        max_age=SESSION_TTL_SECONDS,
        httponly=True,
        secure=SESSION_COOKIE_SECURE,
        samesite=SESSION_COOKIE_SAMESITE,
        path="/",
    )


def clear_session_cookie(response):
    raw_token = request.cookies.get(SESSION_COOKIE_NAME)
    if raw_token:
        token_hash = hash_session_token(raw_token)
        connection = get_db_connection()
        connection.execute("DELETE FROM user_sessions WHERE token_hash = ?", (token_hash,))
        connection.commit()
        connection.close()

    response.delete_cookie(
        SESSION_COOKIE_NAME,
        path="/",
        httponly=True,
        secure=SESSION_COOKIE_SECURE,
        samesite=SESSION_COOKIE_SAMESITE,
    )


def require_auth(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        user = get_authenticated_user()
        if user is None:
            return jsonify({"error": "Authentication required. Please sign in."}), 401
        g.current_user = user
        return fn(*args, **kwargs)
    return wrapper


def check_rate_limit(scope, key, limit, window_seconds):
    bucket = f"{scope}:{key}"
    now = time.time()
    cutoff = now - window_seconds

    with RATE_LIMIT_LOCK:
        connection = get_db_connection()
        try:
            connection.execute("DELETE FROM rate_limits WHERE created_at <= ?", (cutoff,))
            rows = connection.execute(
                "SELECT created_at FROM rate_limits WHERE bucket = ? AND created_at > ? ORDER BY created_at ASC",
                (bucket, cutoff)
            ).fetchall()

            if len(rows) >= limit:
                oldest = rows[0]["created_at"]
                retry_after = max(1, int(window_seconds - (now - oldest)) + 1)
                connection.commit()
                return False, retry_after

            connection.execute(
                "INSERT INTO rate_limits (bucket, created_at) VALUES (?, ?)",
                (bucket, now)
            )
            connection.commit()
            return True, 0
        finally:
            connection.close()


def rate_limit_user(scope, limit, window_seconds=RATE_LIMIT_WINDOW):
    def decorator(fn):
        @wraps(fn)
        def wrapper(*args, **kwargs):
            user = getattr(g, "current_user", None)
            key = f"user:{user['id']}" if user else f"ip:{request.remote_addr or 'unknown'}"
            allowed, retry_after = check_rate_limit(scope, key, limit, window_seconds)
            if not allowed:
                resp = make_response(jsonify({
                    "error": f"Too many requests. Please wait {retry_after} seconds and try again."
                }), 429)
                resp.headers["Retry-After"] = str(retry_after)
                return resp
            return fn(*args, **kwargs)
        return wrapper
    return decorator


def rate_limit_ip(scope, limit, window_seconds=RATE_LIMIT_WINDOW):
    def decorator(fn):
        @wraps(fn)
        def wrapper(*args, **kwargs):
            ip_addr = request.remote_addr or "unknown"
            allowed, retry_after = check_rate_limit(scope, f"ip:{ip_addr}", limit, window_seconds)
            if not allowed:
                resp = make_response(jsonify({
                    "error": f"Too many authentication attempts. Please wait {retry_after} seconds and try again."
                }), 429)
                resp.headers["Retry-After"] = str(retry_after)
                return resp
            return fn(*args, **kwargs)
        return wrapper
    return decorator


# ==================================================
# 7. CHAT HELPER FUNCTIONS
# ==================================================

def generate_chat_title(message):

    clean = " ".join(message.split())

    if not clean:
        return "New Chat"

    if len(clean) <= 40:
        return clean

    return clean[:37].rstrip() + "..."


def create_user_chat(user_id, title="New Chat"):

    clean_title = (title or "New Chat").strip()[:100] or "New Chat"

    connection = get_db_connection()

    cursor = connection.execute(
        "INSERT INTO chats (title, user_id) VALUES (?, ?)",
        (clean_title, user_id)
    )

    chat_id = cursor.lastrowid

    connection.commit()
    connection.close()

    return chat_id, clean_title


def get_default_chat(user_id):

    connection = get_db_connection()

    chat = connection.execute("""
        SELECT id
        FROM chats
        WHERE user_id = ?
        ORDER BY updated_at DESC, id DESC
        LIMIT 1
    """, (user_id,)).fetchone()

    if chat:

        chat_id = chat["id"]

    else:

        cursor = connection.execute(
            "INSERT INTO chats (title, user_id) VALUES (?, ?)",
            ("New Chat", user_id)
        )

        chat_id = cursor.lastrowid
        connection.commit()

    connection.close()

    return chat_id


# ==================================================
# 8. HOME & HEALTH ROUTES
# ==================================================

@app.route("/", methods=["GET"])
def home():

    return jsonify({
        "application": "AI Assistant",
        "message": "Backend is running successfully"
    })


@app.route("/api/health", methods=["GET"])
def health():

    connection = get_db_connection()

    try:

        connection.execute("SELECT 1")

        database_status = "connected"

    except sqlite3.Error:

        database_status = "error"

    finally:

        connection.close()

    return jsonify({
        "status": "online" if database_status == "connected" else "degraded",
        "database": database_status
    })


# ==================================================
# 9. AUTHENTICATION ENDPOINTS
# ==================================================

def make_unique_username(connection, base_text):
    clean = re.sub(r"[^a-zA-Z0-9_.-]+", "_", (base_text or "user").strip())[:24].strip("_.-")
    if len(clean) < 3:
        clean = "user_" + secrets.token_hex(2)
    candidate = clean
    for _ in range(20):
        exists = connection.execute(
            "SELECT 1 FROM users WHERE username = ? COLLATE NOCASE",
            (candidate,)
        ).fetchone()
        if not exists:
            return candidate
        candidate = f"{clean[:22]}_{secrets.token_hex(2)}"
    return f"user_{secrets.token_hex(4)}"


@app.route("/api/auth/config", methods=["GET"])
def auth_config():
    return jsonify({
        "google_enabled": bool(GOOGLE_CLIENT_ID),
        "google_client_id": GOOGLE_CLIENT_ID or None
    })


@app.route("/api/auth/register", methods=["POST"])
@rate_limit_ip("auth_register", AUTH_RATE_LIMIT)
def register():

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Invalid JSON request body"}), 400

    email = data.get("email", "")
    display_name = data.get("name")
    if display_name is None:
        display_name = data.get("username", "")
    password = data.get("password", "")

    if not isinstance(email, str) or not isinstance(password, str) or not isinstance(display_name, str):
        return jsonify({"error": "Name, email, and password must be text"}), 400

    email = email.strip().lower()
    display_name = " ".join(display_name.split())

    if not email or len(email) > 254 or not EMAIL_PATTERN.match(email):
        return jsonify({"error": "Please enter a valid email address."}), 400

    if not display_name or len(display_name) < 2 or len(display_name) > 50:
        return jsonify({"error": "Please enter your name (2-50 characters)."}), 400

    if len(password) < 8 or len(password) > 128:
        return jsonify({
            "error": "Password must be between 8 and 128 characters."
        }), 400

    password_hash = generate_password_hash(password)

    connection = get_db_connection()
    try:
        if connection.execute("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE", (email,)).fetchone():
            connection.close()
            return jsonify({"error": "An account with this email already exists."}), 409

        username = make_unique_username(connection, display_name)

        cursor = connection.execute(
            "INSERT INTO users (username, email, auth_provider, password_hash) VALUES (?, ?, 'local', ?)",
            (username, email, password_hash)
        )
        user_id = cursor.lastrowid
        connection.commit()
    except sqlite3.IntegrityError:
        connection.close()
        return jsonify({"error": "Email or username is already taken"}), 409
    except Exception as error:
        connection.rollback()
        connection.close()
        log_safe_error("REGISTER ERROR", error)
        return jsonify({"error": "Registration failed"}), 500

    connection.close()

    resp = make_response(jsonify({
        "message": "Account created successfully",
        "user": {"id": user_id, "username": username, "email": email}
    }), 201)
    issue_session_cookie(resp, user_id)
    return resp


@app.route("/api/auth/login", methods=["POST"])
@rate_limit_ip("auth_login", AUTH_RATE_LIMIT)
def login():

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Invalid JSON request body"}), 400

    identifier = data.get("email")
    if identifier is None:
        identifier = data.get("username", "")
    password = data.get("password", "")

    if not isinstance(identifier, str) or not isinstance(password, str):
        return jsonify({"error": "Invalid email or password"}), 401

    identifier = identifier.strip()
    if not identifier or not password:
        return jsonify({"error": "Email and password are required"}), 400

    connection = get_db_connection()
    if "@" in identifier:
        user = connection.execute(
            "SELECT id, username, email, auth_provider, password_hash FROM users WHERE email = ? COLLATE NOCASE",
            (identifier.lower(),)
        ).fetchone()
    else:
        user = connection.execute(
            "SELECT id, username, email, auth_provider, password_hash FROM users WHERE username = ? COLLATE NOCASE",
            (identifier,)
        ).fetchone()
    connection.close()

    if user is None or user["auth_provider"] == "google" or not check_password_hash(user["password_hash"], password):
        return jsonify({"error": "Invalid email or password"}), 401

    resp = make_response(jsonify({
        "message": "Signed in successfully",
        "user": {"id": user["id"], "username": user["username"], "email": user["email"]}
    }), 200)
    issue_session_cookie(resp, user["id"])
    return resp


@app.route("/api/auth/google", methods=["POST"])
@rate_limit_ip("auth_google", AUTH_RATE_LIMIT)
def google_auth():

    if not GOOGLE_CLIENT_ID:
        return jsonify({
            "error": "Google Sign-In is not configured yet. Add GOOGLE_CLIENT_ID to your .env file."
        }), 503

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Invalid JSON request body"}), 400

    credential = data.get("credential", "")
    if not isinstance(credential, str) or not credential.strip():
        return jsonify({"error": "Missing Google credential token"}), 400

    try:
        id_info = google_id_token.verify_oauth2_token(
            credential.strip(),
            google_auth_requests.Request(),
            GOOGLE_CLIENT_ID
        )
    except Exception as error:
        log_safe_error("GOOGLE TOKEN VERIFY ERROR", error)
        return jsonify({"error": "Invalid or expired Google sign-in token"}), 401

    if not id_info.get("email_verified"):
        return jsonify({"error": "Your Google email address must be verified."}), 403

    google_sub = str(id_info.get("sub", "")).strip()
    email = str(id_info.get("email", "")).strip().lower()
    display_name = str(id_info.get("name") or email.split("@", 1)[0]).strip()

    if not google_sub or not email or not EMAIL_PATTERN.match(email):
        return jsonify({"error": "Google account did not return a valid email."}), 400

    connection = get_db_connection()
    try:
        user = connection.execute(
            "SELECT id, username, email FROM users WHERE google_sub = ? OR email = ? COLLATE NOCASE",
            (google_sub, email)
        ).fetchone()

        if user:
            user_id = user["id"]
            username = user["username"]
            connection.execute(
                "UPDATE users SET google_sub = COALESCE(google_sub, ?), email = COALESCE(email, ?) WHERE id = ?",
                (google_sub, email, user_id)
            )
            connection.commit()
        else:
            username = make_unique_username(connection, display_name)
            # Random unusable password hash for OAuth-only account
            random_hash = generate_password_hash(secrets.token_urlsafe(32))
            cursor = connection.execute(
                "INSERT INTO users (username, email, auth_provider, google_sub, password_hash) VALUES (?, ?, 'google', ?, ?)",
                (username, email, google_sub, random_hash)
            )
            user_id = cursor.lastrowid
            connection.commit()
    except Exception as error:
        connection.rollback()
        log_safe_error("GOOGLE AUTH DB ERROR", error)
        return jsonify({"error": "Google sign-in failed"}), 500
    finally:
        connection.close()

    resp = make_response(jsonify({
        "message": "Signed in with Google successfully",
        "user": {"id": user_id, "username": username, "email": email}
    }), 200)
    issue_session_cookie(resp, user_id)
    return resp


@app.route("/api/auth/logout", methods=["POST"])
def logout():

    resp = make_response(jsonify({"message": "Signed out successfully"}), 200)
    clear_session_cookie(resp)
    return resp


@app.route("/api/auth/me", methods=["GET"])
def auth_me():

    user = get_authenticated_user()
    if user is None:
        return jsonify({"authenticated": False}), 401

    return jsonify({
        "authenticated": True,
        "user": user
    })


# ==================================================
# 10. PROTECTED CHAT MANAGEMENT ENDPOINTS
# ==================================================

@app.route("/api/chats", methods=["POST"])
@require_auth
def create_chat():

    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({"error": "Invalid JSON request body"}), 400

    requested_title = data.get("title", "New Chat")

    if not isinstance(requested_title, str):
        requested_title = "New Chat"

    chat_id, title = create_user_chat(g.current_user["id"], requested_title)

    return jsonify({
        "message": "New chat created",
        "chat_id": chat_id,
        "title": title
    }), 201


@app.route("/api/chats", methods=["GET"])
@require_auth
def get_chats():

    limit, offset = parse_pagination(default_limit=50, max_limit=100)
    user_id = g.current_user["id"]

    connection = get_db_connection()

    total = connection.execute(
        "SELECT COUNT(*) AS cnt FROM chats WHERE user_id = ?",
        (user_id,)
    ).fetchone()["cnt"]

    chats = connection.execute("""
        SELECT
            c.id,
            c.title,
            c.created_at,
            c.updated_at,
            COUNT(m.id) AS message_count
        FROM chats c
        LEFT JOIN messages m
        ON c.id = m.chat_id
        WHERE c.user_id = ?
        GROUP BY c.id
        ORDER BY c.updated_at DESC, c.id DESC
        LIMIT ? OFFSET ?
    """, (user_id, limit, offset)).fetchall()

    connection.close()

    return jsonify({
        "chats": [dict(chat) for chat in chats],
        "total": total,
        "limit": limit,
        "offset": offset
    })


@app.route("/api/chats/search", methods=["GET"])
@require_auth
def search_chats():

    query = request.args.get("q", "")
    if not isinstance(query, str):
        return jsonify({"error": "Invalid search query"}), 400

    query = query.strip()
    if not query:
        return jsonify({"chats": []})

    if len(query) > 200:
        return jsonify({"error": "Search query is too long (max 200 characters)"}), 400

    limit, offset = parse_pagination(default_limit=50, max_limit=100)
    escaped = escape_like_pattern(query)
    like_param = f"%{escaped}%"
    user_id = g.current_user["id"]

    connection = get_db_connection()

    chats = connection.execute("""
        SELECT
            c.id,
            c.title,
            c.created_at,
            c.updated_at,
            COUNT(m.id) AS message_count
        FROM chats c
        LEFT JOIN messages m
        ON c.id = m.chat_id
        WHERE c.user_id = ?
          AND (
              c.title LIKE ? ESCAPE '\\'
              OR m.content LIKE ? ESCAPE '\\'
          )
        GROUP BY c.id
        ORDER BY c.updated_at DESC, c.id DESC
        LIMIT ? OFFSET ?
    """, (user_id, like_param, like_param, limit, offset)).fetchall()

    connection.close()

    return jsonify({
        "chats": [dict(chat) for chat in chats],
        "limit": limit,
        "offset": offset
    })


@app.route("/api/chats/<int:chat_id>", methods=["GET"])
@require_auth
def get_chat_messages(chat_id):

    limit, offset = parse_pagination(default_limit=100, max_limit=200)
    user_id = g.current_user["id"]

    connection = get_db_connection()

    chat = connection.execute(
        "SELECT id, title, created_at, updated_at FROM chats WHERE id = ? AND user_id = ?",
        (chat_id, user_id)
    ).fetchone()

    if chat is None:
        connection.close()
        return jsonify({"error": "Chat not found"}), 404

    total_messages = connection.execute(
        "SELECT COUNT(*) AS cnt FROM messages WHERE chat_id = ?",
        (chat_id,)
    ).fetchone()["cnt"]

    messages = connection.execute("""
        SELECT
            id,
            chat_id,
            role,
            content,
            created_at
        FROM messages
        WHERE chat_id = ?
        ORDER BY id ASC
        LIMIT ? OFFSET ?
    """, (chat_id, limit, offset)).fetchall()

    connection.close()

    return jsonify({
        "chat": dict(chat),
        "messages": [dict(message) for message in messages],
        "total_messages": total_messages,
        "limit": limit,
        "offset": offset
    })


@app.route("/api/chats/<int:chat_id>", methods=["PATCH"])
@require_auth
def rename_chat(chat_id):

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Invalid JSON request body"}), 400

    title = data.get("title", "")

    if not isinstance(title, str):
        return jsonify({"error": "Invalid chat title"}), 400

    title = title.strip()

    if not title:
        return jsonify({"error": "Chat title cannot be empty"}), 400

    title = title[:100]
    user_id = g.current_user["id"]

    connection = get_db_connection()

    cursor = connection.execute("""
        UPDATE chats
        SET
            title = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND user_id = ?
    """, (title, chat_id, user_id))

    connection.commit()
    updated = cursor.rowcount
    connection.close()

    if updated == 0:
        return jsonify({"error": "Chat not found"}), 404

    return jsonify({
        "message": "Chat renamed successfully",
        "chat_id": chat_id,
        "title": title
    })


@app.route("/api/chats/<int:chat_id>", methods=["DELETE"])
@require_auth
def delete_chat(chat_id):

    user_id = g.current_user["id"]

    connection = get_db_connection()

    cursor = connection.execute(
        "DELETE FROM chats WHERE id = ? AND user_id = ?",
        (chat_id, user_id)
    )

    connection.commit()
    deleted = cursor.rowcount
    connection.close()

    if deleted == 0:
        return jsonify({"error": "Chat not found"}), 404

    return jsonify({
        "message": "Chat and its messages deleted successfully"
    })


@app.route("/api/chats/<int:chat_id>/messages", methods=["DELETE"])
@require_auth
def clear_chat(chat_id):

    user_id = g.current_user["id"]

    connection = get_db_connection()

    chat = connection.execute(
        "SELECT id FROM chats WHERE id = ? AND user_id = ?",
        (chat_id, user_id)
    ).fetchone()

    if chat is None:
        connection.close()
        return jsonify({"error": "Chat not found"}), 404

    connection.execute(
        "DELETE FROM messages WHERE chat_id = ?",
        (chat_id,)
    )

    connection.execute("""
        UPDATE chats
        SET updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND user_id = ?
    """, (chat_id, user_id))

    connection.commit()
    connection.close()

    return jsonify({
        "message": "Chat messages cleared successfully"
    })


# ==================================================
# 11. PROTECTED GEMINI AI CHAT
# ==================================================

@app.route("/api/chat", methods=["POST"])
@require_auth
@rate_limit_user("chat", CHAT_RATE_LIMIT)
def chat():

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Invalid JSON request body"}), 400

    user_message = data.get("message", "")

    if not isinstance(user_message, str):
        return jsonify({"error": "Message must be text"}), 400

    user_message = user_message.strip()

    if not user_message:
        return jsonify({"error": "Please enter a message"}), 400

    if len(user_message) > 20000:
        return jsonify({"error": "Message is too long"}), 400

    if client is None:
        return jsonify({"error": "AI service is not configured"}), 500

    user_id = g.current_user["id"]
    chat_id = data.get("chat_id")

    if chat_id is None:
        chat_id = get_default_chat(user_id)

    try:
        if isinstance(chat_id, bool):
            raise ValueError("bool is not a valid chat ID")
        chat_id = int(chat_id)
        if chat_id <= 0:
            raise ValueError("chat ID must be positive")
    except (ValueError, TypeError):
        return jsonify({"error": "Invalid chat ID"}), 400

    connection = get_db_connection()

    chat_record = connection.execute(
        "SELECT id, title FROM chats WHERE id = ? AND user_id = ?",
        (chat_id, user_id)
    ).fetchone()

    if chat_record is None:
        connection.close()
        return jsonify({"error": "Chat not found"}), 404

    previous_messages = connection.execute("""
        SELECT role, content
        FROM messages
        WHERE chat_id = ?
        ORDER BY id DESC
        LIMIT 20
    """, (chat_id,)).fetchall()

    connection.close()

    previous_messages = list(reversed(previous_messages))

    contents = []
    for item in previous_messages:
        contents.append({
            "role": "model" if item["role"] == "assistant" else "user",
            "parts": [{"text": item["content"]}],
        })

    contents.append({
        "role": "user",
        "parts": [{"text": user_message}],
    })

    try:
        response = client.models.generate_content(
            model=MODEL_NAME,
            contents=contents
        )
        ai_reply = response.text
        if not ai_reply:
            raise ValueError("Empty response from AI model")
    except Exception as error:
        log_safe_error("GEMINI CHAT ERROR", error)
        return jsonify({
            "error": "AI could not generate a response right now. Please try again."
        }), 503

    connection = get_db_connection()
    try:
        connection.execute(
            "INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)",
            (chat_id, "user", user_message)
        )
        connection.execute(
            "INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)",
            (chat_id, "assistant", ai_reply)
        )

        chat_title = chat_record["title"]
        if chat_title in ("New Chat", "Default Chat"):
            chat_title = generate_chat_title(user_message)
            connection.execute(
                "UPDATE chats SET title = ? WHERE id = ? AND user_id = ?",
                (chat_title, chat_id, user_id)
            )

        connection.execute(
            "UPDATE chats SET updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?",
            (chat_id, user_id)
        )
        connection.commit()
    except Exception as error:
        connection.rollback()
        log_safe_error("DATABASE SAVE ERROR", error)
        return jsonify({"error": "AI replied, but saving the conversation failed."}), 500
    finally:
        connection.close()

    return jsonify({
        "chat_id": chat_id,
        "title": chat_title,
        "user_message": user_message,
        "reply": ai_reply
    })


# ==================================================
# 12. PROTECTED VOICE AUDIO TRANSCRIPTION
# ==================================================

@app.route("/api/transcribe", methods=["POST"])
@require_auth
@rate_limit_user("transcribe", TRANSCRIBE_RATE_LIMIT)
def transcribe_audio():

    if client is None:
        return jsonify({"error": "AI service is not configured"}), 500

    audio_file = request.files.get("audio")
    if audio_file is None:
        return jsonify({"error": "No audio recording provided"}), 400

    audio_bytes = audio_file.read()
    if not audio_bytes:
        return jsonify({"text": ""})

    if len(audio_bytes) > 4 * 1024 * 1024:
        return jsonify({"error": "Audio recording is too large"}), 400

    mime_type = (audio_file.mimetype or "").split(";")[0].strip().lower()
    if mime_type not in ALLOWED_AUDIO_MIMES:
        return jsonify({"error": "Unsupported audio format"}), 400

    language = (request.form.get("language") or "en-US").strip()
    if not LANGUAGE_PATTERN.match(language):
        language = "en-US"

    prompt = (
        f"Transcribe the spoken words in this audio accurately (expected language hint: {language}). "
        "Return ONLY the exact words spoken, with no timestamps (never output 00:00), "
        "no speaker labels, no bracketed tags like [silence] or [noise], and no commentary. "
        "If there are no clear spoken words, return exactly NO_SPEECH."
    )

    try:
        response = client.models.generate_content(
            model=MODEL_NAME,
            contents=[
                types.Part.from_bytes(
                    data=audio_bytes,
                    mime_type=mime_type
                ),
                prompt
            ]
        )

        transcript = (response.text or "").strip()

        if (
            not transcript
            or transcript.upper() == "NO_SPEECH"
            or re.fullmatch(r"[\d:\s.\-]+", transcript)
            or re.fullmatch(
                r"[\[(]\s*(silence|no\s*speech|inaudible|noise|music|blank_audio)\s*[\])]",
                transcript,
                re.IGNORECASE
            )
        ):
            transcript = ""

        return jsonify({"text": transcript})

    except Exception as error:
        log_safe_error("TRANSCRIBE ERROR", error)
        return jsonify({
            "error": "Could not transcribe audio right now. Please try again."
        }), 503


# ==================================================
# 13. ERROR HANDLERS
# ==================================================

@app.errorhandler(413)
def handle_payload_too_large(_err):
    return jsonify({"error": "Request payload is too large (max 5 MB)"}), 413


# ==================================================
# 14. START APPLICATION
# ==================================================

if __name__ == "__main__":

    is_debugger = "debugpy" in sys.modules or sys.gettrace() is not None
    port = int(os.getenv("PORT", "5000"))
    host = os.getenv("HOST", "0.0.0.0" if os.getenv("PORT") else "127.0.0.1")

    app.run(
        host=host,
        port=port,
        debug=FLASK_DEBUG,
        use_reloader=(FLASK_DEBUG and not is_debugger)
    )
