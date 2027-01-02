#!/usr/bin/env python3
"""Copy the photo posts of the Instagram account into the Photography gallery.

Run by .github/workflows/instagram-sync.yml once a day and from the Site
Manager's "Sync now" button. It needs the repository secret INSTAGRAM_TOKEN,
an access token made in the Meta app, of either kind:
  * from "API setup with Unified login" (starts with EAA): used on graph.facebook.com,
    reads the account it was given, and never expires;
  * from "API setup with Instagram login" (starts with IG, older apps): used on
    graph.instagram.com, lasts 60 days and is renewed by this script.

What it does:
  * reads every post, newest first, and keeps photos and carousels (first photo);
  * saves each photo once, resized and without metadata, as images/instagram/<id>.webp;
  * rebuilds data/photography.json from the captions:
      first line -> title, a line starting with "📍" or "Location:" -> location,
      the rest -> description (hashtags are left out);
  * deletes saved photos whose post is gone;
  * renews an IG token weekly. Those expire after 60 days, and a renewed token
    can differ from the old one, so the current token is kept in
    data/instagram-token.json, encrypted with a key made from the secret.

The repository is public, so tokens are never printed and are masked in the logs.
"""

import base64
import datetime as dt
import hashlib
import io
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parent.parent
PHOTOS_FILE = ROOT / "data" / "photography.json"
STATE_FILE = ROOT / "data" / "instagram-token.json"
IMAGE_DIR = ROOT / "images" / "instagram"
IMAGE_URL_DIR = "images/instagram"

INSTAGRAM_API = os.environ.get("INSTAGRAM_API", "https://graph.instagram.com").rstrip("/")
FACEBOOK_API = os.environ.get("FACEBOOK_API", "https://graph.facebook.com/v27.0").rstrip("/")
ACCOUNT = "francis_lens_"
FIELDS = "id,caption,media_type,media_url,permalink,timestamp,children{media_type,media_url}"
PAGE_SIZE = 50
MAX_PAGES = 200
REFRESH_AFTER_DAYS = 6
MAX_SIDE = 1600
QUALITY = 82
MAX_DOWNLOAD = 50 * 1024 * 1024
TITLE_MAX = 80
KEY_CONTEXT = b"wansweb-instagram-token-v1\0"
USER_AGENT = "wansweb-instagram-sync/1.0"
TOKEN_HELP = ("Generate a new token (admin.html -> Photography -> Connect Instagram) and "
              "replace the INSTAGRAM_TOKEN repository secret.")
BLOCKED_HELP = ("Meta has blocked API access for the Meta app or its token, so the sync cannot read the posts "
                "until that is cleared. Sign in at developers.facebook.com, open the app and deal with any alert or "
                "Required actions item (for example Confirm account, a Data Use Checkup or a restriction notice). "
                "Then generate a new token and replace the INSTAGRAM_TOKEN repository secret.")
ACCESS_HELP = (f"In the Meta app, open API setup with Unified login, check that @{ACCOUNT} is added under "
               "Generate access tokens and that the configuration has the instagram_basic and "
               "business_management permissions, then generate a new token and replace the "
               "INSTAGRAM_TOKEN repository secret.")


class ApiError(Exception):
    def __init__(self, message, code=None, subcode=None):
        # Meta's numeric codes go in the log: they are what its docs and forums go by.
        codes = ", ".join(f"{k} {v}" for k, v in (("code", code), ("subcode", subcode)) if isinstance(v, int))
        super().__init__(f"{message} [{codes}]" if codes else message)
        self.code = code
        self.subcode = subcode
        self.reason = message


def in_actions():
    return os.environ.get("GITHUB_ACTIONS") == "true"


def mask(value):
    if value and in_actions():
        print(f"::add-mask::{value}", flush=True)


def is_unified(token):
    """Tokens from "API setup with Unified login" start with EAA and only work on graph.facebook.com."""
    return token.startswith("EAA")


def token_hint(token):
    """Say what kind of token the secret holds, without showing any of it."""
    if token.startswith(("IG", "EAA")):
        return ""
    return (" The INSTAGRAM_TOKEN secret does not look like an access token, which starts with EAA "
            "(or IG for older apps). Check that you copied the token itself, not the app ID or the app secret.")


def help_for(e, token):
    """What to do about a refused request, or "" when there is nothing to advise."""
    if e.code == 190:
        return TOKEN_HELP
    if "api access blocked" in str(e.reason).lower():
        return BLOCKED_HELP
    if is_unified(token) and e.code:
        return ACCESS_HELP
    return ""


def log_error(message):
    print(f"::error::{message}" if in_actions() else f"Error: {message}", file=sys.stderr, flush=True)


def log_warning(message):
    print(f"::warning::{message}" if in_actions() else f"Warning: {message}", flush=True)


# ---------------------------------------------------------------- Instagram API

def get(url, *, raw=False):
    """GET a URL. Errors never include the URL, which carries the token."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            body = res.read(MAX_DOWNLOAD + 1)
    except urllib.error.HTTPError as e:
        message, code, subcode = f"HTTP {e.code}", None, None
        try:
            err = json.loads(e.read().decode("utf-8")).get("error", {})
            message = err.get("message") or message
            code = err.get("code")
            subcode = err.get("error_subcode")
        except Exception:
            pass
        raise ApiError(message, code, subcode) from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        reason = getattr(e, "reason", e)
        raise ApiError(f"network error ({type(reason).__name__})") from None
    if len(body) > MAX_DOWNLOAD:
        raise ApiError("response too large")
    if raw:
        return body
    try:
        return json.loads(body.decode("utf-8"))
    except ValueError:
        raise ApiError("Instagram sent a response that is not JSON") from None


def api_base(token):
    return FACEBOOK_API if is_unified(token) else INSTAGRAM_API


def api_url(path, token, **params):
    return f"{api_base(token)}/{path}?" + urllib.parse.urlencode({**params, "access_token": token})


def fetch_profile(token):
    """The account to sync, as {"id", "username"}."""
    if not is_unified(token):
        profile = get(api_url("me", token, fields="user_id,username"))
        return {"id": "me", "username": profile.get("username")}
    # With a Unified login token /me is a "system user"; the accounts it may read are listed here.
    accounts = get(api_url("me/assigned_instagram_accounts", token, fields="id,username")).get("data", [])
    for account in accounts:
        if str(account.get("username", "")).lower() == ACCOUNT:
            return account
    if len(accounts) == 1 and accounts[0].get("id"):
        return accounts[0]
    if not accounts:
        raise ApiError("the token was not given any Instagram account", code="no-account")
    raise ApiError(f"the token was given {len(accounts)} Instagram accounts, and @{ACCOUNT} "
                   "is not one of them", code="no-account")


def refresh_token(token):
    data = get(api_url("refresh_access_token", token, grant_type="ig_refresh_token"))
    new = data.get("access_token")
    if not new:
        raise ApiError("the refresh response had no token")
    return new


def fetch_all_media(token, account_id):
    url = api_url(f"{account_id}/media", token, fields=FIELDS, limit=PAGE_SIZE)
    origin = urllib.parse.urlsplit(api_base(token))[:2]
    items = []
    for _ in range(MAX_PAGES):
        page = get(url)
        items.extend(page.get("data", []))
        url = (page.get("paging") or {}).get("next")
        if not url:
            return items
        # The link carries the token, so only follow it to the API it came from.
        if urllib.parse.urlsplit(url)[:2] != origin:
            raise ApiError("unexpected paging link")
    raise ApiError("too many pages of posts")


# ------------------------------------------------------------- token storage

def state_key(secret):
    return hashlib.sha256(KEY_CONTEXT + secret.encode("utf-8")).digest()


def load_state(secret):
    """(token, refreshed_at) from the state file, or None if missing or made with another secret."""
    if not STATE_FILE.exists():
        return None
    try:
        box = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        nonce = base64.b64decode(box["nonce"])
        ciphertext = base64.b64decode(box["ciphertext"])
        plain = AESGCM(state_key(secret)).decrypt(nonce, ciphertext, KEY_CONTEXT)
        data = json.loads(plain.decode("utf-8"))
        return data["token"], dt.date.fromisoformat(box["refreshed_at"])
    except Exception:
        # The secret was replaced (or the file is damaged): start again from the secret.
        return None


def save_state(secret, token, refreshed_at):
    nonce = os.urandom(12)
    ciphertext = AESGCM(state_key(secret)).encrypt(nonce, json.dumps({"token": token}).encode("utf-8"), KEY_CONTEXT)
    box = {
        "version": 1,
        "about": "Renewed Instagram token for scripts/sync_instagram.py, encrypted (AES-256-GCM) "
                 "with a key made from the INSTAGRAM_TOKEN secret.",
        "refreshed_at": refreshed_at.isoformat(),
        "nonce": base64.b64encode(nonce).decode("ascii"),
        "ciphertext": base64.b64encode(ciphertext).decode("ascii"),
    }
    STATE_FILE.write_text(json.dumps(box, indent=2) + "\n", encoding="utf-8")


# ------------------------------------------------------------------ captions

HASHTAG_ONLY = re.compile(r"^(?:[#@][\w.]+[\s,]*)+$")
TRAILING_TAGS = re.compile(r"(?:\s+#[\w]+)+\s*$")
SPACER = re.compile(r"^[\s.·•_\-–—|]*$")
LOCATION = re.compile(r"^(?:📍\ufe0f?|location\s*:)\s*(.+)$", re.IGNORECASE)


def clean_line(line):
    line = TRAILING_TAGS.sub("", line.strip())
    return "" if HASHTAG_ONLY.match(line) else line


def short_title(line):
    if len(line) <= TITLE_MAX:
        return line, False
    sentence = re.split(r"(?<=[.!?])\s", line, maxsplit=1)[0]
    if len(sentence) <= TITLE_MAX:
        return sentence.rstrip("."), True
    cut = line[:TITLE_MAX].rsplit(" ", 1)[0].rstrip(",;:-–— ")
    return cut + "…", True


def parse_caption(caption):
    """Caption -> (title, location, description)."""
    location = ""
    lines = []
    for raw in (caption or "").replace("\r\n", "\n").split("\n"):
        line = clean_line(raw)
        m = LOCATION.match(line)
        if m:
            location = location or m.group(1).strip()
            continue
        if SPACER.match(line):
            line = ""
        lines.append(line)

    text = "\n".join(lines)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    if not text:
        return "", location, ""
    first, _, rest = text.partition("\n")
    title, cut = short_title(first.strip())
    description = text if cut else rest.strip()
    return title, location, description


# -------------------------------------------------------------------- photos

def photo_source(media):
    kind = media.get("media_type")
    if kind == "IMAGE":
        return media.get("media_url")
    if kind == "CAROUSEL_ALBUM":
        for child in (media.get("children") or {}).get("data", []):
            if child.get("media_type") == "IMAGE" and child.get("media_url"):
                return child["media_url"]
    return None  # videos and reels


def save_photo(url, path):
    data = get(url, raw=True)
    with Image.open(io.BytesIO(data)) as im:
        im = ImageOps.exif_transpose(im)
        im = im.convert("RGB")  # also drops EXIF, GPS and other metadata
        im.thumbnail((MAX_SIDE, MAX_SIDE), Image.Resampling.LANCZOS)
        tmp = path.with_suffix(".tmp")
        im.save(tmp, "WEBP", quality=QUALITY, method=6)
    tmp.replace(path)


def safe_id(media_id):
    return re.sub(r"[^0-9A-Za-z_]", "", str(media_id))


def format_date(timestamp):
    try:
        return dt.date.fromisoformat(timestamp[:10])
    except (TypeError, ValueError):
        return None


def build_gallery(media_items):
    IMAGE_DIR.mkdir(parents=True, exist_ok=True)
    photos, saved, skipped = [], 0, 0
    for media in media_items:
        source = photo_source(media)
        media_id = safe_id(media.get("id", ""))
        permalink = media.get("permalink") or ""
        if not source or not media_id:
            skipped += 1
            continue
        path = IMAGE_DIR / f"{media_id}.webp"
        if not path.exists():
            save_photo(source, path)
            saved += 1
        day = format_date(media.get("timestamp"))
        title, location, description = parse_caption(media.get("caption"))
        if not title:
            title = f"{day:%B} {day.day}, {day.year}" if day else "Untitled"
        photos.append({
            "id": media_id,
            "url": f"{IMAGE_URL_DIR}/{media_id}.webp",
            "title": title,
            "location": location,
            "description": description,
            "date_added": day.isoformat() if day else "",
            "instagram_url": permalink if permalink.startswith("https://www.instagram.com/") else "",
        })
    return photos, saved, skipped


def remove_unused(photos):
    keep = {Path(p["url"]).name for p in photos}
    removed = 0
    for f in IMAGE_DIR.iterdir():
        if f.is_file() and f.name not in keep:
            f.unlink()
            removed += 1
    return removed


# ---------------------------------------------------------------------- main

def choose_token(secret):
    """Return (token, refreshed_at, profile) for the first token Instagram accepts."""
    candidates = []
    stored = load_state(secret)
    if stored:
        mask(stored[0])
        candidates.append(stored)
    if not stored or stored[0] != secret:
        candidates.append((secret, None))
    last = None
    for token, refreshed_at in candidates:
        try:
            return token, refreshed_at, fetch_profile(token)
        except ApiError as e:
            last = e
            if e.code != 190:  # 190: invalid or expired token. Anything else: stop.
                raise
    raise last


def main():
    # Forgive quotes or spaces copied along with the token.
    secret = os.environ.get("INSTAGRAM_TOKEN", "").strip().strip("\"'").strip()
    if not secret:
        print("The INSTAGRAM_TOKEN secret is not set, so there is nothing to sync. "
              "See admin.html -> Photography to connect Instagram.")
        return 0
    mask(secret)

    try:
        token, refreshed_at, profile = choose_token(secret)
    except ApiError as e:
        # Instagram's own reason never contains the token, and the token is masked anyway.
        if e.code == 190:
            log_error(f"Instagram rejected the token ({e}).{token_hint(secret)} {TOKEN_HELP}")
        elif e.code is None:
            log_error(f"Could not reach Instagram: {e}")
        else:
            help_text = help_for(e, secret)
            log_error(f"Instagram refused the request ({e})." + (f" {help_text}" if help_text else ""))
        return 1
    print(f"Connected to @{profile.get('username', '?')}.")

    today = dt.date.today()
    if is_unified(token):
        pass  # Unified login tokens do not expire, so there is nothing to renew.
    elif refreshed_at is None or (today - refreshed_at).days >= REFRESH_AFTER_DAYS:
        try:
            new = refresh_token(token)
            mask(new)
            token, refreshed_at = new, today
            save_state(secret, token, today)
            print("Renewed the Instagram token for another 60 days.")
        except ApiError as e:
            # A token must be at least 24 hours old to be renewed; try again next run.
            log_warning(f"Could not renew the token yet ({e}). The sync will try again next time.")

    try:
        media = fetch_all_media(token, profile["id"])
        photos, saved, skipped = build_gallery(media)
    except ApiError as e:
        help_text = help_for(e, token)
        log_error(f"Could not read the posts: {e}" + (f" {help_text}" if help_text else ""))
        return 1
    except (OSError, Image.DecompressionBombError) as e:
        log_error(f"Could not save a photo ({type(e).__name__}).")
        return 1

    if not photos:
        print(f"Found {len(media)} posts but no photos, so the gallery was left as it is.")
        return 0

    PHOTOS_FILE.write_text(json.dumps(photos, indent=4, ensure_ascii=False), encoding="utf-8")
    removed = remove_unused(photos)
    print(f"Gallery: {len(photos)} photos ({saved} new, {removed} removed). Video posts skipped: {skipped}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
