import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDispatcher } from "./dispatcher.js";
import { handleComplaintTicket } from "./handlers/complaints.js";
import { handleSubscriptionTicket } from "./handlers/subscriptionChanges.js";
import { createStore } from "./store.js";
import { createWorldClient, OutageError, redactSecrets } from "./worldClient.js";

async function defaultOnTriagedTicket(ctx) {
  const complaintResult = await handleComplaintTicket(ctx);
  if (complaintResult) return complaintResult;
  return handleSubscriptionTicket(ctx);
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export function createApp(options = {}) {
  const version = options.version ?? process.env.PRODUCT_VERSION ?? "0.0.0";
  const stateDir = options.stateDir ?? process.env.PRODUCT_STATE_DIR ?? path.join(process.cwd(), ".state");
  const store = options.store ?? createStore(stateDir);
  const ownsStore = !options.store;
  const world = options.world ?? createWorldClient(options.worldOptions);
  const deliver = createDispatcher({
    world,
    store,
    onTriagedTicket: options.onTriagedTicket ?? defaultOnTriagedTicket,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { status: "ok", version });
      return;
    }

    if (req.method === "POST" && url.pathname === "/deliver") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { status: "rejected", summary: "Invalid JSON body (FR-1)" });
        return;
      }

      try {
        const result = await deliver(body);
        const safeSummary = redactSecrets(String(result.summary ?? "")).slice(0, 2000);
        sendJson(res, 200, { status: result.status, summary: safeSummary });
      } catch (err) {
        if (err instanceof OutageError) {
          sendJson(res, 503, {
            error: "outage",
            summary: redactSecrets(err.message || "Downstream service unavailable; retry later (NFR-3)").slice(0, 2000),
          });
          return;
        }
        sendJson(res, 503, {
          error: "outage",
          summary: redactSecrets(err?.message || "Unexpected error; retry later (NFR-3)").slice(0, 2000),
        });
      }
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  async function listen(port = Number(process.env.PORT ?? 3000)) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    return server.address();
  }

  async function close() {
    await new Promise((resolve) => server.close(() => resolve()));
    if (ownsStore) {
      store.close();
    }
  }

  return { server, store, world, deliver, listen, close };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const app = createApp();
  app.listen().catch((err) => {
    process.stderr.write(`${redactSecrets(err?.message ?? String(err))}\n`);
    process.exit(1);
  });
  const shutdown = () => {
    app.close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
