import { TFile, type App } from "obsidian";
import { getParentFolder, normalizeVaultPath, toExactArrayBuffer } from "../crypto/encoding";
import type { VaultStorage } from "../sync/engine";
import { detectLockStateFromBytes } from "../lock/lock-manager";

export class ObsidianVaultStorage implements VaultStorage {
  private readonly app: App;
  private readonly pluginDataDir: string;

  constructor(app: App, configDir?: string) {
    this.app = app;
    const base = (configDir || app.vault.configDir || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    this.pluginDataDir = `${base || "config"}/plugins/astralsync`;
  }

  private async ensureParentDirs(fullPath: string): Promise<void> {
    const parent = getParentFolder(fullPath);
    if (!parent) return;
    const segments = parent.split("/").filter(Boolean);
    let current = "";
    for (const seg of segments) {
      current = current ? `${current}/${seg}` : seg;
      const exists = await this.app.vault.adapter.exists(current);
      if (!exists) {
        await this.app.vault.adapter.mkdir(current);
      }
    }
  }

  private async listDirRecursive(dirPath: string, out: string[]): Promise<void> {
    const exists = await this.app.vault.adapter.exists(dirPath);
    if (!exists) return;
    let listed: { files: string[]; folders: string[] };
    try {
      listed = await this.app.vault.adapter.list(dirPath);
    } catch {
      return;
    }
    for (const f of listed.files) {
      out.push(normalizeVaultPath(f));
    }
    for (const sub of listed.folders) {
      const normSub = normalizeVaultPath(sub);
      // Skip volatile/self/dependency directories inside configDir to avoid huge or unsafe uploads.
      const base = normSub.split("/").pop() ?? "";
      if (base === "cache" || base === "node_modules" || base === ".git") continue;
      if (normSub.endsWith("/plugins/astralsync")) continue;
      await this.listDirRecursive(normSub, out);
    }
  }

  async listVaultFiles(opts?: { includeConfigDir?: boolean }): Promise<string[]> {
    const base = this.app.vault
      .getFiles()
      .map((f) => normalizeVaultPath(f.path));
    if (!opts?.includeConfigDir) {
      return base.sort();
    }
    const cfgDir = this.pluginDataDir.replace(/\/plugins\/astralsync$/, "");
    const extra: string[] = [];
    if (cfgDir) {
      await this.listDirRecursive(cfgDir, extra);
    }
    return Array.from(new Set([...base, ...extra])).sort();
  }

  async exists(logicalPath: string): Promise<boolean> {
    return this.app.vault.adapter.exists(normalizeVaultPath(logicalPath));
  }

  async getFileSize(logicalPath: string): Promise<number> {
    const stat = await this.getFileStat(logicalPath);
    return stat?.size ?? -1;
  }

  async getFileStat(logicalPath: string): Promise<{ size: number; mtime: number } | null> {
    const norm = normalizeVaultPath(logicalPath);
    const af = this.app.vault.getAbstractFileByPath(norm);
    if (af instanceof TFile) {
      return { size: af.stat.size, mtime: af.stat.mtime };
    }
    try {
      const stat = await this.app.vault.adapter.stat(norm);
      if (!stat) return null;
      return { size: stat.size, mtime: stat.mtime };
    } catch {
      return null;
    }
  }

  async readBytes(logicalPath: string): Promise<Uint8Array> {
    const norm = normalizeVaultPath(logicalPath);
    const buf = await this.app.vault.adapter.readBinary(norm);
    return new Uint8Array(buf);
  }

  async writeBytes(logicalPath: string, data: Uint8Array): Promise<void> {
    const norm = normalizeVaultPath(logicalPath);
    await this.ensureParentDirs(norm);
    await this.app.vault.adapter.writeBinary(norm, toExactArrayBuffer(data));
  }

  async deleteFile(logicalPath: string): Promise<void> {
    const norm = normalizeVaultPath(logicalPath);
    if (await this.app.vault.adapter.exists(norm)) {
      await this.app.vault.adapter.remove(norm);
    }
  }

  async backupFile(
    logicalPath: string,
    tag: string,
    existingBytes?: Uint8Array,
  ): Promise<string> {
    const norm = normalizeVaultPath(logicalPath);
    const raw = existingBytes ?? (await this.readBytes(norm));
    const safeTag = tag.replace(/[^a-zA-Z0-9_-]/g, "-") || "backup";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = `${this.pluginDataDir}/backups/${stamp}-${safeTag}/${norm}`;
    await this.ensureParentDirs(backupPath);
    await this.app.vault.adapter.writeBinary(backupPath, toExactArrayBuffer(raw));
    return backupPath;
  }

  /**
   * Deletes unencrypted backup copies of files that are now locked on disk.
   * Pass a path to limit the purge to that file. A backup whose live file is
   * missing or unlocked is kept, since it may be the only good copy.
   */
  async purgePlaintextBackups(onlyPath?: string): Promise<number> {
    const root = `${this.pluginDataDir}/backups`;
    const files: string[] = [];
    await this.listDirRecursive(root, files);
    const only = onlyPath ? normalizeVaultPath(onlyPath) : null;
    let removed = 0;
    for (const backup of files) {
      // backups/<stamp-tag>/<logical path>
      const rel = backup.slice(backup.indexOf("/backups/") + "/backups/".length);
      const logical = rel.slice(rel.indexOf("/") + 1);
      if (only && logical !== only) continue;
      if (!(await this.exists(logical))) continue;
      const live = detectLockStateFromBytes(logical, await this.readBytes(logical));
      if (live.lockState !== "locked") continue;
      const copy = detectLockStateFromBytes(logical, await this.readBytes(backup));
      if (copy.lockState === "locked") continue;
      await this.deleteFile(backup);
      removed++;
      // Tidy up the now-empty timestamp folders.
      let dir = getParentFolder(backup);
      while (dir.length > root.length) {
        const left = await this.app.vault.adapter.list(dir);
        if (left.files.length + left.folders.length > 0) break;
        await this.app.vault.adapter.rmdir(dir, false);
        dir = getParentFolder(dir);
      }
    }
    return removed;
  }

  async saveEncryptedBaseSnapshot(
    objectKey: string,
    encryptedBytes: Uint8Array,
  ): Promise<void> {
    const safeKey = objectKey.replace(/[^a-f0-9]/gi, "");
    const target = `${this.pluginDataDir}/base/${safeKey}.asb`;
    await this.ensureParentDirs(target);
    await this.app.vault.adapter.writeBinary(target, toExactArrayBuffer(encryptedBytes));
  }

  async readEncryptedBaseSnapshot(objectKey: string): Promise<Uint8Array | null> {
    const safeKey = objectKey.replace(/[^a-f0-9]/gi, "");
    const target = `${this.pluginDataDir}/base/${safeKey}.asb`;
    if (!(await this.app.vault.adapter.exists(target))) return null;
    const buf = await this.app.vault.adapter.readBinary(target);
    return new Uint8Array(buf);
  }
}
