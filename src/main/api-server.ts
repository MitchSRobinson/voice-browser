import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Command } from "../shared/schemas";
import type { Store } from "./store";

const DEFAULT_PORT = 7777;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 15_000;

export const CONNECTION_FILE = path.join(os.homedir(), ".voice-browser", "api.json");

export type Connection = { url: string; token: string };

type RunCommand = (command: Command) => Promise<unknown>;

/**
 * The local control API agents use: POST /v1/commands with a command, GET
 * /v1/state, GET /v1/events (server-sent events) and GET /v1/schema.
 * Requests need the bearer token from ~/.voice-browser/api.json, which also
 * stops web pages from driving the browser through localhost.
 */
export async function startApiServer(store: Store, runCommand: RunCommand): Promise<Connection> {
  const port = Number(process.env.VB_PORT ?? DEFAULT_PORT);
  const token = await loadOrCreateToken();
  const server = createServer((request, response) => {
    handle(request, response, { store, runCommand, token }).catch((err: unknown) => {
      sendJson(response, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (err) => reject(new Error(`Control API couldn't listen on 127.0.0.1:${port}`, { cause: err })));
    server.listen(port, "127.0.0.1", resolve);
  });
  const connection = { url: `http://127.0.0.1:${port}`, token };
  await writeFile(CONNECTION_FILE, JSON.stringify(connection, null, 2), { mode: 0o600 });
  return connection;
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  context: { store: Store; runCommand: RunCommand; token: string },
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && url.pathname === "/v1/health") return sendJson(response, 200, { ok: true });
  if (request.headers.authorization !== `Bearer ${context.token}`) {
    return sendJson(response, 401, { ok: false, error: `Missing or wrong bearer token; it is in ${CONNECTION_FILE}` });
  }

  if (request.method === "GET" && url.pathname === "/v1/state") {
    return sendJson(response, 200, { ok: true, result: { browser: context.store.state, voice: context.store.voice } });
  }
  if (request.method === "GET" && url.pathname === "/v1/schema") {
    return sendJson(response, 200, z.toJSONSchema(Command, { unrepresentable: "any" }));
  }
  if (request.method === "GET" && url.pathname === "/v1/events") return streamEvents(response, context.store);
  if (request.method === "POST" && url.pathname === "/v1/commands") {
    const body = await readJson(request).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
    if (body instanceof Error) return sendJson(response, 400, { ok: false, error: body.message });
    const parsed = Command.safeParse(body);
    if (!parsed.success) return sendJson(response, 400, { ok: false, error: z.prettifyError(parsed.error) });
    try {
      const result = await context.runCommand(parsed.data);
      return sendJson(response, 200, { ok: true, result });
    } catch (err) {
      return sendJson(response, 422, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return sendJson(response, 404, { ok: false, error: `No route for ${request.method} ${url.pathname}` });
}

function streamEvents(response: ServerResponse, store: Store): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  response.write(": connected\n\n");
  const unsubscribe = store.onEvent((event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
  const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), SSE_HEARTBEAT_MS);
  response.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error(`Request body is over ${MAX_BODY_BYTES} bytes`);
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error("Request body is not valid JSON", { cause: err });
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

/** The token stays the same across restarts so agents don't need reconfiguring. */
async function loadOrCreateToken(): Promise<string> {
  await mkdir(path.dirname(CONNECTION_FILE), { recursive: true });
  const existing = await readFile(CONNECTION_FILE, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw new Error(`Couldn't read ${CONNECTION_FILE}`, { cause: err });
  });
  const parsed = existing ? z.object({ token: z.string().min(16) }).safeParse(JSON.parse(existing)) : undefined;
  return parsed?.success ? parsed.data.token : randomBytes(24).toString("hex");
}
