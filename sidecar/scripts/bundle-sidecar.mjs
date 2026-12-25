import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarRoot = path.resolve(__dirname, "..");
const distDir = path.join(sidecarRoot, "dist");
const outFile = path.join(distDir, "server.mjs");

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle server.ts + pure-JS deps into dist/server.mjs, leaving native better-sqlite3 external
await esbuild.build({
  entryPoints: [path.join(sidecarRoot, "orchestrator", "server.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  external: ["better-sqlite3"],
  banner: {
    js: "import { createRequire as __mlCreateRequire } from 'node:module'; const require = __mlCreateRequire(import.meta.url);",
  },
  outfile: outFile,
});

// 1b. Bundle standalone MCP server (magiclight-mcp-server.ts -> dist/mcp-server.mjs)
const mcpOutFile = path.join(distDir, "mcp-server.mjs");
await esbuild.build({
  entryPoints: [path.join(sidecarRoot, "mcp", "magiclight-mcp-server.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  banner: {
    js: "import { createRequire as __mlCreateRequire } from 'node:module'; const require = __mlCreateRequire(import.meta.url);",
  },
  outfile: mcpOutFile,
});

// 2. Copy schema.sql alongside server.mjs (db.ts resolves __dirname/schema.sql)
fs.copyFileSync(
  path.join(sidecarRoot, "orchestrator", "schema.sql"),
  path.join(distDir, "schema.sql"),
);

// 2b. Copy read-only runtime config JSONs & Seedance skill templates into dist/
const distConfigDir = path.join(distDir, "config");
fs.mkdirSync(distConfigDir, { recursive: true });
for (const cfgFile of ["creative_categories.json", "model_profiles.json"]) {
  const srcCfg = path.join(sidecarRoot, "config", cfgFile);
  if (fs.existsSync(srcCfg)) {
    fs.copyFileSync(srcCfg, path.join(distConfigDir, cfgFile));
  }
}

const repoRoot = path.resolve(sidecarRoot, "..");
const srcSkillDir = path.join(repoRoot, "skills", "script-to-seedance-25-multi");
const distSkillDir = path.join(distDir, "skills", "script-to-seedance-25-multi");
if (fs.existsSync(srcSkillDir)) {
  fs.cpSync(srcSkillDir, distSkillDir, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== ".git" && base !== "__pycache__";
    },
  });
}

// 3. Copy better-sqlite3 and its runtime dependencies into dist/node_modules (dereferencing pnpm symlinks)
const distNodeModules = path.join(distDir, "node_modules");
fs.mkdirSync(distNodeModules, { recursive: true });

const copied = new Set();
function copyPackageTree(pkgName, fromJsonPath) {
  if (copied.has(pkgName)) return;
  const req = createRequire(fromJsonPath);
  const pkgJsonPath = req.resolve(`${pkgName}/package.json`);
  const pkgDir = path.dirname(pkgJsonPath);
  const pkgMeta = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));

  const destDir = path.join(distNodeModules, ...pkgName.split("/"));
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(pkgDir, destDir, {
    recursive: true,
    dereference: true,
    filter: (src) => path.basename(src) !== ".git",
  });
  copied.add(pkgName);

  const deps = Object.keys(pkgMeta.dependencies || {});
  for (const dep of deps) {
    copyPackageTree(dep, pkgJsonPath);
  }
}

copyPackageTree("better-sqlite3", path.join(sidecarRoot, "package.json"));

// 4. Copy the exact Node.js runtime matching better-sqlite3's compiled ABI
const nodeBinName = process.platform === "win32" ? "node.exe" : "node";
const destNodeBin = path.join(distDir, nodeBinName);
fs.copyFileSync(process.execPath, destNodeBin);
if (process.platform !== "win32") {
  fs.chmodSync(destNodeBin, 0o755);
}

console.log(
  `[bundle-sidecar] Ready: dist/server.mjs + dist/mcp-server.mjs + schema.sql + ${nodeBinName} + ${copied.size} native runtime package(s): ${[...copied].join(", ")}`,
);
