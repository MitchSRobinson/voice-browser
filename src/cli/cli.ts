import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

const CONNECTION_FILE = path.join(os.homedir(), ".voice-browser", "api.json");
const Connection = z.object({ url: z.string(), token: z.string() });
type Connection = z.infer<typeof Connection>;

const USAGE = `vb: drive Voice Browser from the terminal or an agent.

  vb <command.type> [key=value ...]   run a command; values are JSON when they parse, else strings
  vb run '<json>'                     run a command given as JSON (or - to read it from stdin)
  vb state                            print groups, pages and voice status
  vb events                           stream events (one JSON object per line)
  vb schema                           print the JSON Schema of every command
  vb screenshot [file.png] [key=value ...]  save the focused (or pageId=) page as a PNG; window=true for the whole window

Examples:
  vb page.open url=bbc.co.uk
  vb page.open url=https://example.com placement='{"type":"split","side":"right"}'
  vb page.snapshot
  vb page.click ref=e12
  vb page.type ref=e4 text="hello world" submit=true
  vb voice.status state=listening
  vb transcript.append pageId=p1234abcd speaker=Alex text="Shall we start?"

Connection details come from ${CONNECTION_FILE}, or VB_URL and VB_TOKEN.`;

async function main(argv: string[]): Promise<void> {
  const [verb, ...rest] = argv;
  if (!verb || verb === "help" || verb === "--help" || verb === "-h") {
    console.log(USAGE);
    return;
  }
  const connection = await loadConnection();
  switch (verb) {
    case "state":
      return print(await request(connection, "GET", "/v1/state"));
    case "schema":
      return print(await request(connection, "GET", "/v1/schema"));
    case "events":
      return streamEvents(connection);
    case "run":
      return print(await runCommand(connection, rest[0] === "-" || rest[0] === undefined ? await readStdin() : rest[0]));
    case "screenshot": {
      const isFileArg = rest[0] !== undefined && !rest[0].includes("=");
      const file = isFileArg && rest[0] ? rest[0] : `vb-screenshot-${Date.now()}.png`;
      const { window: isWholeWindow, ...args } = parseArgs(isFileArg ? rest.slice(1) : rest);
      const type = isWholeWindow === true ? "window.screenshot" : "page.screenshot";
      const result = Screenshot.parse(await runCommand(connection, JSON.stringify({ ...args, type })));
      await writeFile(file, Buffer.from(result.base64, "base64"));
      console.log(`${path.resolve(file)} (${result.width}×${result.height})`);
      return;
    }
    default:
      return print(await runCommand(connection, JSON.stringify({ ...parseArgs(rest), type: verb })));
  }
}

const Envelope = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: z.unknown().optional() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
const Screenshot = z.object({ base64: z.string(), width: z.number(), height: z.number() });

async function loadConnection(): Promise<Connection> {
  const { VB_URL: url, VB_TOKEN: token } = process.env;
  if (url && token) return { url, token };
  const raw = await readFile(CONNECTION_FILE, "utf8").catch((err: unknown) => {
    throw new Error(`Couldn't read ${CONNECTION_FILE}. Is Voice Browser running?`, { cause: err });
  });
  return Connection.parse(JSON.parse(raw));
}

function parseArgs(args: string[]): Record<string, unknown> {
  return Object.fromEntries(
    args.map((arg) => {
      const separator = arg.indexOf("=");
      if (separator < 1) throw new Error(`Expected key=value, got "${arg}"`);
      const key = arg.slice(0, separator);
      const value = arg.slice(separator + 1);
      return [key, parseValue(value)];
    }),
  );
}

/** Numbers, booleans, objects and arrays are JSON; anything else is a plain string. */
function parseValue(value: string): unknown {
  if (!/^[\d[{"-]|^(true|false|null)$/.test(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

async function runCommand(connection: Connection, body: string): Promise<unknown> {
  return request(connection, "POST", "/v1/commands", body);
}

async function request(connection: Connection, method: "GET" | "POST", route: string, body?: string): Promise<unknown> {
  const response = await fetch(`${connection.url}${route}`, {
    method,
    headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json" },
    body,
  }).catch((err: unknown) => {
    throw new Error(`Couldn't reach Voice Browser at ${connection.url}. Is it running?`, { cause: err });
  });
  const json: unknown = await response.json();
  const envelope = Envelope.safeParse(json);
  if (!envelope.success) return json;
  if (!envelope.data.ok) throw new Error(envelope.data.error);
  return envelope.data.result;
}

async function streamEvents(connection: Connection): Promise<void> {
  const response = await fetch(`${connection.url}/v1/events`, {
    headers: { authorization: `Bearer ${connection.token}` },
  });
  if (!response.ok || !response.body) throw new Error(`Event stream failed with HTTP ${response.status}`);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const messages = buffer.split("\n\n");
    buffer = messages.pop() ?? "";
    for (const message of messages) {
      const data = message.split("\n").find((line) => line.startsWith("data: "));
      if (data) console.log(data.slice("data: ".length));
    }
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function print(value: unknown): void {
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

main(process.argv.slice(2)).catch((err: unknown) => {
  console.error(`vb: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
