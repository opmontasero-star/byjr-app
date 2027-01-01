import base64
import hmac
import os
import sqlite3
import json
import secrets
import hashlib
from datetime import datetime, timezone
from pathlib import Path
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

TOKEN_SECRET = os.environ.get("PAGER_TOKEN_SECRET", "byjr-pager-permanent-session-secret-2026-v1").encode("utf-8")
_DB_ENC_KEY = hashlib.sha256(
    os.environ.get("PAGER_ENCRYPTION_KEY", "byjr-aes256-gcm-at-rest-key-2026-v2").encode("utf-8") + TOKEN_SECRET
).digest()
_AESGCM = AESGCM(_DB_ENC_KEY)
_ENC_PREFIX = "ENCv2:"


def encrypt_db_text(plaintext: str) -> str:
    """Encrypt message text at rest using authenticated AES-256-GCM with unique 96-bit nonce."""
    if not plaintext or plaintext.startswith(_ENC_PREFIX):
        return plaintext or ""
    nonce = os.urandom(12)
    ct = _AESGCM.encrypt(nonce, plaintext.encode("utf-8"), None)
    return _ENC_PREFIX + base64.b64encode(nonce + ct).decode("ascii")


def decrypt_db_text(stored: str) -> str:
    """Transparently decrypt AES-256-GCM stored text for authorized conversation members."""
    if not stored or not stored.startswith(_ENC_PREFIX):
        return stored or ""
    try:
        raw = base64.b64decode(stored[len(_ENC_PREFIX):])
        nonce, ct = raw[:12], raw[12:]
        return _AESGCM.decrypt(nonce, ct, None).decode("utf-8")
    except Exception:
        return stored


def create_signed_token(pager_number: str) -> str:
    """Create a persistent signed token tied to pager_number so sessions survive Render redeploys."""
    sig = hmac.new(TOKEN_SECRET, pager_number.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"v2.{pager_number}.{sig}"


def verify_signed_token(token: str) -> str | None:
    """Verify persistent signed token and return pager_number if valid."""
    if not token or not token.startswith("v2."):
        return None
    parts = token.split(".")
    if len(parts) != 3:
        return None
    _, pager_number, sig = parts
    expected = hmac.new(TOKEN_SECRET, pager_number.encode("utf-8"), hashlib.sha256).hexdigest()
    if hmac.compare_digest(sig, expected):
        return pager_number
    return None

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("PAGER_DATA_DIR", str(BASE_DIR / "data")))
UPLOAD_DIR = Path(os.environ.get("PAGER_UPLOAD_DIR", str(BASE_DIR / "uploads")))
RELEASES_DIR = Path(os.environ.get("PAGER_RELEASES_DIR", str(BASE_DIR / "releases")))
DATA_DIR.mkdir(parents=True, exist_ok=True)
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
RELEASES_DIR.mkdir(parents=True, exist_ok=True)

OWNER_PAGER_NUMBER = os.environ.get("PAGER_OWNER_NUMBER", "100000001")
OWNER_DEFAULT_PASSWORD = os.environ.get("PAGER_OWNER_PASSWORD", "ByjrAdmin2026")
OWNER_DEFAULT_NAME = os.environ.get("PAGER_OWNER_NAME", "Byjr • بيجر الرسمي")

BOT_PAGER_NUMBER = os.environ.get("PAGER_BOT_NUMBER", "100000000")
BOT_DEFAULT_NAME = "Admin Bot"

APP_VERSION = "2.4.0"
APP_CHANGELOG = (
    "🚀 تحديث بيجر الكبير (الإصدار 2.4.0) — التصميم النيوني الجديد كلياً!\n\n"
    "• ✨ واجهة نيونية فاخرة وموحدة للهاتف والكمبيوتر بأيقونات متجهة (SVG) عصرية وشريط جانبي احترافي على اللابتوب.\n"
    "• 𝕏 تبويب «المنشورات» الجديد كلياً (بديل X): انشر وتفاعل (إعجاب، إعادة نشر، ردود، متابعة، ترند #) مع جلب تلقائي للأخبار والتقنية والرياضة والمنوعات 24/7.\n"
    "• 🎵 نغمة اتصال موحدة رسمية لجميع المستخدمين مع إمكانية اختيار نغمة من التطبيق أو من هاتفك عبر الإعدادات."
)

DB_PATH = DATA_DIR / "pager.db"

DEFAULT_SETTINGS = {
    "theme": "dark",
    "accent": "#0ea5ff",
    "wallpaper": "byjr",
    "font_size": "medium",
    "enter_to_send": True,
    "notifications_messages": True,
    "notifications_calls": True,
    "notifications_sound": True,
    "privacy_last_seen": "everyone",
    "privacy_profile_photo": "everyone",
    "auto_download_images": True,
    "auto_download_videos": False,
    "auto_download_voice": True,
}

AVATAR_COLORS = [
    "#00c896", "#3b82f6", "#8b5cf6", "#ec4899",
    "#f59e0b", "#10b981", "#06b6d4", "#ef4444", "#6366f1"
]


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
USE_POSTGRES = DATABASE_URL.startswith(("postgres://", "postgresql://"))

if USE_POSTGRES:
    import psycopg
    from psycopg.rows import dict_row


class _PgCursorWrapper:
    def __init__(self, cur, lastrowid=None):
        self._cur = cur
        self.lastrowid = lastrowid
        self.rowcount = getattr(cur, "rowcount", 0)

    def fetchone(self):
        return self._cur.fetchone()

    def fetchall(self):
        return self._cur.fetchall()


class _PgConnWrapper:
    """Thin SQLite-compatible wrapper around psycopg3 so all existing queries work seamlessly on PostgreSQL."""

    def __init__(self, raw_conn):
        self._conn = raw_conn

    @staticmethod
    def _translate_sql(sql: str) -> str:
        s = sql.replace("?", "%s")
        s = s.replace("INSERT OR IGNORE INTO", "INSERT INTO")
        s = s.replace("COLLATE NOCASE", "")
        if "INSERT OR REPLACE INTO sessions" in s:
            s = s.replace("INSERT OR REPLACE INTO sessions", "INSERT INTO sessions")
            if "ON CONFLICT" not in s:
                s = s.rstrip().rstrip(";") + " ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, device_name = EXCLUDED.device_name, created_at = EXCLUDED.created_at"
        if "INSERT OR REPLACE INTO app_meta" in s:
            s = s.replace("INSERT OR REPLACE INTO app_meta", "INSERT INTO app_meta")
            if "ON CONFLICT" not in s:
                s = s.rstrip().rstrip(";") + " ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
        return s

    def execute(self, sql: str, params=()):
        orig = sql
        pg_sql = self._translate_sql(sql)
        if "INSERT OR IGNORE INTO" in orig and "ON CONFLICT" not in pg_sql.upper():
            pg_sql = pg_sql.rstrip().rstrip(";") + " ON CONFLICT DO NOTHING"

        is_insert_returning = (
            pg_sql.lstrip().upper().startswith("INSERT INTO")
            and "RETURNING" not in pg_sql.upper()
            and any(
                f"INSERT INTO {tbl}" in pg_sql
                for tbl in (
                    "users", "contacts", "blocks", "conversations", "messages", "call_logs",
                    "channels", "channel_posts", "support_tickets", "stories", "vault_files",
                    "scheduled_messages", "x_posts", "anime_items", "anime_episodes",
                )
            )
            and "ON CONFLICT DO NOTHING" not in pg_sql.upper()
        )
        cur = self._conn.cursor(row_factory=dict_row)
        if is_insert_returning:
            cur.execute(pg_sql.rstrip().rstrip(";") + " RETURNING id", tuple(params))
            row = cur.fetchone()
            return _PgCursorWrapper(cur, lastrowid=(row["id"] if row else None))
        cur.execute(pg_sql, tuple(params))
        return _PgCursorWrapper(cur)

    def executescript(self, script: str):
        cur = self._conn.cursor()
        for stmt in script.split(";"):
            stmt = stmt.strip()
            if not stmt:
                continue
            cur.execute(stmt)

    def commit(self):
        self._conn.commit()

    def close(self):
        self._conn.close()


def get_conn():
    if USE_POSTGRES:
        url = DATABASE_URL.replace("postgres://", "postgresql://", 1)
        raw = psycopg.connect(url)
        return _PgConnWrapper(raw)
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


def init_db() -> None:
    conn = get_conn()
    try:
        pk = "SERIAL PRIMARY KEY" if USE_POSTGRES else "INTEGER PRIMARY KEY AUTOINCREMENT"
        conn.executescript(
            f"""
            CREATE TABLE IF NOT EXISTS users (
                id {pk},
                pager_number TEXT NOT NULL UNIQUE,
                display_name TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                bio TEXT DEFAULT 'متاح على تطبيق بيجر',
                avatar_url TEXT DEFAULT '',
                avatar_color TEXT DEFAULT '#0ea5ff',
                is_verified INTEGER NOT NULL DEFAULT 0,
                is_owner INTEGER NOT NULL DEFAULT 0,
                is_bot INTEGER NOT NULL DEFAULT 0,
                settings_json TEXT NOT NULL,
                last_seen TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                device_name TEXT DEFAULT 'Web Device',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS contacts (
                id {pk},
                owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                contact_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                saved_name TEXT NOT NULL,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                UNIQUE(owner_id, contact_user_id)
            );

            CREATE TABLE IF NOT EXISTS blocks (
                id {pk},
                blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                UNIQUE(blocker_id, blocked_id)
            );

            CREATE TABLE IF NOT EXISTS conversations (
                id {pk},
                type TEXT NOT NULL CHECK(type IN ('direct', 'group', 'self')),
                title TEXT DEFAULT '',
                avatar_color TEXT DEFAULT '#0ea5ff',
                created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS conversation_members (
                conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                role TEXT DEFAULT 'member',
                joined_at TEXT NOT NULL,
                deleted_at TEXT DEFAULT NULL,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (conversation_id, user_id)
            );

            CREATE TABLE IF NOT EXISTS messages (
                id {pk},
                conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                msg_type TEXT NOT NULL CHECK(msg_type IN ('text', 'voice', 'audio', 'image', 'video', 'system')),
                content TEXT DEFAULT '',
                media_url TEXT DEFAULT '',
                media_size INTEGER DEFAULT 0,
                media_duration REAL DEFAULT 0,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS message_user_state (
                message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                is_starred INTEGER NOT NULL DEFAULT 0,
                is_deleted_for_me INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (message_id, user_id)
            );

            CREATE TABLE IF NOT EXISTS message_reactions (
                message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                emoji TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (message_id, user_id, emoji)
            );

            CREATE TABLE IF NOT EXISTS channels (
                id {pk},
                title TEXT NOT NULL,
                description TEXT DEFAULT '',
                avatar_url TEXT DEFAULT '',
                avatar_color TEXT DEFAULT '#0ea5ff',
                owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                is_verified INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS channel_subscribers (
                channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                joined_at TEXT NOT NULL,
                PRIMARY KEY (channel_id, user_id)
            );

            CREATE TABLE IF NOT EXISTS channel_posts (
                id {pk},
                channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
                author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                post_type TEXT NOT NULL DEFAULT 'text',
                title TEXT DEFAULT '',
                content TEXT DEFAULT '',
                media_url TEXT DEFAULT '',
                media_size INTEGER DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS app_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS support_tickets (
                id {pk},
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                message TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'open',
                resolution_note TEXT DEFAULT '',
                created_at TEXT NOT NULL,
                resolved_at TEXT DEFAULT NULL
            );

            CREATE TABLE IF NOT EXISTS channel_post_reactions (
                post_id INTEGER NOT NULL REFERENCES channel_posts(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                emoji TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (post_id, user_id, emoji)
            );

            CREATE TABLE IF NOT EXISTS call_logs (
                id {pk},
                caller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                callee_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
                conversation_id INTEGER DEFAULT NULL REFERENCES conversations(id) ON DELETE SET NULL,
                call_type TEXT NOT NULL CHECK(call_type IN ('audio', 'video', 'group_audio', 'group_video')),
                status TEXT NOT NULL DEFAULT 'ringing',
                started_at TEXT NOT NULL,
                ended_at TEXT DEFAULT NULL,
                duration_seconds INTEGER DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS stories (
                id {pk},
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                media_type TEXT NOT NULL DEFAULT 'text',
                content TEXT DEFAULT '',
                media_url TEXT DEFAULT '',
                bg_color TEXT DEFAULT '#0ea5ff',
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS story_views (
                story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
                viewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                viewed_at TEXT NOT NULL,
                PRIMARY KEY (story_id, viewer_id)
            );

            CREATE TABLE IF NOT EXISTS media_blobs (
                filename TEXT PRIMARY KEY,
                mime_type TEXT NOT NULL,
                data_b64 TEXT NOT NULL,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS scheduled_messages (
                id {pk},
                conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                content TEXT NOT NULL,
                send_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS vault_files (
                id {pk},
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                folder TEXT NOT NULL DEFAULT 'عام',
                file_name TEXT NOT NULL,
                file_type TEXT NOT NULL DEFAULT 'file',
                file_url TEXT NOT NULL,
                file_size INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS x_posts (
                id {pk},
                author_id INTEGER NOT NULL DEFAULT 0,
                ext_source TEXT NOT NULL DEFAULT '',
                ext_author_name TEXT NOT NULL DEFAULT '',
                ext_author_handle TEXT NOT NULL DEFAULT '',
                ext_author_avatar TEXT NOT NULL DEFAULT '',
                ext_category TEXT NOT NULL DEFAULT 'general',
                ext_guid TEXT NOT NULL DEFAULT '',
                ext_link TEXT NOT NULL DEFAULT '',
                content TEXT NOT NULL DEFAULT '',
                media_url TEXT NOT NULL DEFAULT '',
                media_type TEXT NOT NULL DEFAULT '',
                reply_to_id INTEGER,
                repost_of_id INTEGER,
                views_count INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS x_likes (
                post_id INTEGER NOT NULL REFERENCES x_posts(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                PRIMARY KEY (post_id, user_id)
            );

            CREATE TABLE IF NOT EXISTS x_bookmarks (
                post_id INTEGER NOT NULL REFERENCES x_posts(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                PRIMARY KEY (post_id, user_id)
            );

            CREATE TABLE IF NOT EXISTS x_follows (
                follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                following_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                PRIMARY KEY (follower_id, following_id)
            );

            CREATE TABLE IF NOT EXISTS x_user_interests (
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                key_type TEXT NOT NULL,
                key_value TEXT NOT NULL,
                score REAL NOT NULL DEFAULT 1.0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (user_id, key_type, key_value)
            );

            CREATE TABLE IF NOT EXISTS anime_items (
                id {pk},
                title TEXT NOT NULL,
                title_en TEXT DEFAULT '',
                poster_url TEXT DEFAULT '',
                banner_url TEXT DEFAULT '',
                synopsis TEXT DEFAULT '',
                item_type TEXT NOT NULL DEFAULT 'anime',
                category TEXT DEFAULT 'أكشن',
                year INTEGER DEFAULT 2024,
                rating REAL DEFAULT 8.5,
                has_sub INTEGER NOT NULL DEFAULT 1,
                has_dub INTEGER NOT NULL DEFAULT 0,
                trailer_url TEXT DEFAULT '',
                scenes_json TEXT DEFAULT '[]',
                mal_id INTEGER DEFAULT 0,
                is_featured INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS anime_episodes (
                id {pk},
                anime_id INTEGER NOT NULL REFERENCES anime_items(id) ON DELETE CASCADE,
                season_num INTEGER NOT NULL DEFAULT 1,
                episode_num INTEGER NOT NULL DEFAULT 1,
                title TEXT DEFAULT '',
                version_type TEXT NOT NULL DEFAULT 'sub',
                video_url TEXT NOT NULL,
                duration_text TEXT DEFAULT '',
                downloadable INTEGER NOT NULL DEFAULT 1,
                file_size INTEGER DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS anime_favorites (
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                anime_id INTEGER NOT NULL REFERENCES anime_items(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                PRIMARY KEY (user_id, anime_id)
            );

            CREATE TABLE IF NOT EXISTS anime_progress (
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                anime_id INTEGER NOT NULL REFERENCES anime_items(id) ON DELETE CASCADE,
                episode_id INTEGER NOT NULL REFERENCES anime_episodes(id) ON DELETE CASCADE,
                position_sec REAL NOT NULL DEFAULT 0,
                duration_sec REAL NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (user_id, anime_id)
            );

            CREATE INDEX IF NOT EXISTS idx_users_pager_number ON users(pager_number);
            CREATE INDEX IF NOT EXISTS idx_messages_conv_id ON messages(conversation_id, id);
            CREATE INDEX IF NOT EXISTS idx_calls_caller ON call_logs(caller_id, started_at);
            CREATE INDEX IF NOT EXISTS idx_calls_callee ON call_logs(callee_id, started_at);
            CREATE INDEX IF NOT EXISTS idx_stories_expires ON stories(expires_at);
            CREATE INDEX IF NOT EXISTS idx_sched_status_send ON scheduled_messages(status, send_at);
            CREATE INDEX IF NOT EXISTS idx_x_posts_created ON x_posts(created_at);
            CREATE INDEX IF NOT EXISTS idx_x_posts_reply ON x_posts(reply_to_id);
            CREATE INDEX IF NOT EXISTS idx_x_posts_guid ON x_posts(ext_guid);
            """
        )
        # Safe migration for both SQLite and PostgreSQL
        if not USE_POSTGRES:
            acols = {r["name"] for r in conn.execute("PRAGMA table_info(anime_items)").fetchall()}
            if "scenes_json" not in acols:
                conn.execute("ALTER TABLE anime_items ADD COLUMN scenes_json TEXT DEFAULT '[]'")
            cols = {r["name"] for r in conn.execute("PRAGMA table_info(users)").fetchall()}
            if "is_verified" not in cols:
                conn.execute("ALTER TABLE users ADD COLUMN is_verified INTEGER NOT NULL DEFAULT 0")
            if "is_owner" not in cols:
                conn.execute("ALTER TABLE users ADD COLUMN is_owner INTEGER NOT NULL DEFAULT 0")
            if "is_bot" not in cols:
                conn.execute("ALTER TABLE users ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0")
            if "username" not in cols:
                conn.execute("ALTER TABLE users ADD COLUMN username TEXT DEFAULT ''")
            if "e2ee_public_key" not in cols:
                conn.execute("ALTER TABLE users ADD COLUMN e2ee_public_key TEXT DEFAULT ''")
            if "verified_badge" not in cols:
                conn.execute("ALTER TABLE users ADD COLUMN verified_badge TEXT DEFAULT ''")

            cv_cols = {r["name"] for r in conn.execute("PRAGMA table_info(conversations)").fetchall()}
            if "disappear_seconds" not in cv_cols:
                conn.execute("ALTER TABLE conversations ADD COLUMN disappear_seconds INTEGER NOT NULL DEFAULT 0")

            cm_cols = {r["name"] for r in conn.execute("PRAGMA table_info(conversation_members)").fetchall()}
            if "is_pinned" not in cm_cols:
                conn.execute("ALTER TABLE conversation_members ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0")
            if "last_read_msg_id" not in cm_cols:
                conn.execute("ALTER TABLE conversation_members ADD COLUMN last_read_msg_id INTEGER NOT NULL DEFAULT 0")
            if "last_delivered_msg_id" not in cm_cols:
                conn.execute("ALTER TABLE conversation_members ADD COLUMN last_delivered_msg_id INTEGER NOT NULL DEFAULT 0")

            m_cols = {r["name"] for r in conn.execute("PRAGMA table_info(messages)").fetchall()}
            if "is_pinned" not in m_cols:
                conn.execute("ALTER TABLE messages ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0")
            if "reply_to_id" not in m_cols:
                conn.execute("ALTER TABLE messages ADD COLUMN reply_to_id INTEGER DEFAULT NULL")
            if "edited_at" not in m_cols:
                conn.execute("ALTER TABLE messages ADD COLUMN edited_at TEXT DEFAULT NULL")
            if "is_forwarded" not in m_cols:
                conn.execute("ALTER TABLE messages ADD COLUMN is_forwarded INTEGER NOT NULL DEFAULT 0")
            if "expires_at" not in m_cols:
                conn.execute("ALTER TABLE messages ADD COLUMN expires_at TEXT DEFAULT NULL")

            c_cols = {r["name"] for r in conn.execute("PRAGMA table_info(contacts)").fetchall()}
            if "is_pinned" not in c_cols:
                conn.execute("ALTER TABLE contacts ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0")
            if "is_favorite" not in c_cols:
                conn.execute("ALTER TABLE contacts ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0")
            cp_cols = {r["name"] for r in conn.execute("PRAGMA table_info(channel_posts)").fetchall()}
            if "external_id" not in cp_cols:
                conn.execute("ALTER TABLE channel_posts ADD COLUMN external_id TEXT DEFAULT ''")
        else:
            for ddl in (
                "ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT DEFAULT ''",
                "ALTER TABLE users ADD COLUMN IF NOT EXISTS e2ee_public_key TEXT DEFAULT ''",
                "ALTER TABLE users ADD COLUMN IF NOT EXISTS verified_badge TEXT DEFAULT ''",
                "ALTER TABLE conversations ADD COLUMN IF NOT EXISTS disappear_seconds INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE conversation_members ADD COLUMN IF NOT EXISTS last_read_msg_id INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE conversation_members ADD COLUMN IF NOT EXISTS last_delivered_msg_id INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_id INTEGER DEFAULT NULL",
                "ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at TEXT DEFAULT NULL",
                "ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_forwarded INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE messages ADD COLUMN IF NOT EXISTS expires_at TEXT DEFAULT NULL",
                "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS is_pinned INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE contacts ADD COLUMN IF NOT EXISTS is_favorite INTEGER NOT NULL DEFAULT 0",
                "ALTER TABLE channel_posts ADD COLUMN IF NOT EXISTS external_id TEXT DEFAULT ''",
            ):
                try:
                    conn.execute(ddl)
                except Exception:
                    pass

        # Seed Official Verified Owner Account ("Byjr • بيجر الرسمي")
        owner = conn.execute(
            "SELECT id FROM users WHERE is_owner = 1 OR pager_number = ?",
            (OWNER_PAGER_NUMBER,),
        ).fetchone()
        if not owner:
            pw_hash, salt = hash_password(OWNER_DEFAULT_PASSWORD)
            now = utc_now()
            conn.execute(
                """
                INSERT INTO users (
                    pager_number, display_name, password_hash, salt, bio,
                    avatar_url, avatar_color, is_verified, is_owner, settings_json, last_seen, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)
                """,
                (
                    OWNER_PAGER_NUMBER,
                    OWNER_DEFAULT_NAME,
                    pw_hash,
                    salt,
                    "الحساب الرسمي الموثق لمالك تطبيق بيجر (Byjr)",
                    "/assets/logo.jpg",
                    "#0ea5ff",
                    json.dumps(DEFAULT_SETTINGS),
                    now,
                    now,
                ),
            )
        else:
            conn.execute(
                "UPDATE users SET is_verified = 1, is_owner = 1 WHERE id = ?",
                (owner["id"],),
            )

        # Seed Independent Verified "Admin Bot" Account (same Byjr logo, sends welcome & updates)
        bot = conn.execute(
            "SELECT id FROM users WHERE is_bot = 1 OR pager_number = ?",
            (BOT_PAGER_NUMBER,),
        ).fetchone()
        if not bot:
            bot_pw_hash, bot_salt = hash_password(secrets.token_urlsafe(24))
            now = utc_now()
            conn.execute(
                """
                INSERT INTO users (
                    pager_number, display_name, password_hash, salt, bio,
                    avatar_url, avatar_color, is_verified, is_owner, is_bot, settings_json, last_seen, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 1, ?, ?, ?)
                """,
                (
                    BOT_PAGER_NUMBER,
                    BOT_DEFAULT_NAME,
                    bot_pw_hash,
                    bot_salt,
                    "Official Byjr Notifications & Updates Bot • بوت التحديثات والترحيب الرسمي",
                    "/assets/logo.jpg",
                    "#0ea5ff",
                    json.dumps(DEFAULT_SETTINGS),
                    now,
                    now,
                ),
            )
        else:
            conn.execute(
                "UPDATE users SET display_name = ?, avatar_url = '/assets/logo.jpg', is_verified = 1, is_bot = 1 WHERE id = ?",
                (BOT_DEFAULT_NAME, bot["id"]),
            )

        # Seed Official Channel: "زوامل عيسى الليث" owned by the app owner
        owner_row = conn.execute("SELECT id FROM users WHERE is_owner = 1 LIMIT 1").fetchone()
        if owner_row:
            ch = conn.execute("SELECT id FROM channels WHERE title = 'زوامل عيسى الليث' LIMIT 1").fetchone()
            now = utc_now()
            if not ch:
                cur_ch = conn.execute(
                    """
                    INSERT INTO channels (title, description, avatar_url, avatar_color, owner_id, is_verified, created_at)
                    VALUES (?, ?, ?, ?, ?, 1, ?)
                    """,
                    (
                        "زوامل عيسى الليث",
                        "القناة الرسمية لزوامل المنشد عيسى الليث على تطبيق بيجر",
                        "/assets/channel-issa.jpg",
                        "#0ea5ff",
                        owner_row["id"],
                        now,
                    ),
                )
                ch_id = cur_ch.lastrowid
                conn.execute(
                    "INSERT OR IGNORE INTO channel_subscribers (channel_id, user_id, joined_at) VALUES (?, ?, ?)",
                    (ch_id, owner_row["id"], now),
                )
            else:
                ch_id = ch["id"]

            # Permanently auto-seed all real MP3 tracks from zawamel_catalog.json via /api/audio/<asset>
            catalog_file = BASE_DIR / "zawamel_catalog.json"
            if catalog_file.exists():
                try:
                    tracks = json.loads(catalog_file.read_text(encoding="utf-8"))
                    # Upgrade any old direct github URLs to /api/audio/<asset> for proper audio/mpeg streaming
                    old_rows = conn.execute(
                        "SELECT id, media_url FROM channel_posts WHERE channel_id = ? AND media_url LIKE ?",
                        (ch_id, "https://github.com/%"),
                    ).fetchall()
                    for r in old_rows:
                        fname = r["media_url"].rsplit("/", 1)[-1]
                        conn.execute("UPDATE channel_posts SET media_url = ? WHERE id = ?", (f"/api/audio/{fname}", r["id"]))

                    existing_urls = {
                        r["media_url"]
                        for r in conn.execute(
                            "SELECT media_url FROM channel_posts WHERE channel_id = ?", (ch_id,)
                        ).fetchall()
                    }
                    for tr in tracks:
                        raw_url = tr.get("url", "")
                        fname = raw_url.rsplit("/", 1)[-1] if raw_url else ""
                        proxy_url = f"/api/audio/{fname}" if fname else ""
                        title = tr.get("title", "زامل")
                        size = int(tr.get("size", 0) or 0)
                        if proxy_url and proxy_url not in existing_urls:
                            conn.execute(
                                """
                                INSERT INTO channel_posts (channel_id, author_id, post_type, title, content, media_url, media_size, created_at)
                                VALUES (?, ?, 'audio', ?, '', ?, ?, ?)
                                """,
                                (ch_id, owner_row["id"], title, proxy_url, size, now),
                            )
                except Exception:
                    pass

            # Ensure official verified channel "زوامل سالم المسعودي" exists and is seeded with all real MP3s
            ch_salem = conn.execute("SELECT id FROM channels WHERE title = ?", ("زوامل سالم المسعودي",)).fetchone()
            if not ch_salem:
                cur_cs = conn.execute(
                    """
                    INSERT INTO channels (title, description, avatar_url, avatar_color, owner_id, is_verified, created_at)
                    VALUES (?, ?, ?, ?, ?, 1, ?)
                    """,
                    (
                        "زوامل سالم المسعودي",
                        "القناة الرسمية الموثّقة لزوامل المنشد سالم المسعودي على تطبيق بيجر",
                        "/assets/channel-salem.jpg",
                        "#0ea5ff",
                        owner_row["id"],
                        now,
                    ),
                )
                cs_id = cur_cs.lastrowid
                conn.execute(
                    "INSERT OR IGNORE INTO channel_subscribers (channel_id, user_id, joined_at) VALUES (?, ?, ?)",
                    (cs_id, owner_row["id"], now),
                )
            else:
                cs_id = ch_salem["id"]
                conn.execute(
                    "UPDATE channels SET is_verified = 1, avatar_url = ? WHERE id = ?",
                    ("/assets/channel-salem.jpg", cs_id),
                )

            salem_catalog = BASE_DIR / "salem_catalog.json"
            if salem_catalog.exists():
                try:
                    s_tracks = json.loads(salem_catalog.read_text(encoding="utf-8"))
                    s_existing = {
                        r["media_url"]
                        for r in conn.execute(
                            "SELECT media_url FROM channel_posts WHERE channel_id = ?", (cs_id,)
                        ).fetchall()
                    }
                    for tr in s_tracks:
                        proxy_url = tr.get("url", "")
                        title = tr.get("title", "زامل")
                        size = int(tr.get("size", 0) or 0)
                        if proxy_url and proxy_url not in s_existing:
                            conn.execute(
                                """
                                INSERT INTO channel_posts (channel_id, author_id, post_type, title, content, media_url, media_size, created_at)
                                VALUES (?, ?, 'audio', ?, '', ?, ?, ?)
                                """,
                                (cs_id, owner_row["id"], title, proxy_url, size, now),
                            )
                        elif proxy_url:
                            conn.execute(
                                "UPDATE channel_posts SET title = ?, media_size = ? WHERE channel_id = ? AND media_url = ?",
                                (title, size, cs_id, proxy_url),
                            )
                except Exception:
                    pass

            # Ensure official verified channel "قناة المسيرة مباشرة" exists (auto-synced with @almasirah2 on Telegram)
            ch_masirah = conn.execute(
                "SELECT id FROM channels WHERE title IN (?, ?) LIMIT 1",
                ("قناة المسيرة مباشرة", "قناة المسيرة الفضائية"),
            ).fetchone()
            if not ch_masirah:
                cur_cm = conn.execute(
                    """
                    INSERT INTO channels (title, description, avatar_url, avatar_color, owner_id, is_verified, created_at)
                    VALUES (?, ?, ?, ?, ?, 1, ?)
                    """,
                    (
                        "قناة المسيرة مباشرة",
                        "الأخبار العاجلة والتغطية المستمرة لحظة بلحظة — قناة المسيرة مباشرة الرسمية على Byjr",
                        "/assets/channel-masirah.jpg",
                        "#0b2358",
                        owner_row["id"],
                        now,
                    ),
                )
                cm_id = cur_cm.lastrowid
                conn.execute(
                    "INSERT OR IGNORE INTO channel_subscribers (channel_id, user_id, joined_at) VALUES (?, ?, ?)",
                    (cm_id, owner_row["id"], now),
                )
            else:
                conn.execute(
                    "UPDATE channels SET title = ?, is_verified = 1, avatar_url = ? WHERE id = ?",
                    ("قناة المسيرة مباشرة", "/assets/channel-masirah.jpg", ch_masirah["id"]),
                )

            # Ensure official verified channel "قناة المسيرة الفضائية - البث المباشر" exists (auto-synced with @ALMASIRAH_LIVE_YE)
            ch_masirah_live = conn.execute(
                "SELECT id FROM channels WHERE title = ?", ("قناة المسيرة الفضائية - البث المباشر",)
            ).fetchone()
            if not ch_masirah_live:
                cur_cml = conn.execute(
                    """
                    INSERT INTO channels (title, description, avatar_url, avatar_color, owner_id, is_verified, created_at)
                    VALUES (?, ?, ?, ?, ?, 1, ?)
                    """,
                    (
                        "قناة المسيرة الفضائية - البث المباشر",
                        "البث المباشر والتغطيات الحية لقناة المسيرة الفضائية (@ALMASIRAH_LIVE_YE) على تطبيق بيجر",
                        "/assets/channel-masirah-live.jpg",
                        "#b91c1c",
                        owner_row["id"],
                        now,
                    ),
                )
                cml_id = cur_cml.lastrowid
                conn.execute(
                    "INSERT OR IGNORE INTO channel_subscribers (channel_id, user_id, joined_at) VALUES (?, ?, ?)",
                    (cml_id, owner_row["id"], now),
                )
            else:
                conn.execute(
                    "UPDATE channels SET is_verified = 1, avatar_url = ? WHERE id = ?",
                    ("/assets/channel-masirah-live.jpg", ch_masirah_live["id"]),
                )

            # Owner-authorized verified accounts + VIP tiers (New VIP Number Scheme: Gold=22+1s, Green=77+3s, Red=55+repeated)
            # Tier 1: Red | Tier 2: Green | Channels: Blue | Tier 3: Gold VIP | Owner: VIP PREMIUM
            conn.execute(
                "UPDATE users SET is_verified = 1, verified_badge = 'premium', avatar_url = ? WHERE is_owner = 1 OR pager_number = ?",
                ("/assets/logo.jpg?v=2.4.1", OWNER_PAGER_NUMBER),
            )
            vip_upgrades = [
                (["286507072", "777000777"], "221111111", "gold"),       # abas (Public Gold VIP)
                (["584936793", "776666666"], "776666666", "pink"),        # حمودي (Public Pink Diamond VIP)
                (["728465798", "888000888"], "555555555", "red"),        # فتحي (Public Red)
                (["539437962", "555000555"], "773333333", "green"),      # شهاري (Self-only Green)
                (["340576017", "773333330"], "770303030", "green"),      # FR / أبو إبراهيم (Self-only Green + Green Cat)
                (["554040303", "229900666"], "229900666", "gold"),       # الطاهش البطاش (Self-only Gold + Lion VIP)
            ]
            for old_nums, vip_num, badge_color in vip_upgrades:
                has_vip = conn.execute("SELECT id FROM users WHERE pager_number = ?", (vip_num,)).fetchone()
                if not has_vip:
                    for old_num in old_nums:
                        row_old = conn.execute("SELECT id FROM users WHERE pager_number = ?", (old_num,)).fetchone()
                        if row_old:
                            conn.execute(
                                "UPDATE users SET pager_number = ?, is_verified = 1, verified_badge = ? WHERE id = ?",
                                (vip_num, badge_color, row_old["id"]),
                            )
                            break
                else:
                    conn.execute(
                        "UPDATE users SET is_verified = 1, verified_badge = ? WHERE pager_number = ?",
                        (badge_color, vip_num),
                    )
            # Only PUBLIC_VERIFIED_NUMBERS (Owner + 221111111 + 776666666 + 555555555) are exposed to other users;
            # all other restored badges/perks are strictly SELF-ONLY (enforced in API serialization).

            # Ensure official verified channel "برنامج رجال الله" exists (auto-synced audio lessons from @Hassen_Al_hadi)
            ch_rijal = conn.execute(
                "SELECT id FROM channels WHERE title = ?", ("برنامج رجال الله",)
            ).fetchone()
            if not ch_rijal:
                cur_cr = conn.execute(
                    """
                    INSERT INTO channels (title, description, avatar_url, avatar_color, owner_id, is_verified, created_at)
                    VALUES (?, ?, ?, ?, ?, 1, ?)
                    """,
                    (
                        "برنامج رجال الله",
                        "القناة الرسمية لبرنامج رجال الله — الدروس الصوتية اليومية للأستاذ حسن الهادي (@Hassen_Al_hadi)",
                        "/assets/channel-rijal-allah.jpg",
                        "#1e3a4c",
                        owner_row["id"],
                        now,
                    ),
                )
                cr_id = cur_cr.lastrowid
                conn.execute(
                    "INSERT OR IGNORE INTO channel_subscribers (channel_id, user_id, joined_at) VALUES (?, ?, ?)",
                    (cr_id, owner_row["id"], now),
                )
            else:
                conn.execute(
                    "UPDATE channels SET is_verified = 1, avatar_url = ? WHERE id = ?",
                    ("/assets/channel-rijal-allah.jpg", ch_rijal["id"]),
                )

            # Ensure official verified channel "الإعلام الحربي" exists (auto-synced with @MilitaryMediaY on Telegram)
            ch_mil = conn.execute(
                "SELECT id FROM channels WHERE title = ?", ("الإعلام الحربي",)
            ).fetchone()
            if not ch_mil:
                cur_cm = conn.execute(
                    """
                    INSERT INTO channels (title, description, avatar_url, avatar_color, owner_id, is_verified, created_at)
                    VALUES (?, ?, ?, ?, ?, 1, ?)
                    """,
                    (
                        "الإعلام الحربي",
                        "القناة الرسمية للإعلام الحربي اليمني — متابعة فورية ومباشرة للأخبار والبيانات والمرئيات (@MilitaryMediaY)",
                        "/assets/channel-military-media.jpg",
                        "#1f2937",
                        owner_row["id"],
                        now,
                    ),
                )
                cm_id = cur_cm.lastrowid
                conn.execute(
                    "INSERT OR IGNORE INTO channel_subscribers (channel_id, user_id, joined_at) VALUES (?, ?, ?)",
                    (cm_id, owner_row["id"], now),
                )
            else:
                conn.execute(
                    "UPDATE channels SET is_verified = 1, avatar_url = ? WHERE id = ?",
                    ("/assets/channel-military-media.jpg", ch_mil["id"]),
                )

        # Automatic Admin Bot Changelog Broadcast whenever APP_VERSION changes
        ver_row = conn.execute("SELECT value FROM app_meta WHERE key = 'announced_version'").fetchone()
        if not ver_row or ver_row["value"] != APP_VERSION:
            bot_row = conn.execute("SELECT id FROM users WHERE is_bot = 1 LIMIT 1").fetchone()
            if bot_row:
                now = utc_now()
                users_to_notify = conn.execute("SELECT id FROM users WHERE id != ?", (bot_row["id"],)).fetchall()
                for u in users_to_notify:
                    uid = u["id"]
                    existing = conn.execute(
                        """
                        SELECT c.id FROM conversations c
                        JOIN conversation_members m1 ON m1.conversation_id = c.id AND m1.user_id = ?
                        JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.user_id = ?
                        WHERE c.type = 'direct' LIMIT 1
                        """,
                        (bot_row["id"], uid),
                    ).fetchone()
                    if existing:
                        cid = existing["id"]
                        conn.execute("UPDATE conversation_members SET deleted_at = NULL WHERE conversation_id = ?", (cid,))
                    else:
                        cur_c = conn.execute(
                            "INSERT INTO conversations (type, title, avatar_color, created_by, created_at, updated_at) VALUES ('direct', '', '#0ea5ff', ?, ?, ?)",
                            (bot_row["id"], now, now),
                        )
                        cid = cur_c.lastrowid
                        conn.execute("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", (cid, bot_row["id"], now))
                        conn.execute("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", (cid, uid, now))
                    conn.execute(
                        "INSERT INTO messages (conversation_id, sender_id, msg_type, content, created_at) VALUES (?, ?, 'text', ?, ?)",
                        (cid, bot_row["id"], APP_CHANGELOG, now),
                    )
                    conn.execute("UPDATE conversations SET updated_at = ? WHERE id = ?", (now, cid))
            conn.execute(
                "INSERT INTO app_meta (key, value) VALUES ('announced_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (APP_VERSION,),
            )

        # Auto-sync contacts:
        # 1) Every user's number is automatically saved in the Owner's (100000001) contacts.
        # 2) Both Admin Bot (100000000) and Owner (100000001) are automatically saved in every user's contacts.
        owner_u = conn.execute(
            "SELECT id, display_name FROM users WHERE is_owner = 1 OR pager_number = ? LIMIT 1",
            (OWNER_PAGER_NUMBER,),
        ).fetchone()
        bot_u = conn.execute(
            "SELECT id, display_name FROM users WHERE is_bot = 1 OR pager_number = ? LIMIT 1",
            (BOT_PAGER_NUMBER,),
        ).fetchone()
        if owner_u:
            now_c = utc_now()
            all_u = conn.execute("SELECT id, display_name, is_bot FROM users").fetchall()
            for u in all_u:
                uid = u["id"]
                uname = u["display_name"] or "مستخدم Byjr"
                if uid != owner_u["id"]:
                    conn.execute(
                        "INSERT OR IGNORE INTO contacts (owner_id, contact_user_id, saved_name, is_pinned, created_at) VALUES (?, ?, ?, 0, ?)",
                        (owner_u["id"], uid, uname, now_c),
                    )
                    if not u["is_bot"]:
                        conn.execute(
                            "INSERT OR IGNORE INTO contacts (owner_id, contact_user_id, saved_name, is_pinned, created_at) VALUES (?, ?, ?, 1, ?)",
                            (uid, owner_u["id"], owner_u["display_name"] or "Byjr • بيجر الرسمي", now_c),
                        )
                if bot_u and uid != bot_u["id"]:
                    conn.execute(
                        "INSERT OR IGNORE INTO contacts (owner_id, contact_user_id, saved_name, is_pinned, created_at) VALUES (?, ?, ?, 1, ?)",
                        (uid, bot_u["id"], bot_u["display_name"] or "Admin Bot", now_c),
                    )

        # Rename legacy self-chat title to "مراسلة نفسك" for all users
        conn.execute("UPDATE conversations SET title = 'مراسلة نفسك' WHERE type = 'self'")

        if USE_POSTGRES:
            conn.execute("ALTER TABLE anime_items ADD COLUMN IF NOT EXISTS scenes_json TEXT DEFAULT '[]'")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS push_subscriptions (
                    id SERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    endpoint TEXT UNIQUE NOT NULL,
                    p256dh TEXT NOT NULL,
                    auth TEXT NOT NULL,
                    user_agent TEXT DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """
            )
        else:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS push_subscriptions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    endpoint TEXT UNIQUE NOT NULL,
                    p256dh TEXT NOT NULL,
                    auth TEXT NOT NULL,
                    user_agent TEXT DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """
            )

        conn.commit()
    finally:
        conn.close()

    # Run anime catalog sync asynchronously (hash-gated) so Render binds port 8080 in < 1s!
    cat_file = Path(__file__).resolve().parent / "local_anime_catalog.json"
    if cat_file.exists():
        import threading
        def _bg_sync_anime():
            try:
                raw_bytes = cat_file.read_bytes()
                cat_hash = hashlib.sha256(raw_bytes).hexdigest()[:16]
                c2 = get_conn()
                try:
                    prev = c2.execute("SELECT value FROM app_meta WHERE key = 'anime_catalog_hash'").fetchone()
                    if prev and prev["value"] == cat_hash:
                        return
                    local_cat = json.loads(raw_bytes.decode("utf-8"))
                    if not local_cat:
                        return
                    valid_titles = {c["title"] for c in local_cat}
                    existing_all = c2.execute("SELECT id, title FROM anime_items").fetchall()
                    for row_ex in existing_all:
                        if row_ex["title"] not in valid_titles:
                            c2.execute("DELETE FROM anime_items WHERE id = ?", (row_ex["id"],))
                    now_loc = utc_now()
                    for c_item in local_cat:
                        ex = c2.execute("SELECT id FROM anime_items WHERE title = ? LIMIT 1", (c_item["title"],)).fetchone()
                        sc_json = json.dumps(c_item.get("scenes") or [])
                        if ex:
                            aid = ex["id"]
                            c2.execute(
                                """
                                UPDATE anime_items
                                SET title_en = ?, poster_url = ?, banner_url = ?, synopsis = ?,
                                    item_type = ?, category = ?, year = ?, rating = ?,
                                    has_sub = ?, has_dub = ?, scenes_json = ?, is_featured = 1
                                WHERE id = ?
                                """,
                                (
                                    c_item["title_en"], c_item["poster_url"], c_item["banner_url"], c_item["synopsis"],
                                    c_item["item_type"], c_item["category"], c_item["year"], c_item["rating"],
                                    1 if c_item.get("has_sub", True) else 0, 1 if c_item.get("has_dub", False) else 0,
                                    sc_json, aid,
                                ),
                            )
                        else:
                            cur_a = c2.execute(
                                """
                                INSERT INTO anime_items (
                                    title, title_en, poster_url, banner_url, synopsis, item_type, category,
                                    year, rating, has_sub, has_dub, trailer_url, scenes_json, mal_id, is_featured, created_at
                                )
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 0, 1, ?)
                                """,
                                (
                                    c_item["title"], c_item["title_en"], c_item["poster_url"], c_item["banner_url"],
                                    c_item["synopsis"], c_item["item_type"], c_item["category"], c_item["year"],
                                    c_item["rating"], 1 if c_item.get("has_sub", True) else 0,
                                    1 if c_item.get("has_dub", False) else 0, sc_json, now_loc,
                                ),
                            )
                            aid = cur_a.lastrowid
                        ep_list_cat = c_item.get("episodes") or []
                        ep_vers = {str(e.get("version_type") or "sub") for e in ep_list_cat}
                        has_both_vers = ("sub" in ep_vers and "dub" in ep_vers)
                        for ep in ep_list_cat:
                            if has_both_vers:
                                ex_ep = c2.execute(
                                    "SELECT id FROM anime_episodes WHERE anime_id = ? AND season_num = ? AND episode_num = ? AND version_type = ? LIMIT 1",
                                    (aid, ep["season_num"], ep["episode_num"], ep["version_type"]),
                                ).fetchone()
                            else:
                                ex_ep = c2.execute(
                                    "SELECT id FROM anime_episodes WHERE anime_id = ? AND season_num = ? AND episode_num = ? LIMIT 1",
                                    (aid, ep["season_num"], ep["episode_num"]),
                                ).fetchone()
                            if not ex_ep:
                                c2.execute(
                                    """
                                    INSERT INTO anime_episodes (
                                        anime_id, season_num, episode_num, title, version_type, video_url,
                                        duration_text, downloadable, file_size, created_at
                                    )
                                    VALUES (?, ?, ?, ?, ?, ?, '', 1, ?, ?)
                                    """,
                                    (
                                        aid, ep["season_num"], ep["episode_num"], ep["title"],
                                        ep["version_type"], ep["video_url"], int(ep.get("file_size") or 0), now_loc,
                                    ),
                                )
                            else:
                                c2.execute(
                                    "UPDATE anime_episodes SET video_url = ?, title = ?, version_type = ?, file_size = ? WHERE id = ? AND video_url LIKE ?",
                                    (ep["video_url"], ep["title"], ep["version_type"], int(ep.get("file_size") or 0), ex_ep["id"], "http://127.0.0.1:8765%"),
                                )
                    c2.execute(
                        "INSERT INTO app_meta (key, value) VALUES ('anime_catalog_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (cat_hash,),
                    )
                    c2.commit()
                finally:
                    c2.close()
            except Exception:
                pass
        threading.Thread(target=_bg_sync_anime, daemon=True).start()


def hash_password(password: str, salt: str | None = None) -> tuple[str, str]:
    if salt is None:
        salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return dk.hex(), salt


def verify_password(password: str, password_hash: str, salt: str) -> bool:
    computed, _ = hash_password(password, salt)
    return secrets.compare_digest(computed, password_hash)


def _is_vip_pattern(num: str) -> bool:
    """Reserve VIP / special / repeated-digit numbers exclusively for the app owner."""
    if num == OWNER_PAGER_NUMBER or num.startswith("100"):
        return True
    # Reject any consecutive identical digits (e.g., 00, 11, 22, 44, 77, 99)
    for i in range(len(num) - 1):
        if num[i] == num[i + 1]:
            return True
    # Reject numbers where any digit repeats more than twice overall
    if any(num.count(d) > 2 for d in set(num)):
        return True
    # Reject obvious sequential runs (e.g., 1234, 4321, 5678)
    for seq in ("0123", "1234", "2345", "3456", "4567", "5678", "6789", "9876", "8765", "7654", "6543", "5432", "4321", "3210"):
        if seq in num:
            return True
    return False


def generate_unique_9_digit_number(conn: sqlite3.Connection) -> str:
    for _ in range(500):
        # Normal random 9-digit number between 200000000 and 999999999 (no consecutive repeats, no VIP patterns)
        num = str(secrets.randbelow(800_000_000) + 200_000_000)
        if _is_vip_pattern(num):
            continue
        row = conn.execute("SELECT id FROM users WHERE pager_number = ?", (num,)).fetchone()
        if row is None:
            return num
    raise RuntimeError("Could not generate unique 9-digit number")


def parse_settings(settings_json: str) -> dict:
    try:
        data = json.loads(settings_json or "{}")
    except Exception:
        data = {}
    merged = dict(DEFAULT_SETTINGS)
    merged.update(data)
    return merged


def user_to_public(row: sqlite3.Row, include_settings: bool = False, online_ids: set[int] | None = None) -> dict:
    uid = row["id"]
    is_online = bool(online_ids and uid in online_ids)
    out = {
        "id": uid,
        "pager_number": row["pager_number"],
        "username": (row["username"] or "") if "username" in row.keys() else "",
        "display_name": row["display_name"],
        "bio": row["bio"] or "",
        "avatar_url": row["avatar_url"] or "",
        "avatar_color": row["avatar_color"] or "#0ea5ff",
        "is_verified": bool(row["is_verified"]) if "is_verified" in row.keys() else False,
        "verified_badge": (row["verified_badge"] or ("blue" if row["is_verified"] else "")) if "verified_badge" in row.keys() else ("blue" if ("is_verified" in row.keys() and row["is_verified"]) else ""),
        "early_access": ((row["verified_badge"] or "") == "gold") if "verified_badge" in row.keys() else False,
        "is_owner": bool(row["is_owner"]) if "is_owner" in row.keys() else False,
        "is_bot": bool(row["is_bot"]) if "is_bot" in row.keys() else False,
        "e2ee_public_key": (row["e2ee_public_key"] or "") if "e2ee_public_key" in row.keys() else "",
        "last_seen": row["last_seen"],
        "is_online": is_online,
        "created_at": row["created_at"],
    }
    if include_settings:
        out["settings"] = parse_settings(row["settings_json"])
    return out
