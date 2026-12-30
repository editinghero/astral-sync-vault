import test from "node:test";
import assert from "node:assert/strict";

import {
  computeDiffRows,
  computeLineDiff,
  evaluateRemoteRevision,
  filterDiffRows,
  threeWayMerge,
} from "../.test-dist/core.mjs";

test("three-way merge handles clean non-overlapping edits, identical edits, and conflicts", () => {
  const base = ["line 1", "line 2", "line 3", "line 4", "line 5"].join("\n");

  // Clean non-overlapping edits
  const localA = ["line 1 (local)", "line 2", "line 3", "line 4", "line 5"].join("\n");
  const remoteA = ["line 1", "line 2", "line 3", "line 4", "line 5 (remote)"].join("\n");
  const mergedA = threeWayMerge(base, localA, remoteA);
  assert.equal(mergedA.hasConflict, false);
  assert.equal(
    mergedA.mergedText,
    ["line 1 (local)", "line 2", "line 3", "line 4", "line 5 (remote)"].join("\n"),
  );

  // Identical edit on both sides
  const mergedSame = threeWayMerge(base, localA, localA);
  assert.equal(mergedSame.hasConflict, false);
  assert.equal(mergedSame.mergedText, localA);

  // Overlapping conflict
  const localC = ["line 1", "line 2 LOCAL", "line 3", "line 4", "line 5"].join("\n");
  const remoteC = ["line 1", "line 2 REMOTE", "line 3", "line 4", "line 5"].join("\n");
  const mergedC = threeWayMerge(base, localC, remoteC, {
    localLabel: "Phone",
    remoteLabel: "Laptop",
  });
  assert.equal(mergedC.hasConflict, true);
  assert.equal(mergedC.conflictCount, 1);
  assert.ok(mergedC.mergedText.includes("<<<<<<< Phone"));
  assert.ok(mergedC.mergedText.includes(">>>>>>> Laptop"));

  // Diff ops sanity
  const ops = computeLineDiff("a\nb\nc", "a\nB\nc\nd");
  assert.ok(ops.some((o) => o.type === "del" && o.text === "b"));
  assert.ok(ops.some((o) => o.type === "add" && o.text === "B"));
  assert.ok(ops.some((o) => o.type === "add" && o.text === "d"));
});

test("device tracking decides strictly by deviceId + revisionId, never name or clock", () => {
  const settings = {
    device: { deviceId: "dev-A", deviceName: "MyPhone" },
    lastPushedRevisionId: "rev-111",
  };

  // Exact match
  const match = evaluateRemoteRevision(
    {
      v: 1,
      revisionId: "rev-111",
      parentRevisionId: null,
      deviceId: "dev-A",
      deviceName: "RenamedPhone",
      syncedAt: "2026-12-30T00:00:00Z",
      files: {},
      keyring: {},
    },
    settings,
  );
  assert.equal(match.kind, "same-device-match");

  // Same device NAME, different device ID (even older timestamp!)
  const otherDevSameName = evaluateRemoteRevision(
    {
      v: 1,
      revisionId: "rev-111",
      parentRevisionId: null,
      deviceId: "dev-B",
      deviceName: "MyPhone",
      syncedAt: "2020-01-01T00:00:00Z",
      files: {},
      keyring: {},
    },
    settings,
  );
  assert.equal(otherDevSameName.kind, "other-device-or-unknown");
  assert.ok(otherDevSameName.message.includes("Last synced by MyPhone"));

  // Same device ID, unknown revisionId
  const unknownRev = evaluateRemoteRevision(
    {
      v: 1,
      revisionId: "rev-999",
      parentRevisionId: null,
      deviceId: "dev-A",
      deviceName: "MyPhone",
      syncedAt: "2026-12-30T01:00:00Z",
      files: {},
      keyring: {},
    },
    settings,
  );
  assert.equal(unknownRev.kind, "other-device-or-unknown");
});

test("difference table detects all 7 change types, confirmations, and filters", () => {
  const baseManifest = {
    v: 1,
    revisionId: "base-rev",
    parentRevisionId: null,
    deviceId: "dev-A",
    deviceName: "Laptop",
    syncedAt: "2026-12-30T00:00:00Z",
    files: {
      "notes/edited.md": { logicalPath: "notes/edited.md", remoteObjectId: "o1", contentHash: "h-edit-old", plainSize: 200, lockState: "unlocked" },
      "notes/deleted.md": { logicalPath: "notes/deleted.md", remoteObjectId: "o2", contentHash: "h-del", plainSize: 50, lockState: "unlocked" },
      "notes/oldname.md": { logicalPath: "notes/oldname.md", remoteObjectId: "o3", contentHash: "h-ren", plainSize: 40, lockState: "unlocked" },
      "notes/olddir.md": { logicalPath: "notes/olddir.md", remoteObjectId: "o4", contentHash: "h-mov", plainSize: 40, lockState: "unlocked" },
      "notes/lockme.md": { logicalPath: "notes/lockme.md", remoteObjectId: "o5", contentHash: "h-lock-old", plainSize: 50, lockState: "unlocked" },
      "notes/conflict.md": { logicalPath: "notes/conflict.md", remoteObjectId: "o6", contentHash: "h-conf-base", plainSize: 100, lockState: "unlocked" },
    },
    keyring: {},
  };

  const localFiles = {
    "notes/edited.md": { logicalPath: "notes/edited.md", contentHash: "h-edit-old", plainSize: 200, lockState: "unlocked" },
    "notes/deleted.md": { logicalPath: "notes/deleted.md", contentHash: "h-del", plainSize: 50, lockState: "unlocked" },
    "notes/oldname.md": { logicalPath: "notes/oldname.md", contentHash: "h-ren", plainSize: 40, lockState: "unlocked" },
    "notes/olddir.md": { logicalPath: "notes/olddir.md", contentHash: "h-mov", plainSize: 40, lockState: "unlocked" },
    "notes/lockme.md": { logicalPath: "notes/lockme.md", contentHash: "h-lock-new", plainSize: 180, lockState: "locked", lockScopeId: "scope-1" },
    "notes/conflict.md": { logicalPath: "notes/conflict.md", contentHash: "h-conf-local", plainSize: 110, lockState: "unlocked" },
    "local/added.md": { logicalPath: "local/added.md", contentHash: "h-add-l", plainSize: 20, lockState: "unlocked" },
  };

  const remoteManifest = {
    ...baseManifest,
    revisionId: "rem-rev",
    deviceId: "dev-B",
    deviceName: "Phone",
    files: {
      "notes/edited.md": { logicalPath: "notes/edited.md", remoteObjectId: "o1b", contentHash: "h-edit-new", plainSize: 50, lockState: "unlocked" }, // >40% shrink -> confirmation!
      // notes/deleted.md removed remotely
      "notes/newname.md": { logicalPath: "notes/newname.md", remoteObjectId: "o3", contentHash: "h-ren", plainSize: 40, lockState: "unlocked" }, // rename (same folder)
      "archive/newdir.md": { logicalPath: "archive/newdir.md", remoteObjectId: "o4", contentHash: "h-mov", plainSize: 40, lockState: "unlocked" }, // move (diff folder)
      "notes/lockme.md": { logicalPath: "notes/lockme.md", remoteObjectId: "o5", contentHash: "h-lock-old", plainSize: 50, lockState: "unlocked" },
      "notes/conflict.md": { logicalPath: "notes/conflict.md", remoteObjectId: "o6b", contentHash: "h-conf-remote", plainSize: 120, lockState: "unlocked" },
    },
  };

  const rows = computeDiffRows({
    baseManifest,
    localFiles,
    remoteManifest,
    localDeviceId: "dev-A",
    localDeviceName: "Laptop",
  });

  const byPath = new Map(rows.map((r) => [r.logicalPath, r]));
  assert.equal(byPath.get("local/added.md").changeType, "added");
  assert.equal(byPath.get("notes/edited.md").changeType, "edited");
  assert.equal(byPath.get("notes/edited.md").requiresConfirmation, true);
  assert.equal(byPath.get("notes/edited.md").confirmationReason, "large-replacement");
  assert.equal(byPath.get("notes/deleted.md").changeType, "deleted");
  assert.equal(byPath.get("notes/deleted.md").requiresConfirmation, true);
  assert.equal(byPath.get("notes/deleted.md").confirmationReason, "deletion");
  assert.equal(byPath.get("notes/newname.md").changeType, "renamed");
  assert.equal(byPath.get("archive/newdir.md").changeType, "moved");
  assert.equal(byPath.get("notes/lockme.md").changeType, "lock-status-changed");
  assert.equal(byPath.get("notes/conflict.md").changeType, "conflict");

  // Filtering
  assert.equal(filterDiffRows(rows, { notePath: "notes/edited.md" }).length, 1);
  assert.equal(filterDiffRows(rows, { folderPrefix: "archive" }).length, 1);
  assert.equal(filterDiffRows(rows, { folderPrefix: "notes" }).length, 6); // includes notes/olddir.md -> archive/newdir.md via previousPath!
});
