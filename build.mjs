import { build } from "esbuild";
import { cp, mkdir, chmod } from "node:fs/promises";

const common = { bundle: true, sourcemap: "linked", target: "es2023", logLevel: "warning" };

await mkdir("dist/renderer", { recursive: true });
await Promise.all([
  build({ ...common, entryPoints: ["src/main/main.ts"], outfile: "dist/main.js", platform: "node", format: "cjs", external: ["electron"] }),
  build({ ...common, entryPoints: ["src/preload/preload.ts"], outfile: "dist/preload.js", platform: "node", format: "cjs", external: ["electron"] }),
  build({ ...common, entryPoints: ["src/renderer/app.ts"], outfile: "dist/renderer/app.js", platform: "browser", format: "iife" }),
  build({
    ...common,
    entryPoints: ["src/cli/cli.ts"],
    outfile: "dist/cli.js",
    platform: "node",
    format: "cjs",
    banner: { js: "#!/usr/bin/env node" },
  }),
  cp("src/renderer/index.html", "dist/renderer/index.html"),
  cp("src/renderer/styles.css", "dist/renderer/styles.css"),
]);
await chmod("dist/cli.js", 0o755);
