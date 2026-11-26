import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeApp, getApps, getApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_CANDIDATES = [
  path.resolve(__dirname, "../../firebase-applet-config.json"),
  path.resolve(__dirname, "../firebase-applet-config.json"),
];

let cachedConfig = null;

export function getFirebaseConfig() {
  if (cachedConfig) return cachedConfig;

  let projectId = process.env.FIREBASE_PROJECT_ID?.trim() || "";
  let firestoreDatabaseId = process.env.FIRESTORE_DATABASE_ID?.trim() || "";

  for (const candidatePath of CONFIG_CANDIDATES) {
    try {
      const raw = fs.readFileSync(candidatePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!projectId && parsed && typeof parsed.projectId === "string" && parsed.projectId.trim()) {
        projectId = parsed.projectId.trim();
      }
      if (
        !firestoreDatabaseId &&
        parsed &&
        typeof parsed.firestoreDatabaseId === "string" &&
        parsed.firestoreDatabaseId.trim()
      ) {
        firestoreDatabaseId = parsed.firestoreDatabaseId.trim();
      }
      if (projectId && firestoreDatabaseId) break;
    } catch {
      // Try next candidate path or fall back to known project defaults
    }
  }

  cachedConfig = {
    projectId: projectId || "novaplayer-17026",
    firestoreDatabaseId:
      firestoreDatabaseId || "ai-studio-novaplayerandroi-0bb67106-fee6-4dcd-abf1-e0fba83d0be8",
  };
  return cachedConfig;
}

export function getFirebaseProjectId() {
  return getFirebaseConfig().projectId;
}

/**
 * Resolves Firebase Admin credentials exclusively from server-side environment variables
 * (never from frontend files or committed key JSON files).
 *
 * - Netlify Functions: provide FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY)
 *   in Netlify server-side Environment Variables.
 * - Local / Google environments: falls back to Application Default Credentials when env vars are unset.
 */
export function resolveServiceAccountFromEnv(expectedProjectId) {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() || "";
  if (rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error("Invalid FIREBASE_SERVICE_ACCOUNT_JSON environment variable.");
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.client_email !== "string" ||
      typeof parsed.private_key !== "string"
    ) {
      throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is missing client_email or private_key.");
    }
    if (
      typeof parsed.project_id === "string" &&
      parsed.project_id.trim() &&
      expectedProjectId &&
      parsed.project_id.trim() !== expectedProjectId
    ) {
      throw new Error(
        `FIREBASE_SERVICE_ACCOUNT_JSON project_id (${parsed.project_id.trim()}) does not match configured project (${expectedProjectId}).`
      );
    }
    return cert({
      projectId: parsed.project_id?.trim() || expectedProjectId,
      clientEmail: parsed.client_email.trim(),
      privateKey: parsed.private_key.replace(/\\n/g, "\n"),
    });
  }

  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim() || "";
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.trim() || "";
  if (clientEmail && privateKey) {
    return cert({
      projectId: expectedProjectId,
      clientEmail,
      privateKey: privateKey.replace(/\\n/g, "\n"),
    });
  }

  return null;
}

export function getCredentialMode() {
  if (
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ||
    (process.env.FIREBASE_CLIENT_EMAIL?.trim() && process.env.FIREBASE_PRIVATE_KEY?.trim())
  ) {
    return "service_account_env";
  }
  return "application_default_credentials";
}

/**
 * Initializes server-only Firebase Admin Firestore and targets the configured database ID.
 */
export function getFirebaseAdmin() {
  const { projectId, firestoreDatabaseId } = getFirebaseConfig();
  let app;
  if (getApps().length) {
    app = getApp();
  } else {
    const credential = resolveServiceAccountFromEnv(projectId);
    app = credential ? initializeApp({ projectId, credential }) : initializeApp({ projectId });
  }
  const db =
    firestoreDatabaseId && firestoreDatabaseId !== "(default)"
      ? getFirestore(app, firestoreDatabaseId)
      : getFirestore(app);
  return { app, db, projectId, firestoreDatabaseId };
}
