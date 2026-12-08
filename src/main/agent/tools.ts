import { z } from "zod";
import { Command, type CommandType } from "../../shared/schemas";
import type { Tool } from "./openrouter";

/** The assistant doesn't call itself, and it reports its own status. */
const EXCLUDED: ReadonlySet<CommandType> = new Set(["agent.ask", "voice.status"]);
/** Smaller screenshots are quicker to send and plenty for reading a page. */
const AGENT_SCREENSHOT_WIDTH_PX = 1280;

export type ToolCatalog = { tools: Tool[]; toCommand: (name: string, args: string) => Command };

/** One tool per command, generated from the command schemas so the two can't drift apart. */
export function buildToolCatalog(): ToolCatalog {
  const typesByName = new Map<string, CommandType>();
  const tools = Command.options.flatMap((option): Tool[] => {
    const type = option.shape.type.value;
    if (EXCLUDED.has(type)) return [];
    const name = type.replaceAll(".", "_");
    typesByName.set(name, type);
    const { $schema: _, description, properties, required, ...rest } = toJsonSchema(option);
    const { type: _type, ...parameters } = properties;
    return [
      {
        type: "function",
        function: {
          name,
          description: description ?? type,
          parameters: { ...rest, properties: parameters, required: required.filter((key) => key !== "type") },
        },
      },
    ];
  });

  const toCommand = (name: string, args: string): Command => {
    const type = typesByName.get(name);
    if (!type) throw new Error(`There's no tool called ${name}`);
    const parsedArgs = parseArgs(args);
    const withDefaults =
      (type === "page.screenshot" || type === "window.screenshot") && parsedArgs.maxWidth === undefined
        ? { ...parsedArgs, maxWidth: AGENT_SCREENSHOT_WIDTH_PX }
        : parsedArgs;
    const parsed = Command.safeParse({ ...withDefaults, type });
    if (!parsed.success) throw new Error(`Invalid arguments for ${name}:\n${z.prettifyError(parsed.error)}`);
    return parsed.data;
  };
  return { tools, toCommand };
}

const ObjectSchema = z.looseObject({
  $schema: z.string().optional(),
  description: z.string().optional(),
  properties: z.record(z.string(), z.unknown()),
  required: z.array(z.string()).default([]),
});

function toJsonSchema(option: z.ZodType): z.infer<typeof ObjectSchema> {
  return ObjectSchema.parse(z.toJSONSchema(option, { unrepresentable: "any" }));
}

function parseArgs(args: string): Record<string, unknown> {
  if (!args.trim()) return {};
  const parsed = z.record(z.string(), z.unknown()).safeParse(JSON.parse(args));
  if (!parsed.success) throw new Error("Tool arguments must be a JSON object");
  return parsed.data;
}
