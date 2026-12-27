import { build, transform } from "esbuild";
import { chmod, readFile, readdir, writeFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const sdk = "@earendil-works/pi-coding-agent";
const ai = "@earendil-works/pi-ai";
const tui = "@earendil-works/pi-tui";
const roots = new Map([sdk, ai, tui].map(name => [name, dirname(fileURLToPath(import.meta.resolve(name)))]));
const root = name => roots.get(name);

// Pi ships its own shrinkwrap. Only combine identical packages. A second TUI would
// have independent keybindings and a second provider registry would lose cleanups.
const manifest = async file => JSON.parse(await readFile(file, "utf8"));
const aliases = [ai, tui, "typebox"];
for (const name of aliases) {
  const local = await manifest(findPackageJSON(name, import.meta.url));
  const nested = await manifest(findPackageJSON(name, import.meta.resolve(sdk)));
  if (local.version !== nested.version) throw new Error("Review Pi dependency versions before bundling " + name);
}

const piModules = {
  name: "pi-node-modules",
  setup(builder) {
    // The SDK imports jiti/static for Bun. Node's jiti entry has the same factory
    // and loads Babel only if a TypeScript transform is actually requested.
    builder.onResolve({ filter: /^jiti\/static$/ }, () => ({ path: "jiti", namespace: "pi-node" }));
    builder.onLoad({ filter: /.*/, namespace: "pi-node" }, () => ({
      contents: `import { createRequire } from "node:module";
        export const { createJiti } = createRequire(import.meta.resolve("${sdk}"))("jiti");`,
    }));

    // Leave provider SDKs at their installed URLs. Their own loading rules, native
    // dependencies, and optional imports must work on every supported platform.
    builder.onResolve({ filter: /\.js$/ }, args => {
      if (args.kind !== "dynamic-import" || !args.importer.startsWith(root(ai))) return;
      const file = resolve(args.resolveDir, args.path);
      const specifier = ai + "/" + relative(root(ai), file).replaceAll("\\", "/").slice(0, -3);
      if (fileURLToPath(import.meta.resolve(specifier)) !== file) throw new Error("Unexpected Pi API " + specifier);
      return { path: specifier, external: true };
    });

    builder.onLoad({ filter: /[\\/]pi-(?:coding-agent|ai|tui)[\\/]dist[\\/].*\.js$/ }, async ({ path }) => {
      const name = [sdk, ai, tui].find(pkg => path.startsWith(root(pkg)));
      if (!name) return;
      const file = relative(root(name), path).replaceAll("\\", "/");
      const url = `new URL(${JSON.stringify(file)}, import.meta.resolve("${name}")).href`;
      const code = await readFile(path, "utf8");
      // Keep the real module for the WASM loader, variable OAuth/Bedrock imports,
      // and the session cleanup registry shared with dynamically loaded providers.
      if (file === "utils/photon.js" || file === "session-resources.js" || (name === ai && code.includes("import.meta.url"))) {
        const exports = Object.keys(await import(pathToFileURL(path).href));
        return { contents: `export const { ${exports.join(", ")} } = await import(${url});` };
      }
      if (!code.includes("import.meta.url")) return;
      // Preserve the original base for theme files, native keyboard/clipboard helpers,
      // worker threads and extension module resolution. Never embed a build-machine path.
      const define = { "import.meta.url": "moduleUrl", "import.meta.resolve": "moduleResolve" };
      const transformed = await transform(code, { define, format: "esm", target: "node22.19" });
      const resolver = code.includes("import.meta.resolve")
        ? 'import { createJiti as jiti } from "jiti/static"; const moduleResolve = id => jiti(moduleUrl).esmResolve(id);'
        : "";
      return { contents: `const moduleUrl = ${url};\n${resolver}\n${transformed.code}` };
    });
  },
};

// Only the executable is bundled. The typed SDK entry keeps native ESM identity
// for callers that supply their own Pi sessions and model runtimes.
const { metafile } = await build({
  entryPoints: ["src/cli.ts"],
  outdir: "dist",
  chunkNames: "chunks/[name]-[hash]",
  platform: "node",
  target: "node22.19",
  format: "esm",
  bundle: true,
  splitting: true,
  sourcemap: true,
  sourcesContent: false,
  minifyWhitespace: true,
  minifySyntax: true,
  legalComments: "linked",
  metafile: true,
  alias: Object.fromEntries(aliases.map(name => [name, name])),
  external: ["proper-lockfile"],
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  plugins: [piModules],
});

// esbuild preserves legal comments, but a number of packages put their notice
// only in a separate license file. Include those notices in the published tarball.
const packageDirs = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (match) packageDirs.add(match[1]);
}
const notices = [];
for (const dir of [...packageDirs].sort()) {
  const { name, version } = await manifest(join(dir, "package.json"));
  const licenses = (await readdir(dir)).filter(f => /^(licen[cs]e|notice|copying)\b/i.test(f));
  // Pi 0.84.1 has a shared MIT license at the upstream repository root.
  const files = name.startsWith("@earendil-works/") ? ["scripts/licenses/pi-MIT.txt"] : licenses.map(f => join(dir, f));
  if (!files.length) throw new Error("Missing license for " + name);
  notices.push(name + " " + version, ...await Promise.all(files.map(file => readFile(file, "utf8"))));
}
await writeFile("dist/THIRD-PARTY-NOTICES.txt", notices.join("\n\n"));
await chmod("dist/cli.js", 0o755);
