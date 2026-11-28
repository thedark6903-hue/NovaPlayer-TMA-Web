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

/**
 * Netlify Functions v2 native ESM Web Request/Response handler wrapping Express via serverless-http.
 */
export function createTmaNetlifyWebHandler({ getAdmin, nowFn } = {}) {
  const app = createTmaNetlifyApp({ getAdmin, nowFn });
  const lambdaHandler = serverless(app);

  return async function netlifyV2Handler(req, context = {}) {
    const url = new URL(req.url);
    const headers = {};
    req.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    if (!headers["x-nf-client-connection-ip"] && typeof context?.ip === "string" && context.ip) {
      headers["x-nf-client-connection-ip"] = context.ip;
    }

    const queryStringParameters = {};
    const multiValueQueryStringParameters = {};
    for (const [k, v] of url.searchParams.entries()) {
      queryStringParameters[k] = v;
      if (!multiValueQueryStringParameters[k]) {
        multiValueQueryStringParameters[k] = [];
      }
      multiValueQueryStringParameters[k].push(v);
    }

    const method = (req.method || "GET").toUpperCase();
    let body = null;
    if (method !== "GET" && method !== "HEAD" && req.body !== null && req.body !== undefined) {
      body = await req.text();
    }

    const lambdaEvent = {
      httpMethod: method,
      path: url.pathname,
      rawUrl: req.url,
      rawQuery: url.search.startsWith("?") ? url.search.slice(1) : "",
      headers,
      queryStringParameters,
      multiValueQueryStringParameters,
      body,
      isBase64Encoded: false,
    };

    const result = await lambdaHandler(lambdaEvent, context);
    const responseHeaders = new Headers();
    if (result.headers) {
      for (const [k, v] of Object.entries(result.headers)) {
        if (v !== undefined) {
          responseHeaders.set(k, String(v));
        }
      }
    }
    if (result.multiValueHeaders) {
      for (const [k, values] of Object.entries(result.multiValueHeaders)) {
        if (Array.isArray(values)) {
          responseHeaders.delete(k);
          for (const val of values) {
            responseHeaders.append(k, String(val));
          }
        }
      }
    }

    const responseBody = result.isBase64Encoded
      ? Buffer.from(result.body || "", "base64")
      : (result.body ?? "");

    return new Response(responseBody, {
      status: result.statusCode || 200,
      headers: responseHeaders,
    });
  };
}

let cachedDefaultHandler = null;

export default async function handler(req, context) {
  assertSessionSecretConfigured();
  if (!cachedDefaultHandler) {
    cachedDefaultHandler = createTmaNetlifyWebHandler();
  }
  return cachedDefaultHandler(req, context);
}
