# Used Goods Finder

Telegram Mini App for used items in Addis Ababa (@UsedGoodsETBot), in English and Amharic.

- `webapp/` is the Mini App. It is published to the `gh-pages` branch and GitHub Pages serves it from there.
- `.github/workflows/update.yml` runs every hour. It fetches new ET_Creatives_Family posts (Telethon, `TG_SESSION` secret), runs `build_listings.py` and publishes the site.
- `cloud/bot/` is the bot, running on Cloudflare Workers (webhook) with D1 and KV. It handles the sell flow, admin approval, and `/api/listings` + `/img/*` for seller posts.

Deploy the bot with `cd cloud/bot && npx wrangler deploy`.
