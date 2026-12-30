import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("production bundle, manifest, versions.json, and mobile safety checks", () => {
  const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
  const versions = JSON.parse(fs.readFileSync("versions.json", "utf8"));
  assert.equal(manifest.id, "astralsync");
  assert.match(manifest.id, /^[a-z0-9-]+$/);
  assert.equal(manifest.isDesktopOnly, false);
  assert.ok(manifest.description.length <= 250);
  assert.ok(manifest.description.endsWith("."));
  assert.equal(versions[manifest.version], manifest.minAppVersion);

  const bundle = fs.readFileSync("main.js", "utf8");
  assert.ok(bundle.length > 50_000, "Bundle should include libsodium-wrappers-sumo");
  assert.equal(/require\(["'](?:node:)?(?:fs|child_process|net|tls|http|https)["']\)/.test(bundle), false);
  assert.ok(bundle.includes("libsodium-wrappers-sumo"));
  assert.ok(bundle.includes("drive.file"));
  // Zero emoji characters in UI strings inside bundled main.js
  assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(bundle), false);
});
