import test from "node:test";
import assert from "node:assert/strict";
import { GoogleDriveSyncProvider } from "../.test-dist/core.mjs";

async function createdFolder(settings) {
  const names = [];
  const provider = new GoogleDriveSyncProvider(() => settings, async () => {}, async (req) => {
    if (req.method === "POST") names.push(JSON.parse(req.body).name);
    const text = JSON.stringify(req.method === "POST" ? { id: "new" } : { files: [], id: settings.rootFolderId });
    return { status: 200, headers: {}, text, arrayBuffer: new ArrayBuffer(0) };
  });
  const { folderId } = await provider.testConnection();
  return { names, folderId };
}

const base = () => ({ clientId: "c", accessToken: "a", refreshToken: "", tokenExpiresAt: 0, rootFolderId: "" });

test("uses the default folder when no name is set", async () => {
  assert.deepEqual((await createdFolder(base())).names, ["AstralSyncVault"]);
});

test("uses a custom folder name", async () => {
  assert.deepEqual((await createdFolder({ ...base(), folderName: " Work " })).names, ["Work"]);
});

test("keeps an existing vault's cached folder", async () => {
  const res = await createdFolder({ ...base(), rootFolderId: "old" });
  assert.deepEqual(res, { names: [], folderId: "old" });
});
