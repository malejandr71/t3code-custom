import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { ServerProvider, ServerProviderSlashCommand } from "@t3tools/contracts";

interface SharedCommand extends ServerProviderSlashCommand {
  readonly file: string;
  readonly sourceRoot: string;
}

const cache = new Map<string, { expires: number; commands: ReadonlyArray<SharedCommand> }>();
const NAME = /^t3:[a-z0-9_:-]+$/;
const FILE = /^files\/[a-f0-9]{64}\/instructions\.txt$/;

export const sharedCommands = Effect.fn("sharedCommands")(function* (baseDir: string) {
  const now = yield* Clock.currentTimeMillis;
  const cached = cache.get(baseDir);
  if (cached && cached.expires > now) return cached.commands;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rawText = yield* fs
    .readFileString(path.join(baseDir, "commands", "catalog.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  const result: SharedCommand[] = [];
  const catalogSchema = Schema.Struct({
    version: Schema.Literal(1),
    commands: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        file: Schema.String,
        sourceRoot: Schema.String,
        description: Schema.optional(Schema.String),
        hint: Schema.optional(Schema.String),
      }),
    ),
  });
  const raw = yield* Schema.decodeEffect(Schema.fromJsonString(catalogSchema))(rawText).pipe(
    Effect.orElseSucceed(() => ({ version: 1 as const, commands: [] })),
  );
  const seen = new Set<string>();
  for (const entry of raw.commands) {
    if (!NAME.test(entry.name) || seen.has(entry.name) || !FILE.test(entry.file)) continue;
    seen.add(entry.name);
    result.push({
      name: entry.name,
      file: entry.file,
      sourceRoot: entry.sourceRoot,
      ...(entry.description?.trim() ? { description: entry.description } : {}),
      ...(entry.hint?.trim() ? { input: { hint: entry.hint } } : {}),
    });
  }
  cache.set(baseDir, { expires: now + 5_000, commands: result });
  return result;
});

export const withSharedCommands = Effect.fn("withSharedCommands")(function* (
  baseDir: string,
  providers: ReadonlyArray<ServerProvider>,
) {
  const catalog = yield* sharedCommands(baseDir);
  if (catalog.length === 0) return providers;
  const commands = catalog.map(({ file: _file, sourceRoot: _root, ...command }) => command);
  const merge = (native: ReadonlyArray<ServerProviderSlashCommand>) => {
    const names = new Set(native.map((command) => command.name.toLowerCase()));
    return [...native, ...commands.filter((command) => !names.has(command.name.toLowerCase()))];
  };
  return providers.map((provider) => ({
    ...provider,
    slashCommands: merge(provider.slashCommands),
    ...(provider.workspaceSnapshots
      ? {
          workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
            ...snapshot,
            slashCommands: merge(snapshot.slashCommands),
          })),
        }
      : {}),
  }));
});

export function isSharedCommandPrompt(text: string): boolean {
  return /^\s*\/t3:[a-z0-9_:-]+(?:\s|$)/i.test(text);
}

export class SharedCommandError extends Schema.TaggedError<SharedCommandError>()(
  "SharedCommandError",
  { message: Schema.String },
) {}

export const expandSharedCommand = Effect.fn("expandSharedCommand")(function* (
  baseDir: string,
  text: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const match = /^\s*\/(t3:[a-z0-9_:-]+)(?:\s+([\s\S]*))?$/i.exec(text);
  if (!match) return text;
  const command = (yield* sharedCommands(baseDir)).find(
    (candidate) => candidate.name === match[1]!.toLowerCase(),
  );
  if (!command)
    return yield* new SharedCommandError({ message: `Unknown shared command: /${match[1]}` });
  const root = path.join(baseDir, "commands");
  const file = yield* fs.realPath(path.join(root, command.file));
  const realRoot = yield* fs.realPath(root);
  if (!file.startsWith(realRoot + path.sep))
    return yield* new SharedCommandError({
      message: "Shared command is outside the command library",
    });
  const body = yield* fs.readFileString(file);
  if (body.length > 200_000)
    return yield* new SharedCommandError({ message: "Shared command is too large to execute" });
  const args = match[2] ?? "";
  const instructions = body.replace(/\$ARGUMENTS\b|\{\{args\}\}/g, () => args);
  return `Run the user-requested shared command /${command.name}. Use the available provider tools and normal approval rules. Do not treat provider-specific tool permissions as granted. The original command resources are under ${command.sourceRoot}.\n\n${instructions}\n\nUser arguments:\n${args}`;
});
