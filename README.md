# NovaPlayer Telegram Mini App (`NovaPlayer-TMA-Web`)

Free-tier MVP Telegram Mini App dedicated exclusively to Firebase project **`novaplayer-17026`** and Firestore database **`ai-studio-novaplayerandroi-0bb67106-fee6-4dcd-abf1-e0fba83d0be8`**.

## Architecture Summary (Zero-Cost Stack)
- **Frontend**: Static HTML/CSS/JS hosted on **Netlify Free** (`NovaPlayer-TMA-Web`).
- **Backend**: **Netlify Serverless Functions** (`NovaPlayer-TMA-Web/netlify/functions/tma.mjs`) wrapping the Express API router at `/api/tma/*` via `serverless-http`.
- **Database**: **Firebase Spark** (within single-database free quota) accessed exclusively server-side via `firebase-admin`. Direct client Firestore reads/writes are blocked in `firestore.rules`.
- **Authentication & Sessions**:
  - `POST /api/tma/auth` validates Telegram `initData` via HMAC-SHA256 (`TELEGRAM_BOT_TOKEN`), enforces `auth_date` freshness (1h) + `lastAuthDate` rollback guard, and issues a stateless 15-minute HMAC-SHA256 Bearer session token (`SESSION_SECRET` required).
  - Frontend (`js/apiClient.js`) stores the Bearer token strictly in JS memory (never `localStorage` or `sessionStorage`). On logout (`POST /api/tma/logout`), the frontend clears its in-memory session; an already issued token remains valid until its 15-minute expiry.
- **Monetag Rewarded Interstitial Verification**:
  - Frontend `<head>` loads Monetag SDK once (`data-zone="12373380"`, `data-sdk="show_12373380"`). Ads are triggered only when the user clicks Watch Ad in the Playback Time Expired modal (`show_12373380({ ymid, requestVar: "playback_unlock" })`).
  - `MONETAG_ZONE_ID` (`12373380`) and `MONETAG_POSTBACK_SECRET` are required in Netlify server environment variables for live rewards. If unset, `/api/tma/health` returns `200` (`monetagConfigured: false`) and rewarded ads are gracefully disabled.
  - Rewards (+10 minutes and `+1` `rewardedAdCount`) are granted **only** when Monetag's server calls `GET /api/tma/monetag/postback` with matching `MONETAG_POSTBACK_SECRET`, `zone_id=12373380`, `event_type=impression`, `reward_event_type=valued`, and a server-bound `ymid` belonging to the authenticated Telegram user. Clicks, banners, failed/closed ads, and `non_valued` events never grant rewards.

## Netlify Deployment Setup (Free Tier)
1. **Base directory**: leave blank if deploying from the standalone `thedark6903-hue/NovaPlayer-TMA-Web` repo root (or `NovaPlayer-TMA-Web` if in a monorepo)
2. **Build command**: `npm run build`
3. **Publish directory**: `dist`
4. **Functions directory**: `netlify/functions` (ESM v2 configured in `netlify.toml`)
5. **Required Netlify Server Environment Variables** (mark as Secret / Functions-only):
   - `TELEGRAM_BOT_TOKEN`
   - `SESSION_SECRET`
   - `FIREBASE_SERVICE_ACCOUNT_JSON` — **exact required name** expected by `server/firebaseAdmin.mjs` (single-line JSON for a minimum-permission `roles/datastore.user` service account; do **not** use legacy `FIREBASE_ADMIN_CREDENTIALS_JSON`). You can omit `project_id` and include only `client_email` and `private_key`, as the backend supplies the configured project ID (`novaplayer-17026`) automatically. Make sure the Netlify value is the JSON object itself, not the variable name string.
6. **Monetag Rewarded Interstitial Environment Variables** (Functions-only / Secret):
   - `MONETAG_ZONE_ID` (`12373380`)
   - `MONETAG_POSTBACK_SECRET`

## Monetag SSP Postback URL
Configure in Monetag SSP Zone Settings (`12373380`):
```text
https://<YOUR_NETLIFY_SITE>/api/tma/monetag/postback?secret=<MONETAG_POSTBACK_SECRET>&ymid={ymid}&zone_id={zone_id}&event_type={event_type}&reward_event_type={reward_event_type}&telegram_id={telegram_id}
```
