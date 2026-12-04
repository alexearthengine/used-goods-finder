"""
Build the Mini App data from fetched Telegram messages.

  python build_listings.py [channel]          (default ET_Creatives_Family)

Reads  data/<channel>/messages.jsonl + data/<channel>/media/
Writes webapp/data/listings.json + webapp/img/<msgid>_<n>.jpg (resized thumbnails)

Seller phone numbers / Telegram handles (as publicly posted in the channel) are exported
for direct Call / Message buttons; each listing also links back to the original post.
"""
import json
import re
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

from PIL import Image, ImageOps

HERE = Path(__file__).resolve().parent
CHANNEL = sys.argv[1] if len(sys.argv) > 1 else "ET_Creatives_Family"
SRC = HERE / "data" / CHANNEL
WEB = HERE / "webapp"
IMG = WEB / "img"
THUMB_PX = 720
MAX_AGE_DAYS = 30  # older listings are dropped (likely sold) and their thumbnails deleted

# item-code letters -> (category id, sub-label). Unknown codes fall to "other".
CODE_MAP = {
    "PL": ("phones", "Phone"),
    "LA": ("computers", "Computer / storage"), "DP": ("computers", "Display / monitor"),
    "PR": ("computers", "Printer"), "WF": ("computers", "WiFi router"),
    "EL": ("electronics", "Electronics"), "TV": ("electronics", "TV"),
    "SP": ("electronics", "Speaker"), "CM": ("electronics", "Camera"),
    "FR": ("appliances", "Fridge"), "VE": ("appliances", "Microwave / oven"),
    "WM": ("appliances", "Washing machine"), "WA": ("appliances", "Water filter"),
    "GR": ("appliances", "Kitchen appliance"),
    "SF": ("furniture", "Sofa"), "BE": ("furniture", "Bed"), "MA": ("furniture", "Mattress"),
    "BF": ("furniture", "Buffet"), "DT": ("furniture", "Dining table"),
    "CT": ("furniture", "Coffee table"), "KC": ("furniture", "Kitchen cabinet"),
    "KU": ("furniture", "Wardrobe"), "DR": ("furniture", "Dressing table"),
    "FU": ("furniture", "Furniture"), "TS": ("furniture", "TV stand"),
    "SH": ("furniture", "Shelf"), "AM": ("furniture", "Arabian majlis"),
    "CR": ("furniture", "Chair"), "CA": ("furniture", "Carpet"),
    "CH": ("kids", "Kids"), "TY": ("kids", "Toy"),
    "HH": ("fashion", "Human hair"), "CS": ("fashion", "Shoes"), "BA": ("fashion", "Bag"),
    "BC": ("other", "Bicycle"),
}

RE_ITEM = re.compile(r"የሚሸጠው\s*እቃ\s*:?-?\s*(.+)")
RE_PRICE_LINE = re.compile(r"ዋጋ\s*እና\s*አድራሻ\s*:?\s*-?\s*(.+)")
RE_CODE = re.compile(r"መለያ\s*ቁጥር\s*:?\s*-?\s*(\d+)\s+([A-Z]+)\s+(\d+)")
RE_PHONE_LINE = re.compile(r"የባለቤቱ\s*ቁጥር\s*:?-?\s*([^\n]*)")
RE_HANDLE_LINE = re.compile(r"የባለቤቱ\s*Inbox\s*:?\s*-?\s*([^\n]*)")
RE_DISCOUNT =re.compile(r"\((\d+)%\s*ቅናሽ\s*የተደረገ\)")
RE_REPOST = re.compile(r"\(❗️?\s*ዋጋ\s*ተስተካክሎ[^)]*\)")
RE_NUM_MULT = re.compile(r"(\d[\d,]*(?:\.\d+)?)\s*(ሺህ|ሺ|ሚሊዮን|ሚልዮን)?")
MULT = {"ሺ": 1000, "ሺህ": 1000, "ሚሊዮን": 1_000_000, "ሚልዮን": 1_000_000}


def to_num(s):
    try:
        return float(s.replace(",", ""))
    except ValueError:
        return None


def parse(text):
    m = RE_ITEM.search(text)
    if not m:
        return None
    item_raw = m.group(1).strip()
    disc = RE_DISCOUNT.search(item_raw)
    repost = bool(RE_REPOST.search(item_raw))
    item = RE_REPOST.sub("", RE_DISCOUNT.sub("", item_raw)).strip()

    price = old_price = None
    area = ""
    pm = RE_PRICE_LINE.search(text)
    if pm:
        line = pm.group(1).strip()
        a = re.search(r"\(([^()]*)\)\s*$", line)
        if a:
            area = a.group(1).strip()
            line = line[: a.start()]
        seg = line.split("ብር")[0] if "ብር" in line else line
        nums = []
        for nm in RE_NUM_MULT.finditer(seg):  # "5 ሺ" = 5,000 ; "1.2 ሚሊዮን" = 1,200,000
            v = to_num(nm.group(1))
            if v is not None:
                nums.append(v * MULT.get(nm.group(2) or "", 1))
        if len(nums) >= 2:  # "90,000 85,000 ብር" = old price, new price
            old_price, price = nums[0], nums[-1]
        elif nums:
            price = nums[0]

    code = cat_code = None
    cm = RE_CODE.search(text)
    if cm:
        code = f"{cm.group(1)} {cm.group(2)} {cm.group(3)}"
        cat_code = cm.group(2)
    cat, sub = CODE_MAP.get(cat_code, ("other", "Other"))

    phones, handle = [], None
    ph = RE_PHONE_LINE.search(text)
    if ph:
        for n in re.findall(r"\+?\d[\d\s-]{7,}\d", ph.group(1)):
            d = re.sub(r"\D", "", n)
            if d.startswith("251"):
                d = "+" + d
            elif d.startswith("0") and len(d) == 10:
                d = "+251" + d[1:]
            elif len(d) == 9:
                d = "+251" + d
            phones.append(d)
    hm = RE_HANDLE_LINE.search(text)
    if hm:
        h = re.search(r"@([A-Za-z0-9_]{4,})", hm.group(1))
        handle = h.group(1) if h else None
    return {
        "phones": phones, "handle": handle,
        "item": item, "price": price, "old_price": old_price,
        "discount_pct": int(disc.group(1)) if disc else None,
        "area": area, "code": code, "cat": cat, "sub": sub, "repost": repost,
    }


def thumb(src: Path, dst: Path):
    if dst.exists():
        return True
    try:
        with Image.open(src) as im:
            im = ImageOps.exif_transpose(im).convert("RGB")
            im.thumbnail((THUMB_PX, THUMB_PX))
            im.save(dst, "JPEG", quality=72, optimize=True, progressive=True)
        return True
    except Exception as e:
        print("  thumb failed", src.name, e)
        return False


# ---------- fair price: compare with similar items across the whole history ----------
STOP = {"with", "and", "gb", "ram", "rom", "storage", "the", "for", "new", "used", "pc", "pcs", "ብዛት", "ሜ", "ሜትር",
        "ከነ", "እና", "የተደረገ", "ቅናሽ", "ሊትር", "inch", "tera", "tb", "x"}


def tokens(item):
    t = re.sub(r"[()\[\],=+/\\|:;\"'!?❗️]", " ", item.lower())
    out = set()
    for w in t.split():
        w = w.strip(".-")
        if not w or w in STOP or (w.isdigit() and len(w) <= 1):
            continue
        out.add(w)
    return out


def pct(vals, q):
    vals = sorted(vals)
    k = (len(vals) - 1) * q
    f, c = int(k), min(int(k) + 1, len(vals) - 1)
    return vals[f] + (vals[c] - vals[f]) * (k - f)


def add_price_hints(out, rows, min_n=4):
    # one entry per item code (latest post wins: reposts usually carry the corrected price)
    hist = {}
    for r in rows:
        p = parse(r.get("text") or "")
        if not p or p["price"] is None:
            continue
        key = p["code"] or f"msg{r['id']}"
        if key not in hist or hist[key]["id"] < r["id"]:
            hist[key] = {"id": r["id"], "sub": p["sub"], "tok": tokens(p["item"]), "price": p["price"], "code": p["code"]}
    hist = list(hist.values())
    for x in out:
        if x.get("price") is None:
            continue
        tok = tokens(x["item"])
        if not tok:
            continue
        comps = []
        for h in hist:
            if h["code"] == x.get("code") or h["sub"] != x["sub"] or not h["tok"]:
                continue
            j = len(tok & h["tok"]) / len(tok | h["tok"])
            if j >= 0.5:
                comps.append(h["price"])
        if len(comps) < min_n:
            continue
        p25, med, p75 = pct(comps, .25), pct(comps, .5), pct(comps, .75)
        verdict = None
        if p25 > 0 and p75 / p25 <= 3:  # only judge when similar items are reasonably consistent
            if x["price"] <= med * 0.85:
                verdict = "good"
            elif x["price"] >= med * 1.25:
                verdict = "high"
        x["price_hint"] = {"n": len(comps), "p25": round(p25, -2), "med": round(med, -2), "p75": round(p75, -2), "verdict": verdict}


def main():
    rows = [json.loads(l) for l in (SRC / "messages.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    albums = defaultdict(list)
    for r in rows:
        if r.get("grouped_id"):
            albums[r["grouped_id"]].append(r)

    IMG.mkdir(parents=True, exist_ok=True)
    (WEB / "data").mkdir(parents=True, exist_ok=True)

    cutoff = (datetime.now(timezone.utc) - timedelta(days=MAX_AGE_DAYS)).strftime("%Y-%m-%d %H:%M:%S")
    listings = {}
    for r in rows:
        if r["date_utc"] < cutoff:
            continue
        p = parse(r.get("text") or "")
        if not p:
            continue
        members = sorted(albums[r["grouped_id"]], key=lambda x: x["id"]) if r.get("grouped_id") else [r]
        if not p["phones"] and not p["handle"]:
            continue  # no way for buyers to reach the seller (post link is not shown in the app)
        photos = [(SRC / mm["media_file"], str(mm["id"])) for mm in members
                  if mm.get("media_file") and ((SRC / mm["media_file"]).exists() or (IMG / f"{mm['id']}.jpg").exists())]
        rec = {
            "id": r["id"],
            "date": r["date_utc"],
            **p,
            "views": r.get("views"),
            "photos": photos,
            "link": r["link"],
        }
        rec["source"] = "channel"
        key = p["code"] or f"msg{r['id']}"  # same item code re-posted -> keep newest
        if key not in listings or listings[key]["id"] < rec["id"]:
            listings[key] = rec

    # seller listings now come live from the bot's Cloudflare API (merged in the app)

    out = sorted(listings.values(), key=lambda x: x["date"], reverse=True)
    add_price_hints(out, rows)
    for x in out:  # thumbnails only for listings that survived dedupe
        x["photos"] = [f"img/{stem}.jpg" for src, stem in x["photos"] if thumb(src, IMG / f"{stem}.jpg")]
    payload = {
        "channel": CHANNEL,
        "built_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M"),
        "count": len(out),
        "listings": out,
    }
    (WEB / "data" / "listings.json").write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    used = {Path(p).name for x in out for p in x["photos"]}
    removed = 0
    for f in IMG.glob("*.jpg"):
        if f.name not in used:
            f.unlink()
            removed += 1
    if removed:
        print(f"removed {removed} stale thumbnails")
    no_photo = sum(1 for x in out if not x["photos"])
    no_price = sum(1 for x in out if x["price"] is None)
    print(f"{len(out)} listings ({no_photo} without photo, {no_price} without price) -> {WEB / 'data' / 'listings.json'}")


if __name__ == "__main__":
    main()
