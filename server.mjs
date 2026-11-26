import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import dotenv from "dotenv";
import { createTmaApiRouter } from "./server/app.mjs";
import { assertSessionSecretConfigured } from "./server/sessionService.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../.env") });
dotenv.config({ path: path.resolve(__dirname, ".env") });

// Refuse to start if SESSION_SECRET is missing or too short (no in-memory fallback)
try {
  assertSessionSecretConfigured();
} catch (err) {
  console.error(err instanceof Error ? err.message : "SESSION_SECRET is missing.");
  process.exit(1);
}

const app = express();
app.set("trust proxy", 1);

// Backend API routes (/api/tma/health, /api/tma/auth, /api/tma/logout, /api/tma/profile, /api/tma/reward-history, /api/tma/playback-status, /api/tma/ad-session, /api/tma/reward, /api/tma/monetag/postback)
app.use("/api/tma", createTmaApiRouter());

// Explicitly serve ONLY public frontend assets (never expose server/, tests/, or package.json)
app.use("/js", express.static(path.join(__dirname, "js"), { fallthrough: false }));
app.get("/styles.css", (_req, res) => {
  res.sendFile(path.join(__dirname, "styles.css"));
});
app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});
app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

const port = Number.parseInt(process.env.PORT || "4173", 10);
app.listen(port, "0.0.0.0", () => {
  console.log(`NovaPlayer-TMA-Web server listening on http://0.0.0.0:${port}`);
});
