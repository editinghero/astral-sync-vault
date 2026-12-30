import {
  LARGE_REPLACEMENT_DROP_RATIO,
  type AstralSyncSettings,
  type ChangeType,
  type DiffAction,
  type DiffRow,
  type LocalFileSnapshot,
  type SyncManifest,
} from "../types";
import { getBaseName, getParentFolder } from "../crypto/encoding";

export type RemoteRevisionCheckResult =
  | { kind: "initial"; message: string }
  | { kind: "same-device-match"; message: string }
  | { kind: "other-device-or-unknown"; message: string; syncedBy: string; syncedAt: string };

/**
 * Evaluates who made the latest remote sync strictly using revisionId and deviceId
 * (never device name or wall clock alone).
 */
export function evaluateRemoteRevision(
  remoteManifest: SyncManifest | null,
  settings: Pick<AstralSyncSettings, "device" | "lastPushedRevisionId">,
): RemoteRevisionCheckResult {
  if (!remoteManifest) {
    return {
      kind: "initial",
      message: "No remote sync revision yet.",
    };
  }
  const sameDevice = remoteManifest.deviceId === settings.device.deviceId;
  const knownMatchingRevision =
    settings.lastPushedRevisionId !== null &&
    remoteManifest.revisionId === settings.lastPushedRevisionId;

  if (sameDevice && knownMatchingRevision) {
    return {
      kind: "same-device-match",
      message: "Remote matches the last revision pushed by this device.",
    };
  }

  const label = remoteManifest.deviceName || remoteManifest.deviceId.slice(0, 8);
  return {
    kind: "other-device-or-unknown",
    message: `Last synced by ${label} at ${remoteManifest.syncedAt}`,
    syncedBy: label,
    syncedAt: remoteManifest.syncedAt,
  };
}

function isLargeReplacement(oldSize: number, newSize: number): boolean {
  if (oldSize < 64) return false;
  return newSize < oldSize * (1 - LARGE_REPLACEMENT_DROP_RATIO);
}

function buildActions(changeType: ChangeType, isLocked: boolean): DiffAction[] {
  if (changeType === "conflict") {
    return isLocked
      ? ["keep-local", "use-remote", "keep-both"]
      : ["view-diff", "keep-local", "use-remote", "merge", "keep-both"];
  }
  if (changeType === "deleted") {
    return ["keep-local", "use-remote"];
  }
  if (isLocked) {
    return ["keep-local", "use-remote", "keep-both"];
  }
  return ["view-diff", "keep-local", "use-remote", "keep-both"];
}

export function buildConflictCopyPath(
  logicalPath: string,
  deviceName: string,
  revisionId: string,
): string {
  const safeDev = deviceName.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 16) || "device";
  const shortRev = revisionId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "rev";
  const folder = getParentFolder(logicalPath);
  const base = getBaseName(logicalPath);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  const fileName = `${stem}.conflict-${safeDev}-${shortRev}${ext}`;
  return folder ? `${folder}/${fileName}` : fileName;
}

export interface ComputeDiffOptions {
  baseManifest: SyncManifest | null;
  localFiles: Record<string, LocalFileSnapshot>;
  remoteManifest: SyncManifest | null;
  localDeviceId: string;
  localDeviceName: string;
}

export function computeDiffRows(opts: ComputeDiffOptions): DiffRow[] {
  // When remoteManifest is null (empty/uninitialized provider), ignore any stale
  // baseManifest so local files appear as unpushed additions, never deletions/conflicts.
  const baseFiles = opts.remoteManifest ? (opts.baseManifest?.files ?? {}) : {};
  const remoteFiles = opts.remoteManifest?.files ?? {};
  const localFiles = opts.localFiles;

  const syncedBy = opts.remoteManifest
    ? opts.remoteManifest.deviceId === opts.localDeviceId
      ? `${opts.localDeviceName} (this device)`
      : opts.remoteManifest.deviceName || opts.remoteManifest.deviceId.slice(0, 8)
    : "none";
  const syncedAt = opts.remoteManifest?.syncedAt ?? "never";

  const allPaths = new Set<string>([
    ...Object.keys(baseFiles),
    ...Object.keys(localFiles),
    ...Object.keys(remoteFiles),
  ]);

  const rows: DiffRow[] = [];

  for (const path of Array.from(allPaths).sort()) {
    const base = baseFiles[path];
    const local = localFiles[path];
    const remote = remoteFiles[path];

    const isLocked =
      local?.lockState === "locked" ||
      remote?.lockState === "locked" ||
      base?.lockState === "locked";
    const lockScopeId = local?.lockScopeId ?? remote?.lockScopeId ?? base?.lockScopeId;

    const localChanged = base
      ? !local ||
        local.contentHash !== base.contentHash ||
        local.lockState !== base.lockState ||
        local.lockScopeId !== base.lockScopeId
      : Boolean(local);

    // When the remote has no manifest yet (empty/uninitialized provider), nothing on
    // the remote has been deleted or conflicted — local files are simply unpushed.
    const remoteChanged = !opts.remoteManifest
      ? false
      : base
        ? !remote ||
          remote.contentHash !== base.contentHash ||
          remote.lockState !== base.lockState ||
          remote.lockScopeId !== base.lockScopeId
        : Boolean(remote);

    // Identical on both local and remote right now -> no difference!
    if (
      local &&
      remote &&
      local.contentHash === remote.contentHash &&
      local.lockState === remote.lockState &&
      local.lockScopeId === remote.lockScopeId
    ) {
      continue;
    }
    if (!local && !remote) {
      continue;
    }

    let changeType: ChangeType;
    let localStatus = local ? "unchanged" : "missing";
    let remoteStatus = remote ? "unchanged" : "missing";
    let requiresConfirmation = false;
    let confirmationReason: "deletion" | "large-replacement" | undefined;

    if (localChanged && remoteChanged) {
      changeType = "conflict";
      localStatus = !local
        ? "deleted"
        : !base
          ? "added"
          : local.lockState !== base.lockState
            ? `lock:${local.lockState}`
            : "edited";
      remoteStatus = !remote
        ? "deleted"
        : !base
          ? "added"
          : remote.lockState !== base.lockState
            ? `lock:${remote.lockState}`
            : "edited";
      if (!remote || !local) {
        requiresConfirmation = true;
        confirmationReason = "deletion";
      } else if (isLargeReplacement(local.plainSize, remote.plainSize)) {
        requiresConfirmation = true;
        confirmationReason = "large-replacement";
      }
    } else if (!base && local && !remote) {
      changeType = "added";
      localStatus = "added";
      remoteStatus = "absent";
    } else if (!base && !local && remote) {
      changeType = "added";
      localStatus = "absent";
      remoteStatus = "added";
    } else if (base && !local && remote) {
      changeType = "deleted";
      localStatus = "deleted";
      remoteStatus = "present";
      requiresConfirmation = true;
      confirmationReason = "deletion";
    } else if (base && local && !remote) {
      changeType = "deleted";
      localStatus = "present";
      remoteStatus = "deleted";
      requiresConfirmation = true;
      confirmationReason = "deletion";
    } else if (localChanged && local) {
      const lockFlip =
        Boolean(base) &&
        (local.lockState !== base?.lockState || local.lockScopeId !== base?.lockScopeId);
      changeType = lockFlip ? "lock-status-changed" : "edited";
      localStatus = lockFlip ? `lock:${local.lockState}` : "edited";
      remoteStatus = base && lockFlip ? `lock:${base.lockState}` : "unchanged";
    } else if (remote) {
      const lockFlip =
        Boolean(base) &&
        (remote.lockState !== base?.lockState || remote.lockScopeId !== base?.lockScopeId);
      changeType = lockFlip ? "lock-status-changed" : "edited";
      localStatus = base && lockFlip ? `lock:${base.lockState}` : "unchanged";
      remoteStatus = lockFlip ? `lock:${remote.lockState}` : "edited";
      if (
        !lockFlip &&
        local &&
        isLargeReplacement(local.plainSize, remote.plainSize)
      ) {
        requiresConfirmation = true;
        confirmationReason = "large-replacement";
      }
    } else {
      continue;
    }

    rows.push({
      id: path,
      logicalPath: path,
      itemName: getBaseName(path),
      folder: getParentFolder(path) || "/",
      changeType,
      localStatus,
      remoteStatus,
      syncedBy,
      syncedAt,
      isLocked,
      lockScopeId,
      requiresConfirmation,
      confirmationReason,
      baseEntry: base,
      localEntry: local,
      remoteEntry: remote,
      availableActions: buildActions(changeType, isLocked),
    });
  }

  return collapseRenamesAndMoves(rows);
}

/**
 * Pairs a deleted path + an added path on the same side with identical contentHash
 * and plainSize into a single `renamed` (same folder) or `moved` (different folder) row.
 */
function collapseRenamesAndMoves(rows: DiffRow[]): DiffRow[] {
  const consumed = new Set<string>();
  const paired: DiffRow[] = [];

  const getSideHash = (r: DiffRow, side: "local" | "remote"): { hash: string; size: number } | null => {
    if (side === "local") {
      if (r.localEntry) return { hash: r.localEntry.contentHash, size: r.localEntry.plainSize };
    } else {
      if (r.remoteEntry) return { hash: r.remoteEntry.contentHash, size: r.remoteEntry.plainSize };
    }
    return null;
  };

  for (const side of ["local", "remote"] as const) {
    const deleted = rows.filter(
      (r) =>
        !consumed.has(r.id) &&
        r.changeType === "deleted" &&
        (side === "local" ? r.localStatus === "deleted" : r.remoteStatus === "deleted"),
    );
    const added = rows.filter(
      (r) =>
        !consumed.has(r.id) &&
        r.changeType === "added" &&
        (side === "local" ? r.localStatus === "added" : r.remoteStatus === "added"),
    );

    for (const delRow of deleted) {
      const delEntry = delRow.baseEntry;
      if (!delEntry) continue;
      const match = added.find((addRow) => {
        if (consumed.has(addRow.id)) return false;
        const addInfo = getSideHash(addRow, side);
        return (
          addInfo !== null &&
          addInfo.hash === delEntry.contentHash &&
          addInfo.size === delEntry.plainSize
        );
      });
      if (!match) continue;
      consumed.add(delRow.id);
      consumed.add(match.id);
      const sameFolder = delRow.folder === match.folder;
      const changeType: ChangeType = sameFolder ? "renamed" : "moved";
      paired.push({
        id: `${delRow.logicalPath}->${match.logicalPath}`,
        logicalPath: match.logicalPath,
        previousPath: delRow.logicalPath,
        itemName: match.itemName,
        folder: match.folder,
        changeType,
        localStatus: side === "local" ? `${changeType} from ${delRow.logicalPath}` : "unchanged",
        remoteStatus: side === "remote" ? `${changeType} from ${delRow.logicalPath}` : "unchanged",
        syncedBy: match.syncedBy,
        syncedAt: match.syncedAt,
        isLocked: match.isLocked || delRow.isLocked,
        lockScopeId: match.lockScopeId ?? delRow.lockScopeId,
        requiresConfirmation: false,
        baseEntry: delRow.baseEntry,
        localEntry: match.localEntry,
        remoteEntry: match.remoteEntry,
        availableActions: ["keep-local", "use-remote"],
      });
    }
  }

  return [...rows.filter((r) => !consumed.has(r.id)), ...paired].sort((a, b) =>
    a.logicalPath.localeCompare(b.logicalPath),
  );
}

export function filterDiffRows(
  rows: DiffRow[],
  filter: { notePath?: string; folderPrefix?: string },
): DiffRow[] {
  if (filter.notePath) {
    return rows.filter(
      (r) => r.logicalPath === filter.notePath || r.previousPath === filter.notePath,
    );
  }
  if (filter.folderPrefix && filter.folderPrefix !== "/") {
    const prefix = filter.folderPrefix.replace(/\/+$/, "");
    return rows.filter(
      (r) =>
        r.logicalPath === prefix ||
        r.logicalPath.startsWith(`${prefix}/`) ||
        (r.previousPath &&
          (r.previousPath === prefix || r.previousPath.startsWith(`${prefix}/`))),
    );
  }
  return rows;
}
