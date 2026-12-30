import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { builtinModules } from "node:module";

const prod = process.argv[2] === "production";

const shimNodeBuiltinsPlugin = {
  name: "shim-node-builtins-for-mobile",
  setup(build) {
    const builtins = new Set([
      ...builtinModules,
      ...builtinModules.map((m) => `node:${m}`),
    ]);
    build.onResolve({ filter: /.*/ }, (args) => {
      if (builtins.has(args.path) && args.importer.includes("libsodium")) {
        return { path: args.path, namespace: "empty-node-shim" };
      }
      return null;
    });
    build.onLoad({ filter: /.*/, namespace: "empty-node-shim" }, () => ({
      contents: "export default {}; export const randomBytes = undefined;",
      loader: "js",
    }));
  },
};

const banner = `/*
 * AstralSync v0.1.10 (MIT License)
 * Bundles libsodium-wrappers-sumo (ISC License, Frank Denis).
 */`;

const ctx = await esbuild.context({
  banner: { js: banner },
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    ...builtinModules,
    ...builtinModules.map((m) => `node:${m}`),
  ],
  format: "cjs",
  platform: "browser",
  target: "es2022",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  minify: prod,
  outfile: "main.js",
  plugins: [shimNodeBuiltinsPlugin],
});

if (prod) {
  await ctx.rebuild();
  await ctx.dispose();
  const stat = fs.statSync(path.resolve("main.js"));
  console.log(`Built main.js (${(stat.size / 1024).toFixed(1)} KiB)`);
} else {
  await ctx.watch();
}
