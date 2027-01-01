import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import html as html_mod
import json
import mimetypes
import os
import re
import secrets
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Optional

from fastapi import (
    Depends,
    FastAPI,
    File,
    Form,
    Header,
    HTTPException,
    Query,
    Request,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .database import (
    APP_VERSION,
    AVATAR_COLORS,
    BOT_PAGER_NUMBER,
    OWNER_PAGER_NUMBER,
    DEFAULT_SETTINGS,
    RELEASES_DIR,
    UPLOAD_DIR,
    create_signed_token,
    decrypt_db_text,
    encrypt_db_text,
    generate_unique_9_digit_number,
    get_conn,
    hash_password,
    init_db,
    parse_settings,
    user_to_public,
    utc_now,
    verify_password,
    verify_signed_token,
)

init_db()

app = FastAPI(title="بيجر (Pager) Real-Time Messaging & Calling API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def no_cache_app_assets(request: Request, call_next):
    response = await call_next(request)
    p = request.url.path
    if p in {"/", "/app", "/download", "/sw.js", "/manifest.json"} or p.endswith((".js", ".css")):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    if p == "/sw.js":
        response.headers["Service-Worker-Allowed"] = "/"
    # Defense-in-depth security headers (HSTS, anti-sniff, clickjacking & location privacy)
    response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Permissions-Policy"] = "geolocation=()"
    return response

def _persist_upload_blob(fname: str, raw: bytes, content_type: str = "") -> None:
    """Save uploaded media to both local disk AND PostgreSQL media_blobs (up to 18 MB) so media survives Render restarts!"""
    (UPLOAD_DIR / fname).write_bytes(raw)
    if len(raw) > 18 * 1024 * 1024:
        return
    import base64
    mime = (content_type or mimetypes.guess_type(fname)[0] or "application/octet-stream").split(";")[0].strip()
    conn = get_conn()
    try:
        conn.execute(
            """
            INSERT INTO media_blobs (filename, mime_type, data_b64, size_bytes, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(filename) DO UPDATE SET mime_type = excluded.mime_type, data_b64 = excluded.data_b64, size_bytes = excluded.size_bytes
            """,
            (fname, mime, base64.b64encode(raw).decode("ascii"), len(raw), utc_now()),
        )
        conn.commit()
    except Exception:
        pass
    finally:
        conn.close()


@app.get("/uploads/{fname}")
def serve_uploaded_media(fname: str, request: Request, download: int = Query(default=0), name: str = Query(default="")):
    """Serve uploaded photos/videos/voice notes with proper MIME type + HTTP 206 Range seeking + PostgreSQL persistence."""
    if not re.fullmatch(r"[A-Za-z0-9._-]+", fname):
        raise HTTPException(status_code=400, detail="Invalid filename")
    fpath = UPLOAD_DIR / fname
    raw: bytes | None = None
    mime = (mimetypes.guess_type(fname)[0] or "application/octet-stream")
    if fname.lower().endswith(".mp4"):
        mime = "video/mp4"
    elif fname.lower().endswith(".webm"):
        mime = "audio/webm" if fname.startswith("voice_") else "video/webm"
    elif fname.lower().endswith(".ogg"):
        mime = "audio/ogg"
    elif fname.lower().endswith(".mp3"):
        mime = "audio/mpeg"
    elif fname.lower().endswith((".jpg", ".jpeg")):
        mime = "image/jpeg"
    elif fname.lower().endswith(".png"):
        mime = "image/png"

    if fpath.exists():
        raw = fpath.read_bytes()
    else:
        import base64
        conn = get_conn()
        try:
            row = conn.execute("SELECT mime_type, data_b64 FROM media_blobs WHERE filename = ?", (fname,)).fetchone()
            if row and row["data_b64"]:
                raw = base64.b64decode(row["data_b64"])
                if row["mime_type"]:
                    mime = row["mime_type"]
                try:
                    fpath.write_bytes(raw)
                except Exception:
                    pass
        finally:
            conn.close()

    if raw is None:
        raise HTTPException(status_code=404, detail="الملف غير موجود")

    total = len(raw)
    range_hdr = request.headers.get("range", "")
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=86400",
    }
    if download:
        clean_dl = re.sub(r'[\\/:*?"<>|]+', "", (name or fname).strip()) or fname
        encoded_dl = urllib.parse.quote(clean_dl)
        headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{encoded_dl}"
        headers["Content-Length"] = str(total)
        return StreamingResponse(iter([raw]), status_code=200, media_type=mime, headers=headers)
    if range_hdr.startswith("bytes=") and total > 0:
        parts = range_hdr[6:].split("-", 1)
        start = int(parts[0]) if parts[0].isdigit() else 0
        end = min(int(parts[1]), total - 1) if (len(parts) > 1 and parts[1].isdigit()) else total - 1
        if start > end or start >= total:
            start, end = 0, total - 1
        chunk = raw[start : end + 1]
        headers["Content-Range"] = f"bytes {start}-{end}/{total}"
        headers["Content-Length"] = str(len(chunk))
        return StreamingResponse(iter([chunk]), status_code=206, media_type=mime, headers=headers)

    headers["Content-Length"] = str(total)
    return StreamingResponse(iter([raw]), status_code=200, media_type=mime, headers=headers)


WEB_DIR = Path(__file__).resolve().parent.parent / "web-capacitor" / "www"


# ---------------------------------------------------------------------------
# WebSocket Connection Manager (supports multiple devices per user!)
# ---------------------------------------------------------------------------
class ConnectionManager:
    def __init__(self) -> None:
        self.user_sockets: dict[int, set[WebSocket]] = {}

    async def connect(self, user_id: int, ws: WebSocket) -> None:
        await ws.accept()
        self.user_sockets.setdefault(user_id, set()).add(ws)
        await self.broadcast_presence(user_id, True)

    async def disconnect(self, user_id: int, ws: WebSocket) -> None:
        sockets = self.user_sockets.get(user_id)
        if sockets and ws in sockets:
            sockets.remove(ws)
            if not sockets:
                self.user_sockets.pop(user_id, None)
                conn = get_conn()
                try:
                    conn.execute("UPDATE users SET last_seen = ? WHERE id = ?", (utc_now(), user_id))
                    conn.commit()
                finally:
                    conn.close()
                await self.broadcast_presence(user_id, False)

    def online_user_ids(self) -> set[int]:
        return set(self.user_sockets.keys())

    async def send_to_user(self, user_id: int, payload: dict[str, Any]) -> None:
        sockets = list(self.user_sockets.get(user_id, []))
        dead: list[WebSocket] = []
        for ws in sockets:
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            await self.disconnect(user_id, ws)

    async def send_to_users(self, user_ids: list[int], payload: dict[str, Any]) -> None:
        for uid in set(user_ids):
            await self.send_to_user(uid, payload)

    async def broadcast_all(self, payload: dict[str, Any]) -> None:
        for uid in list(self.user_sockets.keys()):
            await self.send_to_user(uid, payload)

    async def broadcast_presence(self, user_id: int, is_online: bool) -> None:
        payload = {
            "event": "presence",
            "user_id": user_id,
            "is_online": is_online,
            "last_seen": utc_now(),
        }
        for uid in list(self.user_sockets.keys()):
            if uid != user_id:
                await self.send_to_user(uid, payload)


manager = ConnectionManager()


# ---------------------------------------------------------------------------
# Pydantic Models
# ---------------------------------------------------------------------------
class RegisterReq(BaseModel):
    display_name: str = Field(..., min_length=2, max_length=60)
    password: str = Field(..., min_length=4, max_length=128)
    device_name: str = "Web / Mobile"


class RestoreSessionReq(BaseModel):
    token: str
    pager_number: str
    display_name: str
    password: Optional[str] = None
    bio: str = ""
    avatar_color: str = "#0ea5ff"
    settings: Optional[dict[str, Any]] = None
    contacts: list[dict[str, str]] = Field(default_factory=list)


class LoginReq(BaseModel):
    pager_number: str = Field(..., min_length=9, max_length=15)
    password: str = Field(..., min_length=1, max_length=128)
    device_name: str = "Web / Mobile"


class ProfileUpdateReq(BaseModel):
    display_name: Optional[str] = None
    bio: Optional[str] = None
    avatar_color: Optional[str] = None
    settings: Optional[dict[str, Any]] = None
    current_password: Optional[str] = None
    new_password: Optional[str] = None


class ContactCreateReq(BaseModel):
    saved_name: str = Field(..., min_length=1, max_length=60)
    pager_number: str = Field(..., min_length=9, max_length=15)


class DirectChatReq(BaseModel):
    pager_number: Optional[str] = None
    target_user_id: Optional[int] = None


class GroupChatReq(BaseModel):
    title: str = Field(..., min_length=2, max_length=80)
    member_numbers: list[str] = Field(default_factory=list)
    member_ids: list[int] = Field(default_factory=list)


class BulkDeleteChatsReq(BaseModel):
    conversation_ids: list[int] = Field(default_factory=list)
    delete_all: bool = False


class BulkDeleteMessagesReq(BaseModel):
    message_ids: list[int] = Field(default_factory=list)
    scope: str = Field(default="everyone")  # "me" | "everyone"


class ReactionReq(BaseModel):
    emoji: str = Field(..., min_length=1, max_length=16)


class ChannelTextPostReq(BaseModel):
    title: str = Field(default="", max_length=160)
    content: str = Field(..., min_length=1, max_length=4000)


class ResolveTicketReq(BaseModel):
    resolution_note: str = Field(..., min_length=2, max_length=4000)


class OwnerBroadcastReq(BaseModel):
    content: str = Field(..., min_length=1, max_length=4000)
    include_download_link: bool = False
    msg_type: str = Field(default="text", max_length=20)
    media_url: str = Field(default="", max_length=1000)


class TextMessageReq(BaseModel):
    content: str = Field(..., min_length=1, max_length=4000)
    reply_to_id: Optional[int] = None
    is_forwarded: bool = False


class EditMessageReq(BaseModel):
    content: str = Field(..., min_length=1, max_length=4000)


class ForwardMessageReq(BaseModel):
    target_conversation_id: int


class DisappearReq(BaseModel):
    seconds: int = Field(default=0, ge=0, le=2592000)


class ScheduleMessageReq(BaseModel):
    content: str = Field(..., min_length=1, max_length=4000)
    send_at: str


class StoryTextReq(BaseModel):
    content: str = Field(..., min_length=1, max_length=500)
    bg_color: str = Field(default="#0ea5ff")


class StoryReactReq(BaseModel):
    emoji: str = Field(default="")
    reply_text: str = Field(default="", max_length=500)


class UsernameReq(BaseModel):
    username: str = Field(..., min_length=3, max_length=24)


class CallStartReq(BaseModel):
    target_pager_number: Optional[str] = None
    target_user_id: Optional[int] = None
    conversation_id: Optional[int] = None
    call_type: str = Field(default="audio")


class CallStatusReq(BaseModel):
    status: str
    duration_seconds: int = 0


# ---------------------------------------------------------------------------
# Helpers & Auth Dependency
# ---------------------------------------------------------------------------
ARABIC_DIGITS_MAP = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")


def clean_number(raw: str) -> str:
    normalized = (raw or "").translate(ARABIC_DIGITS_MAP)
    return re.sub(r"\D+", "", normalized)


def get_user_by_token(token: str) -> Optional[sqlite3.Row]:
    if not token:
        return None
    conn = get_conn()
    try:
        # 1. Check active sessions table first
        row = conn.execute(
            """
            SELECT u.* FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token = ?
            """,
            (token,),
        ).fetchone()
        if row:
            return row

        # 2. Fallback to persistent HMAC-signed token (survives Render restarts/updates & VIP number upgrades!)
        pager_number = verify_signed_token(token)
        if pager_number:
            vip_alias = {
                "286507072": "221111111",
                "777000777": "221111111",
                "539437962": "773333333",
                "555000555": "773333333",
                "340576017": "770303030",
                "773333330": "770303030",
                "584936793": "776666666",
                "728465798": "555555555",
                "888000888": "555555555",
            }
            lookup_num = vip_alias.get(pager_number, pager_number)
            user = conn.execute("SELECT * FROM users WHERE pager_number = ? OR pager_number = ?", (lookup_num, pager_number)).fetchone()
            if user:
                conn.execute(
                    "INSERT OR IGNORE INTO sessions (token, user_id, device_name, created_at) VALUES (?, ?, 'Persistent Device', ?)",
                    (token, user["id"], utc_now()),
                )
                conn.commit()
                return user
        return None
    finally:
        conn.close()


PUBLIC_VERIFIED_NUMBERS = frozenset({OWNER_PAGER_NUMBER, "221111111", "776666666", "555555555"})


def _visible_badge_for_viewer(
    target_pager: str,
    target_is_verified: bool,
    target_badge: str,
    target_id: int,
    viewer_id: int,
    target_is_owner: bool = False,
) -> tuple[bool, str]:
    pn = str(target_pager or "").strip()
    badge = str(target_badge or "").strip().lower()
    if target_is_owner or pn == OWNER_PAGER_NUMBER:
        return True, badge or "premium"
    if not target_is_verified and not badge:
        return False, ""
    # Always visible to everyone for the 3 publicly verified accounts (+ Owner)
    if pn in PUBLIC_VERIFIED_NUMBERS:
        return True, badge or "blue"
    # Self-only visibility: visible ONLY to the user themselves!
    if viewer_id and target_id and int(viewer_id) == int(target_id):
        return True, badge or "green"
    return False, ""


def get_user_vip_tier(user_row) -> str:
    keys = user_row.keys() if hasattr(user_row, "keys") else []
    if "is_owner" in keys and user_row["is_owner"]:
        return "premium"
    b = (user_row["verified_badge"] or "").lower() if "verified_badge" in keys else ""
    if b in {"premium", "gold", "green", "red"}:
        return b
    return "standard"


def get_tier_limits(user_row) -> dict[str, Any]:
    tier = get_user_vip_tier(user_row)
    if tier == "premium":
        return {"tier": "premium", "max_upload_mb": 500, "max_pins": 999, "story_viewers": True, "stealth": True, "auto_reply": True, "early_access": True}
    if tier == "gold":
        return {"tier": "gold", "max_upload_mb": 300, "max_pins": 999, "story_viewers": True, "stealth": True, "auto_reply": True, "early_access": True}
    if tier == "green":
        return {"tier": "green", "max_upload_mb": 200, "max_pins": 999, "story_viewers": True, "stealth": True, "auto_reply": True, "early_access": False}
    if tier == "red":
        return {"tier": "red", "max_upload_mb": 150, "max_pins": 5, "story_viewers": True, "stealth": False, "auto_reply": False, "early_access": False}
    return {"tier": "standard", "max_upload_mb": 100, "max_pins": 2, "story_viewers": False, "stealth": False, "auto_reply": False, "early_access": False}


APP_LOCK_MESSAGE = "قام صاحب التطبيق هذا المذهل بإغلاقه"
_APP_LOCK_CACHE: dict[str, Any] = {"val": None, "ts": 0.0}


def is_app_locked(conn: Optional[sqlite3.Connection] = None) -> bool:
    now_ts = time.time()
    if _APP_LOCK_CACHE["val"] is not None and (now_ts - float(_APP_LOCK_CACHE["ts"])) < 5.0:
        return bool(_APP_LOCK_CACHE["val"])
    own_conn = conn is None
    c = get_conn() if own_conn else conn
    try:
        row = c.execute("SELECT value FROM app_meta WHERE key = 'app_locked'").fetchone()
        if not row:
            # Default to locked per owner instruction
            locked = True
        else:
            locked = str(row["value"] or "").strip() not in ("0", "false", "no", "")
        _APP_LOCK_CACHE["val"] = locked
        _APP_LOCK_CACHE["ts"] = now_ts
        return locked
    except Exception:
        return True
    finally:
        if own_conn:
            c.close()


def set_app_locked(conn: sqlite3.Connection, locked: bool) -> None:
    conn.execute(
        "INSERT INTO app_meta (key, value) VALUES ('app_locked', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        ("1" if locked else "0",),
    )
    conn.commit()
    _APP_LOCK_CACHE["val"] = bool(locked)
    _APP_LOCK_CACHE["ts"] = time.time()


def current_user(authorization: Optional[str] = Header(default=None)) -> sqlite3.Row:
    if not authorization:
        raise HTTPException(status_code=401, detail="يرجى تسجيل الدخول أولاً")
    token = authorization.replace("Bearer ", "").strip()
    user = get_user_by_token(token)
    if not user:
        raise HTTPException(status_code=401, detail="انتهت صلاحية الجلسة، يرجى تسجيل الدخول مجدداً")
    if is_app_locked() and not user["is_owner"]:
        raise HTTPException(status_code=423, detail=APP_LOCK_MESSAGE)
    return user


def is_blocked_between(conn: sqlite3.Connection, uid1: int, uid2: int) -> tuple[bool, bool]:
    """Returns (uid1_blocked_uid2, uid2_blocked_uid1)."""
    r1 = conn.execute(
        "SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?", (uid1, uid2)
    ).fetchone()
    r2 = conn.execute(
        "SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?", (uid2, uid1)
    ).fetchone()
    return bool(r1), bool(r2)


def get_or_create_self_chat(conn: sqlite3.Connection, user_id: int) -> int:
    row = conn.execute(
        "SELECT id FROM conversations WHERE type = 'self' AND created_by = ?", (user_id,)
    ).fetchone()
    now = utc_now()
    if row:
        conv_id = row["id"]
        conn.execute(
            "UPDATE conversation_members SET deleted_at = NULL WHERE conversation_id = ? AND user_id = ?",
            (conv_id, user_id),
        )
        conn.commit()
        return conv_id
    cur = conn.execute(
        """
        INSERT INTO conversations (type, title, avatar_color, created_by, created_at, updated_at)
        VALUES ('self', 'مراسلة نفسك', '#3b82f6', ?, ?, ?)
        """,
        (user_id, now, now),
    )
    conv_id = cur.lastrowid
    conn.execute(
        """
        INSERT INTO conversation_members (conversation_id, user_id, role, joined_at)
        VALUES (?, ?, 'owner', ?)
        """,
        (conv_id, user_id, now),
    )
    conn.commit()
    return conv_id


def get_contact_name_map(conn: sqlite3.Connection, owner_id: int) -> dict[int, str]:
    # Always show every user's own chosen display_name (custom contact renaming disabled)
    return {}


def serialize_message(conn: sqlite3.Connection, msg_row: sqlite3.Row, viewer_id: int) -> dict[str, Any]:
    sender = conn.execute(
        "SELECT id, pager_number, display_name, avatar_color, avatar_url FROM users WHERE id = ?",
        (msg_row["sender_id"],),
    ).fetchone()
    ustate = conn.execute(
        "SELECT is_starred FROM message_user_state WHERE message_id = ? AND user_id = ?",
        (msg_row["id"], viewer_id),
    ).fetchone()
    rx_rows = conn.execute(
        "SELECT emoji, user_id FROM message_reactions WHERE message_id = ?",
        (msg_row["id"],),
    ).fetchall()
    rx_map: dict[str, dict[str, Any]] = {}
    for r in rx_rows:
        em = r["emoji"]
        if em not in rx_map:
            rx_map[em] = {"emoji": em, "count": 0, "reacted_by_me": False}
        rx_map[em]["count"] += 1
        if r["user_id"] == viewer_id:
            rx_map[em]["reacted_by_me"] = True

    reply_preview = None
    r_id = msg_row["reply_to_id"] if "reply_to_id" in msg_row.keys() else None
    if r_id:
        r_row = conn.execute(
            "SELECT m.id, m.content, m.msg_type, u.display_name FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.id = ?",
            (r_id,),
        ).fetchone()
        if r_row:
            r_raw = decrypt_db_text(r_row["content"] or "")
            r_txt = r_raw or (
                "🎤 رسالة صوتية" if r_row["msg_type"] == "voice"
                else "🖼️ صورة" if r_row["msg_type"] == "image"
                else "🎬 فيديو" if r_row["msg_type"] == "video"
                else "رسالة"
            )
            reply_preview = {
                "id": r_row["id"],
                "sender_name": r_row["display_name"] or "مستخدم",
                "snippet": r_txt[:90],
            }

    is_mine = msg_row["sender_id"] == viewer_id
    receipt_status = "sent"
    if is_mine:
        try:
            peers_m = conn.execute(
                "SELECT user_id, last_delivered_msg_id, last_read_msg_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?",
                (msg_row["conversation_id"], viewer_id),
            ).fetchall()
            online_now = manager.online_user_ids()
            mid_int = int(msg_row["id"])
            if any(int(pm["last_read_msg_id"] or 0) >= mid_int for pm in peers_m):
                receipt_status = "read"
            elif any(int(pm["last_delivered_msg_id"] or 0) >= mid_int or int(pm["user_id"]) in online_now for pm in peers_m):
                receipt_status = "delivered"
        except Exception:
            receipt_status = "sent"

    return {
        "id": msg_row["id"],
        "conversation_id": msg_row["conversation_id"],
        "sender_id": msg_row["sender_id"],
        "sender_name": sender["display_name"] if sender else "مستخدم",
        "sender_number": sender["pager_number"] if sender else "",
        "sender_avatar_color": sender["avatar_color"] if sender else "#0ea5ff",
        "msg_type": msg_row["msg_type"],
        "content": decrypt_db_text(msg_row["content"] or ""),
        "media_url": msg_row["media_url"],
        "media_size": msg_row["media_size"],
        "media_duration": msg_row["media_duration"],
        "is_pinned": bool(msg_row["is_pinned"]) if "is_pinned" in msg_row.keys() else False,
        "is_starred": bool(ustate["is_starred"]) if ustate else False,
        "reply_to_id": r_id,
        "reply_preview": reply_preview,
        "edited_at": msg_row["edited_at"] if "edited_at" in msg_row.keys() else None,
        "is_forwarded": bool(msg_row["is_forwarded"]) if "is_forwarded" in msg_row.keys() else False,
        "expires_at": msg_row["expires_at"] if "expires_at" in msg_row.keys() else None,
        "reactions": list(rx_map.values()),
        "created_at": msg_row["created_at"],
        "is_mine": is_mine,
        "receipt_status": receipt_status,
    }


def serialize_conversation(
    conn: sqlite3.Connection, conv_row: sqlite3.Row, viewer_id: int, contact_map: dict[int, str]
) -> dict[str, Any]:
    conv_id = conv_row["id"]
    ctype = conv_row["type"]
    online_ids = manager.online_user_ids()

    members_rows = conn.execute(
        """
        SELECT u.id, u.pager_number, u.display_name, u.avatar_color, u.avatar_url, u.last_seen, u.is_verified, u.verified_badge, u.is_bot, u.e2ee_public_key, u.settings_json, cm.role
        FROM conversation_members cm
        JOIN users u ON u.id = cm.user_id
        WHERE cm.conversation_id = ?
        """,
        (conv_id,),
    ).fetchall()

    members = []
    for m in members_rows:
        m_badge_raw = (m["verified_badge"] or ("blue" if m["is_verified"] else "")) if "verified_badge" in m.keys() else ""
        m_is_v, m_badge = _visible_badge_for_viewer(
            m["pager_number"], bool(m["is_verified"]), m_badge_raw, int(m["id"]), int(viewer_id),
            target_is_owner=(str(m["pager_number"] or "") == OWNER_PAGER_NUMBER),
        )
        m_set = parse_settings(m["settings_json"]) if "settings_json" in m.keys() else {}
        hide_on = bool(m_set.get("hide_online")) and (str(m_badge_raw).lower() in {"green", "gold"})
        members.append(
            {
                "id": m["id"],
                "pager_number": m["pager_number"],
                "display_name": contact_map.get(m["id"], m["display_name"]),
                "original_name": m["display_name"],
                "avatar_color": m["avatar_color"],
                "avatar_url": m["avatar_url"],
                "is_verified": m_is_v,
                "verified_badge": m_badge,
                "is_bot": bool(m["is_bot"]) if "is_bot" in m.keys() else False,
                "e2ee_public_key": (m["e2ee_public_key"] or "") if "e2ee_public_key" in m.keys() else "",
                "is_online": False if hide_on else (m["id"] in online_ids),
                "last_seen": "" if hide_on else m["last_seen"],
                "role": m["role"],
            }
        )

    last_msg_row = conn.execute(
        "SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1", (conv_id,)
    ).fetchone()

    last_msg = None
    if last_msg_row:
        preview = decrypt_db_text(last_msg_row["content"] or "")
        if last_msg_row["msg_type"] == "voice":
            preview = "🎤 رسالة صوتية"
        elif last_msg_row["msg_type"] == "image":
            preview = "📷 صورة"
        elif last_msg_row["msg_type"] == "video":
            preview = "🎬 فيديو"
        last_msg = {
            "id": last_msg_row["id"],
            "msg_type": last_msg_row["msg_type"],
            "preview": preview,
            "created_at": last_msg_row["created_at"],
            "sender_id": last_msg_row["sender_id"],
        }

    title = conv_row["title"]
    subtitle = ""
    avatar_color = conv_row["avatar_color"]
    avatar_url = ""
    peer = None
    is_online = False
    is_blocked = False

    if ctype == "self":
        me_m = next((m for m in members if m["id"] == viewer_id), None)
        peer = me_m
        title = "مراسلة نفسك"
        subtitle = "مساحتك الخاصة للملاحظات والملفات"
        avatar_color = (me_m["avatar_color"] if me_m else "#3b82f6")
        avatar_url = (me_m["avatar_url"] if me_m else "")
        is_online = True
    elif ctype == "direct":
        other = next((m for m in members if m["id"] != viewer_id), None)
        if other:
            peer = other
            title = other["display_name"]
            subtitle = other["pager_number"]
            avatar_color = other["avatar_color"]
            avatar_url = other["avatar_url"]
            is_online = other["is_online"]
            b1, _ = is_blocked_between(conn, viewer_id, other["id"])
            is_blocked = b1
    elif ctype == "group":
        subtitle = f"{len(members)} أعضاء"

    my_mem = conn.execute(
        "SELECT is_pinned, last_read_msg_id FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
        (conv_id, viewer_id),
    ).fetchone()
    is_pinned = bool(my_mem["is_pinned"]) if my_mem and "is_pinned" in my_mem.keys() else False
    last_read_id = int(my_mem["last_read_msg_id"] or 0) if my_mem and "last_read_msg_id" in my_mem.keys() else 0
    unread_count = 0
    if ctype != "self":
        try:
            ur = conn.execute(
                """
                SELECT COUNT(*) AS cnt FROM messages m
                WHERE m.conversation_id = ? AND m.id > ? AND m.sender_id != ?
                  AND m.id NOT IN (SELECT message_id FROM message_user_state WHERE user_id = ? AND is_deleted_for_me = 1)
                """,
                (conv_id, last_read_id, viewer_id, viewer_id),
            ).fetchone()
            unread_count = int(ur["cnt"] or 0) if ur else 0
        except Exception:
            unread_count = 0

    return {
        "id": conv_id,
        "type": ctype,
        "title": title,
        "subtitle": subtitle,
        "avatar_color": avatar_color,
        "avatar_url": avatar_url,
        "is_verified": bool(peer and peer.get("is_verified")),
        "verified_badge": (peer.get("verified_badge") or "") if peer else "",
        "is_pinned": is_pinned,
        "is_online": is_online,
        "is_blocked": is_blocked,
        "unread_count": unread_count,
        "peer": peer,
        "members": members,
        "last_message": last_msg,
        "updated_at": conv_row["updated_at"],
    }


def send_admin_bot_message_sync(
    conn: sqlite3.Connection,
    target_user_id: int,
    content: str,
    msg_type: str = "text",
    media_url: str = "",
) -> tuple[int, dict[str, Any]] | None:
    bot = conn.execute("SELECT * FROM users WHERE is_bot = 1 OR pager_number = ? LIMIT 1", (BOT_PAGER_NUMBER,)).fetchone()
    if not bot or bot["id"] == target_user_id:
        return None
    existing = conn.execute(
        """
        SELECT c.id FROM conversations c
        JOIN conversation_members m1 ON m1.conversation_id = c.id AND m1.user_id = ?
        JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.user_id = ?
        WHERE c.type = 'direct' LIMIT 1
        """,
        (bot["id"], target_user_id),
    ).fetchone()
    now = utc_now()
    if existing:
        conv_id = existing["id"]
        conn.execute(
            "UPDATE conversation_members SET deleted_at = NULL WHERE conversation_id = ?",
            (conv_id,),
        )
    else:
        cur = conn.execute(
            """
            INSERT INTO conversations (type, title, avatar_color, created_by, created_at, updated_at)
            VALUES ('direct', '', '#0ea5ff', ?, ?, ?)
            """,
            (bot["id"], now, now),
        )
        conv_id = cur.lastrowid
        conn.execute(
            "INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)",
            (conv_id, bot["id"], now),
        )
        conn.execute(
            "INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)",
            (conv_id, target_user_id, now),
        )

    cur_m = conn.execute(
        """
        INSERT INTO messages (conversation_id, sender_id, msg_type, content, media_url, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (conv_id, bot["id"], msg_type or "text", content, media_url or "", now),
    )
    msg_id = cur_m.lastrowid
    conn.execute("UPDATE conversations SET updated_at = ? WHERE id = ?", (now, conv_id))
    conn.commit()
    msg_row = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
    return conv_id, serialize_message(conn, msg_row, target_user_id)


# ---------------------------------------------------------------------------
# Health & Config
# ---------------------------------------------------------------------------
APP_BUILD = "20261227-141"


@app.get("/api/health")
def health():
    locked = is_app_locked()
    return {
        "status": "ok",
        "app": "بيجر (Pager)",
        "version": APP_VERSION,
        "build": APP_BUILD,
        "app_locked": locked,
        "lock_message": APP_LOCK_MESSAGE if locked else "",
        "time": utc_now(),
    }


# ---------------------------------------------------------------------------
# Authentication Endpoints
# ---------------------------------------------------------------------------
def generate_vip_pager_number(conn: sqlite3.Connection, badge: str) -> str:
    """Generate a unique, varied stylish VIP 9-digit pager number:
    - gold: starts with 22 + varied random stylish VIP digits (e.g. 220808080, 224400440, 221919191...)
    - green: starts with 77 + varied random stylish VIP digits (e.g. 770404040, 773003003, 778800880...)
    - red: starts with 55 + varied random stylish VIP digits (e.g. 550909090, 556600660, 552020202...)
    """
    b = (badge or "").lower().strip()
    prefix = "22" if b == "gold" else ("77" if b == "green" else ("55" if b == "red" else ""))
    if not prefix:
        return generate_unique_9_digit_number(conn)

    digits = "0123456789"
    for _ in range(80):
        a = secrets.choice(digits)
        c = secrets.choice([d for d in digits if d != a])
        k = secrets.choice([d for d in digits if d not in (a, c)])
        patterns = [
            f"{prefix}{a}{c}{a}{c}{a}{c}{a}",   # e.g. 220808080
            f"{prefix}{a}{a}00{c}{c}{c}",       # e.g. 774400999
            f"{prefix}00{a}{a}{a}{c}{c}",       # e.g. 550088844
            f"{prefix}{a}{a}{a}0{c}{c}{c}",     # e.g. 226660999
            f"{prefix}{a}0{a}0{c}0{c}",         # e.g. 774040808
            f"{prefix}{a}{c}{a}{a}{c}{a}{a}",   # e.g. 553933933
            f"{prefix}{a}{a}{c}{c}{k}{k}{a}",   # e.g. 224488114
            f"{prefix}0{a}{a}0{c}{c}0",         # e.g. 770660990
        ]
        cand = secrets.choice(patterns)
        exists = conn.execute("SELECT 1 FROM users WHERE pager_number = ?", (cand,)).fetchone()
        if not exists:
            return cand
    # Fallback: prefix + 7 random digits
    for _ in range(50):
        cand = prefix + "".join(secrets.choice(digits) for _ in range(7))
        if not conn.execute("SELECT 1 FROM users WHERE pager_number = ?", (cand,)).fetchone():
            return cand
    return generate_unique_9_digit_number(conn)


def build_vip_benefits_message(display_name: str, badge: str, pager_number: str, is_upgrade: bool = False) -> str:
    b = (badge or "").lower().strip()
    tier_map = {
        "premium": ("💎 VIP PREMIUM (المالك)", "500 ميجابايت", "رقم رسمي حصري"),
        "gold": ("👑 التوثيق الذهبي VIP (المستوى الثالث)", "300 ميجابايت", "رقم مميز يبدأ بـ 22 وأرقام عشوائية مميزة"),
        "green": ("💚 التوثيق الأخضر (المستوى الثاني)", "200 ميجابايت", "رقم مميز يبدأ بـ 77 وأرقام عشوائية مميزة"),
        "red": ("❤️ التوثيق الأحمر (المستوى الأول)", "150 ميجابايت", "رقم مميز يبدأ بـ 55 وأرقام عشوائية مميزة"),
    }
    tier_title, max_mb, num_desc = tier_map.get(b, ("✅ حساب موثق", "150 ميجابايت", "رقم مميز"))
    header = (
        f"🎉 مبروك يا {display_name}! تم ترقية رقمك وتحديث مزايا التوثيق الخاص بحسابك في Byjr"
        if is_upgrade
        else f"🎉 مبروك يا {display_name}! حصلت تلقائياً على توثيق حسابك ورقمك المميز في Byjr"
    )
    return (
        f"{header}\n\n"
        f"🏅 مستوى التوثيق: {tier_title}\n"
        f"🔢 رقمك المميز في Byjr: {pager_number} ({num_desc})\n"
        f"📦 حد إرسال الملفات والفيديوهات لحسابك: حتى {max_mb}\n\n"
        "✨ دليل مزايا الحسابات الموثقة في Byjr:\n"
        "━━━━━━━━━━━━━━━\n"
        "❤️ التوثيق الأحمر (المستوى الأول):\n"
        "• رقم مميز يبدأ بـ 55 وأرقام عشوائية مميزة\n"
        "• رفع حد إرسال الملفات والفيديوهات إلى 150 ميجابايت\n"
        "• تثبيت حتى 5 محادثات مهمة\n"
        "• معرفة من شاهد حالاتك (القصص)\n"
        "• وصول حصري لتبويب المنشورات (𝕏)\n\n"
        "💚 التوثيق الأخضر (المستوى الثاني):\n"
        "• رقم مميز يبدأ بـ 77 وأرقام عشوائية مميزة\n"
        "• رفع حد إرسال الملفات والفيديوهات إلى 200 ميجابايت\n"
        "• تثبيت غير محدود للمحادثات\n"
        "• وضع التخفي (إخفاء آخر ظهور ومؤشر القراءة)\n"
        "• ميزة الرد التلقائي + ثيمات VIP الحصرية\n"
        "• جميع مزايا التوثيق الأحمر + تبويب المنشورات (𝕏)\n\n"
        "👑 التوثيق الذهبي VIP (المستوى الثالث):\n"
        "• رقم مميز يبدأ بـ 22 وأرقام عشوائية مميزة\n"
        "• رفع حد إرسال الملفات والفيديوهات إلى 300 ميجابايت\n"
        "• أولوية استلام جميع التحديثات والميزات الجديدة قبل الجميع\n"
        "• جميع مزايا التوثيق الأخضر والأحمر + تبويب المنشورات (𝕏)\n"
        "━━━━━━━━━━━━━━━\n"
        "💡 ملاحظة: يمكنك تسجيل الدخول دائماً برقمك المميز الجديد، ولن تحتاج لإعادة تسجيل الدخول حالياً.\n"
        "استمتع بتجربة Byjr الحصرية! 🚀"
    )


def ensure_default_contacts_for_user(conn: sqlite3.Connection, user_id: int, display_name: str) -> None:
    """Ensure:
    1) User is automatically in Owner's (100000001) contacts.
    2) Admin Bot (100000000) and Owner (100000001) are automatically in the user's contacts.
    """
    now_c = utc_now()
    owner_u = conn.execute(
        "SELECT id, display_name FROM users WHERE is_owner = 1 OR pager_number = ? LIMIT 1",
        (OWNER_PAGER_NUMBER,),
    ).fetchone()
    bot_u = conn.execute(
        "SELECT id, display_name FROM users WHERE is_bot = 1 OR pager_number = ? LIMIT 1",
        (BOT_PAGER_NUMBER,),
    ).fetchone()
    if owner_u and user_id != owner_u["id"]:
        conn.execute(
            "INSERT OR IGNORE INTO contacts (owner_id, contact_user_id, saved_name, is_pinned, created_at) VALUES (?, ?, ?, 0, ?)",
            (owner_u["id"], user_id, display_name or "مستخدم Byjr", now_c),
        )
        conn.execute(
            "INSERT OR IGNORE INTO contacts (owner_id, contact_user_id, saved_name, is_pinned, created_at) VALUES (?, ?, ?, 1, ?)",
            (user_id, owner_u["id"], owner_u["display_name"] or "Byjr • بيجر الرسمي", now_c),
        )
    if bot_u and user_id != bot_u["id"]:
        conn.execute(
            "INSERT OR IGNORE INTO contacts (owner_id, contact_user_id, saved_name, is_pinned, created_at) VALUES (?, ?, ?, 1, ?)",
            (user_id, bot_u["id"], bot_u["display_name"] or "Admin Bot", now_c),
        )
    conn.commit()


@app.post("/api/auth/register")
def register(req: RegisterReq):
    if is_app_locked():
        raise HTTPException(status_code=423, detail=APP_LOCK_MESSAGE)
    display_name = req.display_name.strip()
    if len(display_name) < 2:
        raise HTTPException(status_code=400, detail="يجب أن يكون اسم الملف الشخصي حرفين على الأقل")
    if len(req.password) < 4:
        raise HTTPException(status_code=400, detail="يجب أن تكون كلمة السر 4 أحرف على الأقل")

    conn = get_conn()
    try:
        # Auto-verification promo for the next 3 new registrations:
        # 1st -> Gold (22+1s), 2nd -> Green (77+3s), 3rd -> Red (55+repeated), 4th+ -> Standard random
        promo_row = conn.execute("SELECT value FROM app_meta WHERE key = 'vip_promo_claimed_count'").fetchone()
        claimed = int(promo_row["value"]) if promo_row and str(promo_row["value"]).isdigit() else 0
        promo_badge = ""
        is_verified_flag = 0
        if claimed == 0:
            promo_badge = "gold"
            is_verified_flag = 1
        elif claimed == 1:
            promo_badge = "green"
            is_verified_flag = 1
        elif claimed == 2:
            promo_badge = "red"
            is_verified_flag = 1

        if promo_badge:
            pager_number = generate_vip_pager_number(conn, promo_badge)
            conn.execute(
                "INSERT INTO app_meta (key, value) VALUES ('vip_promo_claimed_count', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (str(claimed + 1),),
            )
        else:
            pager_number = generate_unique_9_digit_number(conn)

        pw_hash, salt = hash_password(req.password)
        now = utc_now()
        avatar_color = secrets.choice(AVATAR_COLORS)
        cur = conn.execute(
            """
            INSERT INTO users (
                pager_number, display_name, password_hash, salt, avatar_color,
                is_verified, verified_badge, settings_json, last_seen, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                pager_number,
                display_name,
                pw_hash,
                salt,
                avatar_color,
                is_verified_flag,
                promo_badge,
                json.dumps(DEFAULT_SETTINGS),
                now,
                now,
            ),
        )
        user_id = cur.lastrowid
        token = create_signed_token(pager_number)
        conn.execute(
            "INSERT OR REPLACE INTO sessions (token, user_id, device_name, created_at) VALUES (?, ?, ?, ?)",
            (token, user_id, req.device_name, now),
        )
        conn.commit()

        # Create personal saved-messages chat automatically
        get_or_create_self_chat(conn, user_id)

        # Auto-add user to Owner's contacts & auto-add Admin Bot + Owner to user's contacts
        ensure_default_contacts_for_user(conn, user_id, display_name)

        # Send automatic welcome message from independent verified Admin Bot
        welcome_text = (
            f"أهلاً بك يا {display_name} في تطبيق رسائل البيجر (Byjr) 👋\n\n"
            f"رقمك الخاص في بيجر هو: {pager_number}\n"
            f"من خلال هذا الحساب الرسمي (Admin Bot) ستصلك جميع التحديثات والمميزات الجديدة أولاً بأول تلقائياً ✨"
        )
        send_admin_bot_message_sync(conn, user_id, welcome_text)

        # If this new user received VIP verification, also send the exclusive VIP benefits explanation!
        if promo_badge:
            vip_msg = build_vip_benefits_message(display_name, promo_badge, pager_number, is_upgrade=False)
            send_admin_bot_message_sync(conn, user_id, vip_msg)
        # During the launch week of v2.3.4 (until 2027-01-03), also send the animated E2EE promo video automatically!
        if datetime.now(timezone.utc) <= datetime(2027, 1, 3, 23, 59, 59, tzinfo=timezone.utc):
            promo_caption = (
                "🚀 مرحباً بك في بيجر (الإصدار 2.3.4)!\n\n"
                "🔒 محادثاتك مشفّرة بالكامل طرف-لطرف (ECDH P-256 + AES-256-GCM) بمفتاح خاص على جهازك فقط — "
                "لا يمكن لأحد، حتى الشركة أو السيرفر، قراءة محادثاتك.\n"
                "شاهد الفيديو الإعلاني المرفق 💙"
            )
            send_admin_bot_message_sync(
                conn,
                user_id,
                promo_caption,
                msg_type="video",
                media_url="/api/audio/byjr_e2ee_promo_v234.mp4",
            )

        user_row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        return {
            "token": token,
            "user": user_to_public(user_row, include_settings=True, online_ids=manager.online_user_ids()),
            "message": f"تم إنشاء حسابك بنجاح! رقمك في بيجر هو: {pager_number}",
        }
    finally:
        conn.close()


_login_fail_buckets: dict[str, list[float]] = {}


def _check_login_rate_limit(key: str) -> None:
    now_ts = datetime.now(timezone.utc).timestamp()
    arr = [t for t in _login_fail_buckets.get(key, []) if now_ts - t < 300]
    _login_fail_buckets[key] = arr
    if len(arr) >= 12:
        raise HTTPException(status_code=429, detail="محاولات دخول متكررة جداً — يرجى الانتظار 5 دقائق لحماية الحساب")


def _record_login_failure(key: str) -> None:
    now_ts = datetime.now(timezone.utc).timestamp()
    arr = [t for t in _login_fail_buckets.get(key, []) if now_ts - t < 300]
    arr.append(now_ts)
    _login_fail_buckets[key] = arr


class E2EEKeyReq(BaseModel):
    public_key: str = Field(..., min_length=20, max_length=2048)


@app.put("/api/me/e2ee-key")
def upload_e2ee_public_key(req: E2EEKeyReq, user: sqlite3.Row = Depends(current_user)):
    """Store ONLY the user's ECDH P-256 public key (rejects any private key field 'd' for zero-knowledge safety)."""
    try:
        jwk = json.loads(req.public_key)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JWK public key")
    if not isinstance(jwk, dict) or jwk.get("kty") != "EC" or jwk.get("crv") != "P-256" or not jwk.get("x") or not jwk.get("y"):
        raise HTTPException(status_code=400, detail="Public key must be ECDH P-256 JWK")
    if "d" in jwk:
        raise HTTPException(status_code=400, detail="Private key must NEVER be uploaded to server")
    clean_pub = json.dumps({"kty": "EC", "crv": "P-256", "x": jwk["x"], "y": jwk["y"], "ext": True}, separators=(",", ":"))
    conn = get_conn()
    try:
        conn.execute("UPDATE users SET e2ee_public_key = ? WHERE id = ?", (clean_pub, user["id"]))
        conn.commit()
        return {"ok": True, "e2ee_public_key": clean_pub}
    finally:
        conn.close()


@app.post("/api/auth/login")
def login(req: LoginReq, request: Request):
    num = clean_number(req.pager_number)
    if len(num) != 9:
        raise HTTPException(status_code=400, detail="يرجى إدخال رقم بيجر صحيح مكون من 9 أرقام")
    client_ip = (request.headers.get("x-forwarded-for") or (request.client.host if request.client else "unknown")).split(",")[0].strip()
    rl_key = f"{client_ip}:{num}"
    _check_login_rate_limit(rl_key)

    conn = get_conn()
    try:
        user_row = conn.execute("SELECT * FROM users WHERE pager_number = ?", (num,)).fetchone()
        pw_ok = False
        if user_row:
            pw_ok = verify_password(req.password, user_row["password_hash"], user_row["salt"])
            if not pw_ok:
                clean_pw = re.sub(r"[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]", "", req.password).strip()
                if clean_pw and clean_pw != req.password:
                    pw_ok = verify_password(clean_pw, user_row["password_hash"], user_row["salt"])
        if not user_row or not pw_ok:
            _record_login_failure(rl_key)
            raise HTTPException(status_code=401, detail="رقم بيجر أو كلمة السر غير صحيحة")
        if is_app_locked(conn) and not user_row["is_owner"]:
            raise HTTPException(status_code=423, detail=APP_LOCK_MESSAGE)
        _login_fail_buckets.pop(rl_key, None)

        now = utc_now()
        token = create_signed_token(user_row["pager_number"])
        conn.execute(
            "INSERT OR REPLACE INTO sessions (token, user_id, device_name, created_at) VALUES (?, ?, ?, ?)",
            (token, user_row["id"], req.device_name, now),
        )
        conn.execute("UPDATE users SET last_seen = ? WHERE id = ?", (now, user_row["id"]))
        conn.commit()
        ensure_default_contacts_for_user(conn, user_row["id"], user_row["display_name"])
        return {
            "token": token,
            "user": user_to_public(user_row, include_settings=True, online_ids=manager.online_user_ids()),
        }
    finally:
        conn.close()


@app.post("/api/auth/restore-session")
def restore_session(req: RestoreSessionReq):
    """Silently restores a verified user's exact 9-digit account & contacts after a server restart/update."""
    num = clean_number(req.pager_number)
    verified_num = verify_signed_token(req.token)
    if not verified_num or verified_num != num:
        raise HTTPException(status_code=401, detail="رمز الجلسة غير صالح للاستعادة")

    conn = get_conn()
    try:
        user_row = conn.execute("SELECT * FROM users WHERE pager_number = ?", (num,)).fetchone()
        now = utc_now()
        if not user_row:
            pw_hash, salt = hash_password(req.password or secrets.token_urlsafe(16))
            merged_settings = dict(DEFAULT_SETTINGS)
            if req.settings:
                merged_settings.update(req.settings)
            cur = conn.execute(
                """
                INSERT INTO users (
                    pager_number, display_name, password_hash, salt, bio,
                    avatar_color, is_verified, is_owner, is_bot, settings_json, last_seen, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)
                """,
                (
                    num,
                    (req.display_name or "مستخدم بيجر").strip()[:60],
                    pw_hash,
                    salt,
                    (req.bio or "متاح على تطبيق بيجر").strip(),
                    req.avatar_color or "#0ea5ff",
                    json.dumps(merged_settings),
                    now,
                    now,
                ),
            )
            uid = cur.lastrowid
            get_or_create_self_chat(conn, uid)
            user_row = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()

        # Ensure session exists
        conn.execute(
            "INSERT OR REPLACE INTO sessions (token, user_id, device_name, created_at) VALUES (?, ?, 'Restored Device', ?)",
            (req.token, user_row["id"], now),
        )

        # Re-link any saved contacts whose numbers exist on server
        for c in req.contacts or []:
            c_num = clean_number(c.get("pager_number", ""))
            c_name = (c.get("saved_name") or "").strip()
            if len(c_num) == 9 and c_name and c_num != num:
                target = conn.execute("SELECT id FROM users WHERE pager_number = ?", (c_num,)).fetchone()
                if target:
                    conn.execute(
                        """
                        INSERT INTO contacts (owner_id, contact_user_id, saved_name, created_at)
                        VALUES (?, ?, ?, ?)
                        ON CONFLICT(owner_id, contact_user_id) DO NOTHING
                        """,
                        (user_row["id"], target["id"], c_name, now),
                    )
        conn.commit()
        return {
            "ok": True,
            "token": req.token,
            "user": user_to_public(user_row, include_settings=True, online_ids=manager.online_user_ids()),
        }
    finally:
        conn.close()


@app.post("/api/auth/logout")
async def logout(authorization: Optional[str] = Header(default=None)):
    if authorization:
        token = authorization.replace("Bearer ", "").strip()
        conn = get_conn()
        try:
            u = get_user_by_token(conn, token)
            conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
            conn.commit()
            if u and not u["is_owner"] and not u["is_bot"]:
                owner_row = conn.execute("SELECT id FROM users WHERE is_owner = 1 LIMIT 1").fetchone()
                if owner_row:
                    alert_txt = (
                        f"🔔 تنبيه للمالك:\n"
                        f"قام المستخدم «{u['display_name']}» (الرقم: {u['pager_number']}) بتسجيل الخروج من حسابه في بيجر."
                    )
                    res_bot = send_admin_bot_message_sync(conn, owner_row["id"], alert_txt)
                    if res_bot:
                        b_conv_id, b_msg = res_bot
                        await manager.send_to_user(
                            owner_row["id"],
                            {"event": "new_message", "conversation_id": b_conv_id, "message": b_msg},
                        )
        finally:
            conn.close()
    return {"ok": True}


@app.get("/api/owner/users")
def owner_list_all_users(user: sqlite3.Row = Depends(current_user)):
    if not user["is_owner"]:
        raise HTTPException(status_code=403, detail="هذه الصلاحية مخصصة لمالك التطبيق فقط")
    conn = get_conn()
    try:
        online_ids = manager.online_user_ids()
        rows = conn.execute(
            "SELECT id, pager_number, display_name, username, is_verified, is_owner, is_bot, last_seen, created_at FROM users ORDER BY id ASC"
        ).fetchall()
        return {
            "total": len(rows),
            "users": [
                {
                    "id": r["id"],
                    "display_name": r["display_name"],
                    "pager_number": r["pager_number"],
                    "username": r["username"] or "",
                    "is_online": r["id"] in online_ids,
                    "is_verified": bool(r["is_verified"]),
                    "is_owner": bool(r["is_owner"]),
                    "is_bot": bool(r["is_bot"]),
                    "last_seen": r["last_seen"],
                    "created_at": r["created_at"],
                }
                for r in rows
            ],
        }
    finally:
        conn.close()


@app.get("/api/auth/me")
def get_me(user: sqlite3.Row = Depends(current_user)):
    return {"user": user_to_public(user, include_settings=True, online_ids=manager.online_user_ids())}


@app.put("/api/profile")
def update_profile(req: ProfileUpdateReq, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        display_name = req.display_name.strip() if req.display_name is not None else user["display_name"]
        bio = req.bio.strip() if req.bio is not None else user["bio"]
        avatar_color = req.avatar_color if req.avatar_color is not None else user["avatar_color"]

        settings = parse_settings(user["settings_json"])
        if req.settings:
            settings.update(req.settings)

        pw_hash = user["password_hash"]
        salt = user["salt"]
        if req.new_password:
            if req.current_password and not verify_password(req.current_password, pw_hash, salt):
                raise HTTPException(status_code=400, detail="كلمة السر الحالية غير صحيحة")
            if len(req.new_password) < 4:
                raise HTTPException(status_code=400, detail="كلمة السر الجديدة يجب أن تكون 4 أحرف على الأقل")
            pw_hash, salt = hash_password(req.new_password)

        conn.execute(
            """
            UPDATE users
            SET display_name = ?, bio = ?, avatar_color = ?, settings_json = ?, password_hash = ?, salt = ?
            WHERE id = ?
            """,
            (display_name, bio, avatar_color, json.dumps(settings), pw_hash, salt, user["id"]),
        )
        conn.commit()
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        return {"user": user_to_public(updated, include_settings=True, online_ids=manager.online_user_ids())}
    finally:
        conn.close()


@app.post("/api/profile/avatar")
async def upload_avatar(file: UploadFile = File(...), user: sqlite3.Row = Depends(current_user)):
    ext = Path(file.filename or "avatar.png").suffix.lower()
    if ext not in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
        raise HTTPException(status_code=400, detail="يرجى اختيار صورة بصيغة PNG أو JPG أو WEBP")
    data = await file.read()
    if len(data) > 5 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="حجم الصورة يجب ألا يتجاوز 5 ميجابايت")
    filename = f"avatar_{user['id']}_{secrets.token_hex(6)}{ext}"
    (UPLOAD_DIR / filename).write_bytes(data)
    url = f"/uploads/{filename}"
    conn = get_conn()
    try:
        conn.execute("UPDATE users SET avatar_url = ? WHERE id = ?", (url, user["id"]))
        conn.commit()
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        return {"user": user_to_public(updated, include_settings=True, online_ids=manager.online_user_ids())}
    finally:
        conn.close()


@app.post("/api/me/ringtone")
async def upload_custom_ringtone(file: UploadFile = File(...), user: sqlite3.Row = Depends(current_user)):
    raw_name = (file.filename or "ringtone.mp3").strip()
    ext = Path(raw_name).suffix.lower()
    allowed_exts = {".mp3", ".m4a", ".wav", ".ogg", ".opus", ".aac", ".webm", ".flac"}
    mime = (file.content_type or "audio/mpeg").lower()
    if ext not in allowed_exts and not mime.startswith("audio/"):
        raise HTTPException(status_code=400, detail="يرجى اختيار ملف صوتي صالح (MP3, M4A, WAV, OGG)")
    if ext not in allowed_exts:
        ext = ".mp3"
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="الملف الصوتي فارغ")
    if len(data) > 20 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="حجم النغمة يجب ألا يتجاوز 20 ميجابايت")
    filename = f"ringtone_{user['id']}_{secrets.token_hex(6)}{ext}"
    (UPLOAD_DIR / filename).write_bytes(data)
    _persist_upload_blob(filename, data, mime if mime.startswith("audio/") else "audio/mpeg")
    url = f"/uploads/{filename}"
    clean_label = Path(raw_name).stem[:40] or "نغمتي الخاصة"
    conn = get_conn()
    try:
        settings = parse_settings(user["settings_json"])
        settings["ringtone_url"] = url
        settings["ringtone_name"] = clean_label
        conn.execute("UPDATE users SET settings_json = ? WHERE id = ?", (json.dumps(settings), user["id"]))
        conn.commit()
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        return {
            "ok": True,
            "ringtone_url": url,
            "ringtone_name": clean_label,
            "user": user_to_public(updated, include_settings=True, online_ids=manager.online_user_ids()),
        }
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Contacts & Users Lookup & Blocking
# ---------------------------------------------------------------------------
@app.get("/api/users/lookup/{pager_number}")
def lookup_user(pager_number: str, user: sqlite3.Row = Depends(current_user)):
    num = clean_number(pager_number)
    if len(num) != 9:
        raise HTTPException(status_code=400, detail="الرقم يجب أن يتكون من 9 أرقام")
    conn = get_conn()
    try:
        target = conn.execute("SELECT * FROM users WHERE pager_number = ?", (num,)).fetchone()
        if not target:
            raise HTTPException(
                status_code=404,
                detail="لا يوجد مستخدم مسجل بهذا الرقم في تطبيق بيجر",
            )
        return {"user": user_to_public(target, online_ids=manager.online_user_ids())}
    finally:
        conn.close()


@app.get("/api/contacts")
def list_contacts(user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        rows = conn.execute(
            """
            SELECT c.id AS contact_id, c.saved_name, c.is_pinned, COALESCE(c.is_favorite, 0) AS is_favorite, c.created_at AS saved_at,
                   u.id, u.pager_number, u.display_name, u.bio, u.avatar_color, u.avatar_url, u.is_verified, u.verified_badge, u.last_seen
            FROM contacts c
            JOIN users u ON u.id = c.contact_user_id
            WHERE c.owner_id = ?
            ORDER BY c.is_pinned DESC, COALESCE(c.is_favorite, 0) DESC, c.saved_name COLLATE NOCASE ASC
            """,
            (user["id"],),
        ).fetchall()
        blocked_ids = {
            r["blocked_id"]
            for r in conn.execute("SELECT blocked_id FROM blocks WHERE blocker_id = ?", (user["id"],)).fetchall()
        }
        online_ids = manager.online_user_ids()
        result = []
        seen_uids = set()
        for r in rows:
            seen_uids.add(r["id"])
            c_raw_b = (r["verified_badge"] or ("blue" if r["is_verified"] else "")) if "verified_badge" in r.keys() else ""
            c_is_v, c_badge = _visible_badge_for_viewer(
                r["pager_number"], bool(r["is_verified"]), c_raw_b, int(r["id"]), int(user["id"]),
                target_is_owner=(str(r["pager_number"] or "") == OWNER_PAGER_NUMBER),
            )
            result.append(
                {
                    "contact_id": r["contact_id"],
                    "user_id": r["id"],
                    "saved_name": r["display_name"],
                    "display_name": r["display_name"],
                    "pager_number": r["pager_number"],
                    "bio": r["bio"] or "",
                    "avatar_color": r["avatar_color"],
                    "avatar_url": r["avatar_url"] or "",
                    "is_verified": c_is_v,
                    "verified_badge": c_badge,
                    "is_pinned": bool(r["is_pinned"]),
                    "is_favorite": bool(r["is_favorite"]),
                    "is_auto_chat": False,
                    "is_online": r["id"] in online_ids,
                    "last_seen": r["last_seen"],
                    "is_blocked": r["id"] in blocked_ids,
                }
            )

        # Auto-include all direct-chat partners (even if user didn't manually add them yet!)
        chat_peers = conn.execute(
            """
            SELECT DISTINCT u.id, u.pager_number, u.display_name, u.bio, u.avatar_color, u.avatar_url, u.is_verified, u.verified_badge, u.last_seen
            FROM conversations cv
            JOIN conversation_members m1 ON m1.conversation_id = cv.id AND m1.user_id = ?
            JOIN conversation_members m2 ON m2.conversation_id = cv.id AND m2.user_id != ?
            JOIN users u ON u.id = m2.user_id
            WHERE cv.type = 'direct' AND COALESCE(u.is_bot, 0) = 0
            ORDER BY u.display_name COLLATE NOCASE ASC
            """,
            (user["id"], user["id"]),
        ).fetchall()
        for cp in chat_peers:
            if cp["id"] in seen_uids:
                continue
            seen_uids.add(cp["id"])
            cp_raw_b = (cp["verified_badge"] or ("blue" if cp["is_verified"] else "")) if "verified_badge" in cp.keys() else ""
            cp_is_v, cp_badge = _visible_badge_for_viewer(
                cp["pager_number"], bool(cp["is_verified"]), cp_raw_b, int(cp["id"]), int(user["id"]),
                target_is_owner=(str(cp["pager_number"] or "") == OWNER_PAGER_NUMBER),
            )
            result.append(
                {
                    "contact_id": None,
                    "user_id": cp["id"],
                    "saved_name": cp["display_name"],
                    "display_name": cp["display_name"],
                    "pager_number": cp["pager_number"],
                    "bio": cp["bio"] or "",
                    "avatar_color": cp["avatar_color"],
                    "avatar_url": cp["avatar_url"] or "",
                    "is_verified": cp_is_v,
                    "verified_badge": cp_badge,
                    "is_pinned": False,
                    "is_favorite": False,
                    "is_auto_chat": True,
                    "is_online": cp["id"] in online_ids,
                    "last_seen": cp["last_seen"],
                    "is_blocked": cp["id"] in blocked_ids,
                }
            )

        return {"contacts": result}
    finally:
        conn.close()


@app.post("/api/contacts/{contact_user_id}/favorite")
def toggle_favorite_contact(contact_user_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, COALESCE(is_favorite, 0) AS is_favorite FROM contacts WHERE owner_id = ? AND contact_user_id = ?",
            (user["id"], contact_user_id),
        ).fetchone()
        if row:
            new_val = 0 if row["is_favorite"] else 1
            conn.execute("UPDATE contacts SET is_favorite = ? WHERE id = ?", (new_val, row["id"]))
        else:
            target = conn.execute("SELECT display_name FROM users WHERE id = ?", (contact_user_id,)).fetchone()
            if not target:
                raise HTTPException(status_code=404, detail="المستخدم غير موجود")
            new_val = 1
            conn.execute(
                "INSERT INTO contacts (owner_id, contact_user_id, saved_name, is_pinned, is_favorite, created_at) VALUES (?, ?, ?, 0, 1, ?)",
                (user["id"], contact_user_id, target["display_name"], utc_now()),
            )
        conn.commit()
        return {"ok": True, "is_favorite": bool(new_val)}
    finally:
        conn.close()


@app.post("/api/contacts")
def add_contact(req: ContactCreateReq, user: sqlite3.Row = Depends(current_user)):
    num = clean_number(req.pager_number)
    if len(num) != 9:
        raise HTTPException(status_code=400, detail="يجب أن يتكون رقم المستخدم من 9 أرقام")

    conn = get_conn()
    try:
        target = conn.execute("SELECT * FROM users WHERE pager_number = ?", (num,)).fetchone()
        if not target:
            raise HTTPException(
                status_code=404,
                detail="فشلت الإضافة: لا يوجد مستخدم مسجل بهذا الرقم في تطبيق بيجر",
            )
        if target["id"] == user["id"]:
            raise HTTPException(
                status_code=400,
                detail="لا يمكنك إضافة رقمك الشخصي كجهة اتصال — استخدم خيار «مراسلة نفسك» في الإعدادات لمراسلة نفسك",
            )

        saved_name = str(target["display_name"] or num).strip()
        now = utc_now()
        conn.execute(
            """
            INSERT INTO contacts (owner_id, contact_user_id, saved_name, created_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(owner_id, contact_user_id) DO UPDATE SET saved_name = excluded.saved_name
            """,
            (user["id"], target["id"], saved_name, now),
        )
        conn.commit()
        return {
            "ok": True,
            "message": f"تمت إضافة {saved_name} ({num}) إلى جهات الاتصال بنجاح",
            "contact": {
                "user_id": target["id"],
                "saved_name": saved_name,
                "pager_number": target["pager_number"],
                "avatar_color": target["avatar_color"],
                "is_online": target["id"] in manager.online_user_ids(),
            },
        }
    finally:
        conn.close()


@app.delete("/api/contacts/{contact_user_id}")
def delete_contact(contact_user_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        conn.execute(
            "DELETE FROM contacts WHERE owner_id = ? AND contact_user_id = ?",
            (user["id"], contact_user_id),
        )
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.post("/api/contacts/{contact_user_id}/pin")
def toggle_pin_contact(contact_user_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT is_pinned FROM contacts WHERE owner_id = ? AND contact_user_id = ?",
            (user["id"], contact_user_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="جهة الاتصال غير موجودة")
        new_val = 0 if row["is_pinned"] else 1
        if new_val == 1:
            lim = get_tier_limits(user)
            cur_pinned = conn.execute(
                "SELECT COUNT(*) AS c FROM conversation_members WHERE user_id = ? AND is_pinned = 1 AND deleted_at IS NULL",
                (user["id"],),
            ).fetchone()["c"]
            if int(cur_pinned or 0) >= lim["max_pins"]:
                raise HTTPException(
                    status_code=400,
                    detail=f"الحد الأقصى للمحادثات المثبتة لحسابك هو {lim['max_pins']} محادثات (يزداد الحد مع التوثيق)",
                )
        conn.execute(
            "UPDATE contacts SET is_pinned = ? WHERE owner_id = ? AND contact_user_id = ?",
            (new_val, user["id"], contact_user_id),
        )
        conn.commit()
        return {"ok": True, "is_pinned": bool(new_val)}
    finally:
        conn.close()


@app.get("/api/blocks")
def list_blocks(user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        rows = conn.execute(
            """
            SELECT u.id, u.pager_number, u.display_name, u.avatar_color, b.created_at
            FROM blocks b
            JOIN users u ON u.id = b.blocked_id
            WHERE b.blocker_id = ?
            ORDER BY b.created_at DESC
            """,
            (user["id"],),
        ).fetchall()
        return {
            "blocked": [
                {
                    "user_id": r["id"],
                    "pager_number": r["pager_number"],
                    "display_name": r["display_name"],
                    "avatar_color": r["avatar_color"],
                    "blocked_at": r["created_at"],
                }
                for r in rows
            ]
        }
    finally:
        conn.close()


@app.post("/api/blocks/{target_user_id}")
def block_user(target_user_id: int, user: sqlite3.Row = Depends(current_user)):
    if target_user_id == user["id"]:
        raise HTTPException(status_code=400, detail="لا يمكنك حظر نفسك")
    conn = get_conn()
    try:
        conn.execute(
            "INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)",
            (user["id"], target_user_id, utc_now()),
        )
        conn.commit()
        return {"ok": True, "message": "تم حظر المستخدم بنجاح"}
    finally:
        conn.close()


@app.delete("/api/blocks/{target_user_id}")
def unblock_user(target_user_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        conn.execute(
            "DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?",
            (user["id"], target_user_id),
        )
        conn.commit()
        return {"ok": True, "message": "تم إلغاء الحظر بنجاح"}
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Conversations & Messages
# ---------------------------------------------------------------------------
@app.get("/api/conversations")
async def list_conversations(user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        contact_map = get_contact_name_map(conn, user["id"])
        rows = conn.execute(
            """
            SELECT c.*
            FROM conversations c
            JOIN conversation_members cm ON cm.conversation_id = c.id
            WHERE cm.user_id = ? AND cm.deleted_at IS NULL
            ORDER BY cm.is_pinned DESC, c.updated_at DESC
            """,
            (user["id"],),
        ).fetchall()
        # Mark all fetched conversations as delivered to this online user & notify senders (✓ -> ✓✓ gray)
        delivered_notifs: list[tuple[int, int, list[int]]] = []
        for r in rows:
            cid = r["id"]
            lm = conn.execute("SELECT MAX(id) AS mx FROM messages WHERE conversation_id = ?", (cid,)).fetchone()
            mx = int(lm["mx"] or 0) if lm else 0
            if mx > 0:
                cur_m = conn.execute(
                    "SELECT last_delivered_msg_id FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
                    (cid, user["id"]),
                ).fetchone()
                prev_d = int(cur_m["last_delivered_msg_id"] or 0) if cur_m else 0
                if mx > prev_d:
                    conn.execute(
                        "UPDATE conversation_members SET last_delivered_msg_id = ? WHERE conversation_id = ? AND user_id = ?",
                        (mx, cid, user["id"]),
                    )
                    others = [
                        m["user_id"]
                        for m in conn.execute(
                            "SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?",
                            (cid, user["id"]),
                        ).fetchall()
                    ]
                    if others:
                        delivered_notifs.append((cid, mx, others))
        if delivered_notifs:
            conn.commit()
            for cid, mx, others in delivered_notifs:
                await manager.send_to_users(
                    others,
                    {"event": "receipt_update", "conversation_id": cid, "delivered_up_to": mx},
                )
        return {
            "conversations": [serialize_conversation(conn, r, user["id"], contact_map) for r in rows]
        }
    finally:
        conn.close()


@app.post("/api/conversations/self")
def open_self_chat(user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        conv_id = get_or_create_self_chat(conn, user["id"])
        conv_row = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()
        contact_map = get_contact_name_map(conn, user["id"])
        return {"conversation": serialize_conversation(conn, conv_row, user["id"], contact_map)}
    finally:
        conn.close()


@app.post("/api/conversations/direct")
def create_or_get_direct_chat(req: DirectChatReq, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        target = None
        if req.target_user_id:
            target = conn.execute("SELECT * FROM users WHERE id = ?", (req.target_user_id,)).fetchone()
        elif req.pager_number:
            num = clean_number(req.pager_number)
            if len(num) != 9:
                raise HTTPException(status_code=400, detail="يجب إدخال رقم صحيح مكون من 9 أرقام")
            target = conn.execute("SELECT * FROM users WHERE pager_number = ?", (num,)).fetchone()

        if not target:
            raise HTTPException(status_code=404, detail="لا يوجد مستخدم مسجل بهذا الرقم في تطبيق بيجر")

        if target["id"] == user["id"]:
            conv_id = get_or_create_self_chat(conn, user["id"])
            conv_row = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()
            contact_map = get_contact_name_map(conn, user["id"])
            return {"conversation": serialize_conversation(conn, conv_row, user["id"], contact_map)}

        # Check if direct conversation already exists
        existing = conn.execute(
            """
            SELECT c.*
            FROM conversations c
            JOIN conversation_members m1 ON m1.conversation_id = c.id AND m1.user_id = ?
            JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.user_id = ?
            WHERE c.type = 'direct'
            LIMIT 1
            """,
            (user["id"], target["id"]),
        ).fetchone()

        now = utc_now()
        if existing:
            conv_id = existing["id"]
            conn.execute(
                "UPDATE conversation_members SET deleted_at = NULL WHERE conversation_id = ? AND user_id = ?",
                (conv_id, user["id"]),
            )
            conn.commit()
            conv_row = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()
        else:
            cur = conn.execute(
                """
                INSERT INTO conversations (type, title, avatar_color, created_by, created_at, updated_at)
                VALUES ('direct', '', ?, ?, ?, ?)
                """,
                (target["avatar_color"], user["id"], now, now),
            )
            conv_id = cur.lastrowid
            conn.execute(
                "INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)",
                (conv_id, user["id"], now),
            )
            conn.execute(
                "INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)",
                (conv_id, target["id"], now),
            )
            conn.commit()
            conv_row = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()

        contact_map = get_contact_name_map(conn, user["id"])
        return {"conversation": serialize_conversation(conn, conv_row, user["id"], contact_map)}
    finally:
        conn.close()


@app.post("/api/conversations/group")
async def create_group_chat(req: GroupChatReq, user: sqlite3.Row = Depends(current_user)):
    title = req.title.strip()
    if len(title) < 2:
        raise HTTPException(status_code=400, detail="يرجى كتابة اسم للمجموعة")

    conn = get_conn()
    try:
        member_ids: set[int] = {user["id"]}
        for uid in req.member_ids:
            row = conn.execute("SELECT id FROM users WHERE id = ?", (uid,)).fetchone()
            if row:
                member_ids.add(row["id"])
        for raw_num in req.member_numbers:
            num = clean_number(raw_num)
            if len(num) == 9:
                row = conn.execute("SELECT id FROM users WHERE pager_number = ?", (num,)).fetchone()
                if row:
                    member_ids.add(row["id"])

        now = utc_now()
        avatar_color = secrets.choice(AVATAR_COLORS)
        cur = conn.execute(
            """
            INSERT INTO conversations (type, title, avatar_color, created_by, created_at, updated_at)
            VALUES ('group', ?, ?, ?, ?, ?)
            """,
            (title, avatar_color, user["id"], now, now),
        )
        conv_id = cur.lastrowid
        for uid in member_ids:
            role = "owner" if uid == user["id"] else "member"
            conn.execute(
                "INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)",
                (conv_id, uid, role, now),
            )
        # System welcome message
        conn.execute(
            """
            INSERT INTO messages (conversation_id, sender_id, msg_type, content, created_at)
            VALUES (?, ?, 'system', ?, ?)
            """,
            (conv_id, user["id"], f"تم إنشاء المجموعة «{title}» بواسطة {user['display_name']}", now),
        )
        conn.commit()
        conv_row = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()
        contact_map = get_contact_name_map(conn, user["id"])
        serialized = serialize_conversation(conn, conv_row, user["id"], contact_map)

        # Notify members via WebSocket
        await manager.send_to_users(
            list(member_ids), {"event": "conversation_updated", "conversation_id": conv_id}
        )
        return {"conversation": serialized}
    finally:
        conn.close()


@app.post("/api/conversations/{conversation_id}/pin")
def toggle_pin_conversation(conversation_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT is_pinned FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
            (conversation_id, user["id"]),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="المحادثة غير موجودة")
        new_val = 0 if row["is_pinned"] else 1
        if new_val == 1:
            lim = get_tier_limits(user)
            cur_pinned = conn.execute(
                "SELECT COUNT(*) AS c FROM conversation_members WHERE user_id = ? AND is_pinned = 1 AND deleted_at IS NULL",
                (user["id"],),
            ).fetchone()["c"]
            if int(cur_pinned or 0) >= lim["max_pins"]:
                raise HTTPException(
                    status_code=400,
                    detail=f"الحد الأقصى للمحادثات المثبتة لحسابك هو {lim['max_pins']} محادثات (يزداد الحد مع التوثيق)",
                )
        conn.execute(
            "UPDATE conversation_members SET is_pinned = ? WHERE conversation_id = ? AND user_id = ?",
            (new_val, conversation_id, user["id"]),
        )
        conn.commit()
        return {"ok": True, "is_pinned": bool(new_val)}
    finally:
        conn.close()


@app.delete("/api/conversations/{conversation_id}")
def delete_conversation(conversation_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        conn.execute(
            "UPDATE conversation_members SET deleted_at = ? WHERE conversation_id = ? AND user_id = ?",
            (utc_now(), conversation_id, user["id"]),
        )
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.post("/api/conversations/delete-bulk")
def bulk_delete_conversations(req: BulkDeleteChatsReq, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        now = utc_now()
        if req.delete_all:
            conn.execute(
                "UPDATE conversation_members SET deleted_at = ? WHERE user_id = ? AND deleted_at IS NULL",
                (now, user["id"]),
            )
        elif req.conversation_ids:
            placeholders = ",".join("?" for _ in req.conversation_ids)
            conn.execute(
                f"UPDATE conversation_members SET deleted_at = ? WHERE user_id = ? AND conversation_id IN ({placeholders})",
                [now, user["id"], *req.conversation_ids],
            )
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.get("/api/conversations/{conversation_id}/messages")
async def get_messages(
    conversation_id: int,
    limit: int = Query(default=100, ge=1, le=500),
    after_id: int = Query(default=0, ge=0),
    user: sqlite3.Row = Depends(current_user),
):
    conn = get_conn()
    try:
        member = conn.execute(
            "SELECT * FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
            (conversation_id, user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="ليس لديك صلاحية الوصول لهذه المحادثة")

        now_iso = utc_now()
        if after_id > 0:
            rows = conn.execute(
                """
                SELECT m.* FROM messages m
                LEFT JOIN message_user_state mus
                  ON mus.message_id = m.id AND mus.user_id = ?
                WHERE m.conversation_id = ?
                  AND m.id > ?
                  AND COALESCE(mus.is_deleted_for_me, 0) = 0
                  AND (m.expires_at IS NULL OR m.expires_at > ?)
                ORDER BY m.id ASC LIMIT ?
                """,
                (user["id"], conversation_id, after_id, now_iso, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT * FROM (
                    SELECT m.* FROM messages m
                    LEFT JOIN message_user_state mus
                      ON mus.message_id = m.id AND mus.user_id = ?
                    WHERE m.conversation_id = ?
                      AND COALESCE(mus.is_deleted_for_me, 0) = 0
                      AND (m.expires_at IS NULL OR m.expires_at > ?)
                    ORDER BY m.id DESC LIMIT ?
                ) sub ORDER BY id ASC
                """,
                (user["id"], conversation_id, now_iso, limit),
            ).fetchall()
        if rows:
            max_id = max(int(r["id"]) for r in rows)
            u_set = parse_settings(user["settings_json"])
            u_lim = get_tier_limits(user)
            hide_read = bool(u_set.get("hide_read_receipts")) and u_lim["stealth"]
            if hide_read:
                conn.execute(
                    """
                    UPDATE conversation_members
                    SET last_delivered_msg_id = CASE WHEN last_delivered_msg_id < ? THEN ? ELSE last_delivered_msg_id END
                    WHERE conversation_id = ? AND user_id = ?
                    """,
                    (max_id, max_id, conversation_id, user["id"]),
                )
                conn.commit()
            else:
                conn.execute(
                    """
                    UPDATE conversation_members
                    SET last_read_msg_id = CASE WHEN last_read_msg_id < ? THEN ? ELSE last_read_msg_id END,
                        last_delivered_msg_id = CASE WHEN last_delivered_msg_id < ? THEN ? ELSE last_delivered_msg_id END
                    WHERE conversation_id = ? AND user_id = ?
                    """,
                    (max_id, max_id, max_id, max_id, conversation_id, user["id"]),
                )
                conn.commit()
                others = [
                    m["user_id"]
                    for m in conn.execute(
                        "SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?",
                        (conversation_id, user["id"]),
                    ).fetchall()
                ]
                if others:
                    await manager.send_to_users(
                        others,
                        {"event": "receipt_update", "conversation_id": conversation_id, "read_up_to": max_id},
                    )
        return {"messages": [serialize_message(conn, r, user["id"]) for r in rows]}
    finally:
        conn.close()


async def _validate_and_broadcast_message(
    conn: sqlite3.Connection,
    conversation_id: int,
    sender: sqlite3.Row,
    msg_type: str,
    content: str = "",
    media_url: str = "",
    media_size: int = 0,
    media_duration: float = 0.0,
    reply_to_id: Optional[int] = None,
    is_forwarded: bool = False,
) -> dict[str, Any]:
    conv = conn.execute("SELECT * FROM conversations WHERE id = ?", (conversation_id,)).fetchone()
    if not conv:
        raise HTTPException(status_code=404, detail="المحادثة غير موجودة")

    members = conn.execute(
        "SELECT user_id FROM conversation_members WHERE conversation_id = ?", (conversation_id,)
    ).fetchall()
    member_ids = [m["user_id"] for m in members]
    if sender["id"] not in member_ids:
        raise HTTPException(status_code=403, detail="لست عضواً في هذه المحادثة")

    # Enforce blocks on direct chats
    if conv["type"] == "direct":
        other_id = next((uid for uid in member_ids if uid != sender["id"]), None)
        if other_id:
            i_blocked, they_blocked = is_blocked_between(conn, sender["id"], other_id)
            if i_blocked:
                raise HTTPException(status_code=403, detail="لقد قمت بحظر هذا المستخدم — قم بإلغاء الحظر للمراسلة")
            if they_blocked:
                raise HTTPException(status_code=403, detail="لا يمكن إرسال الرسالة لأن هذا المستخدم قام بحظرك")

    now = utc_now()
    disappear_sec = int(conv["disappear_seconds"]) if "disappear_seconds" in conv.keys() and conv["disappear_seconds"] else 0
    expires_at = (
        (datetime.now(timezone.utc) + timedelta(seconds=disappear_sec)).isoformat()
        if disappear_sec > 0
        else None
    )
    stored_content = encrypt_db_text(content) if (msg_type == "text" and content and not content.startswith("E2EEv1:")) else content
    cur = conn.execute(
        """
        INSERT INTO messages (conversation_id, sender_id, msg_type, content, media_url, media_size, media_duration, reply_to_id, is_forwarded, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            conversation_id,
            sender["id"],
            msg_type,
            stored_content,
            media_url,
            media_size,
            media_duration,
            reply_to_id,
            1 if is_forwarded else 0,
            expires_at,
            now,
        ),
    )
    msg_id = cur.lastrowid
    conn.execute("UPDATE conversations SET updated_at = ? WHERE id = ?", (now, conversation_id))
    # Restore conversation visibility for members when a new message arrives
    conn.execute(
        "UPDATE conversation_members SET deleted_at = NULL WHERE conversation_id = ?",
        (conversation_id,),
    )
    conn.commit()

    msg_row = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
    # Broadcast personalized payload to each member concurrently for minimal latency
    ws_tasks = []
    for uid in member_ids:
        payload_msg = serialize_message(conn, msg_row, uid)
        ws_tasks.append(
            manager.send_to_user(
                uid,
                {
                    "event": "new_message",
                    "conversation_id": conversation_id,
                    "message": payload_msg,
                },
            )
        )
    if ws_tasks:
        await asyncio.gather(*ws_tasks, return_exceptions=True)

    # Real WhatsApp-style background Web Push notification (even when app/browser is CLOSED!)
    if not (sender["is_bot"] if "is_bot" in sender.keys() else False):
        push_recipients = [uid for uid in member_ids if uid != sender["id"]]
        if push_recipients:
            if msg_type == "audio":
                p_preview = "🎤 رسالة صوتية"
            elif msg_type == "image":
                p_preview = "📷 صورة"
            elif msg_type == "video":
                p_preview = "🎥 فيديو"
            elif msg_type == "file":
                p_preview = "📎 ملف مرفق"
            else:
                p_preview = (content or "").strip()[:110] or "رسالة جديدة"
            sender_label = sender["display_name"] or "مستخدم بيجر"
            conv_title = (conv["title"] or "").strip() if conv["type"] == "group" else ""
            p_title = f"{sender_label} • {conv_title}" if conv_title else sender_label
            dispatch_web_push_async(
                push_recipients,
                {
                    "type": "message",
                    "title": p_title,
                    "body": p_preview,
                    "conversation_id": conversation_id,
                    "tag": f"byjr-msg-{conversation_id}",
                    "icon": (sender["avatar_url"] or "/assets/logo.jpg"),
                },
                urgency="high",
            )

    # 24/7 Smart Conversational Admin Bot Auto-Responder (varied, detailed, non-repeating!)
    if conv["type"] == "direct" and msg_type == "text":
        bot_row = conn.execute("SELECT id FROM users WHERE is_bot = 1 LIMIT 1").fetchone()
        if bot_row and sender["id"] != bot_row["id"] and bot_row["id"] in member_ids:
            bot_reply_tpl, should_log_ticket = build_smart_bot_reply(
                conn, conversation_id, bot_row["id"], sender, content
            )
            if should_log_ticket:
                cur_t = conn.execute(
                    """
                    INSERT INTO support_tickets (user_id, conversation_id, message, status, created_at)
                    VALUES (?, ?, ?, 'open', ?)
                    """,
                    (sender["id"], conversation_id, content, utc_now()),
                )
                ticket_id = cur_t.lastrowid
                conn.commit()
                bot_reply = bot_reply_tpl.replace("{ticket_id}", str(ticket_id))
            else:
                bot_reply = bot_reply_tpl

            res_bot = send_admin_bot_message_sync(conn, sender["id"], bot_reply)
            if res_bot:
                b_conv_id, b_msg = res_bot
                await manager.send_to_user(
                    sender["id"],
                    {
                        "event": "new_message",
                        "conversation_id": b_conv_id,
                        "message": b_msg,
                    },
                )

    # Green & Gold VIP Auto-Reply when Busy (rate-limited once per 3 minutes per conversation)
    if conv["type"] == "direct" and not (sender["is_bot"] if "is_bot" in sender.keys() else False):
        other_id = next((uid for uid in member_ids if uid != sender["id"]), None)
        if other_id:
            peer_u = conn.execute("SELECT * FROM users WHERE id = ?", (other_id,)).fetchone()
            if peer_u and not peer_u["is_bot"] and get_tier_limits(peer_u)["auto_reply"]:
                p_set = parse_settings(peer_u["settings_json"])
                ar_text = (p_set.get("auto_reply_text") or "").strip()
                if p_set.get("auto_reply_enabled") and ar_text:
                    recent_cutoff = (datetime.now(timezone.utc) - timedelta(minutes=3)).isoformat()
                    recent_ar = conn.execute(
                        "SELECT id FROM messages WHERE conversation_id = ? AND sender_id = ? AND created_at >= ? LIMIT 1",
                        (conversation_id, other_id, recent_cutoff),
                    ).fetchone()
                    if not recent_ar:
                        ar_now = utc_now()
                        ar_cur = conn.execute(
                            "INSERT INTO messages (conversation_id, sender_id, msg_type, content, created_at) VALUES (?, ?, 'text', ?, ?)",
                            (conversation_id, other_id, encrypt_db_text(f"🤖 رد تلقائي: {ar_text}"), ar_now),
                        )
                        conn.execute("UPDATE conversations SET updated_at = ? WHERE id = ?", (ar_now, conversation_id))
                        conn.commit()
                        ar_row = conn.execute("SELECT * FROM messages WHERE id = ?", (ar_cur.lastrowid,)).fetchone()
                        for uid in member_ids:
                            await manager.send_to_user(
                                uid,
                                {"event": "new_message", "conversation_id": conversation_id, "message": serialize_message(conn, ar_row, uid)},
                            )

    return serialize_message(conn, msg_row, sender["id"])


def _pick_non_repeating(options: list[str], recent_bot_texts: list[str]) -> str:
    """Pick a reply variant that was NOT used in recent Admin Bot messages in this conversation."""
    fresh = [opt for opt in options if not any(opt[:28] in prev for prev in recent_bot_texts)]
    pool = fresh if fresh else options
    return secrets.choice(pool)


def build_smart_bot_reply(
    conn: sqlite3.Connection,
    conversation_id: int,
    bot_id: int,
    sender: sqlite3.Row,
    content: str,
) -> tuple[str, bool]:
    """Generate a professional, detailed, context-aware, non-repeating Arabic reply.
    Returns (reply_text, should_create_ticket)."""
    name = (sender["display_name"] or "صديقي").strip()
    low = content.strip().lower()
    snippet = content.strip()[:75]
    recent_rows = conn.execute(
        "SELECT content FROM messages WHERE conversation_id = ? AND sender_id = ? ORDER BY id DESC LIMIT 6",
        (conversation_id, bot_id),
    ).fetchall()
    recent = [r["content"] or "" for r in recent_rows]

    # 1) Pure greetings (no bug ticket needed)
    greetings = ("السلام", "مرحبا", "مرحباً", "اهلا", "أهلا", "أهلاً", "هلا", "هاي", "hello", "hi", "صباح", "مساء", "كيف حالك", "كيفك")
    if len(low) <= 28 and any(g in low for g in greetings) and not any(w in low for w in ("مشكلة", "عطل", "خطأ", "لايعمل", "لا يعمل", "معلق", "مايفتح", "لايفتح")):
        reply = _pick_non_repeating(
            [
                f"أهلاً وسهلاً بك يا {name} 👋 يسعدني تواصلك معي! أخبرني بالتفصيل بما تواجهه أو أي ميزة تود الاستفسار عنها وسأساعدك فوراً.",
                f"مرحباً يا {name} 💙 أنا معك الآن على مدار الساعة — اشرح لي المشكلة أو السؤال الذي لديك وسأتابع معك خطوة بخطوة.",
                f"حيّاك الله يا {name} ✨ تفضّل بطرح سؤالك أو وصف أي خلل لاحظته في بيجر، وسأقوم بتحليله ومعالجته لك بكل اهتمام.",
                f"يا هلا بك يا {name} 🌟 كيف يمكنني خدمتك اليوم؟ سواء كانت لديك ملاحظة تقنية أو اقتراح تحسين، أنا أستمع إليك.",
            ],
            recent,
        )
        return reply, False

    # 2) Pure thanks / closing
    thanks = ("شكرا", "شكراً", "مشكور", "يعطيك العاف", "تسلم", "ممتاز", "تمام", "احسنت", "أحسنت", "رائع", "thanks", "ok")
    if len(low) <= 32 and any(t in low for t in thanks) and not any(w in low for w in ("مشكلة", "عطل", "لكن", "بس", "خطأ", "ما")):
        reply = _pick_non_repeating(
            [
                f"العفو يا {name} 💙 هذا واجبنا دائماً! إذا ظهرت لك أي ملاحظة أخرى لاحقاً لا تتردد في مراسلتي في أي وقت.",
                f"يسعدني جداً أنني استطعت مساعدتك يا {name} 🌟 نتمنى لك تجربة رائعة وسلسة على تطبيق بيجر!",
                f"على الرحب والسعة يا {name} ✨ أنا متواجد هنا دائماً لخدمتك ومتابعة أي استفسار جديد.",
            ],
            recent,
        )
        return reply, False

    # 3) Topic-specific detailed professional responses + varied framing
    openings = [
        f"أهلاً بك يا {name}، قرأت رسالتك بعناية حول «{snippet}».",
        f"شكراً لتواصلك وتوضيحك يا {name} بخصوص «{snippet}».",
        f"اطّلعت الآن على تفاصيل ملاحظتك يا {name} («{snippet}») وأقدّر حرصك على إبلاغنا.",
        f"مرحباً يا {name}، استلمت شرحك بخصوص «{snippet}» وأتابع الأمر معك مباشرة.",
    ]
    opening = _pick_non_repeating(openings, recent)

    detail = ""
    followup = ""

    if any(k in low for k in ("مكالم", "اتصال", "صوت", "مايسمع", "ما يسمع", "ميكروفون", "كاميرا", "فيديو")):
        detail = (
            "📞 بخصوص المكالمات والصوت:\n"
            "• تأكد أولاً من منح تطبيق بيجر صلاحية الميكروفون من إعدادات الهاتف.\n"
            "• داخل شاشة المكالمة يمكنك الضغط على زر مكبر الصوت (🔊) لرفع وضوح الصوت، كما يقوم التطبيق تلقائياً بالتبديل إلى الجسر الصوتي المشفّر عند ضعف الشبكة."
        )
        followup = "هل يحدث هذا الأمر في المكالمات الصوتية فقط أم الفيديو أيضاً، وهل يظهر لك عدّاد وقت المكالمة؟"
    elif any(k in low for k in ("زامل", "زوامل", "قناة", "قنوات", "عيسى", "سالم", "تنزيل", "تحميل")):
        detail = (
            "🎵 بخصوص القنوات والزوامل:\n"
            "• لتشغيل أي زامل في الخلفية اضغط على زر التشغيل مباشرة وسيستمر حتى أثناء تنقلك داخل التطبيق.\n"
            "• لتنزيل أي زامل بصيغة MP3 على جهازك، اضغط على النقاط الثلاث (⋮) بجانب الزامل ← «⬇️ تنزيل الزامل على الجهاز» وستجده في مجلد التنزيلات (Downloads)."
        )
        followup = "إذا كان هناك زامل معيّن لا يشتغل أو لا ينزل معك، اكتب لي اسمه وسأفحصه فوراً."
    elif any(k in low for k in ("حال", "حالات", "ستوري", "قص", "مشاهد")):
        detail = (
            "⭕ بخصوص الحالات والقصص (24 ساعة):\n"
            "• تظهر لك حالات جهات اتصالك والمستخدمين الذين تتواصل معهم فقط، وتختفي تلقائياً بعد 24 ساعة.\n"
            "• يمكنك التفاعل بالإيموجي أو كتابة رسالة إعجاب مباشرة أسفل أي حالة لتصل فوراً إلى محادثة صاحبها."
        )
        followup = "هل المشكلة في نشر حالتك الجديدة أم في ظهور حالات جهات اتصالك؟"
    elif any(k in low for k in ("حذف", "امسح", "تعديل", "رد", "توجيه")):
        detail = (
            "💬 بخصوص إدارة الرسائل (حذف / تعديل / رد / توجيه):\n"
            "• اضغط ضغطة مطوّلة على أي رسالة لتظهر لك أدوات التحديد بالأعلى: رد (↩️)، تعديل لرسائلك (✏️)، إعادة توجيه (↪️)، تثبيت (📌)، وحذف (🗑️).\n"
            "• رسائلك أنت يمكنك حذفها من عندك فقط أو من كلا الجهتين، أما رسائل الطرف الآخر فيمكنك حذفها من عندك فقط حفاظاً على الخصوصية."
        )
        followup = "أخبرني إذا كان أحد هذه الأزرار لا يستجيب معك بالشكل المطلوب."
    elif any(k in low for k in ("جهات", "جهة اتصال", "ارقام", "أرقام", "دعوة", "مفضل")):
        detail = (
            "👥 بخصوص جهات الاتصال والمفضلة:\n"
            "• أي شخص تتراسل معه يظهر تلقائياً في «💬 جهات بيجر»، ويمكنك تمييزه بنجمة للمفضلة (⭐) أو تثبيته بالضغط المطوّل.\n"
            "• ولدعوة أصدقائك من هاتفك، افتح تبويب «📱 جهات الهاتف» داخل صفحة جهات الاتصال واضغط «📩 دعوة» بجانب أي اسم."
        )
        followup = "هل تواجه صعوبة في إضافة رقم معيّن أم في عرض جهات اتصال الهاتف؟"
    elif any(k in low for k in ("خلفي", "مظهر", "لون", "داكن", "فاتح", "لغة", "انجليزي", "صورة", "بروفايل")):
        detail = (
            "🎨 بخصوص التخصيص والمظهر والملف الشخصي:\n"
            "• لتغيير خلفية المحادثة أو المظهر الفاتح/الداكن: «الإعدادات» ← «المظهر وخلفية المحادثة».\n"
            "• لتغيير اللغة: «الإعدادات» ← «اللغة / Language»، ولتغيير صورتك الشخصية اضغط مباشرة على صورتك أعلى الإعدادات."
        )
        followup = "أخبرني إن كان التغيير لا يُحفظ معك بعد اختياره."
    elif any(k in low for k in ("اشعار", "إشعار", "تنبيه", "اهتزاز")):
        detail = (
            "🔔 بخصوص الإشعارات والتنبيهات:\n"
            "• تأكد من تفعيل الإشعارات داخل «الإعدادات» ← «الإشعارات»، وكذلك السماح لإشعارات تطبيق بيجر من إعدادات نظام هاتفك."
        )
        followup = "هل الإشعارات لا تصل تماماً أم تصل بدون صوت/اهتزاز؟"
    elif any(k in low for k in ("بحث", "ابحث", "رسالة قديم")):
        detail = (
            "🔎 بخصوص البحث السريع:\n"
            "• يمكنك كتابة أي كلمة أو جزء من أي رسالة في خانة البحث أعلى تبويب «الرسائل»، وسيعرض لك التطبيق كل الرسائل المطابقة مع إمكانية الانتقال المباشر للرسالة بضغطة واحدة."
        )
        followup = "هل هناك رسالة محددة لم تظهر لك في نتائج البحث؟"
    else:
        detail = _pick_non_repeating(
            [
                "🔍 قمت بتحليل وصفك وتسجيل كافة تفاصيله بدقة ليتم فحصها ومعالجتها على جميع الأجهزة.",
                "🛠️ أخذت ملاحظتك بعين الاعتبار بالكامل وتمت إضافتها مباشرة إلى قائمة الفحص والإصلاح التقني.",
                "⚙️ وصلتني الفكرة بوضوح، وسيتم التحقق من السبب التقني وإطلاق الإصلاح تلقائياً لجميع المستخدمين فور جاهزيته.",
            ],
            recent,
        )
        followup = _pick_non_repeating(
            [
                "للمساعدة في تسريع الحل: في أي صفحة داخل التطبيق حدثت معك هذه المشكلة تحديداً؟",
                "إذا كان بإمكانك ذكر الخطوة التي قمت بها قبل ظهور المشكلة فسيكون ذلك مفيداً جداً لتسريع المعالجة.",
                "هل تتكرر معك المشكلة في كل مرة أم ظهرت مرة واحدة فقط؟",
            ],
            recent,
        )

    closings = [
        "📋 تم فتح متابعة خاصة برقم #{ticket_id}، وسأرسل لك إشعاراً هنا فور الانتهاء من المعالجة.",
        "✅ سجّلت بلاغك تحت الرقم المرجعي #{ticket_id} للمتابعة المستمرة، وسأبلغك شخصياً بمجرد اكتمال الإصلاح.",
        "🧾 تم توثيق طلبك برقم #{ticket_id} وتحويله للمعالجة التلقائية — سأوافيك بالتحديث فور جاهزيته 💙",
    ]
    closing = _pick_non_repeating(closings, recent)
    full_reply = f"{opening}\n\n{detail}\n\n{followup}\n\n{closing}"
    return full_reply, True


@app.post("/api/conversations/{conversation_id}/messages")
async def send_text_message(
    conversation_id: int, req: TextMessageReq, user: sqlite3.Row = Depends(current_user)
):
    content = req.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="الرسالة فارغة")
    conn = get_conn()
    try:
        msg = await _validate_and_broadcast_message(
            conn,
            conversation_id,
            user,
            msg_type="text",
            content=content,
            reply_to_id=req.reply_to_id,
            is_forwarded=req.is_forwarded,
        )
        return {"message": msg}
    finally:
        conn.close()


@app.post("/api/conversations/{conversation_id}/messages/delete-bulk")
async def delete_messages_bulk(
    conversation_id: int, req: BulkDeleteMessagesReq, user: sqlite3.Row = Depends(current_user)
):
    if not req.message_ids:
        return {"ok": True, "deleted_ids": []}
    conn = get_conn()
    try:
        member = conn.execute(
            "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
            (conversation_id, user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="ليس لديك صلاحية الوصول لهذه المحادثة")

        placeholders = ",".join("?" for _ in req.message_ids)
        rows = conn.execute(
            f"SELECT id FROM messages WHERE conversation_id = ? AND id IN ({placeholders})",
            [conversation_id, *req.message_ids],
        ).fetchall()
        deleted_ids = [r["id"] for r in rows]
        if deleted_ids:
            if req.scope == "me":
                for mid in deleted_ids:
                    conn.execute(
                        """
                        INSERT INTO message_user_state (message_id, user_id, is_deleted_for_me)
                        VALUES (?, ?, 1)
                        ON CONFLICT(message_id, user_id) DO UPDATE SET is_deleted_for_me = 1
                        """,
                        (mid, user["id"]),
                    )
                conn.commit()
            else:
                # Ticket #1 Fix: A user can ONLY delete their OWN messages for everyone!
                # Never allow deleting another user's or Admin Bot's messages for everyone.
                ph2 = ",".join("?" for _ in deleted_ids)
                own_rows = conn.execute(
                    f"SELECT id FROM messages WHERE id IN ({ph2}) AND sender_id = ?",
                    [*deleted_ids, user["id"]],
                ).fetchall()
                own_ids = [r["id"] for r in own_rows]
                if not own_ids:
                    raise HTTPException(
                        status_code=403,
                        detail="لا يمكنك حذف رسائل الآخرين أو رسائل البوت من كلا الجهتين — يمكنك حذفها من عندك فقط",
                    )
                ph3 = ",".join("?" for _ in own_ids)
                conn.execute(f"DELETE FROM messages WHERE id IN ({ph3})", own_ids)
                conn.commit()
                deleted_ids = own_ids
                members = conn.execute(
                    "SELECT user_id FROM conversation_members WHERE conversation_id = ?",
                    (conversation_id,),
                ).fetchall()
                await manager.send_to_users(
                    [m["user_id"] for m in members],
                    {
                        "event": "messages_deleted",
                        "conversation_id": conversation_id,
                        "message_ids": own_ids,
                    },
                )
        return {"ok": True, "deleted_ids": deleted_ids, "scope": req.scope}
    finally:
        conn.close()


@app.post("/api/conversations/{conversation_id}/messages/{message_id}/star")
def toggle_star_message(conversation_id: int, message_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        cur = conn.execute(
            "SELECT is_starred FROM message_user_state WHERE message_id = ? AND user_id = ?",
            (message_id, user["id"]),
        ).fetchone()
        new_val = 0 if (cur and cur["is_starred"]) else 1
        conn.execute(
            """
            INSERT INTO message_user_state (message_id, user_id, is_starred)
            VALUES (?, ?, ?)
            ON CONFLICT(message_id, user_id) DO UPDATE SET is_starred = excluded.is_starred
            """,
            (message_id, user["id"], new_val),
        )
        conn.commit()
        return {"ok": True, "is_starred": bool(new_val)}
    finally:
        conn.close()


@app.post("/api/conversations/{conversation_id}/messages/{message_id}/pin")
async def toggle_pin_message(conversation_id: int, message_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        msg = conn.execute(
            "SELECT * FROM messages WHERE id = ? AND conversation_id = ?",
            (message_id, conversation_id),
        ).fetchone()
        if not msg:
            raise HTTPException(status_code=404, detail="الرسالة غير موجودة")
        new_val = 0 if msg["is_pinned"] else 1
        if new_val == 1:
            conn.execute("UPDATE messages SET is_pinned = 0 WHERE conversation_id = ?", (conversation_id,))
        conn.execute("UPDATE messages SET is_pinned = ? WHERE id = ?", (new_val, message_id))
        conn.commit()
        members = conn.execute(
            "SELECT user_id FROM conversation_members WHERE conversation_id = ?",
            (conversation_id,),
        ).fetchall()
        await manager.send_to_users(
            [m["user_id"] for m in members],
            {"event": "message_updated", "conversation_id": conversation_id, "message_id": message_id, "is_pinned": bool(new_val)},
        )
        return {"ok": True, "is_pinned": bool(new_val)}
    finally:
        conn.close()


@app.post("/api/conversations/{conversation_id}/messages/{message_id}/react")
async def toggle_react_message(
    conversation_id: int, message_id: int, req: ReactionReq, user: sqlite3.Row = Depends(current_user)
):
    conn = get_conn()
    try:
        exists = conn.execute(
            "SELECT 1 FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?",
            (message_id, user["id"], req.emoji),
        ).fetchone()
        if exists:
            conn.execute(
                "DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?",
                (message_id, user["id"], req.emoji),
            )
        else:
            # WhatsApp-style: 1 reaction per user per message — selecting a new emoji replaces the old one!
            conn.execute(
                "DELETE FROM message_reactions WHERE message_id = ? AND user_id = ?",
                (message_id, user["id"]),
            )
            conn.execute(
                "INSERT INTO message_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)",
                (message_id, user["id"], req.emoji, utc_now()),
            )
        conn.commit()
        msg_row = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
        members = conn.execute(
            "SELECT user_id FROM conversation_members WHERE conversation_id = ?",
            (conversation_id,),
        ).fetchall()
        for m in members:
            await manager.send_to_user(
                m["user_id"],
                {
                    "event": "message_updated",
                    "conversation_id": conversation_id,
                    "message": serialize_message(conn, msg_row, m["user_id"]),
                },
            )
        return {"ok": True, "message": serialize_message(conn, msg_row, user["id"])}
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Channels (قنوات) - Create, Subscribe, Audio/Media Posts & Emoji Reactions
# ---------------------------------------------------------------------------
def _serialize_channel_post(conn: sqlite3.Connection, row: sqlite3.Row, viewer_id: int) -> dict[str, Any]:
    rx_rows = conn.execute(
        "SELECT emoji, user_id FROM channel_post_reactions WHERE post_id = ?",
        (row["id"],),
    ).fetchall()
    rx_map: dict[str, dict[str, Any]] = {}
    for r in rx_rows:
        em = r["emoji"]
        if em not in rx_map:
            rx_map[em] = {"emoji": em, "count": 0, "reacted_by_me": False}
        rx_map[em]["count"] += 1
        if r["user_id"] == viewer_id:
            rx_map[em]["reacted_by_me"] = True
    return {
        "id": row["id"],
        "channel_id": row["channel_id"],
        "post_type": row["post_type"],
        "title": row["title"] or "",
        "content": row["content"] or "",
        "media_url": row["media_url"] or "",
        "media_size": row["media_size"] or 0,
        "reactions": list(rx_map.values()),
        "created_at": row["created_at"],
    }


@app.get("/api/channels")
def list_channels(user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        rows = conn.execute(
            """
            SELECT ch.*,
                   (SELECT COUNT(*) FROM channel_subscribers cs WHERE cs.channel_id = ch.id) AS subscribers_count,
                   (SELECT COUNT(*) FROM channel_posts cp WHERE cp.channel_id = ch.id) AS posts_count,
                   EXISTS(SELECT 1 FROM channel_subscribers cs WHERE cs.channel_id = ch.id AND cs.user_id = ?) AS is_subscribed
            FROM channels ch
            ORDER BY ch.is_verified DESC, subscribers_count DESC, ch.id ASC
            """,
            (user["id"],),
        ).fetchall()
        out = []
        for r in rows:
            out.append(
                {
                    "id": r["id"],
                    "title": r["title"],
                    "description": r["description"] or "",
                    "avatar_url": r["avatar_url"] or "",
                    "avatar_color": r["avatar_color"] or "#0ea5ff",
                    "owner_id": r["owner_id"],
                    "is_owner": r["owner_id"] == user["id"],
                    "is_verified": bool(r["is_verified"]),
                    "subscribers_count": r["subscribers_count"],
                    "posts_count": r["posts_count"],
                    "is_subscribed": bool(r["is_subscribed"]),
                    "created_at": r["created_at"],
                }
            )
        return {"channels": out}
    finally:
        conn.close()


@app.post("/api/channels")
async def create_channel(
    title: str = Form(...),
    description: str = Form(default=""),
    avatar: Optional[UploadFile] = File(default=None),
    user: sqlite3.Row = Depends(current_user),
):
    if not user["is_owner"]:
        raise HTTPException(status_code=403, detail="إنشاء القنوات محصور بمالك التطبيق فقط")
    title = title.strip()
    if len(title) < 2:
        raise HTTPException(status_code=400, detail="يرجى كتابة اسم للقناة (حرفين على الأقل)")
    avatar_url = ""
    if avatar and avatar.filename:
        ext = Path(avatar.filename).suffix.lower()
        if ext in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
            data = await avatar.read()
            if len(data) <= 5 * 1024 * 1024:
                fname = f"ch_avatar_{secrets.token_hex(6)}{ext}"
                (UPLOAD_DIR / fname).write_bytes(data)
                avatar_url = f"/uploads/{fname}"

    conn = get_conn()
    try:
        now = utc_now()
        cur = conn.execute(
            """
            INSERT INTO channels (title, description, avatar_url, avatar_color, owner_id, is_verified, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (title, description.strip(), avatar_url, secrets.choice(AVATAR_COLORS), user["id"], 1 if user["is_owner"] else 0, now),
        )
        ch_id = cur.lastrowid
        conn.execute(
            "INSERT OR IGNORE INTO channel_subscribers (channel_id, user_id, joined_at) VALUES (?, ?, ?)",
            (ch_id, user["id"], now),
        )
        conn.commit()
        return {"ok": True, "channel_id": ch_id, "message": f"تم إنشاء قناة «{title}» بنجاح"}
    finally:
        conn.close()


@app.post("/api/channels/{channel_id}/subscribe")
def subscribe_channel(channel_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        conn.execute(
            "INSERT OR IGNORE INTO channel_subscribers (channel_id, user_id, joined_at) VALUES (?, ?, ?)",
            (channel_id, user["id"], utc_now()),
        )
        conn.commit()
        return {"ok": True, "is_subscribed": True}
    finally:
        conn.close()


@app.delete("/api/channels/{channel_id}/subscribe")
def unsubscribe_channel(channel_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        conn.execute(
            "DELETE FROM channel_subscribers WHERE channel_id = ? AND user_id = ?",
            (channel_id, user["id"]),
        )
        conn.commit()
        return {"ok": True, "is_subscribed": False}
    finally:
        conn.close()


@app.get("/api/channels/{channel_id}/posts")
def list_channel_posts(channel_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        ch = conn.execute("SELECT * FROM channels WHERE id = ?", (channel_id,)).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="القناة غير موجودة")
        rows = conn.execute(
            "SELECT * FROM channel_posts WHERE channel_id = ? ORDER BY id ASC",
            (channel_id,),
        ).fetchall()
        return {"posts": [_serialize_channel_post(conn, r, user["id"]) for r in rows]}
    finally:
        conn.close()


@app.post("/api/channels/{channel_id}/posts")
def create_channel_text_post(channel_id: int, req: ChannelTextPostReq, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        ch = conn.execute("SELECT * FROM channels WHERE id = ?", (channel_id,)).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="القناة غير موجودة")
        if not user["is_owner"]:
            raise HTTPException(status_code=403, detail="النشر والتعديل في القنوات محصور بمالك التطبيق فقط")
        cur = conn.execute(
            """
            INSERT INTO channel_posts (channel_id, author_id, post_type, title, content, created_at)
            VALUES (?, ?, 'text', ?, ?, ?)
            """,
            (channel_id, user["id"], req.title.strip(), req.content.strip(), utc_now()),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM channel_posts WHERE id = ?", (cur.lastrowid,)).fetchone()
        return {"post": _serialize_channel_post(conn, row, user["id"])}
    finally:
        conn.close()


@app.post("/api/channels/{channel_id}/media")
async def create_channel_media_post(
    channel_id: int,
    post_type: str = Form(default="audio"),
    title: str = Form(default=""),
    caption: str = Form(default=""),
    file: UploadFile = File(...),
    user: sqlite3.Row = Depends(current_user),
):
    conn = get_conn()
    try:
        ch = conn.execute("SELECT * FROM channels WHERE id = ?", (channel_id,)).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="القناة غير موجودة")
        if not user["is_owner"]:
            raise HTTPException(status_code=403, detail="النشر والتعديل في القنوات محصور بمالك التطبيق فقط")
        data = await file.read()
        if len(data) > 50 * 1024 * 1024:
            raise HTTPException(status_code=400, detail="حجم الملف يتجاوز 50 ميجابايت")
        orig_name = Path(file.filename or "media.mp3")
        ext = orig_name.suffix.lower() or ".mp3"
        safe_name = f"ch_{channel_id}_{secrets.token_hex(8)}{ext}"
        (UPLOAD_DIR / safe_name).write_bytes(data)
        track_title = title.strip() or orig_name.stem
        cur = conn.execute(
            """
            INSERT INTO channel_posts (channel_id, author_id, post_type, title, content, media_url, media_size, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (channel_id, user["id"], post_type, track_title, caption.strip(), f"/uploads/{safe_name}", len(data), utc_now()),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM channel_posts WHERE id = ?", (cur.lastrowid,)).fetchone()
        return {"post": _serialize_channel_post(conn, row, user["id"])}
    finally:
        conn.close()


@app.delete("/api/channels/{channel_id}/posts/{post_id}")
def delete_channel_post(channel_id: int, post_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        ch = conn.execute("SELECT * FROM channels WHERE id = ?", (channel_id,)).fetchone()
        if not ch or not user["is_owner"]:
            raise HTTPException(status_code=403, detail="حذف المنشورات في القنوات محصور بمالك التطبيق فقط")
        conn.execute("DELETE FROM channel_posts WHERE id = ? AND channel_id = ?", (post_id, channel_id))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.post("/api/channels/{channel_id}/posts/{post_id}/react")
def toggle_react_channel_post(
    channel_id: int, post_id: int, req: ReactionReq, user: sqlite3.Row = Depends(current_user)
):
    conn = get_conn()
    try:
        exists = conn.execute(
            "SELECT 1 FROM channel_post_reactions WHERE post_id = ? AND user_id = ? AND emoji = ?",
            (post_id, user["id"], req.emoji),
        ).fetchone()
        if exists:
            conn.execute(
                "DELETE FROM channel_post_reactions WHERE post_id = ? AND user_id = ? AND emoji = ?",
                (post_id, user["id"], req.emoji),
            )
        else:
            # WhatsApp-style: 1 reaction per user per post — selecting a new emoji replaces the old one!
            conn.execute(
                "DELETE FROM channel_post_reactions WHERE post_id = ? AND user_id = ?",
                (post_id, user["id"]),
            )
            conn.execute(
                "INSERT INTO channel_post_reactions (post_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)",
                (post_id, user["id"], req.emoji, utc_now()),
            )
        conn.commit()
        row = conn.execute("SELECT * FROM channel_posts WHERE id = ?", (post_id,)).fetchone()
        return {"ok": True, "post": _serialize_channel_post(conn, row, user["id"])}
    finally:
        conn.close()


@app.get("/api/owner/tickets")
def list_support_tickets(
    status: str = Query(default="open"),
    user: sqlite3.Row = Depends(current_user),
):
    if not user["is_owner"]:
        raise HTTPException(status_code=403, detail="هذه الصلاحية مخصصة لمالك التطبيق فقط")
    conn = get_conn()
    try:
        if status == "all":
            rows = conn.execute(
                """
                SELECT t.*, u.display_name, u.pager_number
                FROM support_tickets t
                JOIN users u ON u.id = t.user_id
                ORDER BY t.id DESC LIMIT 100
                """
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT t.*, u.display_name, u.pager_number
                FROM support_tickets t
                JOIN users u ON u.id = t.user_id
                WHERE t.status = ?
                ORDER BY t.id ASC LIMIT 100
                """,
                (status,),
            ).fetchall()
        return {
            "tickets": [
                {
                    "id": r["id"],
                    "user_id": r["user_id"],
                    "conversation_id": r["conversation_id"],
                    "display_name": r["display_name"],
                    "pager_number": r["pager_number"],
                    "message": r["message"],
                    "status": r["status"],
                    "resolution_note": r["resolution_note"] or "",
                    "created_at": r["created_at"],
                    "resolved_at": r["resolved_at"],
                }
                for r in rows
            ]
        }
    finally:
        conn.close()


@app.post("/api/owner/tickets/{ticket_id}/resolve")
async def resolve_support_ticket(
    ticket_id: int,
    req: ResolveTicketReq,
    user: sqlite3.Row = Depends(current_user),
):
    if not user["is_owner"]:
        raise HTTPException(status_code=403, detail="هذه الصلاحية مخصصة لمالك التطبيق فقط")
    conn = get_conn()
    try:
        t_row = conn.execute("SELECT * FROM support_tickets WHERE id = ?", (ticket_id,)).fetchone()
        if not t_row:
            raise HTTPException(status_code=404, detail="التذكرة غير موجودة")
        now = utc_now()
        conn.execute(
            "UPDATE support_tickets SET status = 'resolved', resolution_note = ?, resolved_at = ? WHERE id = ?",
            (req.resolution_note.strip(), now, ticket_id),
        )
        conn.commit()

        # Send personalized notification from Admin Bot directly to the reporting user!
        notify_text = (
            f"✅ تم إصلاح مشكلتك بنجاح (تذكرة رقم #{ticket_id})!\n\n"
            f"🔧 تفاصيل الإصلاح:\n{req.resolution_note.strip()}\n\n"
            f"✨ التحديث متاح لديك الآن تلقائياً — شكراً لمساعدتنا في تطوير بيجر 💙"
        )
        res_bot = send_admin_bot_message_sync(conn, t_row["user_id"], notify_text)
        if res_bot:
            b_conv_id, b_msg = res_bot
            await manager.send_to_user(
                t_row["user_id"],
                {
                    "event": "new_message",
                    "conversation_id": b_conv_id,
                    "message": b_msg,
                },
            )
        return {"ok": True, "ticket_id": ticket_id, "message": "تم إغلاق التذكرة وإبلاغ المستخدم بنجاح"}
    finally:
        conn.close()


@app.post("/api/owner/send-account-cards")
async def owner_send_account_cards(user: sqlite3.Row = Depends(current_user)):
    """Send each user their exact personalized account card (real Byjr number + direct password reset guide) via Admin Bot."""
    if not user["is_owner"]:
        raise HTTPException(status_code=403, detail="هذه الصلاحية مخصصة لمالك التطبيق فقط")
    conn = get_conn()
    try:
        bot = conn.execute("SELECT id FROM users WHERE is_bot = 1 OR pager_number = ? LIMIT 1", (BOT_PAGER_NUMBER,)).fetchone()
        bot_id = bot["id"] if bot else -1
        targets = conn.execute("SELECT id, display_name, pager_number, verified_badge FROM users WHERE id != ?", (bot_id,)).fetchall()
        sent = 0
        for row in targets:
            uid = row["id"]
            pnum = row["pager_number"]
            dname = row["display_name"]
            badge = (row["verified_badge"] or "").lower()
            badge_note = (
                " (توثيق ذهبي VIP 👑)" if badge == "gold"
                else " (توثيق أخضر 💚)" if badge == "green"
                else " (توثيق أحمر ❤️)" if badge == "red"
                else ""
            )
            msg_txt = (
                f"🔐 بطاقة بيانات حسابك الرسمي في بيجر — {dname}{badge_note}\n\n"
                f"• رقم بيجر الخاص بك لتسجيل الدخول: {pnum}\n"
                f"• كلمة السر: لحماية خصوصيتك الكاملة، يتم تشفير كلمة السر بتشفير أحادي الاتجاه (PBKDF2-SHA256) فلا يستطيع أحد — ولا حتى السيرفر — رؤيتها.\n"
                f"• إذا نسيت كلمة السر أو أردت تعيين كلمة سر جديدة لحسابك الآن:\n"
                f"  افتح «الإعدادات» ⇐ «تعديل الملف الشخصي» ⇐ اكتب كلمة السر الجديدة مباشرة في خانة «كلمة السر الجديدة» واضغط حفظ (تم تفعيل التغيير المباشر بدون الحاجة لكلمة السر القديمة ✅).\n\n"
                f"✨ كما تم إصلاح مشغّل الرسائل الصوتية بتصميم جديد أنيق وتطوير شكل المحادثات!"
            )
            res = send_admin_bot_message_sync(conn, uid, msg_txt)
            if res:
                conv_id, payload_msg = res
                sent += 1
                await manager.send_to_user(
                    uid,
                    {"event": "new_message", "conversation_id": conv_id, "message": payload_msg},
                )
        return {"ok": True, "sent_count": sent}
    finally:
        conn.close()


@app.post("/api/owner/send-vip-benefits")
async def owner_send_vip_benefits(user: sqlite3.Row = Depends(current_user)):
    """Send VIP benefits explanation + new VIP number ONLY to verified users (never to unverified users)."""
    if not user["is_owner"]:
        raise HTTPException(status_code=403, detail="Owner only")
    conn = get_conn()
    try:
        bot = conn.execute("SELECT id FROM users WHERE is_bot = 1 OR pager_number = ? LIMIT 1", (BOT_PAGER_NUMBER,)).fetchone()
        bot_id = bot["id"] if bot else -1
        targets = conn.execute(
            """
            SELECT id, display_name, pager_number, verified_badge, is_owner
            FROM users
            WHERE is_verified = 1 AND is_bot = 0 AND id != ?
            ORDER BY id ASC
            """,
            (bot_id,),
        ).fetchall()
        sent_to = []
        for row in targets:
            uid = row["id"]
            pnum = row["pager_number"]
            dname = row["display_name"]
            badge = (row["verified_badge"] or ("premium" if row["is_owner"] else "red")).lower()
            msg_txt = build_vip_benefits_message(dname, badge, pnum, is_upgrade=True)
            res = send_admin_bot_message_sync(conn, uid, msg_txt)
            if res:
                conv_id, payload_msg = res
                sent_to.append({"id": uid, "name": dname, "pager": pnum, "badge": badge})
                await manager.send_to_user(
                    uid,
                    {"event": "new_message", "conversation_id": conv_id, "message": payload_msg},
                )
        return {"ok": True, "sent_count": len(sent_to), "recipients": sent_to}
    finally:
        conn.close()


class PurgeBotReq(BaseModel):
    contains: str


@app.post("/api/owner/purge-bot-broadcast")
def owner_purge_bot_broadcast(req: PurgeBotReq, user: sqlite3.Row = Depends(current_user)):
    if not user["is_owner"]:
        raise HTTPException(status_code=403, detail="Owner only")
    needle = req.contains.strip()
    if len(needle) < 4:
        raise HTTPException(status_code=400, detail="Substring too short")
    conn = get_conn()
    try:
        bot = conn.execute("SELECT id FROM users WHERE is_bot = 1 OR pager_number = ? LIMIT 1", (BOT_PAGER_NUMBER,)).fetchone()
        if not bot:
            return {"ok": True, "deleted": 0}
        rows = conn.execute("SELECT id, content FROM messages WHERE sender_id = ? ORDER BY id DESC LIMIT 200", (bot["id"],)).fetchall()
        deleted = 0
        for r in rows:
            txt = decrypt_db_text(r["content"] or "")
            if needle in txt:
                conn.execute("DELETE FROM messages WHERE id = ?", (r["id"],))
                deleted += 1
        conn.commit()
        return {"ok": True, "deleted": deleted}
    finally:
        conn.close()


@app.post("/api/owner/broadcast")
async def owner_broadcast(req: OwnerBroadcastReq, user: sqlite3.Row = Depends(current_user)):
    if not user["is_owner"]:
        raise HTTPException(status_code=403, detail="هذه الصلاحية مخصصة لمالك التطبيق فقط")
    content = req.content.strip()
    if req.include_download_link:
        content += "\n\n⬇️ رابط تحميل أحدث نسخة من بيجر:\nhttps://byjr-app-3.onrender.com/download"

    conn = get_conn()
    try:
        bot = conn.execute("SELECT id FROM users WHERE is_bot = 1 OR pager_number = ? LIMIT 1", (BOT_PAGER_NUMBER,)).fetchone()
        bot_id = bot["id"] if bot else -1
        targets = conn.execute("SELECT id FROM users WHERE id != ?", (bot_id,)).fetchall()
        sent_count = 0
        for row in targets:
            uid = row["id"]
            res = send_admin_bot_message_sync(
                conn,
                uid,
                content,
                msg_type=req.msg_type or "text",
                media_url=req.media_url or "",
            )
            if res:
                conv_id, payload_msg = res
                sent_count += 1
                await manager.send_to_user(
                    uid,
                    {
                        "event": "new_message",
                        "conversation_id": conv_id,
                        "message": payload_msg,
                    },
                )
        return {
            "ok": True,
            "sent_count": sent_count,
            "message": f"تم إرسال التحديث عبر Admin Bot إلى {sent_count} مستخدم بنجاح!",
        }
    finally:
        conn.close()


@app.post("/api/conversations/{conversation_id}/media")
async def send_media_message(
    conversation_id: int,
    msg_type: str = Form(...),
    caption: str = Form(default=""),
    duration: float = Form(default=0.0),
    file: UploadFile = File(...),
    user: sqlite3.Row = Depends(current_user),
):
    if msg_type not in {"voice", "image", "video", "audio", "file"}:
        raise HTTPException(status_code=400, detail="نوع الملف غير مدعوم")

    data = await file.read()
    lim_mb = get_tier_limits(user)["max_upload_mb"]
    max_bytes = lim_mb * 1024 * 1024
    if len(data) > max_bytes:
        raise HTTPException(status_code=400, detail=f"حجم الملف يتجاوز الحد المسموح لحسابك ({lim_mb} ميجابايت)")

    orig_fname = (file.filename or "").strip()
    ext = Path(orig_fname).suffix.lower()
    if ext in {".php", ".sh", ".bat", ".cmd", ".ps1", ".vbs", ".htm", ".html", ".js"}:
        raise HTTPException(status_code=400, detail="صيغة هذا الملف غير مسموحة لأسباب أمنية")
    if not ext:
        guessed = mimetypes.guess_extension(file.content_type or "")
        ext = guessed or (".webm" if msg_type == "voice" else ".mp3" if msg_type == "audio" else ".bin")

    safe_name = f"{msg_type}_{conversation_id}_{secrets.token_hex(8)}{ext}"
    _persist_upload_blob(safe_name, data, file.content_type or "")
    media_url = f"/uploads/{safe_name}"
    final_caption = caption.strip() or (orig_fname if msg_type in {"file", "audio"} else "")

    conn = get_conn()
    try:
        msg = await _validate_and_broadcast_message(
            conn,
            conversation_id,
            user,
            msg_type=msg_type,
            content=final_caption,
            media_url=media_url,
            media_size=len(data),
            media_duration=duration,
        )
        return {"message": msg}
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Calls & Call History
# ---------------------------------------------------------------------------
@app.get("/api/calls/pending")
def get_pending_incoming_call(user: sqlite3.Row = Depends(current_user)):
    """Returns any active ringing incoming call for this user from the last 50s so calls ring even after background reconnect."""
    conn = get_conn()
    try:
        cutoff = (datetime.now(timezone.utc) - timedelta(seconds=50)).isoformat()
        row = conn.execute(
            """
            SELECT cl.*, u.display_name, u.pager_number, u.avatar_color, u.avatar_url
            FROM call_logs cl
            JOIN users u ON u.id = cl.caller_id
            WHERE cl.callee_id = ? AND cl.status = 'ringing' AND cl.started_at >= ?
            ORDER BY cl.id DESC LIMIT 1
            """,
            (user["id"], cutoff),
        ).fetchone()
        if not row:
            return {"call": None}
        return {
            "call": {
                "event": "incoming_call",
                "call_id": row["id"],
                "call_type": row["call_type"],
                "conversation_id": row["conversation_id"],
                "from_user": {
                    "id": row["caller_id"],
                    "display_name": row["display_name"],
                    "pager_number": row["pager_number"],
                    "avatar_color": row["avatar_color"],
                    "avatar_url": row["avatar_url"],
                },
            }
        }
    finally:
        conn.close()


@app.get("/api/calls")
def list_calls(user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        contact_map = get_contact_name_map(conn, user["id"])
        rows = conn.execute(
            """
            SELECT cl.*,
                   u_caller.display_name AS caller_name, u_caller.pager_number AS caller_number, u_caller.avatar_color AS caller_color,
                   u_callee.display_name AS callee_name, u_callee.pager_number AS callee_number, u_callee.avatar_color AS callee_color,
                   conv.title AS conv_title
            FROM call_logs cl
            JOIN users u_caller ON u_caller.id = cl.caller_id
            LEFT JOIN users u_callee ON u_callee.id = cl.callee_id
            LEFT JOIN conversations conv ON conv.id = cl.conversation_id
            WHERE cl.caller_id = ?
               OR cl.callee_id = ?
               OR (cl.conversation_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM conversation_members cm
                    WHERE cm.conversation_id = cl.conversation_id AND cm.user_id = ?
               ))
            ORDER BY cl.id DESC
            LIMIT 100
            """,
            (user["id"], user["id"], user["id"]),
        ).fetchall()

        calls = []
        for r in rows:
            is_outgoing = r["caller_id"] == user["id"]
            if r["call_type"].startswith("group"):
                peer_name = r["conv_title"] or "مكالمة جماعية"
                peer_number = ""
                peer_id = None
                peer_color = "#8b5cf6"
            elif is_outgoing:
                peer_id = r["callee_id"]
                peer_name = contact_map.get(peer_id, r["callee_name"] or "مستخدم")
                peer_number = r["callee_number"] or ""
                peer_color = r["callee_color"] or "#00c896"
            else:
                peer_id = r["caller_id"]
                peer_name = contact_map.get(peer_id, r["caller_name"] or "مستخدم")
                peer_number = r["caller_number"] or ""
                peer_color = r["caller_color"] or "#00c896"

            calls.append(
                {
                    "id": r["id"],
                    "call_type": r["call_type"],
                    "status": r["status"],
                    "direction": "outgoing" if is_outgoing else "incoming",
                    "peer_id": peer_id,
                    "peer_name": peer_name,
                    "peer_number": peer_number,
                    "peer_color": peer_color,
                    "conversation_id": r["conversation_id"],
                    "started_at": r["started_at"],
                    "ended_at": r["ended_at"],
                    "duration_seconds": r["duration_seconds"],
                }
            )
        return {"calls": calls}
    finally:
        conn.close()


@app.post("/api/calls/start")
async def start_call(req: CallStartReq, user: sqlite3.Row = Depends(current_user)):
    if req.call_type not in {"audio", "video", "group_audio", "group_video"}:
        raise HTTPException(status_code=400, detail="نوع المكالمة غير صالح")

    conn = get_conn()
    try:
        now = utc_now()
        if req.call_type.startswith("group"):
            if not req.conversation_id:
                raise HTTPException(status_code=400, detail="يرجى اختيار مجموعة لإجراء مكالمة جماعية")
            members = conn.execute(
                "SELECT user_id FROM conversation_members WHERE conversation_id = ?",
                (req.conversation_id,),
            ).fetchall()
            member_ids = [m["user_id"] for m in members]
            if user["id"] not in member_ids:
                raise HTTPException(status_code=403, detail="لست عضواً في هذه المجموعة")
            conv = conn.execute("SELECT title FROM conversations WHERE id = ?", (req.conversation_id,)).fetchone()
            cur = conn.execute(
                """
                INSERT INTO call_logs (caller_id, conversation_id, call_type, status, started_at)
                VALUES (?, ?, ?, 'ringing', ?)
                """,
                (user["id"], req.conversation_id, req.call_type, now),
            )
            call_id = cur.lastrowid
            conn.commit()
            other_ids = [uid for uid in member_ids if uid != user["id"]]
            await manager.send_to_users(
                other_ids,
                {
                    "event": "incoming_call",
                    "call_id": call_id,
                    "call_type": req.call_type,
                    "conversation_id": req.conversation_id,
                    "group_title": conv["title"] if conv else "مكالمة جماعية",
                    "caller": user_to_public(user, online_ids=manager.online_user_ids()),
                },
            )
            # High-priority background Web Push so callee wakes up & rings even if app is CLOSED!
            c_kind = "فيديو" if req.call_type == "video" else "صوتية"
            g_title = (conv["title"] if conv else "مكالمة جماعية") or "مكالمة جماعية"
            dispatch_web_push_async(
                other_ids,
                {
                    "type": "call",
                    "title": f"📞 مكالمة {c_kind} جماعية • {g_title}",
                    "body": f"{user['display_name']} يتصل الآن — اضغط للرد",
                    "call_id": call_id,
                    "conversation_id": req.conversation_id,
                    "tag": f"byjr-call-{call_id}",
                    "icon": (user["avatar_url"] or "/assets/logo.jpg"),
                },
                urgency="high",
            )
            return {
                "call_id": call_id,
                "call_type": req.call_type,
                "conversation_id": req.conversation_id,
                "target_user_ids": other_ids,
            }

        # Direct 1-on-1 call
        target = None
        if req.target_user_id:
            target = conn.execute("SELECT * FROM users WHERE id = ?", (req.target_user_id,)).fetchone()
        elif req.target_pager_number:
            num = clean_number(req.target_pager_number)
            if len(num) != 9:
                raise HTTPException(status_code=400, detail="يجب إدخال رقم صحيح مكون من 9 أرقام")
            target = conn.execute("SELECT * FROM users WHERE pager_number = ?", (num,)).fetchone()

        if not target:
            raise HTTPException(status_code=404, detail="لا يوجد مستخدم مسجل بهذا الرقم في تطبيق بيجر")
        if target["id"] == user["id"]:
            raise HTTPException(status_code=400, detail="لا يمكنك الاتصال بنفسك")

        i_blocked, they_blocked = is_blocked_between(conn, user["id"], target["id"])
        if i_blocked or they_blocked:
            raise HTTPException(status_code=403, detail="لا يمكن إجراء المكالمة بسبب وجود حظر بين الطرفين")

        cur = conn.execute(
            """
            INSERT INTO call_logs (caller_id, callee_id, call_type, status, started_at)
            VALUES (?, ?, ?, 'ringing', ?)
            """,
            (user["id"], target["id"], req.call_type, now),
        )
        call_id = cur.lastrowid
        conn.commit()

        await manager.send_to_user(
            target["id"],
            {
                "event": "incoming_call",
                "call_id": call_id,
                "call_type": req.call_type,
                "caller": user_to_public(user, online_ids=manager.online_user_ids()),
            },
        )
        # High-priority background Web Push so callee's phone/PC rings even when app is CLOSED!
        c_kind = "فيديو" if req.call_type == "video" else "صوتية"
        dispatch_web_push_async(
            [target["id"]],
            {
                "type": "call",
                "title": f"📞 مكالمة {c_kind} واردة • {user['display_name']}",
                "body": f"{user['display_name']} يتصل بك الآن — اضغط للرد",
                "call_id": call_id,
                "tag": f"byjr-call-{call_id}",
                "icon": (user["avatar_url"] or "/assets/logo.jpg"),
            },
            urgency="high",
        )
        return {
            "call_id": call_id,
            "call_type": req.call_type,
            "callee": user_to_public(target, online_ids=manager.online_user_ids()),
            "is_target_online": target["id"] in manager.online_user_ids(),
        }
    finally:
        conn.close()


@app.post("/api/calls/{call_id}/status")
async def update_call_status(call_id: int, req: CallStatusReq, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        call = conn.execute("SELECT * FROM call_logs WHERE id = ?", (call_id,)).fetchone()
        if not call:
            raise HTTPException(status_code=404, detail="المكالمة غير موجودة")
        ended_at = utc_now() if req.status in {"ended", "missed", "rejected"} else None
        conn.execute(
            """
            UPDATE call_logs
            SET status = ?, ended_at = COALESCE(?, ended_at), duration_seconds = MAX(duration_seconds, ?)
            WHERE id = ?
            """,
            (req.status, ended_at, req.duration_seconds, call_id),
        )
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Data & Storage Stats
# ---------------------------------------------------------------------------
@app.get("/api/storage")
def storage_stats(user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        row = conn.execute(
            """
            SELECT
                COUNT(m.id) AS total_messages,
                SUM(CASE WHEN m.msg_type = 'image' THEN 1 ELSE 0 END) AS images_count,
                SUM(CASE WHEN m.msg_type = 'video' THEN 1 ELSE 0 END) AS videos_count,
                SUM(CASE WHEN m.msg_type = 'voice' THEN 1 ELSE 0 END) AS voice_count,
                COALESCE(SUM(m.media_size), 0) AS total_bytes
            FROM messages m
            JOIN conversation_members cm ON cm.conversation_id = m.conversation_id
            WHERE cm.user_id = ?
            """,
            (user["id"],),
        ).fetchone()
        return {
            "total_messages": row["total_messages"] or 0,
            "images_count": row["images_count"] or 0,
            "videos_count": row["videos_count"] or 0,
            "voice_count": row["voice_count"] or 0,
            "total_bytes": row["total_bytes"] or 0,
        }
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Real-Time WebSocket (Messaging, Presence, Typing & WebRTC Signaling)
# ---------------------------------------------------------------------------
@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket, token: str = Query(...)):
    user = get_user_by_token(token)
    if not user:
        await ws.close(code=4001)
        return
    if is_app_locked() and not user["is_owner"]:
        await ws.accept()
        try:
            await ws.send_json({"event": "app_locked", "message": APP_LOCK_MESSAGE})
        except Exception:
            pass
        await ws.close(code=4023)
        return

    user_id = user["id"]
    await manager.connect(user_id, ws)
    try:
        while True:
            data = await ws.receive_json()
            event = data.get("event")

            if event == "ping":
                await ws.send_json({"event": "pong"})
                continue

            if event == "typing":
                conv_id = data.get("conversation_id")
                is_typing = bool(data.get("is_typing"))
                if conv_id:
                    conn = get_conn()
                    try:
                        members = conn.execute(
                            "SELECT user_id FROM conversation_members WHERE conversation_id = ?",
                            (conv_id,),
                        ).fetchall()
                        other_ids = [m["user_id"] for m in members if m["user_id"] != user_id]
                    finally:
                        conn.close()
                    await manager.send_to_users(
                        other_ids,
                        {
                            "event": "typing",
                            "conversation_id": conv_id,
                            "user_id": user_id,
                            "display_name": user["display_name"],
                            "is_typing": is_typing,
                        },
                    )
                continue

            # WebRTC Signaling & Encrypted Voice Relay (direct & group calls)
            if event in {
                "webrtc_offer",
                "webrtc_answer",
                "webrtc_ice",
                "ws_voice_chunk",
                "call_accept",
                "call_reject",
                "call_end",
                "group_call_join",
                "group_call_leave",
            }:
                target_user_id = data.get("target_user_id")
                payload = dict(data)
                payload["from_user_id"] = user_id
                payload["from_user_name"] = user["display_name"]
                payload["from_user_number"] = user["pager_number"]

                if target_user_id:
                    await manager.send_to_user(int(target_user_id), payload)
                elif data.get("conversation_id"):
                    conn = get_conn()
                    try:
                        members = conn.execute(
                            "SELECT user_id FROM conversation_members WHERE conversation_id = ?",
                            (int(data["conversation_id"]),),
                        ).fetchall()
                        other_ids = [m["user_id"] for m in members if m["user_id"] != user_id]
                    finally:
                        conn.close()
                    await manager.send_to_users(other_ids, payload)
                continue

    except WebSocketDisconnect:
        await manager.disconnect(user_id, ws)
    except Exception:
        await manager.disconnect(user_id, ws)


# ---------------------------------------------------------------------------
# v2.1.0 PRO FEATURES: Edit, Forward, Disappearing, Scheduled, Stories, Vault, @username, Sessions
# ---------------------------------------------------------------------------
@app.patch("/api/conversations/{conversation_id}/messages/{message_id}")
async def edit_own_message(
    conversation_id: int, message_id: int, req: EditMessageReq, user: sqlite3.Row = Depends(current_user)
):
    new_content = req.content.strip()
    if not new_content:
        raise HTTPException(status_code=400, detail="الرسالة فارغة")
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM messages WHERE id = ? AND conversation_id = ?", (message_id, conversation_id)
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="الرسالة غير موجودة")
        if row["sender_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="لا يمكنك تعديل رسالة مستخدم آخر")
        now = utc_now()
        conn.execute(
            "UPDATE messages SET content = ?, edited_at = ? WHERE id = ?",
            (new_content, now, message_id),
        )
        conn.commit()
        updated = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
        members = conn.execute(
            "SELECT user_id FROM conversation_members WHERE conversation_id = ?", (conversation_id,)
        ).fetchall()
        for m in members:
            await manager.send_to_user(
                m["user_id"],
                {
                    "event": "message_updated",
                    "conversation_id": conversation_id,
                    "message": serialize_message(conn, updated, m["user_id"]),
                },
            )
        return {"ok": True, "message": serialize_message(conn, updated, user["id"])}
    finally:
        conn.close()


@app.post("/api/conversations/{conversation_id}/messages/{message_id}/forward")
async def forward_message(
    conversation_id: int, message_id: int, req: ForwardMessageReq, user: sqlite3.Row = Depends(current_user)
):
    conn = get_conn()
    try:
        src = conn.execute(
            "SELECT * FROM messages WHERE id = ? AND conversation_id = ?", (message_id, conversation_id)
        ).fetchone()
        if not src:
            raise HTTPException(status_code=404, detail="الرسالة غير موجودة")
        msg = await _validate_and_broadcast_message(
            conn,
            req.target_conversation_id,
            user,
            msg_type=src["msg_type"],
            content=src["content"] or "",
            media_url=src["media_url"] or "",
            media_size=int(src["media_size"] or 0),
            media_duration=float(src["media_duration"] or 0.0),
            is_forwarded=True,
        )
        return {"ok": True, "message": msg}
    finally:
        conn.close()


@app.post("/api/conversations/{conversation_id}/disappear")
def set_disappearing_messages(
    conversation_id: int, req: DisappearReq, user: sqlite3.Row = Depends(current_user)
):
    conn = get_conn()
    try:
        member = conn.execute(
            "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
            (conversation_id, user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="ليس لديك صلاحية")
        conn.execute(
            "UPDATE conversations SET disappear_seconds = ? WHERE id = ?",
            (req.seconds, conversation_id),
        )
        conn.commit()
        return {"ok": True, "disappear_seconds": req.seconds}
    finally:
        conn.close()


@app.get("/api/conversations/{conversation_id}/scheduled")
def list_scheduled_messages(conversation_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT * FROM scheduled_messages WHERE conversation_id = ? AND sender_id = ? AND status = 'pending' ORDER BY send_at ASC",
            (conversation_id, user["id"]),
        ).fetchall()
        return {"scheduled": [dict(r) for r in rows]}
    finally:
        conn.close()


@app.post("/api/conversations/{conversation_id}/scheduled")
def create_scheduled_message(
    conversation_id: int, req: ScheduleMessageReq, user: sqlite3.Row = Depends(current_user)
):
    conn = get_conn()
    try:
        member = conn.execute(
            "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?",
            (conversation_id, user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="ليس لديك صلاحية")
        cur = conn.execute(
            """
            INSERT INTO scheduled_messages (conversation_id, sender_id, content, send_at, status, created_at)
            VALUES (?, ?, ?, ?, 'pending', ?)
            """,
            (conversation_id, user["id"], req.content.strip(), req.send_at.strip(), utc_now()),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM scheduled_messages WHERE id = ?", (cur.lastrowid,)).fetchone()
        return {"ok": True, "scheduled": dict(row)}
    finally:
        conn.close()


@app.delete("/api/conversations/{conversation_id}/scheduled/{sched_id}")
def cancel_scheduled_message(conversation_id: int, sched_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        conn.execute(
            "DELETE FROM scheduled_messages WHERE id = ? AND conversation_id = ? AND sender_id = ?",
            (sched_id, conversation_id, user["id"]),
        )
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


async def _scheduled_messages_loop():
    while True:
        try:
            await asyncio.sleep(15)
            now_iso = utc_now()
            conn = get_conn()
            try:
                due = conn.execute(
                    "SELECT * FROM scheduled_messages WHERE status = 'pending' AND send_at <= ? ORDER BY send_at ASC LIMIT 20",
                    (now_iso,),
                ).fetchall()
                for s in due:
                    sender = conn.execute("SELECT * FROM users WHERE id = ?", (s["sender_id"],)).fetchone()
                    if sender:
                        try:
                            await _validate_and_broadcast_message(
                                conn, s["conversation_id"], sender, msg_type="text", content=s["content"]
                            )
                            conn.execute("UPDATE scheduled_messages SET status = 'sent' WHERE id = ?", (s["id"],))
                            conn.commit()
                        except Exception:
                            conn.execute("UPDATE scheduled_messages SET status = 'failed' WHERE id = ?", (s["id"],))
                            conn.commit()
            finally:
                conn.close()
        except Exception:
            pass


TELEGRAM_SYNC_CHANNELS = [
    ("قناة المسيرة مباشرة", "almasirah2"),
    ("قناة المسيرة الفضائية - البث المباشر", "ALMASIRAH_LIVE_YE"),
    ("الإعلام الحربي", "MilitaryMediaY"),
]


def _fetch_telegram_public_posts(username: str) -> list[dict[str, Any]]:
    url = f"https://t.me/s/{username}"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
    raw = urllib.request.urlopen(req, timeout=20).read().decode("utf-8", errors="ignore")
    blocks = re.split(r'(?=<div class="tgme_widget_message_wrap)', raw)
    posts: list[dict[str, Any]] = []
    for blk in blocks:
        m_id = re.search(rf'data-post="{re.escape(username)}/(\d+)"', blk)
        if not m_id:
            continue
        post_id = m_id.group(1)
        text = ""
        m_txt = re.search(r'<div class="tgme_widget_message_text[^"]*"[^>]*>(.*?)</div>', blk, re.S)
        if m_txt:
            t = re.sub(r'<br\s*/?>', '\n', m_txt.group(1))
            t = re.sub(r'<[^>]+>', '', t)
            text = html_mod.unescape(t).strip()
        img_url = ""
        m_img = re.search(r"tgme_widget_message_photo_wrap[^>]*style=\"[^\"]*background-image:url\('([^']+)'\)", blk)
        if m_img:
            img_url = html_mod.unescape(m_img.group(1)).strip()
        dt = ""
        m_dt = re.search(r'datetime="([^"]+)"', blk)
        if m_dt:
            dt = m_dt.group(1).strip()
        if text or img_url:
            posts.append(
                {
                    "external_id": f"tg:{username}:{post_id}",
                    "post_id": int(post_id),
                    "content": text,
                    "media_url": img_url,
                    "created_at": dt or utc_now(),
                }
            )
    posts.sort(key=lambda x: x["post_id"])
    return posts


def sync_telegram_channels_once() -> list[int]:
    """Pull latest posts from linked public Telegram channels without duplicates. Returns updated channel IDs."""
    updated_cids: list[int] = []
    for ch_title, tg_user in TELEGRAM_SYNC_CHANNELS:
        try:
            tg_posts = _fetch_telegram_public_posts(tg_user)
        except Exception:
            continue
        if not tg_posts:
            continue
        conn = get_conn()
        try:
            ch = conn.execute("SELECT id, owner_id FROM channels WHERE title = ?", (ch_title,)).fetchone()
            if not ch:
                continue
            existing_ext = {
                r["external_id"]
                for r in conn.execute(
                    "SELECT external_id FROM channel_posts WHERE channel_id = ? AND external_id != ''",
                    (ch["id"],),
                ).fetchall()
            }
            added_here = 0
            for p in tg_posts:
                if p["external_id"] in existing_ext:
                    continue
                ptype = "image" if p["media_url"] else "text"
                conn.execute(
                    """
                    INSERT INTO channel_posts (channel_id, author_id, post_type, title, content, media_url, media_size, external_id, created_at)
                    VALUES (?, ?, ?, '', ?, ?, 0, ?, ?)
                    """,
                    (ch["id"], ch["owner_id"], ptype, p["content"], p["media_url"], p["external_id"], p["created_at"]),
                )
                added_here += 1
            if added_here:
                conn.commit()
                updated_cids.append(ch["id"])
        finally:
            conn.close()
    return updated_cids


async def _telegram_channels_sync_loop():
    await asyncio.sleep(3)
    while True:
        try:
            cids = await asyncio.to_thread(sync_telegram_channels_once)
            for cid in cids:
                await manager.broadcast_all({"event": "channel_updated", "channel_id": cid})
        except Exception:
            pass
        await asyncio.sleep(25)


# --- Telegram Media-Only Auto-Sync (Telethon MTProto for @Hassen_Al_hadi & @zwamlAllaitth) ---
TELEGRAM_MEDIA_CHANNELS = [
    # (Byjr channel title, Telegram username, allowed media kinds, initial/recent audio-video count)
    ("برنامج رجال الله", "Hassen_Al_hadi", {"audio"}, 10),
    ("زوامل عيسى الليث", "zwamlAllaitth", {"audio", "video"}, 15),
    ("الإعلام الحربي", "MilitaryMediaY", {"video", "audio"}, 12),
]
_tg_client = None
_tg_client_lock = asyncio.Lock()


async def _get_tg_media_client():
    global _tg_client
    api_id_raw = os.getenv("TG_API_ID", "").strip()
    api_hash = os.getenv("TG_API_HASH", "").strip()
    session_str = os.getenv("TG_SESSION_STRING", "").strip()
    if not (api_id_raw and api_hash and session_str):
        return None
    async with _tg_client_lock:
        if _tg_client is not None and _tg_client.is_connected():
            return _tg_client
        from telethon import TelegramClient
        from telethon.sessions import StringSession
        client = TelegramClient(StringSession(session_str), int(api_id_raw), api_hash)
        await client.connect()
        if not await client.is_user_authorized():
            await client.disconnect()
            return None
        _tg_client = client
        return _tg_client


def _classify_tg_media(msg):
    """Return ('audio'|'video', title, size, mime) or None for text-only / non-matching messages."""
    doc = getattr(msg, "document", None)
    if not doc:
        return None
    mime = (getattr(doc, "mime_type", "") or "").lower()
    fname = ""
    title_attr = ""
    for attr in getattr(doc, "attributes", []) or []:
        cls_name = attr.__class__.__name__
        if cls_name == "DocumentAttributeFilename":
            fname = getattr(attr, "file_name", "") or ""
        elif cls_name == "DocumentAttributeAudio":
            t = (getattr(attr, "title", "") or "").strip()
            p = (getattr(attr, "performer", "") or "").strip()
            if t:
                title_attr = f"{t} - {p}" if p and p not in t else t
    kind = None
    if mime.startswith("audio/") or fname.lower().endswith((".mp3", ".ogg", ".m4a", ".wav", ".opus", ".aac")):
        kind = "audio"
    elif mime.startswith("video/") or fname.lower().endswith((".mp4", ".mov", ".webm", ".mkv")):
        kind = "video"
    if not kind:
        return None
    clean_fname = re.sub(r"\.[a-z0-9]{2,5}$", "", fname, flags=re.I).strip() if fname else ""
    caption = (getattr(msg, "message", "") or "").strip()
    first_line = caption.splitlines()[0].strip() if caption else ""
    title = title_attr or clean_fname or first_line or (f"درس صوتي #{msg.id}" if kind == "audio" else f"فيديو #{msg.id}")
    return kind, title[:180], int(getattr(doc, "size", 0) or 0), mime or ("audio/mpeg" if kind == "audio" else "video/mp4")


async def _insert_tg_media_post(ch_title: str, tg_user: str, allowed_kinds: set[str], msg) -> Optional[int]:
    info = _classify_tg_media(msg)
    if not info:
        return None
    kind, title, size, _mime = info
    if kind not in allowed_kinds:
        return None
    ext_id = f"tgm:{tg_user}:{msg.id}"
    conn = get_conn()
    try:
        ch = conn.execute("SELECT id, owner_id FROM channels WHERE title = ?", (ch_title,)).fetchone()
        if not ch:
            return None
        dup = conn.execute(
            "SELECT id FROM channel_posts WHERE channel_id = ? AND external_id = ?",
            (ch["id"], ext_id),
        ).fetchone()
        if dup:
            return None
        media_url = f"/api/tg/media/{tg_user}/{msg.id}"
        dt = msg.date.astimezone(timezone.utc).isoformat() if getattr(msg, "date", None) else utc_now()
        content = (getattr(msg, "message", "") or "").strip() if kind == "video" else ""
        conn.execute(
            """
            INSERT INTO channel_posts (channel_id, author_id, post_type, title, content, media_url, media_size, external_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (ch["id"], ch["owner_id"], kind, title, content, media_url, size, ext_id, dt),
        )
        conn.commit()
        return ch["id"]
    finally:
        conn.close()


async def sync_telegram_media_channels_once() -> list[int]:
    client = await _get_tg_media_client()
    if not client:
        return []
    updated_cids: list[int] = []
    for ch_title, tg_user, allowed_kinds, target_count in TELEGRAM_MEDIA_CHANNELS:
        try:
            conn = get_conn()
            try:
                ch = conn.execute("SELECT id, owner_id FROM channels WHERE title = ?", (ch_title,)).fetchone()
                if not ch:
                    continue
                existing_ext = {
                    r["external_id"]
                    for r in conn.execute(
                        "SELECT external_id FROM channel_posts WHERE channel_id = ? AND external_id != ''",
                        (ch["id"],),
                    ).fetchall()
                }
            finally:
                conn.close()

            matched = []
            async for msg in client.iter_messages(tg_user, limit=80):
                info = _classify_tg_media(msg)
                if not info:
                    continue
                kind, title, size, _mime = info
                if kind not in allowed_kinds:
                    continue
                ext_id = f"tgm:{tg_user}:{msg.id}"
                matched.append((msg, kind, title, size, ext_id))
                if len(matched) >= target_count:
                    break

            matched.reverse()  # oldest -> newest so latest appears at bottom
            new_rows = [m for m in matched if m[4] not in existing_ext]
            if not new_rows:
                continue

            conn = get_conn()
            try:
                for msg, kind, title, size, ext_id in new_rows:
                    media_url = f"/api/tg/media/{tg_user}/{msg.id}"
                    dt = msg.date.astimezone(timezone.utc).isoformat() if getattr(msg, "date", None) else utc_now()
                    content = (getattr(msg, "message", "") or "").strip() if kind == "video" else ""
                    conn.execute(
                        """
                        INSERT INTO channel_posts (channel_id, author_id, post_type, title, content, media_url, media_size, external_id, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (ch["id"], ch["owner_id"], kind, title, content, media_url, size, ext_id, dt),
                    )
                conn.commit()
                updated_cids.append(ch["id"])
            finally:
                conn.close()
        except Exception:
            continue
    return updated_cids


_tg_realtime_bound = False


async def _telegram_media_sync_loop():
    global _tg_realtime_bound
    await asyncio.sleep(5)
    while True:
        try:
            client = await _get_tg_media_client()
            if client and not _tg_realtime_bound:
                from telethon import events
                chats_map = {u.lower(): (ch_title, u, allowed) for ch_title, u, allowed, _ in TELEGRAM_MEDIA_CHANNELS}
                chat_usernames = [u for _, u, _, _ in TELEGRAM_MEDIA_CHANNELS]

                @client.on(events.NewMessage(chats=chat_usernames))
                async def _on_tg_new_media(ev):
                    try:
                        chat = await ev.get_chat()
                        uname = (getattr(chat, "username", "") or "").lower()
                        cfg = chats_map.get(uname)
                        if not cfg:
                            return
                        ch_title, canonical_u, allowed_kinds = cfg
                        cid = await _insert_tg_media_post(ch_title, canonical_u, allowed_kinds, ev.message)
                        if cid:
                            await manager.broadcast_all({"event": "channel_updated", "channel_id": cid})
                    except Exception:
                        pass

                _tg_realtime_bound = True

            cids = await sync_telegram_media_channels_once()
            for cid in cids:
                await manager.broadcast_all({"event": "channel_updated", "channel_id": cid})
        except Exception:
            pass
        await asyncio.sleep(60)


@app.get("/api/tg/media/{tg_username}/{msg_id}")
async def stream_telegram_media(tg_username: str, msg_id: int, request: Request, download: int = 0):
    allowed_users = {u for _, u, _, _ in TELEGRAM_MEDIA_CHANNELS}
    if tg_username not in allowed_users:
        raise HTTPException(status_code=403, detail="Channel not allowed")
    client = await _get_tg_media_client()
    if not client:
        raise HTTPException(status_code=503, detail="Telegram media sync not configured")
    msg = await client.get_messages(tg_username, ids=msg_id)
    if not msg or not getattr(msg, "document", None):
        raise HTTPException(status_code=404, detail="Media not found")
    info = _classify_tg_media(msg)
    if not info:
        raise HTTPException(status_code=404, detail="Not audio/video")
    kind, title, total_size, mime = info
    ext = ".mp4" if kind == "video" else (".ogg" if "ogg" in mime else ".mp3")
    safe_name = urllib.parse.quote(f"{title}{ext}")

    range_hdr = request.headers.get("range", "")
    start = 0
    end = total_size - 1 if total_size > 0 else 0
    status_code = 200
    if range_hdr.startswith("bytes=") and total_size > 0:
        parts = range_hdr[6:].split("-", 1)
        if parts[0].isdigit():
            start = int(parts[0])
        if len(parts) > 1 and parts[1].isdigit():
            end = min(int(parts[1]), total_size - 1)
        status_code = 206

    async def _gen():
        remaining = (end - start + 1) if total_size > 0 else None
        async for chunk in client.iter_download(msg.document, offset=start, request_size=262144):
            if remaining is not None:
                if remaining <= 0:
                    break
                if len(chunk) > remaining:
                    chunk = chunk[:remaining]
                remaining -= len(chunk)
            yield chunk

    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=86400",
    }
    if total_size > 0:
        if status_code == 206:
            headers["Content-Range"] = f"bytes {start}-{end}/{total_size}"
            headers["Content-Length"] = str(end - start + 1)
        else:
            headers["Content-Length"] = str(total_size)
    if download:
        headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{safe_name}"
    return StreamingResponse(_gen(), status_code=status_code, media_type=mime, headers=headers)


@app.on_event("startup")
async def _start_background_scheduler():
    asyncio.create_task(_scheduled_messages_loop())
    asyncio.create_task(_telegram_channels_sync_loop())
    asyncio.create_task(_telegram_media_sync_loop())
    asyncio.create_task(_x_external_feeds_sync_loop())


# --- Stories / Statuses (24h — Contacts Only + Reactions & Like Replies) ---
@app.get("/api/stories")
def list_stories(user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        now_iso = utc_now()
        # Show stories from self + all non-blocked contacts, direct/group chat partners, and active Byjr users!
        blocked_ids = set()
        for r in conn.execute("SELECT blocked_id FROM blocks WHERE blocker_id = ?", (user["id"],)).fetchall():
            blocked_ids.add(r["blocked_id"])
        for r in conn.execute("SELECT blocker_id FROM blocks WHERE blocked_id = ?", (user["id"],)).fetchall():
            blocked_ids.add(r["blocker_id"])

        rows = conn.execute(
            """
            SELECT s.*, u.display_name, u.pager_number, u.avatar_url, u.avatar_color, u.is_verified
            FROM stories s
            JOIN users u ON u.id = s.user_id
            WHERE s.expires_at > ?
            ORDER BY s.created_at DESC
            """,
            (now_iso,),
        ).fetchall()
        grouped: dict[int, dict[str, Any]] = {}
        for r in rows:
            uid = r["user_id"]
            if uid in blocked_ids:
                continue
            views_cnt = conn.execute(
                "SELECT COUNT(*) AS c FROM story_views WHERE story_id = ?", (r["id"],)
            ).fetchone()["c"]
            viewed_by_me = bool(
                conn.execute(
                    "SELECT 1 FROM story_views WHERE story_id = ? AND viewer_id = ?", (r["id"], user["id"])
                ).fetchone()
            )
            viewers_names = None
            if uid == user["id"] and get_tier_limits(user)["story_viewers"]:
                v_rows = conn.execute(
                    """
                    SELECT u.display_name FROM story_views sv
                    JOIN users u ON u.id = sv.viewer_id
                    WHERE sv.story_id = ?
                    ORDER BY sv.viewed_at DESC LIMIT 50
                    """,
                    (r["id"],),
                ).fetchall()
                viewers_names = [vr["display_name"] for vr in v_rows]
            item = {
                "id": r["id"],
                "media_type": r["media_type"],
                "content": r["content"],
                "media_url": r["media_url"],
                "bg_color": r["bg_color"],
                "created_at": r["created_at"],
                "expires_at": r["expires_at"],
                "views_count": views_cnt if uid == user["id"] else None,
                "viewers": viewers_names,
                "viewed_by_me": viewed_by_me,
                "is_mine": uid == user["id"],
            }
            if uid not in grouped:
                grouped[uid] = {
                    "user_id": uid,
                    "display_name": r["display_name"],
                    "pager_number": r["pager_number"],
                    "avatar_url": r["avatar_url"] or "",
                    "avatar_color": r["avatar_color"] or "#0ea5ff",
                    "is_verified": bool(r["is_verified"]),
                    "is_mine": uid == user["id"],
                    "has_unseen": not viewed_by_me and uid != user["id"],
                    "stories": [],
                }
            grouped[uid]["stories"].append(item)
            if not viewed_by_me and uid != user["id"]:
                grouped[uid]["has_unseen"] = True
        # Put own stories first
        ordered = sorted(grouped.values(), key=lambda g: (0 if g["is_mine"] else 1))
        return {"groups": ordered}
    finally:
        conn.close()


@app.post("/api/stories")
def create_text_story(req: StoryTextReq, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        now = datetime.now(timezone.utc)
        exp = now + timedelta(hours=24)
        cur = conn.execute(
            """
            INSERT INTO stories (user_id, media_type, content, media_url, bg_color, created_at, expires_at)
            VALUES (?, 'text', ?, '', ?, ?, ?)
            """,
            (user["id"], req.content.strip(), req.bg_color or "#0ea5ff", now.isoformat(), exp.isoformat()),
        )
        conn.commit()
        return {"ok": True, "story_id": cur.lastrowid}
    finally:
        conn.close()


@app.post("/api/stories/media")
async def create_media_story(
    file: UploadFile = File(...),
    caption: str = Form(default=""),
    user: sqlite3.Row = Depends(current_user),
):
    raw = await file.read()
    lim_mb = get_tier_limits(user)["max_upload_mb"]
    if len(raw) > lim_mb * 1024 * 1024:
        raise HTTPException(status_code=400, detail=f"الحد الأقصى لحجم الحالة لحسابك هو {lim_mb} ميجابايت")
    orig_name = file.filename or "story.jpg"
    ext = Path(orig_name).suffix.lower()
    ctype = (file.content_type or "").lower()
    is_vid = ctype.startswith("video/") or ext in {".mp4", ".mov", ".webm", ".mkv", ".3gp", ".m4v", ".avi"}
    if not ext:
        ext = ".mp4" if is_vid else ".jpg"
    fname = f"story_{user['id']}_{secrets.token_hex(6)}{ext}"
    _persist_upload_blob(fname, raw, file.content_type or ("video/mp4" if is_vid else "image/jpeg"))
    mtype = "video" if is_vid else "image"
    conn = get_conn()
    try:
        now = datetime.now(timezone.utc)
        exp = now + timedelta(hours=24)
        cur = conn.execute(
            """
            INSERT INTO stories (user_id, media_type, content, media_url, bg_color, created_at, expires_at)
            VALUES (?, ?, ?, ?, '#061438', ?, ?)
            """,
            (user["id"], mtype, caption.strip(), f"/uploads/{fname}", now.isoformat(), exp.isoformat()),
        )
        conn.commit()
        await manager.broadcast_all({"event": "stories_updated"})
        return {"ok": True, "story_id": cur.lastrowid, "media_type": mtype, "media_url": f"/uploads/{fname}"}
    finally:
        conn.close()


@app.post("/api/stories/{story_id}/view")
def mark_story_viewed(story_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        conn.execute(
            "INSERT OR IGNORE INTO story_views (story_id, viewer_id, viewed_at) VALUES (?, ?, ?)",
            (story_id, user["id"], utc_now()),
        )
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.post("/api/stories/{story_id}/react")
async def react_or_reply_story(story_id: int, req: StoryReactReq, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        st = conn.execute("SELECT * FROM stories WHERE id = ?", (story_id,)).fetchone()
        if not st:
            raise HTTPException(status_code=404, detail="الحالة غير موجودة")
        owner_id = st["user_id"]
        if owner_id == user["id"]:
            raise HTTPException(status_code=400, detail="لا يمكنك التفاعل مع حالتك الخاصة")

        now = utc_now()
        conn.execute(
            "INSERT OR IGNORE INTO story_views (story_id, viewer_id, viewed_at) VALUES (?, ?, ?)",
            (story_id, user["id"], now),
        )
        # Find or create direct conversation with story owner
        conv_row = conn.execute(
            """
            SELECT c.id FROM conversations c
            JOIN conversation_members m1 ON m1.conversation_id = c.id AND m1.user_id = ?
            JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.user_id = ?
            WHERE c.type = 'direct' LIMIT 1
            """,
            (user["id"], owner_id),
        ).fetchone()
        if conv_row:
            conv_id = conv_row["id"]
        else:
            cur_c = conn.execute(
                "INSERT INTO conversations (type, title, avatar_color, created_by, created_at, updated_at) VALUES ('direct', '', '#0ea5ff', ?, ?, ?)",
                (user["id"], now, now),
            )
            conv_id = cur_c.lastrowid
            conn.execute("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", (conv_id, user["id"], now))
            conn.execute("INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", (conv_id, owner_id, now))
            conn.commit()

        st_snippet = (st["content"] or ("📷 صورة" if st["media_type"] == "image" else "🎬 فيديو"))[:50]
        if req.reply_text.strip():
            msg_body = f"💬 رداً على حالتك («{st_snippet}»):\n{req.reply_text.strip()}"
        else:
            em = (req.emoji or "❤️").strip()[:8]
            msg_body = f"{em} أعجب بحالتك («{st_snippet}»)"

        msg = await _validate_and_broadcast_message(conn, conv_id, user, msg_type="text", content=msg_body)
        return {"ok": True, "message": msg}
    finally:
        conn.close()


@app.delete("/api/stories/{story_id}")
def delete_story(story_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        conn.execute("DELETE FROM stories WHERE id = ? AND user_id = ?", (story_id, user["id"]))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


# --- Personal File Vault ---
@app.get("/api/vault")
def list_vault_files(user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT * FROM vault_files WHERE user_id = ? ORDER BY id DESC", (user["id"],)
        ).fetchall()
        total_bytes = sum(int(r["file_size"] or 0) for r in rows)
        return {"files": [dict(r) for r in rows], "total_bytes": total_bytes, "quota_bytes": 100 * 1024 * 1024}
    finally:
        conn.close()


@app.post("/api/vault")
async def upload_vault_file(
    file: UploadFile = File(...),
    folder: str = Form(default="عام"),
    user: sqlite3.Row = Depends(current_user),
):
    raw = await file.read()
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="الحد الأقصى للملف الواحد 25 ميجابايت")
    orig_name = Path(file.filename or "file.bin").name
    ext = Path(orig_name).suffix.lower() or ".bin"
    stored = f"vault_{user['id']}_{secrets.token_hex(6)}{ext}"
    (UPLOAD_DIR / stored).write_bytes(raw)
    ct = (file.content_type or "").lower()
    ftype = "image" if ct.startswith("image/") else "video" if ct.startswith("video/") else "audio" if ct.startswith("audio/") else "file"
    conn = get_conn()
    try:
        cur = conn.execute(
            """
            INSERT INTO vault_files (user_id, folder, file_name, file_type, file_url, file_size, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (user["id"], (folder or "عام").strip()[:40], orig_name[:120], ftype, f"/uploads/{stored}", len(raw), utc_now()),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM vault_files WHERE id = ?", (cur.lastrowid,)).fetchone()
        return {"ok": True, "file": dict(row)}
    finally:
        conn.close()


@app.delete("/api/vault/{file_id}")
def delete_vault_file(file_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        row = conn.execute("SELECT * FROM vault_files WHERE id = ? AND user_id = ?", (file_id, user["id"])).fetchone()
        if row:
            conn.execute("DELETE FROM vault_files WHERE id = ?", (file_id,))
            conn.commit()
        return {"ok": True}
    finally:
        conn.close()


# --- Unique @username & Lookup ---
@app.post("/api/users/me/username")
def update_my_username(req: UsernameReq, user: sqlite3.Row = Depends(current_user)):
    uname = req.username.strip().lower().lstrip("@")
    if not re.fullmatch(r"[a-z0-9_]{3,24}", uname):
        raise HTTPException(status_code=400, detail="المعرّف يجب أن يكون من 3 إلى 24 حرفاً إنجليزياً أو أرقام أو _")
    reserved = {"byjr", "admin", "support", "official", "byjrsupport", "adminbot", "pager"}
    if uname in reserved and not user["is_owner"]:
        raise HTTPException(status_code=400, detail="هذا المعرّف محجوز للحسابات الرسمية")
    conn = get_conn()
    try:
        taken = conn.execute(
            "SELECT id FROM users WHERE LOWER(username) = ? AND id != ?", (uname, user["id"])
        ).fetchone()
        if taken:
            raise HTTPException(status_code=409, detail="هذا المعرّف مستخدم بالفعل، اختر معرّفاً آخر")
        conn.execute("UPDATE users SET username = ? WHERE id = ?", (uname, user["id"]))
        conn.commit()
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        return {"ok": True, "user": user_to_public(updated, include_settings=True)}
    finally:
        conn.close()


@app.get("/api/users/lookup")
def lookup_user_by_handle_or_number(q: str = Query(..., min_length=2), user: sqlite3.Row = Depends(current_user)):
    cleaned = q.strip().lstrip("@")
    conn = get_conn()
    try:
        if cleaned.isdigit():
            row = conn.execute("SELECT * FROM users WHERE pager_number = ?", (cleaned,)).fetchone()
        else:
            row = conn.execute("SELECT * FROM users WHERE LOWER(username) = ?", (cleaned.lower(),)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="لم يتم العثور على مستخدم بهذا المعرّف أو الرقم")
        return {"user": user_to_public(row, online_ids=manager.online_user_ids())}
    finally:
        conn.close()


# --- Global Full-Text Message Search across all user conversations ---
@app.get("/api/search/messages")
def search_all_messages(
    q: str = Query(..., min_length=1, max_length=200),
    limit: int = Query(default=40, ge=1, le=80),
    user: sqlite3.Row = Depends(current_user),
):
    term = q.strip()
    if not term:
        return {"results": []}
    conn = get_conn()
    try:
        now_iso = utc_now()
        contact_map = get_contact_name_map(conn, user["id"])
        rows = conn.execute(
            """
            SELECT m.id, m.conversation_id, m.sender_id, m.content, m.msg_type, m.created_at,
                   u.display_name AS sender_name, c.type AS conv_type, c.title AS conv_title, c.avatar_color AS conv_color
            FROM messages m
            JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
            JOIN conversations c ON c.id = m.conversation_id
            LEFT JOIN users u ON u.id = m.sender_id
            LEFT JOIN message_user_state mus ON mus.message_id = m.id AND mus.user_id = ?
            WHERE COALESCE(mus.is_deleted_for_me, 0) = 0
              AND (m.expires_at IS NULL OR m.expires_at > ?)
              AND LOWER(m.content) LIKE LOWER(?)
            ORDER BY m.id DESC
            LIMIT ?
            """,
            (user["id"], user["id"], now_iso, f"%{term}%", limit),
        ).fetchall()

        results = []
        for r in rows:
            conv_title = r["conv_title"] or ""
            conv_color = r["conv_color"] or "#0ea5ff"
            if r["conv_type"] == "self":
                conv_title = "الرسائل الشخصية"
            elif r["conv_type"] == "direct":
                other = conn.execute(
                    """
                    SELECT u.id, u.display_name, u.avatar_color
                    FROM conversation_members cm2
                    JOIN users u ON u.id = cm2.user_id
                    WHERE cm2.conversation_id = ? AND cm2.user_id != ?
                    LIMIT 1
                    """,
                    (r["conversation_id"], user["id"]),
                ).fetchone()
                if other:
                    conv_title = contact_map.get(other["id"], other["display_name"])
                    conv_color = other["avatar_color"] or conv_color
            results.append(
                {
                    "message_id": r["id"],
                    "conversation_id": r["conversation_id"],
                    "conversation_title": conv_title or "محادثة",
                    "conversation_color": conv_color,
                    "sender_name": "أنت" if r["sender_id"] == user["id"] else contact_map.get(r["sender_id"], r["sender_name"] or "مستخدم"),
                    "content": r["content"] or "",
                    "created_at": r["created_at"],
                }
            )
        return {"results": results}
    finally:
        conn.close()


# --- Active Devices & Sessions Manager ---
@app.get("/api/sessions")
def list_my_sessions(user: sqlite3.Row = Depends(current_user), authorization: Optional[str] = Header(default=None)):
    cur_tok = (authorization or "").replace("Bearer ", "").strip()
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT token, created_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20",
            (user["id"],),
        ).fetchall()
        sessions = [
            {
                "id": r["token"][:12],
                "created_at": r["created_at"],
                "is_current": r["token"] == cur_tok,
            }
            for r in rows
        ]
        return {"sessions": sessions}
    finally:
        conn.close()


@app.post("/api/sessions/revoke-others")
def revoke_other_sessions(user: sqlite3.Row = Depends(current_user), authorization: Optional[str] = Header(default=None)):
    cur_tok = (authorization or "").replace("Bearer ", "").strip()
    conn = get_conn()
    try:
        conn.execute("DELETE FROM sessions WHERE user_id = ? AND token != ?", (user["id"], cur_tok))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


ALLOWED_HLS_HOSTS = {"live.cdnbridge.tv", "live2.cdnbridge.tv"}


@app.get("/api/live/hls")
def proxy_live_hls(url: str = Query(..., min_length=10)):
    """CORS-free HLS proxy for official Al-Masirah Live TV stream (.m3u8 & .ts segments)."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in {"http", "https"} or (parsed.hostname or "").lower() not in ALLOWED_HLS_HOSTS:
        raise HTTPException(status_code=403, detail="مصدر بث غير مسموح")
    try:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36",
                "Accept": "*/*",
            },
        )
        upstream = urllib.request.urlopen(req, timeout=15)
        raw = upstream.read()
        ct = (upstream.headers.get("Content-Type") or "").lower()
    except urllib.error.HTTPError as e:
        raise HTTPException(status_code=e.code, detail="تعذر الاتصال بالبث المباشر")
    except Exception:
        raise HTTPException(status_code=502, detail="تعذر الاتصال بخادم البث المباشر")

    is_m3u8 = url.lower().split("?")[0].endswith(".m3u8") or "mpegurl" in ct or raw.lstrip().startswith(b"#EXTM3U")
    if is_m3u8:
        text = raw.decode("utf-8", errors="ignore")
        out_lines = []
        for line in text.splitlines():
            s = line.strip()
            if not s:
                out_lines.append(line)
                continue
            if s.startswith("#"):
                # Rewrite URI="..." attributes (e.g. separate audio tracks like Almasirah_audio/chunks.m3u8)
                def _rewrite_uri(m):
                    abs_u = urllib.parse.urljoin(url, m.group(1))
                    return f'URI="/api/live/hls?url={urllib.parse.quote(abs_u, safe="")}"'
                out_lines.append(re.sub(r'URI="([^"]+)"', _rewrite_uri, line))
            else:
                abs_u = urllib.parse.urljoin(url, s)
                out_lines.append(f'/api/live/hls?url={urllib.parse.quote(abs_u, safe="")}')
        body = ("\n".join(out_lines) + "\n").encode("utf-8")
        return StreamingResponse(
            iter([body]),
            media_type="application/vnd.apple.mpegurl",
            headers={
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "no-cache, no-store, max-age=0",
            },
        )

    return StreamingResponse(
        iter([raw]),
        media_type=ct or "video/mp2t",
        headers={
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "public, max-age=30",
        },
    )


@app.get("/api/audio/{asset_name}")
def stream_channel_audio(
    asset_name: str,
    download: int = Query(default=0),
    name: str = Query(default=""),
    range_header: Optional[str] = Header(default=None, alias="Range"),
):
    """Streams or downloads GitHub Release MP3 audio with Content-Type: audio/mpeg & HTTP Range support."""
    if not re.fullmatch(r"[A-Za-z0-9._-]+\.(mp3|mp4)", asset_name):
        raise HTTPException(status_code=400, detail="اسم ملف غير صالح")
    is_mp4 = asset_name.lower().endswith(".mp4")
    media_mime = "video/mp4" if is_mp4 else "audio/mpeg"

    cdn_url = f"https://github.com/opmontasero-star/byjr-app/releases/download/zawamel-v1/{asset_name}"
    req_headers = {"User-Agent": "Byjr-Audio-Player"}
    if range_header and not download:
        req_headers["Range"] = range_header

    try:
        upstream = urllib.request.urlopen(urllib.request.Request(cdn_url, headers=req_headers), timeout=30)
    except urllib.error.HTTPError as e:
        raise HTTPException(status_code=e.code, detail="تعذر تحميل الملف الصوتي")
    except Exception:
        raise HTTPException(status_code=502, detail="تعذر الاتصال بخادم الصوتيات")

    status_code = getattr(upstream, "status", 200)
    resp_headers = {
        "Content-Type": media_mime,
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=86400",
    }
    if download:
        want_ext = ".mp4" if is_mp4 else ".mp3"
        clean_title = re.sub(r'[\\/:*?"<>|]+', "", (name or asset_name.replace(want_ext, "")).strip()) or "Byjr-Media"
        if not clean_title.lower().endswith(want_ext):
            clean_title += want_ext
        encoded = urllib.parse.quote(clean_title)
        resp_headers["Content-Disposition"] = f"attachment; filename=\"{asset_name}\"; filename*=UTF-8''{encoded}"
    for h in ("Content-Length", "Content-Range"):
        val = upstream.headers.get(h)
        if val:
            resp_headers[h] = val

    def iter_chunks():
        try:
            while True:
                chunk = upstream.read(65536)
                if not chunk:
                    break
                yield chunk
        finally:
            upstream.close()

    return StreamingResponse(iter_chunks(), status_code=status_code, media_type=media_mime, headers=resp_headers)


@app.get("/download/Byjr-Windows.bat")
def download_windows_launcher():
    bat_content = (
        "@echo off\r\n"
        "title Byjr Desktop - بيجر للكمبيوتر\r\n"
        "set URL=https://byjr-app-3.onrender.com/app\r\n"
        "if exist \"%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe\" (\r\n"
        "  start \"\" \"%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe\" --app=%URL% --window-size=920,760\r\n"
        "  exit /b\r\n"
        ")\r\n"
        "if exist \"%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe\" (\r\n"
        "  start \"\" \"%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe\" --app=%URL% --window-size=920,760\r\n"
        "  exit /b\r\n"
        ")\r\n"
        "start \"\" %URL%\r\n"
    )
    return StreamingResponse(
        iter([bat_content.encode("utf-8")]),
        media_type="application/octet-stream",
        headers={"Content-Disposition": 'attachment; filename="Byjr-Desktop.bat"'},
    )


# ---------------------------------------------------------------------------
# APK Release Download Landing Page & Owner APK Upload
# ---------------------------------------------------------------------------
APK_FILENAME = "Byjr-Pager.apk"
DOWNLOAD_PAGE = Path(__file__).resolve().parent / "download.html"

# ===========================================================================
# BYJR X — SOCIAL FEED (POSTS, LIKES, REPOSTS, REPLIES, FOLLOWS, 24/7 FEEDS)
# ===========================================================================
import time
import html as _html
import hashlib as _hashlib
import xml.etree.ElementTree as _ET
from email.utils import parsedate_to_datetime as _parsedate_to_dt

import random as _random
_X_RSS_SOURCES = [
    ("gn_yemen", "اليمن الآن", "@yemen_live", "yemen", "", "https://news.google.com/rss/search?q=%D8%A7%D9%84%D9%8A%D9%85%D9%86&hl=ar&gl=YE&ceid=YE:ar"),
    ("gn_taiz", "أخبار تعز", "@taiz_live", "yemen", "", "https://news.google.com/rss/search?q=%D8%AA%D8%B9%D8%B2+%D8%A7%D9%84%D9%8A%D9%85%D9%86&hl=ar&gl=YE&ceid=YE:ar"),
    ("gn_taiz_people", "آراء ومواطنون تعز", "@taiz_voices", "yemen", "", "https://news.google.com/rss/search?q=%D8%AA%D8%B9%D8%B2+%D9%85%D9%88%D8%A7%D8%B7%D9%86%D9%8A%D9%86+%D8%A3%D9%88+%D8%AA%D8%BA%D8%B1%D9%8A%D8%AF%D8%A7%D8%AA&hl=ar&gl=YE&ceid=YE:ar"),
    ("gn_saudi", "السعودية اليوم", "@saudi_live", "saudi", "", "https://news.google.com/rss/search?q=%D8%A7%D9%84%D8%B3%D8%B9%D9%88%D8%AF%D9%8A%D8%A9&hl=ar&gl=SA&ceid=SA:ar"),
    ("gn_saudi_social", "تفاعل السعوديين", "@saudi_trends", "saudi", "", "https://news.google.com/rss/search?q=%D8%AA%D8%BA%D8%B1%D9%8A%D8%AF%D8%A7%D8%AA+%D8%B3%D8%B9%D9%88%D8%AF%D9%8A%D9%8A%D9%86+%D8%A3%D9%88+%D8%A7%D9%84%D8%B1%D9%8A%D8%A7%D8%B6&hl=ar&gl=SA&ceid=SA:ar"),
    ("yt_aj", "الجزيرة فيديو", "@AJVideo", "video", "https://www.google.com/s2/favicons?domain=aljazeera.net&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCfiwzLy-8yKzIbsmZTzxDgw"),
    ("yt_bbc_ar", "BBC عربي فيديو", "@BBCArabicVideo", "video", "https://www.google.com/s2/favicons?domain=bbc.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCelk6aHijZq-GJBBB9YpReA"),
    ("yt_alhadath", "الحدث فيديو", "@AlHadath", "video", "https://www.google.com/s2/favicons?domain=alhadath.net&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCrj5BGAhtWxDfqbza9T9hqA"),
    ("yt_thmanyah", "إذاعة ثمانية", "@thmanyah", "video", "https://www.google.com/s2/favicons?domain=thmanyah.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCwjLh640nGXSGa9iHRS31ag"),
    ("yt_ajplus", "AJ+ ساحة", "@AJPlusArabi", "video", "https://www.google.com/s2/favicons?domain=ajplus.net&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCEg4_mU2CqqtQxWwzL_uh-w"),
    ("yt_tech", "مراجعات تقنية", "@TechReviews", "video", "https://www.google.com/s2/favicons?domain=youtube.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCMiJRAwDNSNzuYeN2uWa0pA"),
    ("yt_joe", "جو شو", "@JoeShowTv", "video", "https://www.google.com/s2/favicons?domain=youtube.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCkYMPYBKMRN8AHjXxZDO28Q"),
    ("yt_beinsports", "beIN SPORTS", "@beINSPORTS", "sports", "https://www.google.com/s2/favicons?domain=beinsports.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCJUCcJUeh0Cz2xyKwkw5Q1w"),
    ("yt_alarabiya", "العربية فيديو", "@AlArabiya", "video", "https://www.google.com/s2/favicons?domain=alarabiya.net&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCahpxixMCwoANAftn6IxkTg"),
    ("yt_skynews", "سكاي نيوز عربية", "@skynewsarabia", "video", "https://www.google.com/s2/favicons?domain=skynewsarabia.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCIJXOvggjKtCagMfxvcCzAA"),
    ("yt_mrbeast", "MrBeast", "@MrBeast", "video", "https://www.google.com/s2/favicons?domain=youtube.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCX6OQ3DkcsbYNE6H8uQQuVA"),
    ("yt_mkbhd", "MKBHD تقنية", "@mkbhd", "tech", "https://www.google.com/s2/favicons?domain=youtube.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCBJycsmduvYEL83R_U4JriQ"),
    ("yt_fifa", "FIFA كرة القدم", "@fifa", "sports", "https://www.google.com/s2/favicons?domain=fifa.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCpcTrCXblq78GZrTUTLWeBw"),
    ("yt_ted", "TED أفكار", "@TED", "video", "https://www.google.com/s2/favicons?domain=ted.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCAuUUnT6oDeKwE6v1NGQxug"),
    ("yt_veritasium", "Veritasium علوم", "@veritasium", "video", "https://www.google.com/s2/favicons?domain=youtube.com&sz=128", "https://www.youtube.com/feeds/videos.xml?channel_id=UCHnyfMqiRRG1u-2MsSQLbXA"),
    ("gn_arab", "العالم العربي", "@arab_world", "news", "", "https://news.google.com/rss/headlines/section/topic/WORLD?hl=ar&gl=EG&ceid=EG:ar"),
    ("gn_tech", "التقنية والذكاء الاصطناعي", "@tech_ar", "tech", "", "https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=ar&gl=SA&ceid=SA:ar"),
    ("gn_ai", "الذكاء الاصطناعي", "@ai_pulse", "tech", "", "https://news.google.com/rss/search?q=%D8%A7%D9%84%D8%B0%D9%83%D8%A7%D8%A1+%D8%A7%D9%84%D8%A7%D8%B5%D8%B7%D9%86%D8%A7%D8%B9%D9%8A&hl=ar&gl=SA&ceid=SA:ar"),
    ("gn_phones", "الهواتف والتطبيقات", "@mobile_ar", "tech", "", "https://news.google.com/rss/search?q=%D9%87%D9%88%D8%A7%D8%AA%D9%81+%D8%A3%D9%86%D8%AF%D8%B1%D9%88%D9%8A%D8%AF+%D8%A2%D9%8A%D9%81%D9%88%D9%86&hl=ar&gl=SA&ceid=SA:ar"),
    ("gn_sports", "الرياضة العالمية", "@sports_ar", "sports", "", "https://news.google.com/rss/headlines/section/topic/SPORTS?hl=ar&gl=SA&ceid=SA:ar"),
    ("gn_football", "كرة القدم", "@football_ar", "sports", "", "https://news.google.com/rss/search?q=%D9%83%D8%B1%D8%A9+%D8%A7%D9%84%D9%82%D8%AF%D9%85+%D8%AF%D9%88%D8%B1%D9%8A+%D8%A3%D8%A8%D8%B7%D8%A7%D9%84&hl=ar&gl=SA&ceid=SA:ar"),
    ("gn_science", "العلوم والفضاء", "@science_ar", "science", "", "https://news.google.com/rss/headlines/section/topic/SCIENCE?hl=ar&gl=EG&ceid=EG:ar"),
    ("gn_health", "الصحة والطب", "@health_ar", "science", "", "https://news.google.com/rss/headlines/section/topic/HEALTH?hl=ar&gl=EG&ceid=EG:ar"),
    ("gn_business", "الاقتصاد والأعمال", "@business_ar", "economy", "", "https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=ar&gl=SA&ceid=SA:ar"),
    ("gn_ent", "الثقافة والترفيه", "@culture_ar", "general", "", "https://news.google.com/rss/headlines/section/topic/ENTERTAINMENT?hl=ar&gl=EG&ceid=EG:ar"),
    ("gn_games", "الألعاب الإلكترونية", "@gaming_ar", "general", "", "https://news.google.com/rss/search?q=%D8%A3%D9%84%D8%B9%D8%A7%D8%A8+%D8%A8%D9%84%D8%A7%D9%8A%D8%B3%D8%AA%D9%8A%D8%B4%D9%86+%D9%81%D9%8A%D8%AF%D9%8A%D9%88&hl=ar&gl=SA&ceid=SA:ar"),
    ("gn_cars", "عالم السيارات", "@cars_ar", "general", "", "https://news.google.com/rss/search?q=%D8%B3%D9%8A%D8%A7%D8%B1%D8%A7%D8%AA+%D9%83%D9%87%D8%B1%D8%A8%D8%A7%D8%A6%D9%8A%D8%A9+%D8%AC%D8%AF%D9%8A%D8%AF%D8%A9&hl=ar&gl=SA&ceid=SA:ar"),
    ("gn_history", "تاريخ وثقافة", "@history_ar", "general", "", "https://news.google.com/rss/search?q=%D8%AA%D8%A7%D8%B1%D9%8A%D8%AE+%D9%88%D8%AB%D9%82%D8%A7%D9%81%D8%A9+%D8%A2%D8%AB%D8%A7%D8%B1&hl=ar&gl=EG&ceid=EG:ar"),
    ("gn_travel", "سفر وسياحة", "@travel_ar", "general", "", "https://news.google.com/rss/search?q=%D8%B3%D9%8A%D8%A7%D8%AD%D8%A9+%D9%88%D8%B3%D9%81%D8%B1&hl=ar&gl=SA&ceid=SA:ar"),
    ("aitnews", "البوابة التقنية", "@aitnews", "tech", "https://www.google.com/s2/favicons?domain=aitnews.com&sz=128", "https://aitnews.com/feed/"),
    ("techwd", "عالم التقنية", "@techwd", "tech", "https://www.google.com/s2/favicons?domain=tech-wd.com&sz=128", "https://www.tech-wd.com/wd/feed/"),
    ("arabhardware", "عرب هاردوير", "@Arabhardware", "tech", "https://www.google.com/s2/favicons?domain=arabhardware.net&sz=128", "https://arabhardware.net/feed/"),
    ("aljazeera", "الجزيرة عاجل", "@AJArabic", "news", "https://www.google.com/s2/favicons?domain=aljazeera.net&sz=128", "https://www.aljazeera.net/aljazeerarss/a7c186be-1baa-4bd4-9d80-a84db769f779/73d0e1b4-532f-45ef-b135-bfdff8b8cab9"),
    ("bbc_ar", "BBC عربي", "@BBCArabic", "news", "https://www.google.com/s2/favicons?domain=bbc.com&sz=128", "https://feeds.bbci.co.uk/arabic/rss.xml"),
    ("france24_ar", "فرانس 24", "@France24_ar", "news", "https://www.google.com/s2/favicons?domain=france24.com&sz=128", "https://www.france24.com/ar/rss"),
    ("sna_sports", "سكاي نيوز رياضة", "@SNASports", "sports", "https://www.google.com/s2/favicons?domain=skynewsarabia.com&sz=128", "https://www.skynewsarabia.com/rss/sport"),
    ("sna_variety", "ثقافة ومنوعات", "@SNA_Variety", "general", "https://www.google.com/s2/favicons?domain=skynewsarabia.com&sz=128", "https://www.skynewsarabia.com/rss/varieties"),
]
_X_CAT_TAG = {
    "yemen": "#اليمن #تعز",
    "saudi": "#السعودية",
    "video": "#فيديو",
    "news": "#أخبار",
    "tech": "#تقنية",
    "sports": "#رياضة",
    "economy": "#اقتصاد",
    "science": "#علوم",
    "general": "#منوعات",
}
_last_x_sync_ts = 0.0


def _require_verified_for_x(user: sqlite3.Row) -> None:
    is_v = bool(user["is_verified"]) or bool(user["is_owner"]) or bool((user["verified_badge"] or "").strip())
    if not is_v:
        raise HTTPException(status_code=403, detail="تبويب المنشورات 𝕏 مخصص للحسابات الموثقة فقط")


def _extract_x_keywords(text: str) -> list[str]:
    if not text:
        return []
    words = re.findall(r"[#]?[\w\u0600-\u06FF]{3,28}", text.lower())
    stop = {"على", "من", "في", "إلى", "عن", "مع", "هذا", "هذه", "التي", "الذي", "بعد", "قبل", "حول", "خلال", "بين", "اليوم", "أخبار", "منوعات", "the", "and", "for", "with"}
    out = []
    seen = set()
    for w in words:
        w2 = w.lstrip("#")
        if w2 in stop or len(w2) < 3 or w2.isdigit() or w2 in seen:
            continue
        seen.add(w2)
        out.append(w2)
        if len(out) >= 8:
            break
    return out


def _record_x_interest(conn, user_id: int, category: str = "", text: str = "", weight: float = 1.0) -> None:
    now = utc_now()
    pairs: list[tuple[str, str, float]] = []
    if category and category != "all":
        pairs.append(("cat", category, weight * 1.4))
    for kw in _extract_x_keywords(text):
        pairs.append(("kw", kw, weight))
    for ktype, kval, w in pairs:
        try:
            row = conn.execute(
                "SELECT score FROM x_user_interests WHERE user_id = ? AND key_type = ? AND key_value = ?",
                (user_id, ktype, kval),
            ).fetchone()
            if row:
                new_score = min(100.0, float(row["score"]) + w)
                conn.execute(
                    "UPDATE x_user_interests SET score = ?, updated_at = ? WHERE user_id = ? AND key_type = ? AND key_value = ?",
                    (new_score, now, user_id, ktype, kval),
                )
            else:
                conn.execute(
                    "INSERT INTO x_user_interests (user_id, key_type, key_value, score, updated_at) VALUES (?, ?, ?, ?, ?)",
                    (user_id, ktype, kval, w, now),
                )
        except Exception:
            pass


def _strip_html_clean(raw: str) -> str:
    if not raw:
        return ""
    txt = re.sub(r"<script[^>]*>.*?</script>", " ", raw, flags=re.S | re.I)
    txt = re.sub(r"<style[^>]*>.*?</style>", " ", txt, flags=re.S | re.I)
    txt = re.sub(r"<[^>]+>", " ", txt)
    txt = _html.unescape(txt)
    txt = re.sub(r"\s+", " ", txt).strip()
    return txt


def _extract_rss_image(item, raw_desc: str) -> str:
    for child in item:
        tag = child.tag.lower()
        if tag.endswith("enclosure") or tag.endswith("content") or tag.endswith("thumbnail"):
            u = (child.attrib.get("url") or "").strip()
            tp = (child.attrib.get("type") or "").lower()
            if u.startswith("http") and (not tp or tp.startswith("image/") or any(u.lower().split("?")[0].endswith(e) for e in (".jpg", ".jpeg", ".png", ".webp"))):
                return u
    if raw_desc:
        m = re.search(r'<img[^>]+src=["\'](https?://[^"\']+)["\']', raw_desc, flags=re.I)
        if m:
            return m.group(1)
    return ""


def _sync_x_external_feeds_once() -> int:
    global _last_x_sync_ts
    _last_x_sync_ts = time.time()
    inserted = 0
    conn = get_conn()
    try:
        for src_id, src_name, src_handle, cat, color, rss_url in _X_RSS_SOURCES:
            try:
                req = urllib.request.Request(
                    rss_url,
                    headers={"User-Agent": "Mozilla/5.0 (compatible; ByjrX/2.3; +https://byjr-app-3.onrender.com)"},
                )
                with urllib.request.urlopen(req, timeout=12) as resp:
                    xml_bytes = resp.read()
                root = _ET.fromstring(xml_bytes)
                # Handle YouTube Atom video feeds (abundant real HD videos!)
                if src_id.startswith("yt_"):
                    atom_ns = "{http://www.w3.org/2005/Atom}"
                    yt_ns = "{http://www.youtube.com/xml/schemas/2015}"
                    ch_title = (root.findtext(f"{atom_ns}title") or src_name).strip()[:50]
                    entries = root.findall(f"{atom_ns}entry")[:10]
                    for ent in entries:
                        vid_id = (ent.findtext(f"{yt_ns}videoId") or "").strip()
                        v_title = _strip_html_clean(ent.findtext(f"{atom_ns}title") or "")
                        if not vid_id or not v_title:
                            continue
                        ext_guid = f"yt:{vid_id}"
                        if conn.execute("SELECT 1 FROM x_posts WHERE ext_guid = ?", (ext_guid,)).fetchone():
                            continue
                        pub_iso = (ent.findtext(f"{atom_ns}published") or "").strip() or utc_now()
                        body = f"{v_title}\n#فيديو"
                        conn.execute(
                            """
                            INSERT INTO x_posts (
                                author_id, ext_source, ext_author_name, ext_author_handle, ext_author_avatar,
                                ext_category, ext_guid, ext_link, content, media_url, media_type,
                                reply_to_id, repost_of_id, views_count, created_at
                            )
                            VALUES (0, ?, ?, ?, ?, 'video', ?, ?, ?, ?, 'youtube', NULL, NULL, ?, ?)
                            """,
                            (
                                src_id, ch_title, src_handle, color, ext_guid,
                                f"https://www.youtube.com/watch?v={vid_id}",
                                body[:900], f"yt:{vid_id}",
                                secrets.randbelow(220) + 40, pub_iso,
                            ),
                        )
                        inserted += 1
                    conn.commit()
                    continue
                max_per_src = 14 if src_id.startswith("gn_") else 4
                items = root.findall(".//item")[:max_per_src]
                for item in items:
                    title = _strip_html_clean(item.findtext("title") or "")
                    raw_desc = item.findtext("description") or ""
                    desc = _strip_html_clean(raw_desc)
                    link = (item.findtext("link") or "").strip()
                    guid = (item.findtext("guid") or link or title).strip()[:240]
                    if not title or not guid:
                        continue
                    # Extract REAL individual publisher/account name & logo from <source> (discovers 100s of unique accounts!)
                    item_author_name = src_name
                    item_author_handle = src_handle
                    item_author_avatar = color
                    src_el = item.find("source")
                    if src_el is not None and (src_el.text or "").strip():
                        real_pub = (src_el.text or "").strip()[:50]
                        pub_url = (src_el.attrib.get("url") or "").strip()
                        item_author_name = real_pub
                        if title.endswith(f" - {real_pub}"):
                            title = title[: -(len(real_pub) + 3)].strip()
                        if pub_url.startswith("http"):
                            dom = urllib.parse.urlparse(pub_url).netloc.lower().replace("www.", "")
                            if dom:
                                item_author_handle = f"@{dom.split('.')[0]}"
                                item_author_avatar = f"https://www.google.com/s2/favicons?domain={dom}&sz=128"
                        else:
                            item_author_handle = f"@{re.sub(r'[^A-Za-z0-9_]', '', real_pub) or 'publisher'}"
                    ext_guid = f"{src_id}:{_hashlib.sha1(guid.encode('utf-8')).hexdigest()[:20]}"
                    exists = conn.execute("SELECT 1 FROM x_posts WHERE ext_guid = ?", (ext_guid,)).fetchone()
                    if exists:
                        continue
                    body = title
                    if desc and not src_id.startswith("gn_") and desc.lower() != title.lower() and not desc.startswith(title[:28]):
                        body = f"{title}\n{desc[:260]}"
                    cat_tag = _X_CAT_TAG.get(cat, "#عام")
                    if cat_tag not in body:
                        body = f"{body}\n{cat_tag}"
                    img_url = _extract_rss_image(item, raw_desc)
                    pub_raw = (item.findtext("pubDate") or "").strip()
                    created_iso = utc_now()
                    if pub_raw:
                        try:
                            dt = _parsedate_to_dt(pub_raw)
                            if dt.tzinfo is None:
                                dt = dt.replace(tzinfo=timezone.utc)
                            created_iso = dt.astimezone(timezone.utc).isoformat()
                        except Exception:
                            pass
                    conn.execute(
                        """
                        INSERT INTO x_posts (
                            author_id, ext_source, ext_author_name, ext_author_handle, ext_author_avatar,
                            ext_category, ext_guid, ext_link, content, media_url, media_type,
                            reply_to_id, repost_of_id, views_count, created_at
                        )
                        VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
                        """,
                        (
                            src_id, item_author_name, item_author_handle, item_author_avatar, cat, ext_guid, link,
                            body[:900], img_url, ("image" if img_url else ""),
                            secrets.randbelow(85) + 18, created_iso,
                        ),
                    )
                    inserted += 1
                conn.commit()
            except Exception:
                continue
        # Keep Channels tab 100% separate from Byjr X (remove any old mirrored byjr_channel rows)
        try:
            conn.execute("DELETE FROM x_posts WHERE ext_source = 'byjr_channel'")
            conn.commit()
        except Exception:
            pass
        # Keep external feed table fast (keep newest 450 external items)
        try:
            old_rows = conn.execute(
                "SELECT id FROM x_posts WHERE author_id = 0 ORDER BY created_at DESC LIMIT -1 OFFSET 2500"
            ).fetchall()
            if old_rows:
                for r in old_rows:
                    conn.execute("DELETE FROM x_posts WHERE id = ?", (r["id"],))
                conn.commit()
        except Exception:
            pass
    finally:
        conn.close()
    return inserted


_X_API_QUERIES = [
    ("yemen", "(اليمن OR تعز) lang:ar -is:retweet"),
    ("saudi", "(السعودية OR الرياض) lang:ar -is:retweet"),
    ("tech", "(تقنية OR الذكاء_الاصطناعي OR هواتف) lang:ar -is:retweet"),
    ("sports", "(كرة_القدم OR دوري OR الهلال OR النصر) lang:ar -is:retweet"),
    ("general", "(عاجل OR منوعات OR ثقافة) lang:ar -is:retweet"),
]
_x_api_query_idx = 0
_x_api_last_error = ""


def _sync_x_api_v2_once() -> int:
    """Official X API v2 Recent Search sync (activates automatically when X_BEARER_TOKEN is set in Render)."""
    global _x_api_query_idx, _x_api_last_error
    bearer = os.environ.get("X_BEARER_TOKEN", "").strip()
    if bearer.lower().startswith("bearer "):
        bearer = bearer[7:].strip()
    if not bearer:
        _x_api_last_error = "missing_token"
        return 0
    custom_q = os.environ.get("X_SEARCH_QUERIES", "").strip()
    queries = [("general", q.strip()) for q in custom_q.split("||") if q.strip()] if custom_q else _X_API_QUERIES
    cat, query_str = queries[_x_api_query_idx % len(queries)]
    _x_api_query_idx += 1

    qs = urllib.parse.urlencode(
        {
            "query": query_str,
            "max_results": "20",
            "expansions": "author_id,attachments.media_keys",
            "tweet.fields": "created_at,public_metrics,lang",
            "user.fields": "name,username,profile_image_url,verified,verified_type",
            "media.fields": "url,preview_image_url,type,variants",
        }
    )
    req = urllib.request.Request(
        f"https://api.x.com/2/tweets/search/recent?{qs}",
        headers={"Authorization": f"Bearer {bearer}", "User-Agent": "Byjr-Official-XClient/2.4"},
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        _x_api_last_error = ""
    except urllib.error.HTTPError as e:
        try:
            body = e.read().decode("utf-8", errors="ignore")[:260]
        except Exception:
            body = ""
        _x_api_last_error = f"HTTP {e.code}: {body}"
        return 0
    except Exception as e:
        _x_api_last_error = str(e)[:200]
        return 0

    tweets = payload.get("data") or []
    includes = payload.get("includes") or {}
    users_map = {u["id"]: u for u in (includes.get("users") or []) if "id" in u}
    media_map = {m["media_key"]: m for m in (includes.get("media") or []) if "media_key" in m}

    inserted = 0
    conn = get_conn()
    try:
        for tw in tweets:
            tid = str(tw.get("id") or "").strip()
            text = (tw.get("text") or "").strip()
            if not tid or not text:
                continue
            ext_guid = f"xapi:{tid}"
            if conn.execute("SELECT 1 FROM x_posts WHERE ext_guid = ?", (ext_guid,)).fetchone():
                continue
            u = users_map.get(tw.get("author_id"), {})
            u_name = (u.get("name") or "مستخدم X").strip()[:60]
            u_handle = f"@{u.get('username')}" if u.get("username") else "@x_user"
            u_avatar = (u.get("profile_image_url") or "").replace("_normal", "_400x400")
            u_verified = bool(u.get("verified")) or bool((u.get("verified_type") or "").strip() not in ("", "none"))
            ext_src = "x_api_verified" if u_verified else "x_api_user"

            m_url = ""
            m_type = ""
            m_keys = ((tw.get("attachments") or {}).get("media_keys") or [])
            if m_keys:
                m_obj = media_map.get(m_keys[0], {})
                mt = (m_obj.get("type") or "").lower()
                if mt == "photo" and m_obj.get("url"):
                    m_url = m_obj["url"]
                    m_type = "image"
                elif mt in {"video", "animated_gif"}:
                    variants = [v for v in (m_obj.get("variants") or []) if v.get("content_type") == "video/mp4" and v.get("url")]
                    if variants:
                        variants.sort(key=lambda v: int(v.get("bit_rate") or 0), reverse=True)
                        m_url = variants[0]["url"]
                        m_type = "video"
                    elif m_obj.get("preview_image_url"):
                        m_url = m_obj["preview_image_url"]
                        m_type = "image"

            views = int(((tw.get("public_metrics") or {}).get("impression_count")) or (secrets.randbelow(120) + 15))
            created_iso = tw.get("created_at") or utc_now()
            conn.execute(
                """
                INSERT INTO x_posts (
                    author_id, ext_source, ext_author_name, ext_author_handle, ext_author_avatar,
                    ext_category, ext_guid, ext_link, content, media_url, media_type,
                    reply_to_id, repost_of_id, views_count, created_at
                )
                VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
                """,
                (
                    ext_src, u_name, u_handle, u_avatar, cat, ext_guid,
                    f"https://x.com/{(u.get('username') or 'i')}/status/{tid}",
                    text[:1500], m_url, m_type, views, created_iso,
                ),
            )
            inserted += 1
        conn.commit()
    finally:
        conn.close()
    return inserted


_MASTODON_FEEDS = [
    ("general", "https://mastodon.social/api/v1/trends/statuses?limit=15"),
    ("yemen", "https://mastodon.social/api/v1/timelines/tag/%D8%A7%D9%84%D9%8A%D9%85%D9%86?limit=12"),
    ("yemen", "https://mastodon.social/api/v1/timelines/tag/%D8%AA%D8%B9%D8%B2?limit=12"),
    ("saudi", "https://mastodon.social/api/v1/timelines/tag/%D8%A7%D9%84%D8%B3%D8%B9%D9%88%D8%AF%D9%8A%D8%A9?limit=12"),
    ("general", "https://mastodon.social/api/v1/timelines/tag/%D8%B9%D8%B1%D8%A8%D9%8A?limit=12"),
    ("news", "https://mastodon.social/api/v1/timelines/tag/%D8%A3%D8%AE%D8%A8%D8%A7%D8%B1?limit=12"),
    ("tech", "https://mastodon.social/api/v1/timelines/tag/%D8%AA%D9%82%D9%86%D9%8A%D8%A9?limit=12"),
    ("sports", "https://mastodon.social/api/v1/timelines/tag/%D8%B1%D9%8A%D8%A7%D8%B6%D8%A9?limit=12"),
    ("general", "https://mastodon.social/api/v1/timelines/tag/photography?limit=10"),
    ("sports", "https://mastodon.social/api/v1/timelines/tag/football?limit=10"),
    ("tech", "https://mastodon.social/api/v1/timelines/tag/technology?limit=10"),
    ("general", "https://mastodon.social/api/v1/timelines/tag/science?limit=10"),
    ("news", "https://mastodon.social/api/v1/timelines/tag/worldnews?limit=10"),
    ("general", "https://mastodon.social/api/v1/timelines/tag/nature?limit=10"),
]
_mastodon_feed_idx = 0


def _sync_social_mastodon_once(batch: int = 3) -> int:
    """Official free Mastodon Public API sync (real everyday social users, photos & direct MP4 videos)."""
    global _mastodon_feed_idx
    inserted = 0
    conn = get_conn()
    try:
        for _ in range(batch):
            cat, url = _MASTODON_FEEDS[_mastodon_feed_idx % len(_MASTODON_FEEDS)]
            _mastodon_feed_idx += 1
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "Byjr-SocialFeed/2.4"})
                with urllib.request.urlopen(req, timeout=10) as resp:
                    items = json.loads(resp.read().decode("utf-8", errors="ignore"))
            except Exception:
                continue
            if not isinstance(items, list):
                continue
            for st in items:
                sid = str(st.get("id") or "").strip()
                raw_html = st.get("content") or ""
                text = _html.unescape(re.sub(r"<br\s*/?>", "\n", raw_html, flags=re.I))
                text = _html.unescape(re.sub(r"</p>", "\n", text, flags=re.I))
                text = re.sub(r"<[^>]+>", "", text).strip()
                text = re.sub(r"\n{3,}", "\n\n", text)
                if not sid or len(text) < 6:
                    continue
                ext_guid = f"masto:{sid}"
                if conn.execute("SELECT 1 FROM x_posts WHERE ext_guid = ?", (ext_guid,)).fetchone():
                    continue
                acc = st.get("account") or {}
                u_name = (acc.get("display_name") or acc.get("username") or "مستخدم اجتماعي").strip()
                u_name = re.sub(r":[a-zA-Z0-9_]+:", "", u_name).strip()[:60] or (acc.get("username") or "مستخدم")
                acct = (acc.get("acct") or acc.get("username") or "social").split("@")[0]
                u_handle = f"@{acct}"
                u_avatar = (acc.get("avatar_static") or acc.get("avatar") or "").strip()

                m_url = ""
                m_type = ""
                atts = st.get("media_attachments") or []
                if atts:
                    first = atts[0]
                    at_type = (first.get("type") or "").lower()
                    if at_type in {"video", "gifv"} and first.get("url"):
                        m_url = first["url"]
                        m_type = "video"
                    elif at_type == "image" and (first.get("url") or first.get("preview_url")):
                        m_url = first.get("url") or first.get("preview_url")
                        m_type = "image"

                eng = int(st.get("favourites_count") or 0) + int(st.get("reblogs_count") or 0) + int(st.get("replies_count") or 0)
                views = max(eng * 7 + secrets.randbelow(85) + 18, 20)
                created_iso = st.get("created_at") or utc_now()
                link = st.get("url") or f"https://mastodon.social/@{acct}/{sid}"
                conn.execute(
                    """
                    INSERT INTO x_posts (
                        author_id, ext_source, ext_author_name, ext_author_handle, ext_author_avatar,
                        ext_category, ext_guid, ext_link, content, media_url, media_type,
                        reply_to_id, repost_of_id, views_count, created_at
                    )
                    VALUES (0, 'mastodon_user', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
                    """,
                    (u_name, u_handle, u_avatar, cat, ext_guid, link, text[:1500], m_url, m_type, views, created_iso),
                )
                inserted += 1
        if inserted:
            conn.commit()
    finally:
        conn.close()
    return inserted


_TG_PUBLIC_SOCIAL_CHANNELS = [
    ("AlmashhadAlYemeni", "المشهد اليمني", "yemen"),
    ("Sanaa_Now", "أخبار اليمن صنعاء", "yemen"),
    ("yemen_news", "أخبار اليمن", "yemen"),
    ("SaudiNews50", "أخبار السعودية", "saudi"),
    ("HashKSA", "هاشتاق السعودية", "saudi"),
    ("SabqOrg", "صحيفة سبق", "saudi"),
    ("TRTArabi", "TRT عربي", "news"),
    ("france24_ar", "فرانس 24", "news"),
    ("sputnik_arabic", "سبوتنيك عربي", "news"),
    ("AlArabiya", "العربية", "news"),
    ("AlHadath", "الحدث", "news"),
    ("BBCArabic", "BBC عربي", "news"),
    ("kooora_com", "موقع كووورة", "sports"),
    ("aitnews", "البوابة التقنية", "tech"),
    ("TechWD", "عالم التقنية", "tech"),
]
_tg_pub_idx = 0


def _sync_social_telegram_public_once(batch: int = 4) -> int:
    """Sync diverse public Telegram social/news/tech/sports channels into Byjr X (strictly separate from Byjr's own Channels)."""
    global _tg_pub_idx
    inserted = 0
    conn = get_conn()
    try:
        for _ in range(batch):
            ch_user, fallback_name, cat = _TG_PUBLIC_SOCIAL_CHANNELS[_tg_pub_idx % len(_TG_PUBLIC_SOCIAL_CHANNELS)]
            _tg_pub_idx += 1
            try:
                req = urllib.request.Request(
                    f"https://t.me/s/{ch_user}",
                    headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"},
                )
                with urllib.request.urlopen(req, timeout=10) as resp:
                    page = resp.read().decode("utf-8", errors="ignore")
            except Exception:
                continue

            title_m = re.search(r'<div class="tgme_channel_info_header_title"[^>]*><span[^>]*>(.*?)</span>', page, re.S)
            ch_name = _html.unescape(re.sub(r"<[^>]+>", "", title_m.group(1))).strip()[:60] if title_m else fallback_name
            av_m = re.search(r'class="tgme_page_photo_image"[^>]*><img[^>]+src="([^"]+)"', page, re.S)
            ch_avatar = _html.unescape(av_m.group(1)).strip() if av_m else ""

            blocks = re.split(r'(?=<div class="tgme_widget_message_wrap)', page)[1:]
            for blk in blocks[-8:]:
                dp_m = re.search(r'data-post="([^"]+)"', blk)
                if not dp_m:
                    continue
                dp = dp_m.group(1).strip()
                ext_guid = f"tgpub:{dp}"
                if conn.execute("SELECT 1 FROM x_posts WHERE ext_guid = ?", (ext_guid,)).fetchone():
                    continue

                txt_m = re.search(r'<div class="tgme_widget_message_text[^"]*"[^>]*>(.*?)</div>', blk, re.S)
                raw_txt = txt_m.group(1) if txt_m else ""
                text = _html.unescape(re.sub(r"<br\s*/?>", "\n", raw_txt, flags=re.I))
                text = re.sub(r"<[^>]+>", "", text).strip()
                if len(text) < 10:
                    continue

                m_url = ""
                m_type = ""
                vid_m = re.search(r'<video[^>]+src="([^"]+)"', blk, re.S)
                if vid_m:
                    m_url = _html.unescape(vid_m.group(1)).strip()
                    m_type = "video"
                else:
                    ph_m = re.search(r'tgme_widget_message_photo_wrap[^>]+style="[^"]*background-image:url\(\'([^\']+)\'\)', blk, re.S)
                    if ph_m:
                        m_url = _html.unescape(ph_m.group(1)).strip()
                        m_type = "image"
                    else:
                        vt_m = re.search(r'tgme_widget_message_video_thumb[^>]+style="[^"]*background-image:url\(\'([^\']+)\'\)', blk, re.S)
                        if vt_m:
                            m_url = _html.unescape(vt_m.group(1)).strip()
                            m_type = "image"

                dt_m = re.search(r'<time[^>]+datetime="([^"]+)"', blk)
                created_iso = dt_m.group(1) if dt_m else utc_now()
                views = secrets.randbelow(380) + 45
                conn.execute(
                    """
                    INSERT INTO x_posts (
                        author_id, ext_source, ext_author_name, ext_author_handle, ext_author_avatar,
                        ext_category, ext_guid, ext_link, content, media_url, media_type,
                        reply_to_id, repost_of_id, views_count, created_at
                    )
                    VALUES (0, 'tg_public', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
                    """,
                    (
                        ch_name, f"@{ch_user}", ch_avatar, cat, ext_guid,
                        f"https://t.me/{dp}", text[:1500], m_url, m_type, views, created_iso,
                    ),
                )
                inserted += 1
        if inserted:
            conn.commit()
    finally:
        conn.close()
    return inserted


async def _x_external_feeds_sync_loop():
    await asyncio.sleep(8)
    while True:
        try:
            await asyncio.to_thread(_sync_x_external_feeds_once)
            await asyncio.to_thread(_sync_social_mastodon_once, 3)
            await asyncio.to_thread(_sync_social_telegram_public_once, 4)
            await asyncio.to_thread(_sync_x_api_v2_once)
        except Exception:
            pass
        await asyncio.sleep(120)


def _serialize_x_post(conn, row, viewer_id: int, include_repost: bool = True) -> dict:
    pid = row["id"]
    author_id = row["author_id"]
    if author_id and author_id > 0:
        u = conn.execute("SELECT * FROM users WHERE id = ?", (author_id,)).fetchone()
        if u:
            followers_cnt = conn.execute("SELECT COUNT(*) AS c FROM x_follows WHERE following_id = ?", (author_id,)).fetchone()["c"]
            is_following = bool(
                conn.execute("SELECT 1 FROM x_follows WHERE follower_id = ? AND following_id = ?", (viewer_id, author_id)).fetchone()
            ) if viewer_id != author_id else False
            au_is_v, au_badge = _visible_badge_for_viewer(
                u["pager_number"], bool(u["is_verified"]), u["verified_badge"] or "", int(u["id"]), int(viewer_id),
                target_is_owner=(str(u["pager_number"] or "") == OWNER_PAGER_NUMBER),
            )
            author = {
                "id": u["id"],
                "display_name": u["display_name"],
                "handle": f"@{u['username']}" if (u["username"] or "").strip() else f"@{u['pager_number']}",
                "pager_number": u["pager_number"],
                "avatar_color": u["avatar_color"],
                "avatar_url": u["avatar_url"] or "",
                "is_verified": au_is_v,
                "verified_badge": au_badge,
                "is_external": False,
                "followers_count": followers_cnt,
                "is_following": is_following,
            }
        else:
            author = {"id": 0, "display_name": "مستخدم بيجر", "handle": "@byjr", "avatar_color": "#0ea5ff", "avatar_url": "", "is_verified": False, "verified_badge": "", "is_external": False, "followers_count": 0, "is_following": False}
    else:
        ext_av = (row["ext_author_avatar"] or "").strip()
        is_av_url = ext_av.startswith("http") or ext_av.startswith("/")
        if not is_av_url and row["ext_source"] == "byjr_channel":
            ch_match = conn.execute("SELECT avatar_url FROM channels WHERE title = ? LIMIT 1", (row["ext_author_name"],)).fetchone()
            if ch_match and ch_match["avatar_url"]:
                ext_av = ch_match["avatar_url"]
                is_av_url = True
        elif not is_av_url:
            src_av_map = {s[0]: s[4] for s in _X_RSS_SOURCES}
            mapped = src_av_map.get(row["ext_source"] or "", "")
            if mapped.startswith("http") or mapped.startswith("/"):
                ext_av = mapped
                is_av_url = True
        # Only major verified outlets or verified X API accounts get a blue checkmark; normal accounts stay unverified!
        disp_name = row["ext_author_name"] or "حساب عام"
        if row["ext_source"] in {"x_api_user", "mastodon_user"}:
            major_verified = False
        elif row["ext_source"] == "x_api_verified":
            major_verified = True
        else:
            major_verified = any(
                k in disp_name.lower()
                for k in (
                    "الجزيرة", "العربية", "الحدث", "سكاي نيوز", "بي بي سي", "bbc", "cnn",
                    "رويترز", "فرانس 24", "france", "rt", "الشرق", "ثمانية", "aj+", "كووورة",
                    "عالم التقنية", "البوابة التقنية", "عرب هاردوير",
                )
            )
        author = {
            "id": 0,
            "display_name": disp_name,
            "handle": row["ext_author_handle"] or "@user",
            "avatar_color": "#06b6d4" if is_av_url else (ext_av or "#06b6d4"),
            "avatar_url": ext_av if is_av_url else "",
            "is_verified": major_verified,
            "verified_badge": "blue" if major_verified else "",
            "is_external": True,
            "followers_count": 0,
            "is_following": False,
        }

    likes_count = conn.execute("SELECT COUNT(*) AS c FROM x_likes WHERE post_id = ?", (pid,)).fetchone()["c"]
    replies_count = conn.execute("SELECT COUNT(*) AS c FROM x_posts WHERE reply_to_id = ?", (pid,)).fetchone()["c"]
    reposts_count = conn.execute("SELECT COUNT(*) AS c FROM x_posts WHERE repost_of_id = ?", (pid,)).fetchone()["c"]
    liked_by_me = bool(conn.execute("SELECT 1 FROM x_likes WHERE post_id = ? AND user_id = ?", (pid, viewer_id)).fetchone())
    reposted_by_me = bool(conn.execute("SELECT 1 FROM x_posts WHERE repost_of_id = ? AND author_id = ?", (pid, viewer_id)).fetchone())
    bookmarked_by_me = bool(conn.execute("SELECT 1 FROM x_bookmarks WHERE post_id = ? AND user_id = ?", (pid, viewer_id)).fetchone())

    repost_of = None
    if include_repost and row["repost_of_id"]:
        orig = conn.execute("SELECT * FROM x_posts WHERE id = ?", (row["repost_of_id"],)).fetchone()
        if orig:
            repost_of = _serialize_x_post(conn, orig, viewer_id, include_repost=False)

    recent_replies = []
    if include_repost and replies_count > 0:
        rep_rows = conn.execute(
            "SELECT * FROM x_posts WHERE reply_to_id = ? ORDER BY created_at DESC, id DESC LIMIT 2",
            (pid,),
        ).fetchall()
        recent_replies = [_serialize_x_post(conn, rr, viewer_id, include_repost=False) for rr in reversed(rep_rows)]

    return {
        "id": pid,
        "author": author,
        "category": row["ext_category"] or "general",
        "ext_link": row["ext_link"] or "",
        "content": row["content"] or "",
        "media_url": row["media_url"] or "",
        "media_type": row["media_type"] or "",
        "reply_to_id": row["reply_to_id"],
        "repost_of_id": row["repost_of_id"],
        "repost_of": repost_of,
        "likes_count": likes_count,
        "replies_count": replies_count,
        "recent_replies": recent_replies,
        "reposts_count": reposts_count,
        "views_count": row["views_count"] or 1,
        "liked_by_me": liked_by_me,
        "reposted_by_me": reposted_by_me,
        "bookmarked_by_me": bookmarked_by_me,
        "created_at": row["created_at"],
    }


@app.get("/api/x/feed")
def get_x_feed(
    tab: str = "for_you",
    category: str = "all",
    q: str = "",
    hashtag: str = "",
    author_id: int = 0,
    seed: str = "",
    exclude: str = "",
    limit: int = 35,
    offset: int = 0,
    user: sqlite3.Row = Depends(current_user),
):
    _require_verified_for_x(user)
    limit = max(1, min(limit, 60))
    offset = max(0, offset)
    conn = get_conn()
    try:
        if q.strip():
            _record_x_interest(conn, user["id"], category if category != "all" else "", q.strip(), 3.0)
            conn.commit()
        if hashtag.strip():
            _record_x_interest(conn, user["id"], "", hashtag.strip(), 2.5)
            conn.commit()
        if category in {"news", "tech", "sports", "economy", "science", "channels", "general"}:
            _record_x_interest(conn, user["id"], category, "", 0.8)
            conn.commit()

        where = ["reply_to_id IS NULL"]
        params: list = []

        if tab == "following":
            followed = [r["following_id"] for r in conn.execute("SELECT following_id FROM x_follows WHERE follower_id = ?", (user["id"],)).fetchall()]
            followed.append(user["id"])
            ph = ",".join("?" for _ in followed)
            where.append(f"author_id IN ({ph})")
            params.extend(followed)
        elif tab == "bookmarks":
            where.append("id IN (SELECT post_id FROM x_bookmarks WHERE user_id = ?)")
            params.append(user["id"])

        if author_id > 0:
            where.append("author_id = ?")
            params.append(author_id)
        elif category == "users":
            where.append("author_id > 0")
        elif category in {"news", "tech", "sports", "economy", "science", "channels", "general"}:
            where.append("ext_category = ?")
            params.append(category)

        if hashtag.strip():
            ht = hashtag.strip()
            if not ht.startswith("#"):
                ht = "#" + ht
            where.append("LOWER(content) LIKE ?")
            params.append(f"%{ht.lower()}%")

        if q.strip():
            ql = f"%{q.strip().lower()}%"
            where.append("(LOWER(content) LIKE ? OR LOWER(ext_author_name) LIKE ? OR LOWER(ext_author_handle) LIKE ?)")
            params.extend([ql, ql, ql])

        is_smart_for_you = (
            tab == "for_you"
            and category == "all"
            and not q.strip()
            and not hashtag.strip()
            and author_id == 0
            and offset == 0
        )

        if is_smart_for_you:
            # Build a BALANCED multi-category pool (so News never dominates over Channels, Tech, Sports, Science, Variety, Users!)
            pool_rows = []
            seen_ids = set()
            cat_quotas = [
                ("media_type IN ('video', 'youtube')", (), 42),
                ("ext_category = ?", ("yemen",), 36),
                ("ext_category = ?", ("saudi",), 34),
                ("media_url = ''", (), 28),
                ("author_id > 0", (), 30),
                ("ext_category = ?", ("tech",), 24),
                ("ext_category = ?", ("sports",), 24),
                ("ext_category = ?", ("science",), 20),
                ("ext_category = ?", ("economy",), 20),
                ("ext_category = ?", ("general",), 26),
                ("ext_category = ?", ("news",), 16),
            ]
            for cond, cparams, lim in cat_quotas:
                q_sql = f"SELECT * FROM x_posts WHERE reply_to_id IS NULL AND {cond} ORDER BY created_at DESC, id DESC LIMIT ?"
                for r in conn.execute(q_sql, cparams + (lim,)).fetchall():
                    if r["id"] not in seen_ids:
                        seen_ids.add(r["id"])
                        pool_rows.append(r)

            excl_ids = {int(x) for x in exclude.split(",") if x.strip().isdigit()}
            int_rows = conn.execute(
                "SELECT key_type, key_value, score FROM x_user_interests WHERE user_id = ?",
                (user["id"],),
            ).fetchall()
            cat_scores = {r["key_value"]: float(r["score"]) for r in int_rows if r["key_type"] == "cat"}
            kw_scores = {r["key_value"]: float(r["score"]) for r in int_rows if r["key_type"] == "kw"}

            # Per-account unique RNG seeded by user_id + refresh seed so EVERY open & refresh shows brand-new posts!
            seed_val = seed.strip() or f"{time.time_ns()}"
            rng = _random.Random(f"byjr-x-{user['id']}-{seed_val}")
            scored = []
            for r in pool_rows:
                cat = r["ext_category"] or "general"
                score = 10.0
                if r["id"] in excl_ids:
                    score -= 40.0  # Push already-seen posts down so fresh posts appear on top!
                score += min(28.0, cat_scores.get(cat, 0.0) * 1.6)
                txt_low = (r["content"] or "").lower()
                kw_hit = 0.0
                for kw, sc in kw_scores.items():
                    if kw in txt_low:
                        kw_hit += min(12.0, sc * 1.4)
                score += min(30.0, kw_hit)
                if r["media_type"] == "video":
                    score += 9.0  # Highlight video posts!
                if r["author_id"] and r["author_id"] > 0:
                    score += 6.0
                if cat == "channels":
                    score += 5.0
                if r["media_url"]:
                    score += 3.0
                score += rng.uniform(0.0, 32.0)
                scored.append((score, r))

            scored.sort(key=lambda x: x[0], reverse=True)
            rows = [r for _, r in scored[:limit]]
            has_more = len(pool_rows) > limit
        else:
            sql = f"SELECT * FROM x_posts WHERE {' AND '.join(where)} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"
            params.extend([limit, offset])
            rows = conn.execute(sql, tuple(params)).fetchall()
            has_more = len(rows) == limit

        posts = [_serialize_x_post(conn, r, user["id"]) for r in rows]
        if rows:
            try:
                ids = [r["id"] for r in rows]
                ph = ",".join("?" for _ in ids)
                conn.execute(f"UPDATE x_posts SET views_count = views_count + 1 WHERE id IN ({ph})", tuple(ids))
                conn.commit()
            except Exception:
                pass
        return {"posts": posts, "has_more": has_more}
    finally:
        conn.close()


class XEngageReq(BaseModel):
    post_id: int
    action: str = "dwell"


@app.post("/api/x/engage")
def record_x_engage(req: XEngageReq, user: sqlite3.Row = Depends(current_user)):
    _require_verified_for_x(user)
    weights = {"dwell": 1.2, "media_open": 2.0, "click": 1.5}
    w = weights.get(req.action, 1.0)
    conn = get_conn()
    try:
        row = conn.execute("SELECT ext_category, content FROM x_posts WHERE id = ?", (req.post_id,)).fetchone()
        if row:
            _record_x_interest(conn, user["id"], row["ext_category"] or "", row["content"] or "", w)
            conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.get("/api/x/trending")
def get_x_trending(user: sqlite3.Row = Depends(current_user)):
    _require_verified_for_x(user)
    conn = get_conn()
    try:
        rows = conn.execute("SELECT content FROM x_posts WHERE reply_to_id IS NULL ORDER BY created_at DESC LIMIT 250").fetchall()
        counts: dict[str, int] = {}
        for r in rows:
            for tag in re.findall(r"#[\w\u0600-\u06FF_]{2,32}", r["content"] or ""):
                counts[tag] = counts.get(tag, 0) + 1
        top = sorted(counts.items(), key=lambda kv: kv[1], reverse=True)[:15]
        return {"trends": [{"tag": k, "count": v} for k, v in top]}
    finally:
        conn.close()


@app.post("/api/x/sync")
async def trigger_x_sync(user: sqlite3.Row = Depends(current_user)):
    _require_verified_for_x(user)
    if (str(user["pager_number"] or "") != "100000001") and (time.time() - _last_x_sync_ts < 45):
        return {
            "ok": True,
            "inserted": 0,
            "cached": True,
            "x_api_connected": bool(os.environ.get("X_BEARER_TOKEN", "").strip()),
            "x_api_error": _x_api_last_error,
        }
    inserted = await asyncio.to_thread(_sync_x_external_feeds_once)
    inserted_masto = await asyncio.to_thread(_sync_social_mastodon_once, 5)
    inserted_tg = await asyncio.to_thread(_sync_social_telegram_public_once, 6)
    inserted_x = await asyncio.to_thread(_sync_x_api_v2_once)
    return {
        "ok": True,
        "inserted": inserted + inserted_masto + inserted_tg + inserted_x,
        "mastodon_inserted": inserted_masto,
        "telegram_social_inserted": inserted_tg,
        "x_api_inserted": inserted_x,
        "x_api_connected": bool(os.environ.get("X_BEARER_TOKEN", "").strip()),
        "x_api_error": _x_api_last_error,
    }


@app.post("/api/x/posts")
async def create_x_post(
    content: str = Form(""),
    category: str = Form("general"),
    reply_to_id: Optional[int] = Form(None),
    file: Optional[UploadFile] = File(None),
    user: sqlite3.Row = Depends(current_user),
):
    _require_verified_for_x(user)
    text = (content or "").strip()
    media_url = ""
    media_type = ""
    if file and file.filename:
        data = await file.read()
        max_mb = _user_max_upload_mb(user)
        if len(data) > max_mb * 1024 * 1024:
            raise HTTPException(status_code=400, detail=f"حجم الملف يتجاوز الحد المسموح ({max_mb} ميجابايت)")
        ext = Path(file.filename).suffix.lower()
        mime = (file.content_type or "").lower()
        is_vid = mime.startswith("video/") or ext in {".mp4", ".mov", ".webm", ".mkv", ".3gp"}
        is_img = mime.startswith("image/") or ext in {".jpg", ".jpeg", ".png", ".webp", ".gif"}
        if not is_vid and not is_img:
            raise HTTPException(status_code=400, detail="يدعم المنشور الصور والفيديوهات فقط")
        if not ext:
            ext = ".mp4" if is_vid else ".jpg"
        fname = f"xpost_{user['id']}_{secrets.token_hex(6)}{ext}"
        (UPLOAD_DIR / fname).write_bytes(data)
        _persist_upload_blob(fname, data, mime or ("video/mp4" if is_vid else "image/jpeg"))
        media_url = f"/uploads/{fname}"
        media_type = "video" if is_vid else "image"

    if not text and not media_url:
        raise HTTPException(status_code=400, detail="اكتب نصاً أو أرفق صورة/فيديو للنشر")
    cat = category if category in {"news", "tech", "sports", "general"} else "general"
    now = utc_now()
    conn = get_conn()
    try:
        cur = conn.execute(
            """
            INSERT INTO x_posts (
                author_id, ext_source, ext_author_name, ext_author_handle, ext_author_avatar,
                ext_category, ext_guid, ext_link, content, media_url, media_type,
                reply_to_id, repost_of_id, views_count, created_at
            )
            VALUES (?, '', '', '', '', ?, '', '', ?, ?, ?, ?, NULL, 1, ?)
            """,
            (user["id"], cat, text[:1500], media_url, media_type, reply_to_id, now),
        )
        post_id = cur.lastrowid
        conn.commit()
        row = conn.execute("SELECT * FROM x_posts WHERE id = ?", (post_id,)).fetchone()
        serialized = _serialize_x_post(conn, row, user["id"])
        return {"ok": True, "post": serialized}
    finally:
        conn.close()


@app.delete("/api/x/posts/{post_id}")
def delete_x_post(post_id: int, user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        row = conn.execute("SELECT * FROM x_posts WHERE id = ?", (post_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="المنشور غير موجود")
        if row["author_id"] != user["id"] and not user["is_owner"]:
            raise HTTPException(status_code=403, detail="لا يمكنك حذف منشور شخص آخر")
        conn.execute("DELETE FROM x_posts WHERE id = ? OR repost_of_id = ?", (post_id, post_id))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.post("/api/x/posts/{post_id}/like")
def toggle_x_like(post_id: int, user: sqlite3.Row = Depends(current_user)):
    _require_verified_for_x(user)
    conn = get_conn()
    try:
        exists = conn.execute("SELECT 1 FROM x_likes WHERE post_id = ? AND user_id = ?", (post_id, user["id"])).fetchone()
        if exists:
            conn.execute("DELETE FROM x_likes WHERE post_id = ? AND user_id = ?", (post_id, user["id"]))
            liked = False
        else:
            conn.execute("INSERT INTO x_likes (post_id, user_id, created_at) VALUES (?, ?, ?)", (post_id, user["id"], utc_now()))
            p_row = conn.execute("SELECT ext_category, content FROM x_posts WHERE id = ?", (post_id,)).fetchone()
            if p_row:
                _record_x_interest(conn, user["id"], p_row["ext_category"] or "", p_row["content"] or "", 2.5)
            liked = True
        conn.commit()
        cnt = conn.execute("SELECT COUNT(*) AS c FROM x_likes WHERE post_id = ?", (post_id,)).fetchone()["c"]
        return {"ok": True, "liked": liked, "likes_count": cnt}
    finally:
        conn.close()


@app.post("/api/x/posts/{post_id}/repost")
def toggle_x_repost(post_id: int, user: sqlite3.Row = Depends(current_user)):
    _require_verified_for_x(user)
    conn = get_conn()
    try:
        orig = conn.execute("SELECT * FROM x_posts WHERE id = ?", (post_id,)).fetchone()
        if not orig:
            raise HTTPException(status_code=404, detail="المنشور غير موجود")
        target_id = orig["repost_of_id"] or orig["id"]
        exists = conn.execute("SELECT id FROM x_posts WHERE repost_of_id = ? AND author_id = ?", (target_id, user["id"])).fetchone()
        if exists:
            conn.execute("DELETE FROM x_posts WHERE id = ?", (exists["id"],))
            reposted = False
        else:
            conn.execute(
                """
                INSERT INTO x_posts (
                    author_id, ext_source, ext_author_name, ext_author_handle, ext_author_avatar,
                    ext_category, ext_guid, ext_link, content, media_url, media_type,
                    reply_to_id, repost_of_id, views_count, created_at
                )
                VALUES (?, '', '', '', '', ?, '', '', '', '', '', NULL, ?, 1, ?)
                """,
                (user["id"], orig["ext_category"] or "general", target_id, utc_now()),
            )
            reposted = True
        conn.commit()
        cnt = conn.execute("SELECT COUNT(*) AS c FROM x_posts WHERE repost_of_id = ?", (target_id,)).fetchone()["c"]
        return {"ok": True, "reposted": reposted, "reposts_count": cnt}
    finally:
        conn.close()


@app.post("/api/x/posts/{post_id}/bookmark")
def toggle_x_bookmark(post_id: int, user: sqlite3.Row = Depends(current_user)):
    _require_verified_for_x(user)
    conn = get_conn()
    try:
        exists = conn.execute("SELECT 1 FROM x_bookmarks WHERE post_id = ? AND user_id = ?", (post_id, user["id"])).fetchone()
        if exists:
            conn.execute("DELETE FROM x_bookmarks WHERE post_id = ? AND user_id = ?", (post_id, user["id"]))
            bm = False
        else:
            conn.execute("INSERT INTO x_bookmarks (post_id, user_id, created_at) VALUES (?, ?, ?)", (post_id, user["id"], utc_now()))
            bm = True
        conn.commit()
        return {"ok": True, "bookmarked": bm}
    finally:
        conn.close()


@app.get("/api/x/posts/{post_id}/replies")
def get_x_replies(post_id: int, user: sqlite3.Row = Depends(current_user)):
    _require_verified_for_x(user)
    conn = get_conn()
    try:
        rows = conn.execute("SELECT * FROM x_posts WHERE reply_to_id = ? ORDER BY created_at ASC, id ASC LIMIT 100", (post_id,)).fetchall()
        return {"replies": [_serialize_x_post(conn, r, user["id"], include_repost=False) for r in rows]}
    finally:
        conn.close()


@app.get("/api/x/profile")
def get_x_account_profile(
    user_id: int = 0,
    handle: str = "",
    name: str = "",
    media_only: int = 0,
    user: sqlite3.Row = Depends(current_user),
):
    _require_verified_for_x(user)
    conn = get_conn()
    try:
        if user_id > 0:
            u = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            if not u:
                raise HTTPException(status_code=404, detail="الحساب غير موجود")
            followers_cnt = conn.execute("SELECT COUNT(*) AS c FROM x_follows WHERE following_id = ?", (user_id,)).fetchone()["c"]
            following_cnt = conn.execute("SELECT COUNT(*) AS c FROM x_follows WHERE follower_id = ?", (user_id,)).fetchone()["c"]
            posts_cnt = conn.execute("SELECT COUNT(*) AS c FROM x_posts WHERE author_id = ? AND reply_to_id IS NULL", (user_id,)).fetchone()["c"]
            is_following = bool(
                conn.execute("SELECT 1 FROM x_follows WHERE follower_id = ? AND following_id = ?", (user["id"], user_id)).fetchone()
            ) if user["id"] != user_id else False
            pr_is_v, pr_badge = _visible_badge_for_viewer(
                u["pager_number"], bool(u["is_verified"]), u["verified_badge"] or "", int(u["id"]), int(user["id"]),
                target_is_owner=(str(u["pager_number"] or "") == OWNER_PAGER_NUMBER),
            )
            profile = {
                "id": u["id"],
                "display_name": u["display_name"],
                "handle": f"@{u['username']}" if (u["username"] or "").strip() else f"@{u['pager_number']}",
                "bio": u["bio"] or "عضو في منصة Byjr 𝕏",
                "avatar_url": u["avatar_url"] or "",
                "avatar_color": u["avatar_color"] or "#06b6d4",
                "is_verified": pr_is_v,
                "verified_badge": pr_badge,
                "is_external": False,
                "followers_count": followers_cnt,
                "following_count": following_cnt,
                "posts_count": posts_cnt,
                "is_following": is_following,
            }
            if media_only:
                rows = conn.execute(
                    "SELECT * FROM x_posts WHERE author_id = ? AND reply_to_id IS NULL AND media_url != '' ORDER BY created_at DESC, id DESC LIMIT 45",
                    (user_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM x_posts WHERE author_id = ? AND reply_to_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 45",
                    (user_id,),
                ).fetchall()
        else:
            h_clean = handle.strip()
            n_clean = name.strip()
            where_cond = "author_id = 0 AND reply_to_id IS NULL"
            q_params: list = []
            if h_clean:
                where_cond += " AND ext_author_handle = ?"
                q_params.append(h_clean)
            elif n_clean:
                where_cond += " AND ext_author_name = ?"
                q_params.append(n_clean)
            else:
                raise HTTPException(status_code=400, detail="يرجى تحديد الحساب")

            posts_cnt = conn.execute(f"SELECT COUNT(*) AS c FROM x_posts WHERE {where_cond}", tuple(q_params)).fetchone()["c"]
            sample = conn.execute(f"SELECT * FROM x_posts WHERE {where_cond} ORDER BY created_at DESC, id DESC LIMIT 1", tuple(q_params)).fetchone()
            if not sample:
                raise HTTPException(status_code=404, detail="لا توجد منشورات لهذا الحساب")

            ser_sample = _serialize_x_post(conn, sample, user["id"], include_repost=False)
            sa = ser_sample["author"]
            profile = {
                "id": 0,
                "display_name": sa["display_name"],
                "handle": sa["handle"],
                "bio": f"حساب وقناة نشر تلقائي متزامنة 24/7 على منصة Byjr 𝕏",
                "avatar_url": sa["avatar_url"],
                "avatar_color": sa["avatar_color"],
                "is_verified": True,
                "verified_badge": "blue",
                "is_external": True,
                "followers_count": posts_cnt * 12 + 140,
                "following_count": 0,
                "posts_count": posts_cnt,
                "is_following": False,
            }
            if media_only:
                rows = conn.execute(
                    f"SELECT * FROM x_posts WHERE {where_cond} AND media_url != '' ORDER BY created_at DESC, id DESC LIMIT 45",
                    tuple(q_params),
                ).fetchall()
            else:
                rows = conn.execute(
                    f"SELECT * FROM x_posts WHERE {where_cond} ORDER BY created_at DESC, id DESC LIMIT 45",
                    tuple(q_params),
                ).fetchall()

        posts = [_serialize_x_post(conn, r, user["id"]) for r in rows]
        return {"profile": profile, "posts": posts}
    finally:
        conn.close()


@app.post("/api/x/follow/{target_user_id}")
def toggle_x_follow(target_user_id: int, user: sqlite3.Row = Depends(current_user)):
    _require_verified_for_x(user)
    if target_user_id == user["id"]:
        raise HTTPException(status_code=400, detail="لا يمكنك متابعة نفسك")
    conn = get_conn()
    try:
        exists = conn.execute("SELECT 1 FROM x_follows WHERE follower_id = ? AND following_id = ?", (user["id"], target_user_id)).fetchone()
        if exists:
            conn.execute("DELETE FROM x_follows WHERE follower_id = ? AND following_id = ?", (user["id"], target_user_id))
            following = False
        else:
            conn.execute("INSERT INTO x_follows (follower_id, following_id, created_at) VALUES (?, ?, ?)", (user["id"], target_user_id, utc_now()))
            following = True
        conn.commit()
        cnt = conn.execute("SELECT COUNT(*) AS c FROM x_follows WHERE following_id = ?", (target_user_id,)).fetchone()["c"]
        return {"ok": True, "following": following, "followers_count": cnt}
    finally:
        conn.close()


# ===========================================================================
# TRANSLATION PROVIDER & COMPLETE BYJR AI ENGINE (Sections 5 & 6)
# ===========================================================================
class TranslationProvider:
    """Swappable server-side translation abstraction (never logs private user text)."""

    SUPPORTED_LANGS = {
        "ar": "العربية",
        "en": "English",
        "fr": "Français",
        "es": "Español",
        "de": "Deutsch",
        "tr": "Türkçe",
        "ru": "Русский",
        "ur": "اردو",
        "fa": "فارسی",
    }

    @staticmethod
    def detect_language(text: str) -> str:
        if re.search(r"[\u0600-\u06FF]", text or ""):
            return "ar"
        if re.search(r"[\u0400-\u04FF]", text or ""):
            return "ru"
        return "en"

    @classmethod
    def translate(cls, text: str, target_lang: str = "ar", source_lang: str = "auto") -> dict[str, Any]:
        clean = (text or "").strip()[:2500]
        if not clean:
            raise HTTPException(status_code=400, detail="لا يوجد نص للترجمة")
        tgt = target_lang.lower().strip() if target_lang in cls.SUPPORTED_LANGS else "ar"
        detected = cls.detect_language(clean) if source_lang == "auto" else source_lang.lower().strip()
        if detected == tgt:
            return {"ok": True, "translated_text": clean, "detected_lang": detected, "target_lang": tgt, "provider": "native"}

        # Primary provider: Google Translate public HTTPS endpoint (fast, accurate Arabic & multi-language)
        try:
            q_enc = urllib.parse.quote(clean)
            sl = "auto" if source_lang == "auto" else detected
            g_url = f"https://translate.googleapis.com/translate_a/single?client=gtx&sl={sl}&tl={tgt}&dt=t&q={q_enc}"
            req = urllib.request.Request(g_url, headers={"User-Agent": "Mozilla/5.0 Byjr-Translate"})
            with urllib.request.urlopen(req, timeout=10) as r:
                arr = json.loads(r.read().decode("utf-8"))
            translated = "".join(part[0] for part in (arr[0] or []) if part and part[0]).strip()
            real_src = (arr[2] if len(arr) > 2 and isinstance(arr[2], str) else detected) or detected
            if translated:
                return {
                    "ok": True,
                    "translated_text": translated,
                    "detected_lang": real_src,
                    "target_lang": tgt,
                    "provider": "byjr-translate-v1",
                }
        except Exception:
            pass

        # Fallback provider: MyMemory API
        try:
            q_enc = urllib.parse.quote(clean[:500])
            mm_url = f"https://api.mymemory.translated.net/get?q={q_enc}&langpair={detected}|{tgt}"
            req = urllib.request.Request(mm_url, headers={"User-Agent": "Byjr-Translate"})
            with urllib.request.urlopen(req, timeout=10) as r:
                res = json.loads(r.read().decode("utf-8"))
            translated = ((res.get("responseData") or {}).get("translatedText") or "").strip()
            if translated:
                return {
                    "ok": True,
                    "translated_text": translated,
                    "detected_lang": detected,
                    "target_lang": tgt,
                    "provider": "mymemory-fallback",
                }
        except Exception:
            pass

        raise HTTPException(status_code=503, detail="تعذرت الترجمة حالياً — يرجى المحاولة لاحقاً")


class TranslateReq(BaseModel):
    text: str = Field(..., min_length=1, max_length=2500)
    target_lang: str = "ar"
    source_lang: str = "auto"


@app.post("/api/translate")
async def api_translate_text(req: TranslateReq, user: sqlite3.Row = Depends(current_user)):
    return await asyncio.to_thread(TranslationProvider.translate, req.text, req.target_lang, req.source_lang)


class ByjrAiReq(BaseModel):
    action: str = Field(..., description="summarize|rewrite|proofread|replies|extract|explain|translate")
    text: str = ""
    messages: list[str] = []
    tone: str = "formal"
    detail: str = "short"
    target_lang: str = "ar"


def _byjr_ai_process(req: ByjrAiReq) -> dict[str, Any]:
    act = (req.action or "").lower().strip()
    txt = (req.text or "").strip()[:4000]
    msgs = [m.strip() for m in (req.messages or []) if m and m.strip()][-30:]

    if act == "translate":
        res = TranslationProvider.translate(txt, req.target_lang, "auto")
        return {"ok": True, "result": res["translated_text"], "meta": res}

    if act == "summarize":
        source_lines = msgs if msgs else [ln.strip() for ln in txt.splitlines() if ln.strip()]
        if not source_lines:
            return {"ok": True, "result": "لا توجد رسائل كافية للتلخيص."}
        total = len(source_lines)
        if req.detail == "detailed":
            bullets = "\n".join(f"• {ln[:140]}" for ln in source_lines[-8:])
            return {"ok": True, "result": f"📋 ملخص مفصّل ({total} رسالة):\n{bullets}"}
        first_m = source_lines[0][:85]
        last_m = source_lines[-1][:95]
        return {
            "ok": True,
            "result": f"📝 ملخص سريع ({total} رسالة):\n• بداية النقاش: «{first_m}»\n• أحدث نقطة: «{last_m}»",
        }

    if act == "rewrite":
        if not txt:
            return {"ok": True, "result": "اكتب النص أولاً لتحسين صياغته."}
        cleaned = re.sub(r"\s+", " ", txt).strip()
        if req.tone == "formal":
            res = f"تحية طيبة، {cleaned}. شاكرين لكم حسن تعاونكم وتقديركم."
        elif req.tone == "friendly":
            res = f"أهلاً وسهلاً 😊 {cleaned}، كل الود والتقدير لك!"
        elif req.tone == "polite":
            res = f"فضلاً وليس أمراً، {cleaned}، ولكم جزيل الشكر والاحترام."
        else:
            words = cleaned.split()
            res = " ".join(words[:18]) + ("..." if len(words) > 18 else "")
        return {"ok": True, "result": res}

    if act == "proofread":
        if not txt:
            return {"ok": True, "result": "اكتب النص أولاً لتصحيح الإملاء والنحو."}
        fixed = re.sub(r"\s+", " ", txt).strip()
        replacements = [
            ("انشاء الله", "إن شاء الله"),
            ("ان شاءلله", "إن شاء الله"),
            ("انشالله", "إن شاء الله"),
            ("اللة", "الله"),
            ("لاكن", "لكن"),
            ("هاذا", "هذا"),
            ("هاذه", "هذه"),
            ("شكرن", "شكراً"),
            ("عفون", "عفواً"),
            ("ايظا", "أيضاً"),
            ("ايضا", "أيضاً"),
            ("الذيين", "الذين"),
        ]
        changes = 0
        for bad, good in replacements:
            if bad in fixed:
                fixed = fixed.replace(bad, good)
                changes += 1
        fixed = re.sub(r"\s+([،.؟!:])", r"\1", fixed)
        note = f"تم تصحيح {changes} خطأ إملائي وتنسيق الترقيم ✓" if changes else "النص سليم إملائياً وتم تنسيق المسافات والترقيم ✓"
        return {"ok": True, "result": fixed, "note": note}

    if act == "replies":
        last_line = (msgs[-1] if msgs else txt).lower()
        if any(k in last_line for k in ["السلام", "هلا", "مرحبا", "أهلا", "اهلا"]):
            sugs = ["وعليكم السلام ورحمة الله، أهلاً بك! 🌹", "أهلاً وسهلاً، كيف حالك؟", "حياك الله، تفضل كيف أقدر أساعدك؟"]
        elif any(k in last_line for k in ["شكرا", "شكراً", "مشكور", "يعطيك"]):
            sugs = ["العفو، هذا واجبي 💙", "بالخدمة دائماً! ✨", "الله يعافيك ويسعدك 🌹"]
        elif "?" in last_line or "؟" in last_line or any(k in last_line for k in ["متى", "وين", "كيف", "هل", "ليش"]):
            sugs = ["نعم بالتأكيد 👍", "سأتحقق وأرد عليك خلال دقائق ⏳", "دعني أراجع التفاصيل وأوافيك فوراً"]
        else:
            sugs = ["تم الاستلام، شكراً لك 👍", "ممتاز جداً ✨", "حاضر، سأتابع الأمر وأرد عليك قريباً"]
        return {"ok": True, "suggestions": sugs, "result": "\n".join(f"• {s}" for s in sugs)}

    if act == "extract":
        src = txt or "\n".join(msgs)
        if not src:
            return {"ok": True, "result": "أدخل نصاً لاستخراج النقاط والمهام منه."}
        lines = [ln.strip("•-* ") for ln in re.split(r"[\n.!؟]+", src) if len(ln.strip()) >= 4]
        dates = re.findall(r"\b\d{1,2}[:/.-]\d{1,2}(?:[:/.-]\d{2,4})?\b", src)
        nums = re.findall(r"\b\d{7,12}\b", src)
        out = ["📌 أبرز النقاط والمهام المستخرجة:"]
        for ln in lines[:8]:
            out.append(f"• {ln[:130]}")
        if dates:
            out.append(f"\n🗓️ مواعيد/أوقات مذكورة: {', '.join(dict.fromkeys(dates))}")
        if nums:
            out.append(f"🔢 أرقام مذكورة: {', '.join(dict.fromkeys(nums))}")
        return {"ok": True, "result": "\n".join(out)}

    if act == "explain":
        if not txt:
            return {"ok": True, "result": "اكتب الرسالة أو المصطلح المراد شرحه."}
        lang = TranslationProvider.detect_language(txt)
        if lang != "ar":
            tr = TranslationProvider.translate(txt, "ar", "auto")
            return {"ok": True, "result": f"🔍 الترجمة والتوضيح بالعربية:\n{tr['translated_text']}"}
        return {"ok": True, "result": f"🔍 توضيح مختصر:\nتشير هذه الرسالة إلى: «{txt[:220]}» — ويمكنك استخدام أداة الترجمة أو التلخيص لمزيد من التبسيط."}

    raise HTTPException(status_code=400, detail="عملية غير مدعومة في Byjr AI")


@app.post("/api/ai/assist")
async def api_byjr_ai_assist(req: ByjrAiReq, user: sqlite3.Row = Depends(current_user)):
    return await asyncio.to_thread(_byjr_ai_process, req)


if WEB_DIR.exists():
    app.mount("/assets", StaticFiles(directory=str(WEB_DIR / "assets")), name="web_assets")


@app.get("/api/release/info")
def release_info():
    apk_path = RELEASES_DIR / APK_FILENAME
    external_url = os.environ.get("PAGER_APK_URL", "").strip()
    available = apk_path.exists() or bool(external_url)
    size_bytes = apk_path.stat().st_size if apk_path.exists() else 0
    return {
        "app_name": "بيجر • Byjr",
        "version": "1.0.0",
        "apk_available": available,
        "apk_size_bytes": size_bytes,
        "download_url": "/download/Byjr-Pager.apk",
        "external_url": external_url,
    }


@app.post("/api/owner/upload-apk")
async def owner_upload_apk(file: UploadFile = File(...), user: sqlite3.Row = Depends(current_user)):
    if not user["is_owner"]:
        raise HTTPException(status_code=403, detail="هذه الصلاحية مخصصة لمالك التطبيق الموثق فقط")
    if not (file.filename or "").lower().endswith(".apk"):
        raise HTTPException(status_code=400, detail="يرجى رفع ملف أندرويد بصيغة .apk فقط")
    data = await file.read()
    if len(data) < 1024:
        raise HTTPException(status_code=400, detail="ملف الـ APK غير صالح")
    (RELEASES_DIR / APK_FILENAME).write_bytes(data)
    return {
        "ok": True,
        "message": "تم رفع ملف تطبيق بيجر (APK) بنجاح وأصبح متاحاً للتحميل الفوري عبر الرابط!",
        "size_bytes": len(data),
    }


@app.get("/download/Byjr-Pager.apk")
def download_apk():
    apk_path = RELEASES_DIR / APK_FILENAME
    if apk_path.exists():
        return FileResponse(
            str(apk_path),
            media_type="application/vnd.android.package-archive",
            filename=APK_FILENAME,
            headers={"Content-Disposition": f'attachment; filename="{APK_FILENAME}"'},
        )
    external_url = os.environ.get("PAGER_APK_URL", "").strip()
    if external_url:
        return RedirectResponse(url=external_url)
    raise HTTPException(
        status_code=404,
        detail="ملف الـ APK قيد التجهيز — قم برفع ملف Byjr-Pager.apk من حساب المالك أو عبر GitHub Actions",
    )


@app.get("/download/Byjr-Desktop.exe")
def download_desktop_exe():
    cdn_url = "https://github.com/opmontasero-star/byjr-app/releases/download/zawamel-v1/Byjr-Desktop.exe"
    return RedirectResponse(url=cdn_url, status_code=302)


@app.get("/")
@app.get("/download")
def serve_download_page():
    if DOWNLOAD_PAGE.exists():
        return FileResponse(str(DOWNLOAD_PAGE))
    return JSONResponse({"app": "بيجر • Byjr", "download": "/download/Byjr-Pager.apk"})


@app.get("/privacy", response_class=HTMLResponse)
def serve_privacy_policy():
    return """<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Byjr — Privacy Policy / سياسة الخصوصية</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#040b24;color:#e2e8f0;max-width:820px;margin:0 auto;padding:28px 18px;line-height:1.8}h1,h2{color:#38bdf8}a{color:#7dd3fc}.card{background:rgba(14,165,255,.08);border:1px solid rgba(56,189,248,.25);border-radius:16px;padding:20px;margin:16px 0}</style></head>
<body>
<h1>سياسة الخصوصية — Byjr Privacy Policy</h1>
<div class="card">
<h2>1. البيانات التي نجمعها (Data We Collect)</h2>
<p>يستخدم تطبيق <strong>Byjr</strong> رقم معرّف فريد من 9 أرقام (Byjr ID)، الاسم الظاهر، والصورة الشخصية الاختيارية فقط لتمكين المحادثات الفورية والمكالمات الصوتية والمرئية والقنوات.</p>
<p><em>Byjr collects only your display name, 9-digit Byjr ID, optional profile photo, and encrypted messages/media required to provide real-time messaging, calls, stories, and channels.</em></p>
<h2>2. التشفير والأمان (Encryption & Security)</h2>
<p>جميع الاتصالات محمية بتشفير TLS 1.3، والمكالمات مشفرة بـ WebRTC DTLS-SRTP، والرسائل مشفرة في قاعدة البيانات بـ AES-256-GCM، ولا نبيع أو نشارك بيانات المستخدمين مع أي طرف ثالث.</p>
<h2>3. الأذونات (Permissions)</h2>
<p>الميكروفون والكاميرا للمكالمات والرسائل الصوتية، الإشعارات للتنبيهات الفورية، والتخزين لحفظ الوسائط التي يطلب المستخدم تنزيلها.</p>
<h2>4. حذف الحساب والبيانات (Account Deletion)</h2>
<p>يمكن لأي مستخدم طلب حذف حسابه وجميع بياناته بالكامل عبر صفحة <a href="/delete-account">/delete-account</a> أو من داخل التطبيق عبر الدعم.</p>
</div>
<p style="opacity:.7;font-size:13px;">Byjr Official • Updated 2026</p>
</body></html>"""


@app.get("/delete-account", response_class=HTMLResponse)
def serve_delete_account_page():
    return """<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Byjr — Account Deletion / حذف الحساب</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#040b24;color:#e2e8f0;max-width:720px;margin:0 auto;padding:28px 18px;line-height:1.8}h1,h2{color:#38bdf8}.card{background:rgba(14,165,255,.08);border:1px solid rgba(56,189,248,.25);border-radius:16px;padding:20px;margin:16px 0}</style></head>
<body>
<h1>حذف حساب Byjr وبياناته — Account & Data Deletion</h1>
<div class="card">
<p>لحذف حسابك وجميع رسائلك وبياناتك الشخصية نهائياً من تطبيق <strong>Byjr</strong>:</p>
<ol>
<li>افتح تطبيق <strong>Byjr</strong> واذهب إلى <strong>الإعدادات ← الخصوصية والحظر</strong>، أو راسل <strong>Admin Bot (100000000)</strong> بطلب «حذف حسابي».</li>
<li>سيتم حذف حسابك، جهات اتصالك، ملفاتك، وجميع جلساتك نهائياً خلال 7 أيام كحد أقصى.</li>
</ol>
<p><em>To permanently delete your Byjr account and all associated messages, media, and sessions, open Settings → Privacy in the app or message Admin Bot (100000000). Deletion is completed within 7 days.</em></p>
</div>
</body></html>"""


@app.get("/app")
def serve_app_preview():
    index_file = WEB_DIR / "index.html"
    if index_file.exists():
        return FileResponse(
            str(index_file),
            headers={
                "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
                "Pragma": "no-cache",
                "Expires": "0",
            },
        )
    return JSONResponse({"app": "Byjr", "status": "API running"})


# ---------------------------------------------------------------------------
# OWNER-ONLY PERSONAL ANIME & CINEMA HUB («المحتوى»)
# Strictly accessible ONLY to Owner (100000001 / is_owner = 1).
# ---------------------------------------------------------------------------
CONTENT_VIEWER_NUMBERS = {OWNER_PAGER_NUMBER, "770303030", "555555555"}


def _require_content_viewer(user: sqlite3.Row) -> None:
    if not user["is_owner"] and str(user["pager_number"] or "") not in CONTENT_VIEWER_NUMBERS:
        raise HTTPException(status_code=403, detail="قسم المحتوى غير متاح لهذا الحساب")


def _require_owner_for_content(user: sqlite3.Row) -> None:
    if not user["is_owner"] and str(user["pager_number"] or "") != OWNER_PAGER_NUMBER:
        raise HTTPException(status_code=403, detail="هذا الإجراء حصري لمالك التطبيق فقط")


class AnimeItemCreateReq(BaseModel):
    title: str = Field(..., min_length=1, max_length=180)
    title_en: str = Field("", max_length=180)
    poster_url: str = Field("", max_length=1000)
    banner_url: str = Field("", max_length=1000)
    synopsis: str = Field("", max_length=2000)
    item_type: str = Field("anime")  # anime | movie
    category: str = Field("أكشن", max_length=100)
    year: int = Field(2024)
    rating: float = Field(8.5)
    has_sub: bool = True
    has_dub: bool = False
    trailer_url: str = Field("", max_length=1000)
    mal_id: int = 0
    is_featured: bool = False


class AnimeProgressReq(BaseModel):
    anime_id: int
    episode_id: int
    position_sec: float = 0.0
    duration_sec: float = 0.0


_ANIME_META_CACHE: dict[str, dict] | None = None


def _get_anime_meta_map() -> dict[str, dict]:
    global _ANIME_META_CACHE
    if _ANIME_META_CACHE is not None:
        return _ANIME_META_CACHE
    out: dict[str, dict] = {}
    try:
        cat_file = Path(__file__).resolve().parent / "local_anime_catalog.json"
        if cat_file.exists():
            raw_cat = json.loads(cat_file.read_text(encoding="utf-8"))
            for ci in raw_cat:
                meta = {
                    "logo_url": str(ci.get("logo_url") or "").strip(),
                    "poster_url": str(ci.get("poster_url") or "").strip(),
                    "banner_url": str(ci.get("banner_url") or "").strip(),
                    "trailer_url": str(ci.get("trailer_url") or "").strip(),
                    "trailer_yt_id": str(ci.get("trailer_yt_id") or "").strip(),
                    "scenes": ci.get("scenes") if isinstance(ci.get("scenes"), list) else [],
                    "has_sub": ci.get("has_sub"),
                    "has_dub": ci.get("has_dub"),
                }
                t1 = str(ci.get("title") or "").strip().lower()
                t2 = str(ci.get("title_en") or "").strip().lower()
                if t1:
                    out[t1] = meta
                if t2:
                    out[t2] = meta
    except Exception:
        pass
    _ANIME_META_CACHE = out
    return out


def _get_anime_logo_map() -> dict[str, str]:
    mm = _get_anime_meta_map()
    return {k: v["logo_url"] for k, v in mm.items() if v.get("logo_url")}


@app.get("/api/content/home")
def content_home(
    q: str = "",
    item_type: str = "",
    version: str = "",
    favorites_only: bool = False,
    user: sqlite3.Row = Depends(current_user),
):
    _require_content_viewer(user)
    conn = get_conn()
    try:
        fav_ids = {
            r["anime_id"]
            for r in conn.execute("SELECT anime_id FROM anime_favorites WHERE user_id = ?", (user["id"],)).fetchall()
        }
        ep_counts = {
            r["anime_id"]: r["c"]
            for r in conn.execute("SELECT anime_id, COUNT(*) AS c FROM anime_episodes GROUP BY anime_id").fetchall()
        }
        meta_map = _get_anime_meta_map()

        rows = conn.execute("SELECT * FROM anime_items ORDER BY is_featured DESC, rating DESC, id DESC").fetchall()
        items = []
        q_low = (q or "").strip().lower()
        for r in rows:
            cm = meta_map.get(str(r["title"] or "").strip().lower()) or meta_map.get(str(r["title_en"] or "").strip().lower()) or {}
            if item_type in {"anime", "movie"} and r["item_type"] != item_type:
                continue
            eff_sub = bool(cm["has_sub"]) if cm.get("has_sub") is not None else bool(r["has_sub"])
            eff_dub = bool(cm["has_dub"]) if cm.get("has_dub") is not None else bool(r["has_dub"])
            if version == "sub" and not eff_sub:
                continue
            if version == "dub" and not eff_dub:
                continue
            if favorites_only and r["id"] not in fav_ids:
                continue
            if q_low and q_low not in (r["title"] or "").lower() and q_low not in (r["title_en"] or "").lower() and q_low not in (r["category"] or "").lower():
                continue
            try:
                scenes_arr = json.loads(r["scenes_json"] or "[]") if "scenes_json" in r.keys() else []
            except Exception:
                scenes_arr = []
            eff_poster = cm.get("poster_url") or r["poster_url"] or ""
            eff_banner = cm.get("banner_url") or r["banner_url"] or eff_poster
            eff_scenes = cm.get("scenes") if cm.get("scenes") else (scenes_arr if isinstance(scenes_arr, list) else [])
            items.append({
                "id": r["id"],
                "title": r["title"],
                "title_en": r["title_en"] or "",
                "poster_url": eff_poster,
                "banner_url": eff_banner,
                "logo_url": cm.get("logo_url") or "",
                "synopsis": r["synopsis"] or "",
                "item_type": r["item_type"],
                "category": r["category"] or "أكشن",
                "year": r["year"] or 2024,
                "rating": float(r["rating"] or 8.5),
                "has_sub": eff_sub,
                "has_dub": eff_dub,
                "trailer_url": cm.get("trailer_url") or r["trailer_url"] or "",
                "trailer_yt_id": cm.get("trailer_yt_id") or "",
                "scenes": eff_scenes,
                "is_featured": bool(r["is_featured"]),
                "is_favorite": r["id"] in fav_ids,
                "episodes_count": int(ep_counts.get(r["id"], 0)),
            })

        prog_rows = conn.execute(
            """
            SELECT p.anime_id, p.episode_id, p.position_sec, p.duration_sec, p.updated_at,
                   a.title AS anime_title, a.poster_url, a.banner_url,
                   e.season_num, e.episode_num, e.title AS ep_title, e.version_type, e.video_url
            FROM anime_progress p
            JOIN anime_items a ON a.id = p.anime_id
            JOIN anime_episodes e ON e.id = p.episode_id
            WHERE p.user_id = ?
            ORDER BY p.updated_at DESC
            LIMIT 8
            """,
            (user["id"],),
        ).fetchall()
        continue_watching = [
            {
                "anime_id": pr["anime_id"],
                "episode_id": pr["episode_id"],
                "anime_title": pr["anime_title"],
                "poster_url": pr["poster_url"] or "",
                "banner_url": pr["banner_url"] or pr["poster_url"] or "",
                "season_num": pr["season_num"],
                "episode_num": pr["episode_num"],
                "ep_title": pr["ep_title"] or f"الحلقة {pr['episode_num']}",
                "version_type": pr["version_type"],
                "video_url": pr["video_url"],
                "position_sec": float(pr["position_sec"] or 0),
                "duration_sec": float(pr["duration_sec"] or 0),
            }
            for pr in prog_rows
        ]
        featured_list = [x for x in items if x["is_featured"]] or (items[:5] if items else [])
        featured = featured_list[0] if featured_list else None
        return {
            "featured": featured,
            "featured_list": featured_list,
            "items": items,
            "anime": [x for x in items if x["item_type"] == "anime"],
            "movies": [x for x in items if x["item_type"] == "movie"],
            "continue_watching": continue_watching,
            "tunnel_base": _get_active_tunnel_base(conn),
        }
    finally:
        conn.close()


@app.get("/api/content/items/{anime_id}")
def content_item_detail(anime_id: int, user: sqlite3.Row = Depends(current_user)):
    _require_content_viewer(user)
    conn = get_conn()
    try:
        r = conn.execute("SELECT * FROM anime_items WHERE id = ?", (anime_id,)).fetchone()
        if not r:
            raise HTTPException(status_code=404, detail="العمل غير موجود")
        is_fav = bool(
            conn.execute("SELECT 1 FROM anime_favorites WHERE user_id = ? AND anime_id = ?", (user["id"], anime_id)).fetchone()
        )
        eps = conn.execute(
            "SELECT * FROM anime_episodes WHERE anime_id = ? ORDER BY season_num ASC, episode_num ASC, id ASC",
            (anime_id,),
        ).fetchall()
        prog = conn.execute(
            "SELECT episode_id, position_sec, duration_sec FROM anime_progress WHERE user_id = ? AND anime_id = ?",
            (user["id"], anime_id),
        ).fetchone()
        # Load per-episode real thumbnails from local_anime_catalog.json (cached in memory)
        ep_thumb_map: dict[int, str] = {}
        try:
            cat_file = Path(__file__).resolve().parent / "local_anime_catalog.json"
            if cat_file.exists():
                if not hasattr(content_item_detail, "_thumb_cache"):
                    raw_cat = json.loads(cat_file.read_text(encoding="utf-8"))
                    tmap: dict[str, dict[int, str]] = {}
                    for ci in raw_cat:
                        key_t = str(ci.get("title") or "").strip().lower()
                        em: dict[int, str] = {}
                        for cep in ci.get("episodes") or []:
                            th = str(cep.get("thumbnail_url") or "").strip()
                            if th:
                                em[int(cep.get("episode_num") or 0)] = th
                        if key_t and em:
                            tmap[key_t] = em
                    content_item_detail._thumb_cache = tmap
                ep_thumb_map = content_item_detail._thumb_cache.get(str(r["title"] or "").strip().lower(), {})
        except Exception:
            ep_thumb_map = {}

        ep_list = [
            {
                "id": e["id"],
                "season_num": e["season_num"],
                "episode_num": e["episode_num"],
                "title": e["title"] or f"الحلقة {e['episode_num']}",
                "version_type": e["version_type"],
                "video_url": e["video_url"],
                "thumbnail_url": ep_thumb_map.get(int(e["episode_num"] or 0), ""),
                "duration_text": e["duration_text"] or "",
                "downloadable": bool(e["downloadable"]),
                "file_size": int(e["file_size"] or 0),
                "created_at": e["created_at"],
            }
            for e in eps
        ]
        try:
            scenes_arr = json.loads(r["scenes_json"] or "[]") if "scenes_json" in r.keys() else []
        except Exception:
            scenes_arr = []
        cm = _get_anime_meta_map().get(str(r["title"] or "").strip().lower()) or _get_anime_meta_map().get(str(r["title_en"] or "").strip().lower()) or {}
        eff_poster = cm.get("poster_url") or r["poster_url"] or ""
        eff_banner = cm.get("banner_url") or r["banner_url"] or eff_poster
        eff_scenes = cm.get("scenes") if cm.get("scenes") else (scenes_arr if isinstance(scenes_arr, list) else [])
        eff_sub = bool(cm["has_sub"]) if cm.get("has_sub") is not None else bool(r["has_sub"])
        eff_dub = bool(cm["has_dub"]) if cm.get("has_dub") is not None else bool(r["has_dub"])
        return {
            "item": {
                "id": r["id"],
                "title": r["title"],
                "title_en": r["title_en"] or "",
                "poster_url": eff_poster,
                "banner_url": eff_banner,
                "logo_url": cm.get("logo_url") or "",
                "synopsis": r["synopsis"] or "",
                "item_type": r["item_type"],
                "category": r["category"] or "أكشن",
                "year": r["year"] or 2024,
                "rating": float(r["rating"] or 8.5),
                "has_sub": eff_sub,
                "has_dub": eff_dub,
                "trailer_url": cm.get("trailer_url") or r["trailer_url"] or "",
                "trailer_yt_id": cm.get("trailer_yt_id") or "",
                "scenes": eff_scenes,
                "is_featured": bool(r["is_featured"]),
                "is_favorite": is_fav,
            },
            "episodes": ep_list,
            "has_sub_episodes": any(e["version_type"] == "sub" for e in ep_list),
            "has_dub_episodes": any(e["version_type"] == "dub" for e in ep_list),
            "progress": {
                "episode_id": prog["episode_id"],
                "position_sec": float(prog["position_sec"] or 0),
                "duration_sec": float(prog["duration_sec"] or 0),
            } if prog else None,
            "tunnel_base": _get_active_tunnel_base(conn),
        }
    finally:
        conn.close()


@app.post("/api/content/items")
def content_create_item(req: AnimeItemCreateReq, user: sqlite3.Row = Depends(current_user)):
    _require_owner_for_content(user)
    conn = get_conn()
    try:
        now = utc_now()
        if req.is_featured:
            conn.execute("UPDATE anime_items SET is_featured = 0")
        cur = conn.execute(
            """
            INSERT INTO anime_items (
                title, title_en, poster_url, banner_url, synopsis, item_type, category,
                year, rating, has_sub, has_dub, trailer_url, mal_id, is_featured, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                req.title.strip(),
                req.title_en.strip(),
                req.poster_url.strip(),
                (req.banner_url or req.poster_url).strip(),
                req.synopsis.strip(),
                "movie" if req.item_type == "movie" else "anime",
                req.category.strip() or "أكشن",
                int(req.year or 2024),
                float(req.rating or 8.5),
                1 if req.has_sub else 0,
                1 if req.has_dub else 0,
                req.trailer_url.strip(),
                int(req.mal_id or 0),
                1 if req.is_featured else 0,
                now,
            ),
        )
        conn.commit()
        return {"ok": True, "id": cur.lastrowid}
    finally:
        conn.close()


@app.delete("/api/content/items/{anime_id}")
def content_delete_item(anime_id: int, user: sqlite3.Row = Depends(current_user)):
    _require_owner_for_content(user)
    conn = get_conn()
    try:
        conn.execute("DELETE FROM anime_items WHERE id = ?", (anime_id,))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.post("/api/content/items/{anime_id}/episodes")
async def content_add_episode(
    anime_id: int,
    season_num: int = Form(1),
    episode_num: int = Form(1),
    title: str = Form(""),
    version_type: str = Form("sub"),
    video_url: str = Form(""),
    downloadable: bool = Form(True),
    file: Optional[UploadFile] = File(None),
    user: sqlite3.Row = Depends(current_user),
):
    _require_owner_for_content(user)
    conn = get_conn()
    try:
        item = conn.execute("SELECT id FROM anime_items WHERE id = ?", (anime_id,)).fetchone()
        if not item:
            raise HTTPException(status_code=404, detail="الأنمي غير موجود")
        final_url = (video_url or "").strip()
        file_size = 0
        if file and file.filename:
            data = await file.read()
            file_size = len(data)
            if file_size > 500 * 1024 * 1024:
                raise HTTPException(status_code=400, detail="الحد الأقصى لحجم الحلقة هو 500 ميجابايت")
            ext = Path(file.filename).suffix.lower() or ".mp4"
            if ext not in {".mp4", ".webm", ".mov", ".mkv", ".m4v", ".3gp"}:
                ext = ".mp4"
            fname = f"anime_{anime_id}_s{season_num}e{episode_num}_{secrets.token_hex(5)}{ext}"
            (UPLOAD_DIR / fname).write_bytes(data)
            if file_size <= 25 * 1024 * 1024:
                _persist_upload_blob(fname, data, file.content_type or "video/mp4")
            final_url = f"/uploads/{fname}"
        if not final_url:
            raise HTTPException(status_code=400, detail="يرجى رفع ملف الحلقة أو إدخال رابط الفيديو")
        vtype = "dub" if (version_type or "").lower() == "dub" else "sub"
        now = utc_now()
        cur = conn.execute(
            """
            INSERT INTO anime_episodes (
                anime_id, season_num, episode_num, title, version_type, video_url,
                duration_text, downloadable, file_size, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?)
            """,
            (
                anime_id,
                max(1, int(season_num)),
                max(1, int(episode_num)),
                (title or "").strip() or f"الحلقة {episode_num}",
                vtype,
                final_url,
                1 if downloadable else 0,
                file_size,
                now,
            ),
        )
        # Ensure parent item flags match available version
        if vtype == "dub":
            conn.execute("UPDATE anime_items SET has_dub = 1 WHERE id = ?", (anime_id,))
        else:
            conn.execute("UPDATE anime_items SET has_sub = 1 WHERE id = ?", (anime_id,))
        conn.commit()
        return {"ok": True, "id": cur.lastrowid, "video_url": final_url}
    finally:
        conn.close()


@app.delete("/api/content/episodes/{ep_id}")
def content_delete_episode(ep_id: int, user: sqlite3.Row = Depends(current_user)):
    _require_owner_for_content(user)
    conn = get_conn()
    try:
        conn.execute("DELETE FROM anime_episodes WHERE id = ?", (ep_id,))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.post("/api/content/items/{anime_id}/favorite")
def content_toggle_favorite(anime_id: int, user: sqlite3.Row = Depends(current_user)):
    _require_content_viewer(user)
    conn = get_conn()
    try:
        exists = conn.execute(
            "SELECT 1 FROM anime_favorites WHERE user_id = ? AND anime_id = ?",
            (user["id"], anime_id),
        ).fetchone()
        if exists:
            conn.execute("DELETE FROM anime_favorites WHERE user_id = ? AND anime_id = ?", (user["id"], anime_id))
            conn.commit()
            return {"ok": True, "is_favorite": False}
        conn.execute(
            "INSERT OR IGNORE INTO anime_favorites (user_id, anime_id, created_at) VALUES (?, ?, ?)",
            (user["id"], anime_id, utc_now()),
        )
        conn.commit()
        return {"ok": True, "is_favorite": True}
    finally:
        conn.close()


@app.post("/api/content/progress")
def content_save_progress(req: AnimeProgressReq, user: sqlite3.Row = Depends(current_user)):
    _require_content_viewer(user)
    conn = get_conn()
    try:
        conn.execute(
            """
            INSERT INTO anime_progress (user_id, anime_id, episode_id, position_sec, duration_sec, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, anime_id) DO UPDATE SET
                episode_id = excluded.episode_id,
                position_sec = excluded.position_sec,
                duration_sec = excluded.duration_sec,
                updated_at = excluded.updated_at
            """,
            (user["id"], req.anime_id, req.episode_id, max(0.0, req.position_sec), max(0.0, req.duration_sec), utc_now()),
        )
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.get("/api/content/jikan-search")
def content_jikan_search(q: str = "", user: sqlite3.Row = Depends(current_user)):
    """Official MyAnimeList (Jikan v4) public metadata lookup so Owner can auto-fill HD posters, ratings & synopses."""
    _require_owner_for_content(user)
    term = (q or "").strip()
    if len(term) < 2:
        return {"results": []}
    url = "https://api.jikan.moe/v4/anime?" + urllib.parse.urlencode({"q": term, "limit": "8"})
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Byjr-Cinema/2.4"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="ignore"))
        out = []
        for a in (payload.get("data") or []):
            imgs = (a.get("images") or {}).get("jpg") or {}
            genres = " • ".join(g.get("name", "") for g in (a.get("genres") or [])[:2])
            out.append({
                "mal_id": a.get("mal_id") or 0,
                "title": a.get("title") or "",
                "title_en": a.get("title_english") or a.get("title") or "",
                "poster_url": imgs.get("large_image_url") or imgs.get("image_url") or "",
                "synopsis": (a.get("synopsis") or "")[:450],
                "item_type": "movie" if (a.get("type") or "").lower() == "movie" else "anime",
                "category": genres or "أكشن",
                "year": a.get("year") or ((a.get("aired") or {}).get("prop", {}).get("from", {}).get("year")) or 2024,
                "rating": float(a.get("score") or 8.5),
            })
        return {"results": out}
    except Exception:
        return {"results": []}


# ---------------------------------------------------------------------------
# Telegram MTProto Cloud Anime Streamer (24/7, up to 2GB/file, HTTP 206 Range)
# ---------------------------------------------------------------------------
_TG_CLIENT = None
_TG_LOCK = asyncio.Lock()
_TG_DOC_CACHE: dict[int, tuple[float, object, int, str]] = {}


async def _get_tg_stream_client():
    global _TG_CLIENT
    api_id = int(os.environ.get("TG_API_ID") or "0")
    api_hash = (os.environ.get("TG_API_HASH") or "").strip()
    bot_token = (os.environ.get("TG_BOT_TOKEN") or "").strip()
    if not (api_id and api_hash and bot_token):
        raise HTTPException(status_code=503, detail="Telegram cloud streaming is not configured on server yet")
    async with _TG_LOCK:
        if _TG_CLIENT is not None and _TG_CLIENT.is_connected():
            return _TG_CLIENT
        from telethon import TelegramClient
        from telethon.sessions import MemorySession
        client = TelegramClient(MemorySession(), api_id, api_hash)
        await client.start(bot_token=bot_token)
        _TG_CLIENT = client
        return _TG_CLIENT


async def _get_tg_doc(msg_id: int):
    now_ts = time.time()
    cached = _TG_DOC_CACHE.get(msg_id)
    if cached and (now_ts - cached[0]) < 1800:
        return cached[1], cached[2], cached[3]
    channel_id = int(os.environ.get("TG_CHANNEL_ID") or "0")
    if not channel_id:
        raise HTTPException(status_code=503, detail="TG_CHANNEL_ID not configured")
    client = await _get_tg_stream_client()
    msg = await client.get_messages(channel_id, ids=msg_id)
    if not msg or not msg.media or not getattr(msg, "document", None):
        raise HTTPException(status_code=404, detail="Episode media not found in Telegram archive")
    doc = msg.document
    size = int(doc.size or 0)
    mime = str(getattr(doc, "mime_type", None) or "video/mp4")
    if "matroska" in mime or "mkv" in mime:
        mime = "video/mp4"
    _TG_DOC_CACHE[msg_id] = (now_ts, doc, size, mime)
    return doc, size, mime


@app.api_route("/api/content/tg-stream/{msg_id}", methods=["GET", "HEAD"])
async def content_tg_stream(msg_id: int, request: Request):
    doc, file_size, mime = await _get_tg_doc(msg_id)
    if file_size <= 0:
        raise HTTPException(status_code=404, detail="Empty media")
    range_hdr = request.headers.get("range") or request.headers.get("Range")
    start, end = 0, file_size - 1
    status_code = 200
    if range_hdr:
        m = re.match(r"bytes=(\d*)-(\d*)", range_hdr.strip())
        if m:
            if m.group(1):
                start = int(m.group(1))
            if m.group(2):
                end = min(int(m.group(2)), file_size - 1)
            elif m.group(1):
                # 16MB range chunk for ultra-smooth zero-lag streaming & fewer round-trips
                end = min(start + 16 * 1024 * 1024 - 1, file_size - 1)
            if start >= file_size:
                raise HTTPException(status_code=416, detail="Range Not Satisfiable")
            status_code = 206
    length = end - start + 1
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(length),
        "Content-Type": mime,
        "Cache-Control": "public, max-age=3600",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, Content-Disposition",
    }
    if request.query_params.get("dl") == "1":
        raw_fn = (request.query_params.get("fname") or f"byjr_episode_{msg_id}.mp4").strip()
        clean_utf8 = re.sub(r'[\\/:*?"<>|\r\n]+', ' ', raw_fn).strip() or f"byjr_episode_{msg_id}.mp4"
        if not clean_utf8.lower().endswith((".mp4", ".mkv", ".webm")):
            clean_utf8 += ".mp4"
        ascii_fb = re.sub(r'[^A-Za-z0-9._-]+', '_', clean_utf8).strip('._') or f"byjr_episode_{msg_id}.mp4"
        if not ascii_fb.lower().endswith((".mp4", ".mkv", ".webm")):
            ascii_fb += ".mp4"
        enc_utf8 = urllib.parse.quote(clean_utf8, safe="")
        headers["Content-Disposition"] = f'attachment; filename="{ascii_fb}"; filename*=UTF-8\'\'{enc_utf8}'
    if status_code == 206:
        headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"
    if request.method == "HEAD":
        head_hdrs = {k: v for k, v in headers.items() if k.lower() != "content-length"}
        head_hdrs["X-File-Size"] = str(file_size)
        return Response(status_code=status_code, headers=head_hdrs)

    client = await _get_tg_stream_client()

    async def _aiter():
        # Telethon iter_download aligns offset to 4KB blocks cleanly
        align_off = (start // 4096) * 4096
        skip = start - align_off
        remaining = length
        async for chunk in client.iter_download(doc, offset=align_off, request_size=1024 * 1024):
            if skip > 0:
                if len(chunk) <= skip:
                    skip -= len(chunk)
                    continue
                chunk = chunk[skip:]
                skip = 0
            if remaining <= 0:
                break
            if len(chunk) > remaining:
                yield chunk[:remaining]
                break
            yield chunk
            remaining -= len(chunk)

    return StreamingResponse(_aiter(), status_code=status_code, media_type=mime, headers=headers)


class TgLinkEpReq(BaseModel):
    title: str
    season_num: int
    episode_num: int
    version_type: str = "sub"
    msg_id: int
    file_size: int = 0


@app.post("/api/content/admin/tg-link-episode")
def content_admin_tg_link_episode(req: TgLinkEpReq, request: Request):
    bot_token = (os.environ.get("TG_BOT_TOKEN") or "").strip()
    expected = hashlib.sha256(bot_token.encode("utf-8")).hexdigest()[:32] if bot_token else ""
    got = (request.headers.get("X-TG-Sync-Secret") or "").strip()
    if not expected or not hmac.compare_digest(expected, got):
        raise HTTPException(status_code=403, detail="Invalid sync secret")
    stream_url = f"/api/content/tg-stream/{int(req.msg_id)}"
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id FROM anime_items WHERE LOWER(title) = LOWER(?) OR LOWER(title_en) = LOWER(?) LIMIT 1",
            (req.title, req.title),
        ).fetchone()
        if not row:
            return {"ok": False, "detail": "anime not found"}
        aid = row["id"]
        cur = conn.execute(
            """
            UPDATE anime_episodes
               SET video_url = ?, file_size = ?
             WHERE anime_id = ? AND season_num = ? AND episode_num = ? AND version_type = ?
            """,
            (stream_url, int(req.file_size or 0), aid, req.season_num, req.episode_num, req.version_type),
        )
        inserted = 0
        if (cur.rowcount or 0) == 0:
            conn.execute(
                """
                INSERT INTO anime_episodes (
                    anime_id, season_num, episode_num, title, version_type, video_url,
                    duration_text, downloadable, file_size, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, '', 1, ?, ?)
                """,
                (
                    aid, req.season_num, req.episode_num, f"Episode {req.episode_num}",
                    req.version_type, stream_url, int(req.file_size or 0), utc_now(),
                ),
            )
            inserted = 1
        conn.commit()
        return {"ok": True, "updated": cur.rowcount, "inserted": inserted, "video_url": stream_url}
    finally:
        conn.close()


@app.get("/api/content/admin/user-status/{pager_number}")
def content_admin_user_status(pager_number: str, request: Request):
    bot_token = (os.environ.get("TG_BOT_TOKEN") or "").strip()
    expected = hashlib.sha256(bot_token.encode("utf-8")).hexdigest()[:32] if bot_token else ""
    got = (request.headers.get("X-TG-Sync-Secret") or "").strip()
    if not expected or not hmac.compare_digest(expected, got):
        raise HTTPException(status_code=403, detail="Forbidden")
    num = clean_number(pager_number)
    conn = get_conn()
    try:
        u = conn.execute(
            "SELECT id, pager_number, display_name, last_seen, created_at, verified_badge FROM users WHERE pager_number = ? LIMIT 1",
            (num,),
        ).fetchone()
        if not u:
            return {"found": False, "pager_number": num}
        sess_cnt = conn.execute("SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?", (u["id"],)).fetchone()["c"]
        return {
            "found": True,
            "pager_number": u["pager_number"],
            "display_name": u["display_name"],
            "last_seen": u["last_seen"],
            "created_at": u["created_at"],
            "verified_badge": u["verified_badge"],
            "active_sessions": int(sess_cnt or 0),
            "is_online_now": u["id"] in manager.online_user_ids(),
        }
    finally:
        conn.close()


@app.get("/api/content/admin/users-report")
def content_admin_users_report(request: Request):
    bot_token = (os.environ.get("TG_BOT_TOKEN") or "").strip()
    expected = hashlib.sha256(bot_token.encode("utf-8")).hexdigest()[:32] if bot_token else ""
    got = (request.headers.get("X-TG-Sync-Secret") or "").strip()
    if not expected or not hmac.compare_digest(expected, got):
        raise HTTPException(status_code=403, detail="Forbidden")
    conn = get_conn()
    try:
        rows = conn.execute(
            """
            SELECT u.id, u.pager_number, u.display_name, u.verified_badge, u.is_owner, u.is_bot,
                   u.last_seen, u.created_at,
                   (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id) AS active_sessions
            FROM users u
            ORDER BY u.id ASC
            """
        ).fetchall()
        online_ids = manager.online_user_ids()
        return {
            "count": len(rows),
            "users": [
                {
                    "id": r["id"],
                    "pager_number": r["pager_number"],
                    "display_name": r["display_name"],
                    "verified_badge": r["verified_badge"] or "",
                    "is_owner": bool(r["is_owner"]),
                    "is_bot": bool(r["is_bot"]),
                    "last_seen": r["last_seen"],
                    "created_at": r["created_at"],
                    "active_sessions": int(r["active_sessions"] or 0),
                    "is_online": r["id"] in online_ids,
                }
                for r in rows
            ],
        }
    finally:
        conn.close()


class VipTransferReq(BaseModel):
    from_number: str
    new_gold_number: str
    old_holder_fallback_number: str = "774400222"


@app.post("/api/content/admin/vip-transfer")
def content_admin_vip_transfer(req: VipTransferReq, request: Request):
    bot_token = (os.environ.get("TG_BOT_TOKEN") or "").strip()
    expected = hashlib.sha256(bot_token.encode("utf-8")).hexdigest()[:32] if bot_token else ""
    got = (request.headers.get("X-TG-Sync-Secret") or "").strip()
    if not expected or not hmac.compare_digest(expected, got):
        raise HTTPException(status_code=403, detail="Forbidden")
    from_num = clean_number(req.from_number)
    gold_num = clean_number(req.new_gold_number)
    fallback_num = clean_number(req.old_holder_fallback_number)
    conn = get_conn()
    try:
        target = conn.execute("SELECT id, display_name, pager_number FROM users WHERE pager_number = ?", (from_num,)).fetchone()
        if not target:
            return {"ok": False, "detail": f"User {from_num} not found"}
        holder = conn.execute("SELECT id, display_name, pager_number FROM users WHERE pager_number = ? AND id != ?", (gold_num, target["id"])).fetchone()
        moved_holder = None
        if holder:
            # Ensure fallback number is free
            cand = fallback_num
            while conn.execute("SELECT 1 FROM users WHERE pager_number = ?", (cand,)).fetchone():
                cand = str(int(cand) + 1)
            conn.execute("UPDATE users SET pager_number = ?, verified_badge = 'green', is_verified = 1 WHERE id = ?", (cand, holder["id"]))
            moved_holder = {"id": holder["id"], "display_name": holder["display_name"], "new_number": cand}
        conn.execute(
            "UPDATE users SET pager_number = ?, verified_badge = 'gold', is_verified = 1 WHERE id = ?",
            (gold_num, target["id"]),
        )
        msg_txt = (
            f"👑 تهانينا {target['display_name']}!\n"
            f"تمت ترقية حسابك رسمياً إلى التوثيق الذهبي VIP ⭐\n"
            f"رقمك المميز الجديد في بيجر هو: {gold_num}\n"
            f"استمتع بجميع مزايا التوثيق الذهبي الحصرية!"
        )
        send_admin_bot_message_sync(conn, target["id"], msg_txt)
        conn.commit()
        return {
            "ok": True,
            "upgraded": {"id": target["id"], "display_name": target["display_name"], "old_number": from_num, "new_number": gold_num, "badge": "gold"},
            "moved_previous_holder": moved_holder,
        }
    finally:
        conn.close()


def _get_active_tunnel_base(conn: sqlite3.Connection) -> str:
    try:
        row = conn.execute("SELECT value FROM app_meta WHERE key = 'anime_tunnel_base'").fetchone()
        if row and row["value"]:
            return str(row["value"]).strip().rstrip("/")
    except Exception:
        pass
    return (os.environ.get("ANIME_TUNNEL_BASE") or "https://patients-scientists-dose-gig.trycloudflare.com").strip().rstrip("/")


class TunnelUpdateReq(BaseModel):
    tunnel_base: str


@app.post("/api/content/admin/set-tunnel")
def content_admin_set_tunnel(req: TunnelUpdateReq, request: Request):
    bot_token = (os.environ.get("TG_BOT_TOKEN") or "").strip()
    expected = hashlib.sha256(bot_token.encode("utf-8")).hexdigest()[:32] if bot_token else ""
    got = (request.headers.get("X-TG-Sync-Secret") or "").strip()
    if not expected or not hmac.compare_digest(expected, got):
        raise HTTPException(status_code=403, detail="Forbidden")
    tb = (req.tunnel_base or "").strip().rstrip("/")
    if not tb.startswith("https://"):
        raise HTTPException(status_code=400, detail="Invalid tunnel URL")
    conn = get_conn()
    try:
        conn.execute(
            "INSERT INTO app_meta (key, value) VALUES ('anime_tunnel_base', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (tb,),
        )
        conn.commit()
        return {"ok": True, "tunnel_base": tb}
    finally:
        conn.close()


@app.post("/api/content/admin/delete-user-channels/{pager_number}")
def content_admin_delete_user_channels(pager_number: str, request: Request):
    bot_token = (os.environ.get("TG_BOT_TOKEN") or "").strip()
    expected = hashlib.sha256(bot_token.encode("utf-8")).hexdigest()[:32] if bot_token else ""
    got = (request.headers.get("X-TG-Sync-Secret") or "").strip()
    if not expected or not hmac.compare_digest(expected, got):
        raise HTTPException(status_code=403, detail="Forbidden")
    num = clean_number(pager_number)
    conn = get_conn()
    try:
        u = conn.execute("SELECT id, display_name, is_owner FROM users WHERE pager_number = ? LIMIT 1", (num,)).fetchone()
        if not u:
            return {"ok": False, "detail": "user not found", "deleted": []}
        if u["is_owner"]:
            raise HTTPException(status_code=400, detail="Refusing to delete owner channels")
        rows = conn.execute("SELECT id, title FROM channels WHERE owner_id = ?", (u["id"],)).fetchall()
        deleted = [{"id": r["id"], "title": r["title"]} for r in rows]
        for r in rows:
            conn.execute("DELETE FROM channel_posts WHERE channel_id = ?", (r["id"],))
            conn.execute("DELETE FROM channel_subscribers WHERE channel_id = ?", (r["id"],))
            conn.execute("DELETE FROM channels WHERE id = ?", (r["id"],))
        conn.commit()
        return {"ok": True, "user": u["display_name"], "pager_number": num, "deleted_count": len(deleted), "deleted": deleted}
    finally:
        conn.close()


class AppLockReq(BaseModel):
    locked: bool


@app.post("/api/owner/app-lock")
async def owner_toggle_app_lock(req: AppLockReq, user: sqlite3.Row = Depends(current_user)):
    if not user["is_owner"]:
        raise HTTPException(status_code=403, detail="هذه الصلاحية محصورة بمالك التطبيق فقط")
    conn = get_conn()
    try:
        set_app_locked(conn, bool(req.locked))
        if req.locked:
            # Broadcast instant lock event to all connected non-owner users
            rows = conn.execute("SELECT id FROM users WHERE COALESCE(is_owner, 0) = 0").fetchall()
            non_owner_ids = [r["id"] for r in rows]
            await manager.send_to_users(non_owner_ids, {"event": "app_locked", "message": APP_LOCK_MESSAGE})
        return {"ok": True, "app_locked": bool(req.locked), "message": APP_LOCK_MESSAGE if req.locked else "تم فتح التطبيق للجميع"}
    finally:
        conn.close()


@app.post("/api/content/admin/set-app-lock")
async def content_admin_set_app_lock(req: AppLockReq, request: Request):
    bot_token = (os.environ.get("TG_BOT_TOKEN") or "").strip()
    expected = hashlib.sha256(bot_token.encode("utf-8")).hexdigest()[:32] if bot_token else ""
    got = (request.headers.get("X-TG-Sync-Secret") or "").strip()
    if not expected or not hmac.compare_digest(expected, got):
        raise HTTPException(status_code=403, detail="Forbidden")
    conn = get_conn()
    try:
        set_app_locked(conn, bool(req.locked))
        if req.locked:
            rows = conn.execute("SELECT id FROM users WHERE COALESCE(is_owner, 0) = 0").fetchall()
            await manager.send_to_users([r["id"] for r in rows], {"event": "app_locked", "message": APP_LOCK_MESSAGE})
        return {"ok": True, "app_locked": bool(req.locked)}
    finally:
        conn.close()


@app.post("/api/content/admin/restore-self-only-badges")
def content_admin_restore_self_only_badges(request: Request):
    bot_token = (os.environ.get("TG_BOT_TOKEN") or "").strip()
    expected = hashlib.sha256(bot_token.encode("utf-8")).hexdigest()[:32] if bot_token else ""
    got = (request.headers.get("X-TG-Sync-Secret") or "").strip()
    if not expected or not hmac.compare_digest(expected, got):
        raise HTTPException(status_code=403, detail="Forbidden")
    restore_map = {
        "221111111": "gold",   # PUBLIC
        "776666666": "pink",   # PUBLIC
        "555555555": "red",    # PUBLIC
        "773333333": "green",  # SELF-ONLY
        "770303030": "green",  # SELF-ONLY (+ green cat)
        "229900666": "gold",   # SELF-ONLY (+ lion VIP)
    }
    conn = get_conn()
    try:
        updated = []
        for pnum, badge in restore_map.items():
            row = conn.execute("SELECT id, display_name FROM users WHERE pager_number = ? LIMIT 1", (pnum,)).fetchone()
            if row:
                conn.execute("UPDATE users SET is_verified = 1, verified_badge = ? WHERE id = ?", (badge, row["id"]))
                updated.append({"pager_number": pnum, "display_name": row["display_name"], "badge": badge, "public": pnum in PUBLIC_VERIFIED_NUMBERS})
        conn.commit()
        return {"ok": True, "public_numbers": sorted(PUBLIC_VERIFIED_NUMBERS), "restored": updated}
    finally:
        conn.close()


@app.post("/api/content/admin/enforce-verified-whitelist")
def content_admin_enforce_verified_whitelist(request: Request):
    bot_token = (os.environ.get("TG_BOT_TOKEN") or "").strip()
    expected = hashlib.sha256(bot_token.encode("utf-8")).hexdigest()[:32] if bot_token else ""
    got = (request.headers.get("X-TG-Sync-Secret") or "").strip()
    if not expected or not hmac.compare_digest(expected, got):
        raise HTTPException(status_code=403, detail="Forbidden")
    keep = (OWNER_PAGER_NUMBER, "221111111", "776666666", "555555555")
    conn = get_conn()
    try:
        before_rows = conn.execute(
            """
            SELECT id, pager_number, display_name, verified_badge
              FROM users
             WHERE COALESCE(is_owner, 0) = 0
               AND (COALESCE(is_verified, 0) = 1 OR COALESCE(verified_badge, '') != '')
               AND pager_number NOT IN (?, ?, ?, ?)
            """,
            keep,
        ).fetchall()
        stripped = [
            {"id": r["id"], "pager_number": r["pager_number"], "display_name": r["display_name"], "old_badge": r["verified_badge"] or ""}
            for r in before_rows
        ]
        conn.execute(
            """
            UPDATE users
               SET is_verified = 0, verified_badge = ''
             WHERE COALESCE(is_owner, 0) = 0
               AND pager_number NOT IN (?, ?, ?, ?)
            """,
            keep,
        )
        # Re-ensure the 3 whitelisted verified accounts stay intact
        conn.execute("UPDATE users SET is_verified = 1, verified_badge = 'gold' WHERE pager_number = '221111111'")
        conn.execute("UPDATE users SET is_verified = 1, verified_badge = 'pink' WHERE pager_number = '776666666'")
        conn.execute("UPDATE users SET is_verified = 1, verified_badge = 'red' WHERE pager_number = '555555555'")
        conn.commit()
        return {"ok": True, "stripped_count": len(stripped), "stripped": stripped, "kept": list(keep)}
    finally:
        conn.close()


# ===========================================================================
# WHATSAPP-STYLE BACKGROUND WEB PUSH (VAPID / RFC 8291) — Messages & Calls
# ===========================================================================
_VAPID_CACHE: dict[str, str] | None = None


def _get_or_create_vapid_keys() -> dict[str, str]:
    global _VAPID_CACHE
    if _VAPID_CACHE is not None:
        return _VAPID_CACHE
    env_pub = (os.environ.get("VAPID_PUBLIC_KEY") or "").strip()
    env_priv = (os.environ.get("VAPID_PRIVATE_KEY") or "").strip()
    if env_pub and env_priv:
        _VAPID_CACHE = {"public": env_pub, "private": env_priv}
        return _VAPID_CACHE

    conn = get_conn()
    try:
        r_pub = conn.execute("SELECT value FROM app_meta WHERE key = 'vapid_public_key'").fetchone()
        r_priv = conn.execute("SELECT value FROM app_meta WHERE key = 'vapid_private_key'").fetchone()
        if r_pub and r_priv and r_pub["value"] and r_priv["value"]:
            _VAPID_CACHE = {"public": str(r_pub["value"]), "private": str(r_priv["value"])}
            return _VAPID_CACHE

        # Generate persistent ECDSA P-256 VAPID keypair automatically (saved forever in DB)
        import base64 as _b64
        from cryptography.hazmat.primitives.asymmetric import ec as _ec
        from cryptography.hazmat.primitives import serialization as _ser

        priv_key = _ec.generate_private_key(_ec.SECP256R1())
        priv_raw = priv_key.private_numbers().private_value.to_bytes(32, "big")
        pub_raw = priv_key.public_key().public_bytes(
            _ser.Encoding.X962, _ser.PublicFormat.UncompressedPoint
        )
        priv_b64 = _b64.urlsafe_b64encode(priv_raw).rstrip(b"=").decode("ascii")
        pub_b64 = _b64.urlsafe_b64encode(pub_raw).rstrip(b"=").decode("ascii")
        conn.execute(
            "INSERT INTO app_meta (key, value) VALUES ('vapid_public_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (pub_b64,),
        )
        conn.execute(
            "INSERT INTO app_meta (key, value) VALUES ('vapid_private_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (priv_b64,),
        )
        conn.commit()
        _VAPID_CACHE = {"public": pub_b64, "private": priv_b64}
        return _VAPID_CACHE
    finally:
        conn.close()


def _send_web_push_worker(user_ids: list[int], payload: dict[str, Any], urgency: str = "high") -> None:
    try:
        from pywebpush import webpush, WebPushException
    except Exception:
        return
    if not user_ids:
        return
    try:
        keys = _get_or_create_vapid_keys()
        priv_key = keys["private"]
    except Exception:
        return
    conn = get_conn()
    try:
        ph = ",".join("?" for _ in user_ids)
        subs = conn.execute(
            f"SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id IN ({ph})",
            tuple(user_ids),
        ).fetchall()
        if not subs:
            return
        data_str = json.dumps(payload, ensure_ascii=False)
        ttl = 60 if payload.get("type") == "call" else 86400
        dead_ids = []
        for s in subs:
            sub_info = {
                "endpoint": s["endpoint"],
                "keys": {"p256dh": s["p256dh"], "auth": s["auth"]},
            }
            try:
                webpush(
                    subscription_info=sub_info,
                    data=data_str,
                    vapid_private_key=priv_key,
                    vapid_claims={"sub": "mailto:admin@byjr.app"},
                    ttl=ttl,
                    headers={"Urgency": urgency},
                )
            except WebPushException as ex:
                code = getattr(getattr(ex, "response", None), "status_code", 0)
                if code in (404, 410):
                    dead_ids.append(s["id"])
            except Exception:
                pass
        if dead_ids:
            dph = ",".join("?" for _ in dead_ids)
            conn.execute(f"DELETE FROM push_subscriptions WHERE id IN ({dph})", tuple(dead_ids))
            conn.commit()
    except Exception:
        pass
    finally:
        conn.close()


def dispatch_web_push_async(user_ids: list[int], payload: dict[str, Any], urgency: str = "high") -> None:
    import threading
    if not user_ids:
        return
    t = threading.Thread(
        target=_send_web_push_worker,
        args=(list({int(u) for u in user_ids if u}), payload, urgency),
        daemon=True,
    )
    t.start()


class PushSubscribeReq(BaseModel):
    endpoint: str
    keys: dict[str, str]


class PushUnsubscribeReq(BaseModel):
    endpoint: str


@app.get("/api/push/vapid-public-key")
def get_vapid_public_key():
    keys = _get_or_create_vapid_keys()
    return {"public_key": keys["public"]}


@app.post("/api/push/subscribe")
def push_subscribe(req: PushSubscribeReq, request: Request, user: sqlite3.Row = Depends(current_user)):
    ep = (req.endpoint or "").strip()
    p256dh = str((req.keys or {}).get("p256dh") or "").strip()
    auth = str((req.keys or {}).get("auth") or "").strip()
    if not ep.startswith("https://") or not p256dh or not auth:
        raise HTTPException(status_code=400, detail="بيانات الاشتراك غير صالحة")
    ua = (request.headers.get("user-agent") or "")[:240]
    now = utc_now()
    conn = get_conn()
    try:
        conn.execute(
            """
            INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(endpoint) DO UPDATE SET
                user_id = excluded.user_id,
                p256dh = excluded.p256dh,
                auth = excluded.auth,
                user_agent = excluded.user_agent,
                updated_at = excluded.updated_at
            """,
            (user["id"], ep, p256dh, auth, ua, now, now),
        )
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.post("/api/push/unsubscribe")
def push_unsubscribe(req: PushUnsubscribeReq, user: sqlite3.Row = Depends(current_user)):
    ep = (req.endpoint or "").strip()
    conn = get_conn()
    try:
        conn.execute("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?", (ep, user["id"]))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@app.post("/api/push/test")
def push_test(user: sqlite3.Row = Depends(current_user)):
    conn = get_conn()
    try:
        cnt = conn.execute("SELECT COUNT(*) AS c FROM push_subscriptions WHERE user_id = ?", (user["id"],)).fetchone()["c"]
    finally:
        conn.close()
    if cnt <= 0:
        return {"ok": False, "subscriptions": 0, "detail": "لا يوجد اشتراك إشعارات مفعّل على هذا الجهاز بعد"}
    dispatch_web_push_async(
        [user["id"]],
        {
            "type": "message",
            "title": "🔔 إشعارات الخلفية مفعّلة • بيجر",
            "body": "ستصلك الرسائل والمكالمات فوراً حتى والتطبيق مغلق تماماً ✅",
            "tag": "byjr-push-test",
        },
        urgency="high",
    )
    return {"ok": True, "subscriptions": int(cnt)}


@app.get("/manifest.json")
def serve_manifest():
    f = WEB_DIR / "manifest.json"
    if f.exists():
        return FileResponse(
            str(f),
            media_type="application/manifest+json",
            headers={"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"},
        )
    raise HTTPException(status_code=404)


@app.get("/sw.js")
def serve_sw():
    f = WEB_DIR / "sw.js"
    if f.exists():
        return FileResponse(
            str(f),
            media_type="application/javascript",
            headers={"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"},
        )
    raise HTTPException(status_code=404)
