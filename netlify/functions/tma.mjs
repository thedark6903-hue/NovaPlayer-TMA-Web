import express from "express";
import serverless from "serverless-http";
import { createTmaApiRouter } from "../../server/app.mjs";
import { assertSessionSecretConfigured } from "../../server/sessionService.mjs";

export function createTmaNetlifyApp({ getAdmin, nowFn } = {}) {
  const app = express();
  app.set("trust proxy", 1);

  const router = createTmaApiRouter({ getAdmin, nowFn });
  app.use("/api/tma", router);
  app.use("/.netlify/functions/tma", router);

  app.use((_req, res) => {
    res.status(404).json({ ok: false, error: "API endpoint not found." });
  });

  return app;
}

export function createTmaNetlifyHandler({ getAdmin, nowFn } = {}) {
  const app = createTmaNetlifyApp({ getAdmin, nowFn });
  return serverless(app);
}

let cachedDefaultHandler = null;

export async function handler(event, context) {
  assertSessionSecretConfigured();
  if (!cachedDefaultHandler) {
    cachedDefaultHandler = createTmaNetlifyHandler();
  }
  return cachedDefaultHandler(event, context);
}
