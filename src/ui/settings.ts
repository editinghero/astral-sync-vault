import {
  Notice,
  PluginSettingTab,
  type App,
  type SettingDefinitionItem,
  type SettingGroupItem,
} from "obsidian";
import type AstralSyncPlugin from "../main";
import { benchmarkArgon2id } from "../crypto/envelope";
import {
  GoogleDriveSyncProvider, driveFolderName,
  buildGoogleOAuthUrl,
  exchangeGoogleOAuthCode,
  extractGoogleAuthCode,
  generatePkcePair,
} from "../sync/providers/gdrive";
import { GitHubSyncProvider } from "../sync/providers/github";
import { GitHubDeviceLoginModal, WarningsModal } from "./modals";

export class AstralSyncSettingTab extends PluginSettingTab {
  private readonly plugin: AstralSyncPlugin;
  private pkceVerifier = "";
  private readonly pkceRedirect = "http://127.0.0.1:53682/callback";
  private gdriveAuthCode = "";
  private ghRepos: Array<{ name: string; owner: string; fullName: string; defaultBranch: string }> = [];

  constructor(app: App, plugin: AstralSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override getControlValue(key: string): unknown {
    const s = this.plugin.state.settings;
    switch (key) {
      case "deviceName":
        return s.device.deviceName;
      case "promptStartupMode":
        return s.promptStartupMode;
      case "openHomeOnStartup":
        return Boolean(s.openHomeOnStartup);
      case "idleLockMinutes":
        return s.idleLockMinutes;
      case "maxEncryptFileMiB":
        return Math.max(1, Math.floor(s.maxEncryptFileMiB ?? 15));
      case "syncVaultConfig":
        return s.syncVaultConfig !== false;
      case "requireMasterPasswordOnOpen":
        return Boolean(s.requireMasterPasswordOnOpen);
      case "useSamePasswordForLocks":
        return s.useSamePasswordForLocks;
      case "primaryProvider":
        return s.primaryProvider;
      case "secondaryProvider":
        return s.secondaryProvider;
      case "github.authMethod":
        return s.github.authMethod;
      case "github.repoFullName": {
        const cur = s.github.owner && s.github.repo ? `${s.github.owner}/${s.github.repo}` : "";
        return cur && this.ghRepos.some((r) => r.fullName === cur) ? cur : "";
      }
      case "gdrive.clientId":
        return s.gdrive.clientId;
      case "gdrive.pollIntervalSeconds":
        return Math.max(15, Math.floor(s.gdrive.pollIntervalSeconds || 30));
      case "kdf.memLimitMiB":
        return Math.round(s.kdf.memLimit / 1048576);
      case "kdf.opsLimit":
        return s.kdf.opsLimit;
      default:
        return undefined;
    }
  }

  override async setControlValue(key: string, value: unknown): Promise<void> {
    const s = this.plugin.state.settings;
    switch (key) {
      case "deviceName":
        s.device.deviceName = String(value ?? "").trim() || "Device";
        await this.plugin.savePluginState();
        break;
      case "openHomeOnStartup":
        s.openHomeOnStartup = Boolean(value);
        await this.plugin.savePluginState();
        break;
      case "promptStartupMode":
        s.promptStartupMode = Boolean(value);
        await this.plugin.savePluginState();
        break;
      case "idleLockMinutes":
        s.idleLockMinutes = Math.max(0, Math.floor(Number(value) || 0));
        await this.plugin.savePluginState();
        break;
      case "maxEncryptFileMiB":
        s.maxEncryptFileMiB = Math.max(1, Math.min(200, Math.floor(Number(value) || 15)));
        await this.plugin.savePluginState();
        break;
      case "syncVaultConfig":
        s.syncVaultConfig = Boolean(value);
        await this.plugin.savePluginState();
        break;
      case "requireMasterPasswordOnOpen":
        s.requireMasterPasswordOnOpen = Boolean(value);
        await this.plugin.savePluginState();
        break;
      case "useSamePasswordForLocks":
        s.useSamePasswordForLocks = Boolean(value);
        await this.plugin.savePluginState();
        break;
      case "primaryProvider": {
        const nextPrimary = value as "github" | "gdrive" | "none";
        const changed = nextPrimary !== s.primaryProvider;
        s.primaryProvider = nextPrimary;
        if (s.secondaryProvider !== "none" && s.secondaryProvider === s.primaryProvider) {
          s.secondaryProvider = "none";
          new Notice("Backup provider matched primary provider and was set to None.");
        }
        if (changed) {
          this.plugin.syncEngine.resetSyncBaseline();
        }
        await this.plugin.savePluginState();
        this.plugin.rebuildProviders();
        this.plugin.restartAutoDriveTimer();
        this.update();
        break;
      }
      case "secondaryProvider": {
        const picked = value as "github" | "gdrive" | "none";
        if (picked !== "none" && picked === s.primaryProvider) {
          new Notice("Backup provider must be different from the primary provider.");
          s.secondaryProvider = "none";
          await this.plugin.savePluginState();
          this.plugin.rebuildProviders();
          this.update();
          break;
        }
        s.secondaryProvider = picked;
        await this.plugin.savePluginState();
        this.plugin.rebuildProviders();
        this.update();
        if (picked === "github" || picked === "gdrive") {
          this.plugin.openSecondaryBackupSetup(picked, {
            revertIfUnconfigured: true,
            onDone: () => this.update(),
          });
        }
        break;
      }
      case "github.authMethod":
        s.github.authMethod = value as "pat" | "device-flow";
        await this.plugin.savePluginState();
        this.update();
        break;
      case "github.repoFullName": {
        const picked = this.ghRepos.find((r) => r.fullName === value);
        if (picked) {
          s.github.owner = picked.owner;
          s.github.repo = picked.name;
          s.github.branch = picked.defaultBranch;
          await this.plugin.savePluginState();
          this.plugin.rebuildProviders();
        }
        break;
      }
      case "gdrive.clientId":
        s.gdrive.clientId = String(value ?? "").trim();
        await this.plugin.savePluginState();
        break;
      case "gdrive.pollIntervalSeconds":
        s.gdrive.pollIntervalSeconds = Math.max(15, Math.min(300, Math.floor(Number(value) || 30)));
        await this.plugin.savePluginState();
        this.plugin.restartAutoDriveTimer();
        break;
      case "kdf.memLimitMiB":
        s.kdf.memLimit = Math.max(8, Math.floor(Number(value) || 64)) * 1048576;
        await this.plugin.savePluginState();
        break;
      case "kdf.opsLimit":
        s.kdf.opsLimit = Math.max(1, Math.floor(Number(value) || 3));
        await this.plugin.savePluginState();
        break;
    }
  }

  private async loadGitHubRepos(): Promise<void> {
    const s = this.plugin.state.settings;
    const gh = new GitHubSyncProvider(
      () => s.github,
      this.plugin.httpClient,
      undefined,
      () => this.plugin.savePluginState(),
    );
    const info = await gh.fetchUserAndRepos();
    this.ghRepos = info.repos;
    if (!s.github.repo && info.repos.length > 0) {
      s.github.owner = info.repos[0].owner;
      s.github.repo = info.repos[0].name;
      s.github.branch = info.repos[0].defaultBranch;
    }
    await this.plugin.savePluginState();
    this.plugin.rebuildProviders();
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    const s = this.plugin.state.settings;
    const items: SettingDefinitionItem[] = [];

    items.push({
      type: "group",
      heading: "General",
      items: [
        {
          name: "Home",
          desc: "Open the main screen for Push/Sync, Pull, Locks, and Backups.",
          render: (setting) => {
            setting.addButton((b) =>
              b
                .setButtonText("Open Home")
                .setCta()
                .onClick(() => {
                  void this.plugin.openDashboard();
                }),
            );
          },
        },
        {
          name: "Device name",
          desc: "Shown when syncing between multiple devices.",
          control: {
            type: "text",
            key: "deviceName",
            defaultValue: "Device",
          },
        },
        {
          name: "Open Home on startup",
          desc: "Open AstralSync Home automatically when Obsidian launches. Off by default.",
          control: {
            type: "toggle",
            key: "openHomeOnStartup",
            defaultValue: false,
          },
        },
        {
          name: "Ask mode on startup",
          desc: "Show Edit, Pull, and Read-only picker each time Obsidian opens.",
          control: {
            type: "toggle",
            key: "promptStartupMode",
            defaultValue: true,
          },
        },
        {
          name: "Backup encryption",
          desc:
            s.encryptedBackup === false
              ? "Not encrypted (no launch password). You can still mark specific notes/folders as LOCKED."
              : "Encrypted (recommended for general notes/journals up to 15 MiB per file; large files/databases cannot be encrypted safely on mobile).",
          render: (setting) => {
            setting.addButton((b) =>
              b.setButtonText("Change in Setup").onClick(() => {
                this.plugin.openSetupWizard();
              }),
            );
          },
        },
        {
          name: "Require master password on launch (screen lock)",
          desc: "Off by default when unlocked. Enable for a launch screen lock even when files are not encrypted on disk. Only tapping Lock encrypts files locally.",
          control: {
            type: "toggle",
            key: "requireMasterPasswordOnOpen",
            defaultValue: false,
          },
        },
        {
          name: "Backup Obsidian settings, themes, and plugins",
          desc: "Includes safe config files, themes, snippets, and other plugins in remote sync (never encrypted locally on disk). Excludes AstralSync data/tokens, workspace layout, caches, and vault paths.",
          control: {
            type: "toggle",
            key: "syncVaultConfig",
            defaultValue: true,
          },
        },
        {
          name: "Max file size for encryption (MiB)",
          desc: "Default 15 MiB for mobile (Android/iOS) and low-RAM safety because Obsidian loads entire files into memory. On Desktop you can raise it (1-200 MiB). Larger files are skipped with a warning.",
          control: {
            type: "number",
            key: "maxEncryptFileMiB",
            defaultValue: 15,
            min: 1,
            max: 200,
            step: 1,
          },
        },
        {
          name: "Manual lock & unlock",
          desc: "All encryption, decryption, locking, and unlocking are manual (use Lock/Unlock on Home). No background auto-lock timers run.",
          render: (setting) => {
            setting.addButton((b) =>
              b.setButtonText("Open Home").onClick(() => {
                void this.plugin.openDashboard();
              }),
            );
          },
        },
        {
          name: "Use same password for sync and default locks",
          desc: "Custom passwords can still be chosen per note or folder.",
          control: {
            type: "toggle",
            key: "useSamePasswordForLocks",
            defaultValue: true,
          },
        },
      ],
    });

    items.push({
      type: "group",
      heading: "Sync provider",
      items: [
        {
          name: "Primary provider",
          control: {
            type: "dropdown",
            key: "primaryProvider",
            options: {
              github: "GitHub (manual Push)",
              gdrive: "Google Drive (auto Sync)",
              none: "Local only",
            },
            defaultValue: "github",
          },
        },
        {
          name: "Backup provider (optional, one-way)",
          desc: "Defaults to None. Picking a provider opens its setup wizard right away. Secondary backup is not auto-initiated — press Push or Sync now to run primary and secondary backup.",
          control: {
            type: "dropdown",
            key: "secondaryProvider",
            options: {
              none: "None",
              gdrive: "Google Drive",
              github: "GitHub",
            },
            defaultValue: "none",
          },
        },
        ...(s.secondaryProvider !== "none"
          ? [
              {
                name: `Configure ${s.secondaryProvider === "github" ? "GitHub" : "Google Drive"} backup`,
                desc: this.plugin.syncEngine.getSecondaryProvider()?.isConfigured()
                  ? "Connected and ready. Re-run setup anytime to change account or repo."
                  : "Not connected yet. Tap Setup to finish sign-in and verify access.",
                render: (setting) => {
                  setting.addButton((b) =>
                    b
                      .setButtonText("Setup")
                      .setCta()
                      .onClick(() => {
                        if (s.secondaryProvider === "github" || s.secondaryProvider === "gdrive") {
                          this.plugin.openSecondaryBackupSetup(s.secondaryProvider, {
                            revertIfUnconfigured: false,
                            onDone: () => this.update(),
                          });
                        }
                      }),
                  );
                },
              } satisfies SettingGroupItem,
            ]
          : []),
      ],
    });

    if (s.primaryProvider === "github" || s.secondaryProvider === "github") {
      const ghDesc = s.github.token
        ? `Connected${s.github.connectedUser ? ` as @${s.github.connectedUser}` : ""}${s.github.repo ? ` | repo: ${s.github.repo}` : ""}`
        : "Not connected";

      const ghItems: SettingGroupItem[] = [
        {
          name: "Sign-in method",
          desc: ghDesc,
          control: {
            type: "dropdown",
            key: "github.authMethod",
            options: {
              pat: "Fine-grained token (PAT)",
              "device-flow": "GitHub App Login",
            },
            defaultValue: "pat",
          },
        },
      ];

      if (s.github.authMethod === "pat") {
        ghItems.push({
          name: "Token",
          desc: "Paste your GitHub token (stored encrypted in Obsidian Keychain, not data.json). Username and repos are detected automatically.",
          render: (setting) => {
            setting
              .addText((t) => {
                t.inputEl.type = "password";
                t.setValue(s.github.token).onChange(async (val) => {
                  s.github.token = val.trim();
                  s.github.refreshToken = "";
                  s.github.tokenExpiresAt = 0;
                  await this.plugin.savePluginState();
                });
              })
              .addButton((b) =>
                b
                  .setButtonText("Connect")
                  .setCta()
                  .onClick(async () => {
                    if (this.plugin.syncEngine.getStartupMode() === "read-only") {
                      new Notice("Switch to Edit mode to connect.");
                      return;
                    }
                    try {
                      await this.loadGitHubRepos();
                      new Notice(`Connected as @${s.github.connectedUser}.`);
                      this.update();
                    } catch (err) {
                      new Notice(`Failed: ${err instanceof Error ? err.message : String(err)}`);
                    }
                  }),
              );
          },
        });
      } else {
        ghItems.push({
          name: "GitHub App Client ID",
          render: (setting) => {
            setting
              .addText((t) =>
                t.setPlaceholder("Iv23li...").setValue(s.github.clientId).onChange(async (val) => {
                  s.github.clientId = val.trim();
                  await this.plugin.savePluginState();
                }),
              )
              .addButton((b) =>
                b
                  .setButtonText("Sign in")
                  .setCta()
                  .onClick(() => {
                    if (this.plugin.syncEngine.getStartupMode() === "read-only") {
                      new Notice("Switch to Edit mode to sign in.");
                      return;
                    }
                    if (!s.github.clientId.trim()) {
                      new Notice("Enter Client ID first.");
                      return;
                    }
                    new GitHubDeviceLoginModal(this.app, {
                      http: this.plugin.httpClient,
                      clientId: s.github.clientId,
                      onAuthorized: async (tokens) => {
                        s.github.token = tokens.accessToken;
                        s.github.refreshToken = tokens.refreshToken;
                        s.github.tokenExpiresAt = tokens.expiresAt;
                        await this.plugin.savePluginState();
                        try {
                          await this.loadGitHubRepos();
                          new Notice(`Signed in as @${s.github.connectedUser}.`);
                        } catch {
                          new Notice("Signed in.");
                        }
                        this.update();
                      },
                    }).open();
                  }),
              );
          },
        });
      }

      if (s.github.token) {
        if (this.ghRepos.length > 0) {
          const options: Record<string, string> = {};
          for (const r of this.ghRepos) options[r.fullName] = r.fullName;
          ghItems.push({
            name: "Private repository",
            control: {
              type: "dropdown",
              key: "github.repoFullName",
              options,
            },
          });
        } else {
          ghItems.push({
            name: "Private repository name",
            render: (setting) => {
              setting
                .addText((t) =>
                  t.setPlaceholder("astralsync-vault").setValue(s.github.repo).onChange(async (val) => {
                    s.github.repo = val.trim();
                    await this.plugin.savePluginState();
                    this.plugin.rebuildProviders();
                  }),
                )
                .addButton((b) =>
                  b.setButtonText("Load repos").onClick(async () => {
                    if (b.buttonEl.disabled) return;
                    b.setDisabled(true);
                    try {
                      await this.loadGitHubRepos();
                      this.update();
                    } catch (err) {
                      new Notice(`Failed: ${err instanceof Error ? err.message : String(err)}`);
                    } finally {
                      b.setDisabled(false);
                    }
                  }),
                );
            },
          });
        }

        ghItems.push({
          name: "Commit history limit",
          desc: "Default 7. Set 0 to keep all commits forever. Trimming is not secure erasure.",
          render: (setting) => {
            setting
              .addText((t) =>
                t.setValue(String(s.github.keepLastNCommits)).onChange(async (val) => {
                  const parsed = Math.floor(Number(val));
                  s.github.keepLastNCommits = Number.isFinite(parsed) && parsed >= 0 ? parsed : 7;
                  await this.plugin.savePluginState();
                }),
              )
              .addButton((b) =>
                b.setButtonText("Trim now").onClick(async () => {
                  if (b.buttonEl.disabled) return;
                  b.setDisabled(true);
                  try {
                    await this.plugin.trimGitHubHistory();
                  } finally {
                    b.setDisabled(false);
                  }
                }),
              );
          },
        });

        ghItems.push({
          name: "Account actions",
          render: (setting) => {
            setting
              .addButton((b) =>
                b.setButtonText("Restore commit").onClick(() => {
                  void this.plugin.openCommitRecoveryPicker();
                }),
              )
              .addButton((b) =>
                b.setButtonText("Disconnect").onClick(async () => {
                  s.github.token = "";
                  s.github.refreshToken = "";
                  s.github.tokenExpiresAt = 0;
                  s.github.connectedUser = "";
                  await this.plugin.savePluginState();
                  this.plugin.rebuildProviders();
                  this.ghRepos = [];
                  this.update();
                }),
              );
          },
        });
      }

      items.push({
        type: "group",
        heading: "GitHub",
        items: ghItems,
      });
    }

    if (s.primaryProvider === "gdrive" || s.secondaryProvider === "gdrive") {
      const gdDesc =
        s.gdrive.refreshToken || s.gdrive.accessToken
          ? `Connected (folder: ${driveFolderName(s.gdrive.folderName)}). Change it via Setup wizard or secondary backup setup.`
          : "Not connected.";

      const gdItems: SettingGroupItem[] = [
        {
          name: "Auto-sync interval (seconds)",
          desc: "Default 30s. When Google Drive is primary in Edit mode, only changed files are pushed automatically.",
          control: {
            type: "number",
            key: "gdrive.pollIntervalSeconds",
            defaultValue: 30,
            min: 15,
            max: 300,
            step: 5,
          },
        },
        {
          name: "OAuth Client ID",
          desc: gdDesc,
          control: {
            type: "text",
            key: "gdrive.clientId",
            placeholder: "123456...apps.googleusercontent.com",
          },
        },
        {
          name: "OAuth Client Secret (optional)",
          desc: "Required by Google for Desktop App OAuth clients.",
          render: (setting) => {
            setting.addText((t) => {
              t.inputEl.type = "password";
              t.setPlaceholder("GOCSPX-...").setValue(s.gdrive.clientSecret).onChange(async (val) => {
                s.gdrive.clientSecret = val.trim();
                await this.plugin.savePluginState();
              });
            });
          },
        },
        {
          name: "Connect Google Drive",
          desc: "Browser may show 'can't be reached' at 127.0.0.1:53682 after login; copy the full URL from the address bar.",
          render: (setting) => {
            setting.addButton((b) =>
              b.setButtonText("Get login URL").onClick(async () => {
                if (!s.gdrive.clientId) {
                  new Notice("Enter OAuth Client ID first.");
                  return;
                }
                const pkce = await generatePkcePair();
                this.pkceVerifier = pkce.codeVerifier;
                const url = buildGoogleOAuthUrl({
                  clientId: s.gdrive.clientId,
                  redirectUri: this.pkceRedirect,
                  codeChallenge: pkce.codeChallenge,
                  state: "astralsync",
                });
                await navigator.clipboard?.writeText(url).catch(() => undefined);
                window.open(url, "_blank");
                new Notice("Login URL opened and copied.");
              }),
            );
          },
        },
        {
          name: "Authorization code or redirect URL",
          render: (setting) => {
            setting
              .addText((t) =>
                t
                  .setPlaceholder("Paste code or full URL")
                  .setValue(this.gdriveAuthCode)
                  .onChange((v) => {
                    this.gdriveAuthCode = v.trim();
                  }),
              )
              .addButton((b) =>
                b
                  .setButtonText("Save")
                  .setCta()
                  .onClick(async () => {
                    if (b.buttonEl.disabled) return;
                    b.setDisabled(true);
                    try {
                      const code = extractGoogleAuthCode(this.gdriveAuthCode);
                      if (!code || !this.pkceVerifier) {
                        new Notice("Tap Get login URL first.");
                        return;
                      }
                      const tokens = await exchangeGoogleOAuthCode(this.plugin.httpClient, {
                        clientId: s.gdrive.clientId,
                        clientSecret: s.gdrive.clientSecret || undefined,
                        code,
                        redirectUri: this.pkceRedirect,
                        codeVerifier: this.pkceVerifier,
                      });
                      s.gdrive.accessToken = tokens.accessToken;
                      if (tokens.refreshToken) s.gdrive.refreshToken = tokens.refreshToken;
                      s.gdrive.tokenExpiresAt = tokens.expiresAt;
                      this.gdriveAuthCode = "";
                      await this.plugin.savePluginState();
                      this.plugin.rebuildProviders();
                      new Notice("Google Drive connected.");
                      this.update();
                    } catch (err) {
                      new Notice(`OAuth failed: ${err instanceof Error ? err.message : String(err)}`);
                    } finally {
                      b.setDisabled(false);
                    }
                  }),
              );
          },
        },
      ];

      if (s.gdrive.refreshToken || s.gdrive.accessToken) {
        gdItems.push({
          name: "Account actions",
          render: (setting) => {
            setting
              .addButton((b) =>
                b.setButtonText("Test").onClick(async () => {
                  if (b.buttonEl.disabled) return;
                  b.setDisabled(true);
                  try {
                    const gd = new GoogleDriveSyncProvider(
                      () => s.gdrive,
                      () => this.plugin.savePluginState(),
                      this.plugin.httpClient,
                    );
                    await gd.testConnection();
                    new Notice("Google Drive connection OK.");
                  } catch (err) {
                    new Notice(`Drive test failed: ${err instanceof Error ? err.message : String(err)}`);
                  } finally {
                    b.setDisabled(false);
                  }
                }),
              )
              .addButton((b) =>
                b.setButtonText("Disconnect").onClick(async () => {
                  s.gdrive.accessToken = "";
                  s.gdrive.refreshToken = "";
                  s.gdrive.tokenExpiresAt = 0;
                  s.gdrive.rootFolderId = "";
                  s.gdrive.startPageToken = "";
                  await this.plugin.savePluginState();
                  this.plugin.rebuildProviders();
                  this.update();
                }),
              );
          },
        });
      }

      items.push({
        type: "group",
        heading: "Google Drive (drive.file)",
        items: gdItems,
      });
    }

    items.push({
      type: "group",
      heading: "Backup & Help",
      items: [
        {
          name: "Export backup",
          desc: "Save one offline-decryptable .asexport archive.",
          render: (setting) => {
            setting.addButton((b) =>
              b
                .setButtonText(this.plugin.isActionBusy("export") ? "Exporting..." : "Export")
                .setDisabled(this.plugin.isActionBusy("export"))
                .onClick(async () => {
                  if (b.buttonEl.disabled) return;
                  b.setDisabled(true);
                  try {
                    await this.plugin.runEncryptedExport();
                  } finally {
                    b.setDisabled(false);
                  }
                }),
            );
          },
        },
        {
          name: "Setup wizard",
          desc: "Re-run first-time sync and password setup.",
          render: (setting) => {
            setting.addButton((b) =>
              b.setButtonText("Open").onClick(() => {
                this.plugin.openSetupWizard();
              }),
            );
          },
        },
        {
          name: "Guide and warnings",
          render: (setting) => {
            setting
              .addButton((b) =>
                b.setButtonText("Guide").onClick(() => {
                  this.plugin.openGuideModal();
                }),
              )
              .addButton((b) =>
                b.setButtonText("Warnings").onClick(() => {
                  new WarningsModal(this.app).open();
                }),
              );
          },
        },
      ],
    });

    items.push({
      type: "page",
      name: "Advanced",
      desc: "Argon2id key derivation parameters and unlock speed test.",
      items: [
        {
          type: "group",
          items: [
            {
              name: "Argon2id memory (MiB)",
              desc: "Default 64 MiB.",
              control: {
                type: "number",
                key: "kdf.memLimitMiB",
                defaultValue: 64,
                min: 8,
                step: 1,
              },
            },
            {
              name: "Argon2id rounds",
              desc: "Default 3.",
              control: {
                type: "number",
                key: "kdf.opsLimit",
                defaultValue: 3,
                min: 1,
                step: 1,
              },
            },
            {
              name: "Unlock speed test",
              render: (setting) => {
                setting.addButton((b) =>
                  b.setButtonText("Run").onClick(async () => {
                    const res = await benchmarkArgon2id(s.kdf.opsLimit, s.kdf.memLimit);
                    new Notice(`${res.durationMs.toFixed(0)} ms`);
                  }),
                );
              },
            },
          ],
        },
      ],
    });

    return items;
  }
}
