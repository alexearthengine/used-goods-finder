"""
Telegram channel/group reader (Telethon, runs as YOUR account).

Setup once:
  1. Get api_id / api_hash at https://my.telegram.org -> API development tools
  2. Put them in config.ini (next to this script)
  3. Log in (two steps, works non-interactively):
       python tg_reader.py login-send +2519XXXXXXXX
       python tg_reader.py login-code 12345            (code Telegram sent you)
       python tg_reader.py login-code 12345 --password "2FA password"   (only if you have 2-step verification)

Fetch:
  python tg_reader.py fetch ET_Creatives_Family                 # new messages since last run (first run: last 500)
  python tg_reader.py fetch ET_Creatives_Family --limit 5000    # first run depth
  python tg_reader.py fetch ET_Creatives_Family --since 2026-11-01
  python tg_reader.py fetch ET_Creatives_Family --media         # also download photos

Output: data/<channel>/messages.jsonl (all, appended) and messages.csv (Excel-friendly, UTF-8 BOM)
"""
import argparse
import asyncio
import configparser
import csv
import gzip
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from telethon import TelegramClient
from telethon.errors import SessionPasswordNeededError
from telethon.sessions import StringSession
import os

try:  # Amharic titles on a cp1252 Windows console
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HERE = Path(__file__).resolve().parent
SESSION = HERE / "tg_session"
PENDING = HERE / ".login_pending.json"
DATA = HERE / "data"


def make_client():
    # Cloud (GitHub Actions): credentials + StringSession come from environment secrets
    if os.environ.get("TG_SESSION"):
        return TelegramClient(StringSession(os.environ["TG_SESSION"]),
                              int(os.environ["TG_API_ID"]), os.environ["TG_API_HASH"])
    cfg = configparser.ConfigParser()
    cfg.read(HERE / "config.ini", encoding="utf-8")
    try:
        api_id = int(cfg["telegram"]["api_id"])
        api_hash = cfg["telegram"]["api_hash"].strip()
    except (KeyError, ValueError):
        sys.exit("Fill api_id and api_hash in config.ini first.")
    if not api_hash or api_hash.startswith("PUT_"):
        sys.exit("Fill api_id and api_hash in config.ini first.")
    return TelegramClient(str(SESSION), api_id, api_hash)


async def login_send(phone):
    client = make_client()
    await client.connect()
    if await client.is_user_authorized():
        print("Already logged in.")
    else:
        sent = await client.send_code_request(phone)
        PENDING.write_text(json.dumps({"phone": phone, "hash": sent.phone_code_hash}))
        print("Code sent. Now run: python tg_reader.py login-code <code>")
    await client.disconnect()


async def login_code(code, password):
    if not PENDING.exists():
        sys.exit("Run login-send first.")
    p = json.loads(PENDING.read_text())
    client = make_client()
    await client.connect()
    try:
        await client.sign_in(p["phone"], code, phone_code_hash=p["hash"])
    except SessionPasswordNeededError:
        if not password:
            await client.disconnect()
            sys.exit("Account has 2-step verification: re-run with --password \"...\" (same code).")
        await client.sign_in(password=password)
    me = await client.get_me()
    PENDING.unlink(missing_ok=True)
    print(f"Logged in as {me.first_name} (@{me.username}).")
    await client.disconnect()


def msg_row(m, channel):
    sender = m.sender
    return {
        "id": m.id,
        "date_utc": m.date.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
        "text": m.message or "",
        "has_photo": bool(m.photo),
        "has_media": m.media is not None,
        "views": m.views,
        "forwards": m.forwards,
        "replies": m.replies.replies if m.replies else None,
        "reply_to": m.reply_to.reply_to_msg_id if m.reply_to else None,
        "grouped_id": m.grouped_id,
        "sender_id": m.sender_id,
        "sender_username": getattr(sender, "username", None) if sender else None,
        "link": f"https://t.me/{channel}/{m.id}",
        "media_file": "",
    }


async def fetch(channel, limit, since, media):
    channel = channel.replace("https://t.me/", "").lstrip("@").strip("/")
    out = DATA / channel
    out.mkdir(parents=True, exist_ok=True)
    state_f = out / "state.json"
    state = json.loads(state_f.read_text()) if state_f.exists() else {}
    last_id = state.get("last_id", 0)
    since_dt = datetime.strptime(since, "%Y-%m-%d").replace(tzinfo=timezone.utc) if since else None

    client = make_client()
    await client.connect()
    if not await client.is_user_authorized():
        sys.exit("Not logged in. Run login-send / login-code first.")
    entity = await client.get_entity(channel)
    print(f"Reading: {getattr(entity, 'title', channel)}")

    rows = []
    kwargs = {"min_id": last_id} if last_id and not since_dt else {}
    if since_dt:
        it = client.iter_messages(entity, reverse=True, offset_date=since_dt)
    else:
        it = client.iter_messages(entity, limit=None if last_id else limit, **kwargs)
    async for m in it:
        if m.action:  # service messages (joins etc.)
            continue
        r = msg_row(m, channel)
        if media and m.photo:
            mdir = out / "media"
            mdir.mkdir(exist_ok=True)
            path = await m.download_media(file=str(mdir / f"{m.id}"))
            r["media_file"] = str(Path(path).relative_to(out)) if path else ""
        rows.append(r)
        if len(rows) % 200 == 0:
            print(f"  {len(rows)} messages...")
    await client.disconnect()

    rows.sort(key=lambda r: r["id"])
    # merge with existing (dedupe by id)
    jsonl = out / "messages.jsonl"
    allrows = {}
    if jsonl.exists():
        for line in jsonl.read_text(encoding="utf-8").splitlines():
            if line.strip():
                d = json.loads(line)
                allrows[d["id"]] = d
    for r in rows:
        allrows[r["id"]] = r
    ordered = [allrows[k] for k in sorted(allrows)]
    jsonl.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in ordered) + "\n", encoding="utf-8")
    with open(out / "messages.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=list(ordered[0].keys()) if ordered else ["id"])
        w.writeheader()
        w.writerows(ordered)
    if ordered:
        state["last_id"] = max(state.get("last_id", 0), ordered[-1]["id"])
    state["last_run_utc"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    state_f.write_text(json.dumps(state, indent=2))
    print(f"New/updated: {len(rows)}  |  total stored: {len(ordered)}  |  {out}")


ARCHIVE_KEYS = ("id", "date_utc", "text", "has_photo", "views", "grouped_id")


async def backfill(channel, max_msgs):
    """Walk the channel history backwards (text only) into data/<ch>/archive.jsonl.gz.
    Resumable: each run continues below the oldest id already stored. Sets state['backfill_done'] at the start of the channel."""
    channel = channel.replace("https://t.me/", "").lstrip("@").strip("/")
    out = DATA / channel
    out.mkdir(parents=True, exist_ok=True)
    arc_f = out / "archive.jsonl.gz"
    state_f = out / "state.json"
    state = json.loads(state_f.read_text()) if state_f.exists() else {}
    arch = {}
    if arc_f.exists():
        with gzip.open(arc_f, "rt", encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    d = json.loads(line)
                    arch[d["id"]] = d
    recent_ids = []
    jsonl = out / "messages.jsonl"
    if jsonl.exists():
        recent_ids = [json.loads(l)["id"] for l in jsonl.read_text(encoding="utf-8").splitlines() if l.strip()]
    floor = min(list(arch) + recent_ids) if (arch or recent_ids) else 0
    print(f"archive has {len(arch)}; continuing below id {floor}")

    client = make_client()
    await client.connect()
    if not await client.is_user_authorized():
        sys.exit("Not logged in.")
    entity = await client.get_entity(channel)
    n = seen = 0
    async for m in client.iter_messages(entity, offset_id=floor or 0, limit=max_msgs, wait_time=1):
        seen += 1
        if m.action:
            continue
        r = msg_row(m, channel)
        arch[m.id] = {k: r[k] for k in ARCHIVE_KEYS}
        n += 1
        if n % 2000 == 0:
            print(f"  {n} older messages... (now at {r['date_utc'][:10]})", flush=True)
    reached_start = seen < max_msgs  # the iterator ran out before the limit -> first post reached
    await client.disconnect()

    ordered = [arch[k] for k in sorted(arch)]
    with gzip.open(arc_f, "wt", encoding="utf-8", compresslevel=9) as f:
        for r in ordered:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    state["backfill_done"] = reached_start
    if ordered:
        state["archive_oldest_utc"] = ordered[0]["date_utc"]
    state_f.write_text(json.dumps(state, indent=2))
    print(f"backfilled {n} | archive total {len(ordered)} | oldest {state.get('archive_oldest_utc')} | done={reached_start}")


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("login-send"); a.add_argument("phone")
    b = sub.add_parser("login-code"); b.add_argument("code"); b.add_argument("--password")
    c = sub.add_parser("fetch"); c.add_argument("channel")
    c.add_argument("--limit", type=int, default=500)
    c.add_argument("--since", help="YYYY-MM-DD")
    c.add_argument("--media", action="store_true")
    d = sub.add_parser("backfill"); d.add_argument("channel")
    d.add_argument("--max", type=int, default=25000, help="older messages per run (resumable)")
    args = ap.parse_args()
    if args.cmd == "login-send":
        asyncio.run(login_send(args.phone))
    elif args.cmd == "login-code":
        asyncio.run(login_code(args.code, args.password))
    elif args.cmd == "backfill":
        asyncio.run(backfill(args.channel, args.max))
    else:
        asyncio.run(fetch(args.channel, args.limit, args.since, args.media))


if __name__ == "__main__":
    main()
