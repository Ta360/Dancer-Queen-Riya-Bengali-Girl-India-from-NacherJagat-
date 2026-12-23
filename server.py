"""Riya dance video dashboard: a private web app that runs on this PC only.

    python server.py [--port 8765] [--home FOLDER]

Videos are kept in "<home>/Riya Dancing Videos"; login and play history in "<home>/data".
Uses only the Python standard library.
"""
import argparse
import hashlib
import json
import mimetypes
import os
import re
import secrets
import shutil
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

FOLDER_NAME = "Riya Dancing Videos"
VIDEO_TYPES = {
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
    ".mkv": "video/x-matroska", ".ogv": "video/ogg", ".avi": "video/x-msvideo",
    ".3gp": "video/3gpp", ".wmv": "video/x-ms-wmv", ".mpg": "video/mpeg", ".mpeg": "video/mpeg",
}
LIVE_SECONDS = 12            # a play counts as live this long after its last heartbeat
SESSION_SECONDS = 30 * 86400
HISTORY_SECONDS = 400 * 86400
STATIC = Path(__file__).resolve().parent / "static"
CSP = (
    "default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client; "
    "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; "
    "frame-src https://accounts.google.com/gsi/; connect-src 'self' https://accounts.google.com/gsi/; "
    "img-src 'self' data: https://*.googleusercontent.com; media-src 'self'; frame-ancestors 'none'"
)


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class Store:
    def __init__(self, home):
        self.videos = home / FOLDER_NAME
        self.data = home / "data"
        self.videos.mkdir(parents=True, exist_ok=True)
        self.data.mkdir(parents=True, exist_ok=True)
        for leftover in self.data.glob("*.part"):
            leftover.unlink(missing_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(self.data / "dashboard.db", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY, name TEXT, email TEXT, picture TEXT, guest INTEGER, expires REAL);
            CREATE TABLE IF NOT EXISTS videos (
                id INTEGER PRIMARY KEY, file TEXT UNIQUE COLLATE NOCASE, size INTEGER, mtime REAL,
                sha256 TEXT, added REAL, missing INTEGER DEFAULT 0);
            CREATE TABLE IF NOT EXISTS plays (
                id INTEGER PRIMARY KEY, video_id INTEGER, file TEXT, started REAL,
                seconds REAL DEFAULT 0, beat REAL, playing INTEGER DEFAULT 1);
        """)

    def run(self, sql, *args):
        with self.lock, self.db:
            return self.db.execute(sql, args).fetchall()

    def insert(self, sql, *args):
        with self.lock, self.db:
            return self.db.execute(sql, args).lastrowid

    def get(self, key):
        rows = self.run("SELECT value FROM settings WHERE key=?", key)
        return rows[0]["value"] if rows else None

    def set(self, key, value):
        self.run("INSERT OR REPLACE INTO settings VALUES (?,?)", key, value)

    def sync(self):
        """Make the video list match what is really in the folder."""
        with self.lock:
            on_disk = {}
            for entry in os.scandir(self.videos):
                if entry.is_file() and Path(entry.name).suffix.lower() in VIDEO_TYPES:
                    info = entry.stat()
                    on_disk[entry.name.lower()] = (entry.name, info.st_size, info.st_mtime)
            known = {r["file"].lower(): r for r in self.run("SELECT * FROM videos")}
            for key, (name, size, mtime) in on_disk.items():
                row = known.get(key)
                if row is None:
                    self.run("INSERT INTO videos (file,size,mtime,added) VALUES (?,?,?,?)",
                             name, size, mtime, time.time())
                elif row["missing"] or row["size"] != size or row["mtime"] != mtime:
                    self.run("UPDATE videos SET size=?, mtime=?, sha256=NULL, missing=0 WHERE id=?",
                             size, mtime, row["id"])
            for key, row in known.items():
                if key not in on_disk and not row["missing"]:
                    self.run("UPDATE videos SET missing=1 WHERE id=?", row["id"])

    def find_duplicate(self, size, digest):
        for row in self.run("SELECT * FROM videos WHERE missing=0 AND size=?", size):
            known = row["sha256"]
            if not known:
                try:
                    with open(self.videos / row["file"], "rb") as f:
                        known = hashlib.file_digest(f, "sha256").hexdigest()
                except OSError:
                    continue
                self.run("UPDATE videos SET sha256=? WHERE id=?", known, row["id"])
            if known == digest:
                return row
        return None

    def add_file(self, part, name, size, digest):
        with self.lock:
            self.sync()
            duplicate = self.find_duplicate(size, digest)
            if duplicate:
                part.unlink(missing_ok=True)
                return duplicate["file"], True
            stem, ext = os.path.splitext(name)
            target, n = self.videos / name, 2
            while target.exists():
                target = self.videos / f"{stem} ({n}){ext}"
                n += 1
            os.replace(part, target)
            self.sync()
            self.run("UPDATE videos SET sha256=? WHERE file=?", digest, target.name)
            return target.name, False


def clean_name(raw):
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", raw.replace("\\", "/").rsplit("/", 1)[-1]).strip(" .")
    stem, ext = os.path.splitext(name)
    if ext.lower() not in VIDEO_TYPES:
        raise ApiError(415, "That file is not a video type this dashboard accepts.")
    if re.fullmatch(r"(con|prn|aux|nul|com\d|lpt\d)", stem.split(".")[0].strip(), re.I):
        stem = "_" + stem
    return stem[:150].rstrip(" .") + ext.lower()


def verify_google(credential, client_id):
    """Google checks its own signature; we check the token was issued for this app."""
    body = urllib.parse.urlencode({"id_token": credential}).encode()
    try:
        with urllib.request.urlopen("https://oauth2.googleapis.com/tokeninfo", body, timeout=15) as r:
            claims = json.load(r)
    except urllib.error.HTTPError:
        raise ApiError(401, "Google did not accept that sign-in. Please try again.")
    except (OSError, ValueError):
        raise ApiError(502, "Could not reach Google to check the sign-in. Check your internet connection.")
    if (claims.get("aud") != client_id
            or claims.get("iss") not in ("accounts.google.com", "https://accounts.google.com")
            or int(claims.get("exp", 0)) < time.time()
            or str(claims.get("email_verified")).lower() != "true"):
        raise ApiError(401, "That Google sign-in was not issued for this dashboard.")
    return claims


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    store = None

    def log_message(self, fmt, *args):
        pass

    # --- responses
    def common_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Cross-Origin-Opener-Policy", "same-origin-allow-popups")
        self.send_header("Referrer-Policy", "no-referrer-when-downgrade")

    def reply(self, payload, status=200, cookie=None):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if cookie is not None:
            age = SESSION_SECONDS if cookie else 0
            self.send_header("Set-Cookie", f"riya_session={cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age={age}")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.common_headers()
        self.end_headers()
        self.wfile.write(body)

    def send_path(self, path, ctype, cache):
        with open(path, "rb") as f:
            size = os.fstat(f.fileno()).st_size
            start, end, status = 0, size - 1, 200
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", self.headers.get("Range", ""))
            if match and any(match.groups()):
                a, b = match.groups()
                if a:
                    start, end = int(a), min(int(b), size - 1) if b else size - 1
                else:
                    start = max(size - int(b), 0)
                if start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = 206
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(end - start + 1))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", cache)
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.common_headers()
            self.end_headers()
            f.seek(start)
            left = end - start + 1
            while left > 0:
                chunk = f.read(min(1 << 18, left))
                if not chunk:
                    self.close_connection = True
                    break
                self.wfile.write(chunk)
                left -= len(chunk)

    # --- request helpers
    def token(self):
        match = re.search(r"(?:^|;\s*)riya_session=([\w-]+)", self.headers.get("Cookie", ""))
        return match.group(1) if match else None

    def user(self):
        token = self.token()
        rows = self.store.run("SELECT * FROM sessions WHERE token=? AND expires>?", token, time.time()) if token else []
        return rows[0] if rows else None

    def require_user(self):
        user = self.user()
        if not user:
            raise ApiError(401, "Please sign in first.")
        return user

    def body_length(self):
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            length = -1
        if length < 0:
            raise ApiError(411, "The request had no size.")
        return length

    def json_body(self):
        length = self.body_length()
        if length > 20000:
            raise ApiError(413, "Request too large.")
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            data = None
        if not isinstance(data, dict):
            raise ApiError(400, "Bad request.")
        return data

    def new_session(self, name, email="", picture="", guest=0):
        token = secrets.token_urlsafe(32)
        self.store.run("DELETE FROM sessions WHERE expires<?", time.time())
        self.store.run("INSERT INTO sessions VALUES (?,?,?,?,?,?)",
                       token, name, email, picture, guest, time.time() + SESSION_SECONDS)
        return token

    def guarded(self, route):
        try:
            port = self.server.server_address[1]
            hosts = (f"localhost:{port}", f"127.0.0.1:{port}")
            if self.headers.get("Host") not in hosts:
                raise ApiError(403, "This dashboard only answers on this PC.")
            if self.command == "POST" and self.headers.get("Origin") not in [f"http://{h}" for h in hosts]:
                raise ApiError(403, "Request came from another site.")
            route(urllib.parse.urlsplit(self.path).path)
        except ApiError as e:
            self.close_connection = True
            self.reply({"error": str(e)}, e.status)
        except (ConnectionError, TimeoutError):
            self.close_connection = True

    def do_GET(self):
        self.guarded(self.route_get)

    def do_POST(self):
        self.guarded(self.route_post)

    # --- routes
    def route_get(self, path):
        store = self.store
        if path == "/api/me":
            user = self.user()
            return self.reply({
                "user": {k: user[k] for k in ("name", "email", "picture", "guest")} if user else None,
                "clientId": store.get("client_id"), "hasOwner": bool(store.get("owner")),
            })
        if path == "/api/state":
            self.require_user()
            store.sync()
            now = time.time()
            videos = [{"id": r["id"], "file": r["file"], "size": r["size"], "added": r["added"]}
                      for r in store.run("SELECT * FROM videos WHERE missing=0 ORDER BY added DESC, id DESC")]
            plays = [{"id": r["id"], "video": r["video_id"], "file": r["file"], "started": r["started"],
                      "seconds": round(r["seconds"]), "live": bool(r["playing"] and now - r["beat"] < LIVE_SECONDS)}
                     for r in store.run("SELECT * FROM plays WHERE started>? ORDER BY started DESC", now - HISTORY_SECONDS)]
            return self.reply({"folder": FOLDER_NAME, "path": str(store.videos), "videos": videos, "plays": plays})
        match = re.fullmatch(r"/media/(\d+)", path)
        if match:
            self.require_user()
            rows = store.run("SELECT file FROM videos WHERE id=? AND missing=0", int(match.group(1)))
            if not rows or not (store.videos / rows[0]["file"]).is_file():
                raise ApiError(404, "That video is no longer in the folder.")
            file = store.videos / rows[0]["file"]
            return self.send_path(file, VIDEO_TYPES[file.suffix.lower()], "private, no-cache")
        name = {"/": "index.html"}.get(path, path.removeprefix("/static/"))
        if name in ("index.html", "app.js", "style.css"):
            ctype = mimetypes.types_map.get(Path(name).suffix, "text/plain")
            ctype = "text/javascript" if name.endswith(".js") else ctype
            return self.send_path(STATIC / name, ctype + "; charset=utf-8", "no-cache")
        raise ApiError(404, "Not found.")

    def route_post(self, path):
        store = self.store
        if path == "/api/upload":
            return self.upload()
        data = self.json_body()
        if path == "/api/setup":
            if store.get("owner"):
                raise ApiError(403, "Google login is already set up.")
            client_id = str(data.get("clientId", "")).strip()
            if not re.fullmatch(r"[\w-]+\.apps\.googleusercontent\.com", client_id):
                raise ApiError(400, "A client ID ends in .apps.googleusercontent.com. Please copy it again.")
            store.set("client_id", client_id)
            return self.reply({"ok": True})
        if path == "/api/guest":
            if store.get("owner"):
                raise ApiError(403, "Please sign in with Google.")
            return self.reply({"ok": True}, cookie=self.new_session("This PC", guest=1))
        if path == "/api/login":
            client_id = store.get("client_id")
            if not client_id:
                raise ApiError(400, "Google login is not set up yet.")
            claims = verify_google(str(data.get("credential", "")), client_id)
            with store.lock:
                owner = store.get("owner")
                if owner and owner != claims["sub"]:
                    raise ApiError(403, "This dashboard belongs to a different Google account.")
                if not owner:
                    store.set("owner", claims["sub"])
                    store.run("DELETE FROM sessions WHERE guest=1")
            token = self.new_session(claims.get("name") or claims["email"], claims["email"], claims.get("picture", ""))
            return self.reply({"ok": True}, cookie=token)
        if path == "/api/logout":
            store.run("DELETE FROM sessions WHERE token=?", self.token())
            return self.reply({"ok": True}, cookie="")

        self.require_user()
        if path == "/api/open-folder":
            os.startfile(store.videos)
            return self.reply({"ok": True})
        if path == "/api/play":
            rows = store.run("SELECT * FROM videos WHERE id=? AND missing=0", data.get("video"))
            if not rows:
                raise ApiError(404, "That video is no longer in the folder.")
            now = time.time()
            play = store.insert("INSERT INTO plays (video_id,file,started,beat) VALUES (?,?,?,?)",
                                rows[0]["id"], rows[0]["file"], now, now)
            return self.reply({"id": play})
        if path == "/api/beat":
            seconds = data.get("seconds")
            if not isinstance(seconds, (int, float)) or not 0 <= seconds < 1e7:
                raise ApiError(400, "Bad request.")
            store.run("UPDATE plays SET seconds=MAX(seconds,?), beat=?, playing=? WHERE id=?",
                      seconds, time.time(), int(bool(data.get("playing"))), data.get("id"))
            return self.reply({"ok": True})
        raise ApiError(404, "Not found.")

    def upload(self):
        self.require_user()
        length = self.body_length()
        name = clean_name(urllib.parse.unquote(self.headers.get("X-File-Name", "")))
        if length == 0:
            raise ApiError(400, "That file is empty.")
        if shutil.disk_usage(self.store.data).free < length + 200_000_000:
            raise ApiError(507, "There is not enough free disk space for this video.")
        part = self.store.data / f"{secrets.token_hex(8)}.part"
        digest, left = hashlib.sha256(), length
        try:
            with open(part, "wb") as f:
                while left:
                    chunk = self.rfile.read(min(1 << 20, left))
                    if not chunk:
                        raise ConnectionError("upload stopped")
                    f.write(chunk)
                    digest.update(chunk)
                    left -= len(chunk)
            saved, duplicate = self.store.add_file(part, name, length, digest.hexdigest())
        finally:
            part.unlink(missing_ok=True)
        self.reply({"file": saved, "duplicate": duplicate})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False   # on Windows, reuse would let two copies share the port


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--home", type=Path, default=Path(__file__).resolve().parent)
    args = parser.parse_args()
    Handler.store = Store(args.home.resolve())
    try:
        server = Server(("127.0.0.1", args.port), Handler)
    except OSError:
        raise SystemExit(f"Port {args.port} is busy. The dashboard is probably already open at http://localhost:{args.port}")
    print(f"Dashboard running at http://localhost:{args.port}\nVideos folder: {Handler.store.videos}\n"
          "Keep this window open. Press Ctrl+C to stop.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
