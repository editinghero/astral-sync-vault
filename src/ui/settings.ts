import { Notice, PluginSettingTab, Setting, type App } from "obsidian";
import type AstralSyncPlugin from "../main";
import { benchmarkArgon2id } from "../crypto/envelope";
import {
  buildGoogleOAuthUrl,
  exchangeGoogleOAuthCode,
  generatePkcePair,
} from "../sync/providers/gdrive";
import { GitHubSyncProvider } from "../sync/providers/github";
import { GitHubDeviceLoginModal, WarningsModal } from "./modals";

export class AstralSyncSettingTab extends PluginSettingTab {
  private readonly plugin: AstralSyncPlugin;
  private pkceVerifier = "";
  private pkceRedirect = "http://127.0.0.1:53682/callback";
  private ghRepos: Array<{ name: string; owner: string; fullName: string; defaultBranch: string }> = [];

  constructor(app: App, plugin: AstralSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("astralsync-settings");
    const s = this.plugin.state.settings;

    containerEl.createEl("h2", { text: "AstralSync Settings" });

    new Setting(containerEl)
      .setName("AstralSync Home")
      .setDesc("Open the main screen for Push/Sync, Pull, Locks, and Backups.")
      .addButton((b) =>
        b
          .setButtonText("Open Home")
          .setCta()
          .onClick(() => {
            void this.plugin.openDashboard();
          }),
      );

    // Essential general settings
    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Shown when syncing between multiple devices.")
      .addText((text) =>
        text.setValue(s.device.deviceName).onChange(async (val) => {
          s.device.deviceName = val.trim() || "Device";
          await this.plugin.savePluginState();
        }),
      );

    new Setting(containerEl)
      .setName("Ask mode on startup")
      .setDesc("Show Edit, Pull, and Read-only picker each time Obsidian opens.")
      .addToggle((t) =>
        t.setValue(s.promptStartupMode).onChange(async (val) => {
          s.promptStartupMode = val;
          await this.plugin.savePluginState();
        }),
      );

    new Setting(containerEl)
      .setName("Backup encryption")
      .setDesc(
        s.encryptedBackup === false
          ? "Not encrypted (no launch password). You can still mark specific notes/folders as LOCKED."
          : "Encrypted (master password required on every launch; LOCKED notes stay locked separately).",
      )
      .addButton((b) =>
        b.setButtonText("Change in Setup").onClick(() => {
          this.plugin.openSetupWizard();
        }),
      );

    new Setting(containerEl)
      .setName("Auto-lock when idle (minutes)")
      .setDesc("Set 0 to disable. Closing Obsidian locks everything.")
      .addText((t) =>
        t.setValue(String(s.idleLockMinutes)).onChange(async (val) => {
          s.idleLockMinutes = Math.max(0, Math.floor(Number(val) || 0));
          await this.plugin.savePluginState();
        }),
      );

    new Setting(containerEl)
      .setName("Use same password for sync and default locks")
      .setDesc("Custom passwords can still be chosen per note or folder.")
      .addToggle((t) =>
        t.setValue(s.useSamePasswordForLocks).onChange(async (val) => {
          s.useSamePasswordForLocks = val;
          await this.plugin.savePluginState();
        }),
      );

    // Sync Provider
    containerEl.createEl("h3", { text: "Sync Provider" });
    new Setting(containerEl)
      .setName("Primary provider")
      .addDropdown((dd) =>
        dd
          .addOption("github", "GitHub (manual Push)")
          .addOption("gdrive", "Google Drive (auto Sync)")
          .addOption("none", "Local only")
          .setValue(s.primaryProvider)
          .onChange(async (val) => {
            s.primaryProvider = val as "github" | "gdrive" | "none";
            await this.plugin.savePluginState();
            this.plugin.rebuildProviders();
            this.display();
          }),
      );

    new Setting(containerEl)
      .setName("Backup provider (optional, one-way)")
      .addDropdown((dd) =>
        dd
          .addOption("none", "None")
          .addOption("gdrive", "Google Drive")
          .addOption("github", "GitHub")
          .setValue(s.secondaryProvider)
          .onChange(async (val) => {
            s.secondaryProvider = val as "github" | "gdrive" | "none";
            await this.plugin.savePluginState();
            this.plugin.rebuildProviders();
            this.display();
          }),
      );

    // GitHub (asks only required fields; owner/username auto-detected!)
    if (s.primaryProvider === "github" || s.secondaryProvider === "github") {
      containerEl.createEl("h3", { text: "GitHub" });

      const ghDesc = s.github.token
        ? `Connected${s.github.connectedUser ? ` as @${s.github.connectedUser}` : ""}${s.github.repo ? ` | repo: ${s.github.repo}` : ""}`
        : "Not connected";

      new Setting(containerEl)
        .setName("Sign-in method")
        .setDesc(ghDesc)
        .addDropdown((dd) =>
          dd
            .addOption("pat", "Fine-grained token (PAT)")
            .addOption("device-flow", "GitHub App Login")
            .setValue(s.github.authMethod)
            .onChange(async (val) => {
              s.github.authMethod = val as "pat" | "device-flow";
              await this.plugin.savePluginState();
              this.display();
            }),
        );

      const loadRepos = async () => {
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
      };

      if (s.github.authMethod === "pat") {
        new Setting(containerEl)
          .setName("Token")
          .setDesc("Paste your GitHub token. Username and repos are detected automatically.")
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
                  await loadRepos();
                  new Notice(`Connected as @${s.github.connectedUser}.`);
                  this.display();
                } catch (err) {
                  new Notice(`Failed: ${err instanceof Error ? err.message : String(err)}`);
                }
              }),
          );
      } else {
        new Setting(containerEl)
          .setName("GitHub App Client ID")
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
                      await loadRepos();
                      new Notice(`Signed in as @${s.github.connectedUser}.`);
                    } catch {
                      new Notice("Signed in.");
                    }
                    this.display();
                  },
                }).open();
              }),
          );
      }

      if (s.github.token) {
        if (this.ghRepos.length > 0) {
          new Setting(containerEl)
            .setName("Private repository")
            .addDropdown((dd) => {
              for (const r of this.ghRepos) dd.addOption(r.fullName, r.fullName);
              const cur = s.github.owner && s.github.repo ? `${s.github.owner}/${s.github.repo}` : "";
              if (cur && this.ghRepos.some((r) => r.fullName === cur)) dd.setValue(cur);
              dd.onChange(async (val) => {
                const picked = this.ghRepos.find((r) => r.fullName === val);
                if (picked) {
                  s.github.owner = picked.owner;
                  s.github.repo = picked.name;
                  s.github.branch = picked.defaultBranch;
                  await this.plugin.savePluginState();
                  this.plugin.rebuildProviders();
                }
              });
            });
        } else {
          new Setting(containerEl)
            .setName("Private repository name")
            .addText((t) =>
              t.setPlaceholder("astralsync-vault").setValue(s.github.repo).onChange(async (val) => {
                s.github.repo = val.trim();
                await this.plugin.savePluginState();
                this.plugin.rebuildProviders();
              }),
            )
            .addButton((b) =>
              b.setButtonText("Load repos").onClick(async () => {
                try {
                  await loadRepos();
                  this.display();
                } catch (err) {
                  new Notice(`Failed: ${err instanceof Error ? err.message : String(err)}`);
                }
              }),
            );
        }

        new Setting(containerEl)
          .setName("Commit history limit")
          .setDesc("Default 7. Set 0 to keep all commits forever. Trimming is not secure erasure.")
          .addText((t) =>
            t.setValue(String(s.github.keepLastNCommits)).onChange(async (val) => {
              const parsed = Math.floor(Number(val));
              s.github.keepLastNCommits = Number.isFinite(parsed) && parsed >= 0 ? parsed : 7;
              await this.plugin.savePluginState();
            }),
          )
          .addButton((b) =>
            b.setButtonText("Trim now").onClick(async () => {
              await this.plugin.trimGitHubHistory();
            }),
          );

        new Setting(containerEl)
          .setName("Account actions")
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
              this.display();
            }),
          );
      }
    }

    // Google Drive
    if (s.primaryProvider === "gdrive" || s.secondaryProvider === "gdrive") {
      containerEl.createEl("h3", { text: "Google Drive (drive.file)" });
      new Setting(containerEl)
        .setName("OAuth Client ID")
        .addText((t) =>
          t.setValue(s.gdrive.clientId).onChange(async (val) => {
            s.gdrive.clientId = val.trim();
            await this.plugin.savePluginState();
          }),
        );
      let authCodeInput = "";
      new Setting(containerEl)
        .setName("Connect Google Drive")
        .addButton((b) =>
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
      new Setting(containerEl)
        .setName("Authorization code or redirect URL")
        .addText((t) =>
          t.setPlaceholder("Paste code or URL").onChange((v) => {
            authCodeInput = v.trim();
          }),
        )
        .addButton((b) =>
          b.setButtonText("Save").onClick(async () => {
            try {
              let code = authCodeInput;
              if (code.includes("code=")) {
                code = new URL(code).searchParams.get("code") ?? code;
              }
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
              await this.plugin.savePluginState();
              this.plugin.rebuildProviders();
              new Notice("Google Drive connected.");
            } catch (err) {
              new Notice(`OAuth failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }),
        );
    }

    // Actions & Warnings
    containerEl.createEl("h3", { text: "Backup & Help" });
    new Setting(containerEl)
      .setName("Export backup")
      .setDesc("Save one offline-decryptable .asexport archive.")
      .addButton((b) =>
        b.setButtonText("Export").onClick(async () => {
          await this.plugin.runEncryptedExport();
        }),
      );
    new Setting(containerEl)
      .setName("Setup wizard")
      .setDesc("Re-run first-time sync and password setup.")
      .addButton((b) =>
        b.setButtonText("Open").onClick(() => {
          this.plugin.openSetupWizard();
        }),
      );
    new Setting(containerEl)
      .setName("Guide and warnings")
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

    // Collapsed Advanced section (keeps normal Settings minimal!)
    const adv = containerEl.createEl("details", { cls: "astralsync-group astralsync-mt" });
    adv.createEl("summary", { text: "Advanced" });
    new Setting(adv)
      .setName("Argon2id memory (MiB)")
      .setDesc("Default 64 MiB.")
      .addText((t) =>
        t.setValue(String(Math.round(s.kdf.memLimit / 1048576))).onChange(async (val) => {
          s.kdf.memLimit = Math.max(8, Math.floor(Number(val) || 64)) * 1048576;
          await this.plugin.savePluginState();
        }),
      );
    new Setting(adv)
      .setName("Argon2id rounds")
      .setDesc("Default 3.")
      .addText((t) =>
        t.setValue(String(s.kdf.opsLimit)).onChange(async (val) => {
          s.kdf.opsLimit = Math.max(1, Math.floor(Number(val) || 3));
          await this.plugin.savePluginState();
        }),
      );
    new Setting(adv)
      .setName("Unlock speed test")
      .addButton((b) =>
        b.setButtonText("Run").onClick(async () => {
          const res = await benchmarkArgon2id(s.kdf.opsLimit, s.kdf.memLimit);
          new Notice(`${res.durationMs.toFixed(0)} ms`);
        }),
      );
  }
}
