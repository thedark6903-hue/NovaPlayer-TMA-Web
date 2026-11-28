# NovaPlayer Telegram Mini App (`NovaPlayer-TMA-Web`)

Free-tier MVP Telegram Mini App dedicated exclusively to Firebase project **`novaplayer-17026`** and Firestore database **`ai-studio-novaplayerandroi-0bb67106-fee6-4dcd-abf1-e0fba83d0be8`**.

## Architecture Summary (Zero-Cost Stack)
- **Frontend**: Static HTML/CSS/JS hosted on **Netlify Free** (`NovaPlayer-TMA-Web`).
- **Backend**: **Netlify Serverless Functions** (`NovaPlayer-TMA-Web/netlify/functions/tma.mjs`) wrapping the Express API router at `/api/tma/*` via `serverless-http`.
- **Database**: **Firebase Spark** (within single-database free quota) accessed exclusively server-side via `firebase-admin`. Direct client Firestore reads/writes are blocked in `firestore.rules`.
- **Authentication & Sessions**:
  - `POST /api/tma/auth` validates Telegram `initData` via HMAC-SHA256 (`TELEGRAM_BOT_TOKEN`), enforces `auth_date` freshness (1h) + `lastAuthDate` rollback guard, and issues a stateless 15-minute HMAC-SHA256 Bearer session token (`SESSION_SECRET` required).
  - Frontend (`js/apiClient.js`) stores the Bearer token strictly in JS memory (never `localStorage` or `sessionStorage`). On logout (`POST /api/tma/logout`), the frontend clears its in-memory session; an already issued token remains valid until its 15-minute expiry.
- **Monetag Rewarded Ad Verification (Deferred Until Live App Registration)**:
  - `MONETAG_ZONE_ID` and `MONETAG_POSTBACK_SECRET` are optional. Until configured, `/api/tma/health` returns `200` (`monetagConfigured: false`) and rewarded ads are gracefully disabled.
  - Once configured, rewards (+10 minutes) are granted **only** when Monetag's server calls `GET /api/tma/monetag/postback` with matching `MONETAG_POSTBACK_SECRET` and `reward_event_type=valued`.

## Netlify Deployment Setup (Free Tier)
1. **Base directory**: leave blank if deploying from the standalone `thedark6903-hue/NovaPlayer-TMA-Web` repo root (or `NovaPlayer-TMA-Web` if in a monorepo)
2. **Build command**: `npm run build`
3. **Publish directory**: `dist`
4. **Functions directory**: `netlify/functions` (ESM v2 configured in `netlify.toml`)
5. **Required Netlify Server Environment Variables** (mark as Secret / Functions-only):
   - `TELEGRAM_BOT_TOKEN`
   - `SESSION_SECRET`
   - `FIREBASE_SERVICE_ACCOUNT_JSON` — **exact required name** expected by `server/firebaseAdmin.mjs` (single-line JSON for a minimum-permission `roles/datastore.user` service account; do **not** use legacy `FIREBASE_ADMIN_CREDENTIALS_JSON`)
6. **Optional / Deferred Netlify Environment Variables** (after Monetag registration):
   - `MONETAG_ZONE_ID`
   - `MONETAG_POSTBACK_SECRET`

## Monetag SSP Postback URL (Deferred Until Ad Setup)
Configure in Monetag SSP Zone Settings once deployed:
```text
https://<YOUR_NETLIFY_SITE>/api/tma/monetag/postback?secret=<MONETAG_POSTBACK_SECRET>&ymid={ymid}&zone_id={zone_id}&event_type={event_type}&reward_event_type={reward_event_type}&telegram_id={telegram_id}
```
