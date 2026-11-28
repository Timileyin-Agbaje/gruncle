import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gateway } from "./gateway.ts";

const PORT = Number(process.env.PORT ?? 8080);

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") {
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: "not found" });
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error("request failed:", err);
    if (!res.headersSent) send(res, 500, { error: "internal error" });
  });
});

// Fail fast if either connector is missing, before accepting requests.
try {
  const gw = await gateway();
  console.log(`gateway ok: github=${gw.github} anthropic=${gw.anthropic}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

server.listen(PORT, () => console.log(`gruncle listening on :${PORT}`));

// Exit cleanly on SIGTERM/SIGINT (Sprite sleep or `services stop`) so the service is
// recorded as stopped, not failed, and the proxy can start it again on the next request.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
