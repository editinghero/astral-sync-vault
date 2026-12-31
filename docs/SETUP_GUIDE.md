# Setup Guide

Step-by-step instructions for connecting GitHub or Google Drive, setting passwords, and recovering files.

## 1. Use Cases and Limits

AstralSync works best for **journaling, small private notes, and multiple smaller vaults**:

- **200-300 MB journal vault (phone + PC):** Notes, photos, and short videos where **each file is under 15 MiB**. Keep your active vault unlocked locally for speed, and use **Push** for encrypted backups. When finishing a year (for example `2025`), create a new vault (`2026`) and tap **Lock** on the older vault before closing it for a long time.
- **Larger projects (PC / Windows only):** Desktop encrypts and decrypts much faster than Android/iOS. The default **15 MiB per-file limit** still applies unless you raise **Settings > Max file size for encryption (MiB)** (`1-200 MiB`).

## 2. First Run and Restoring a Detected Vault

Open Obsidian after enabling AstralSync. The 3-step setup wizard runs automatically:

1. **Sync provider**: pick **GitHub**, **Google Drive**, or **Local only**.
2. **Backup protection / detected vault**:
   - If the GitHub repo is **new/empty**, pick **Use encrypted backup** (sets a master password) or **Not encrypted**.
   - If an **existing encrypted vault is detected**, enter your master password (verified immediately against the remote header) and pick:
     - **Restore full vault**: downloads notes, attachments, settings, themes, snippets, and other plugins.
     - **Themes, plugins & settings only**: restores Obsidian config without touching local notes.
     - **Do not restore**: connects the repo without downloading files yet.
   - Vault paths, `workspace*.json`, caches, logs, `node_modules/`, and AstralSync's own `plugins/astralsync/` folder are never restored so vaults on different devices stay functional.
3. **Finish**: shows a live progress bar (key derivation or restore). Setup **never uploads files automatically**. After restoring themes/plugins/settings, reload Obsidian so they take effect.

After setup, launches open straight into Obsidian when the vault is **unlocked**. The master password page only appears when the vault is **locked** (or when you enable **Settings > Require master password on launch (screen lock)**). When shown, it supports **Edit**, **Pull**, and **Read-only** modes if startup mode selection is enabled. AstralSync Home does not open automatically unless **Open Home on startup** is enabled.

## 3. GitHub Sync

GitHub sync uses manual **Push** and **Pull** against a private repository. When encrypted backup is enabled, every uploaded file (including unlocked notes) is encrypted and remote filenames are random IDs.

### Option A: Fine-grained token (fastest)

1. Sign in to GitHub in your browser.
2. Go to **Settings > Developer settings > Personal access tokens > Fine-grained tokens**.
3. Click **Generate new token**, name it `AstralSync`, and pick an expiration date.
4. Set repository access and permissions depending on how you want to create the repo:
   - **Let AstralSync create the private repo for you**: select **All repositories**, set **Contents** to **Read and write**, and set **Administration** to **Read and write** (or **Repository creation: Write** if your GitHub page shows that permission). In AstralSync setup, enter a repo name and click **Create repo**.
   - **Create the empty private repo yourself (narrower access)**: no **Administration** or **Repository creation** permission is needed. Create an empty private repo on GitHub first, choose **Only select repositories**, select that repo, and set only **Contents** to **Read and write**.
5. Generate and copy the token.
6. Paste it into AstralSync (**Setup** or **Settings > GitHub > Token**) and tap **Load my repos** (or **Connect**). Your GitHub username is detected automatically. GitHub tokens are stored encrypted via Obsidian's Keychain (`SecretStorage`), not plaintext in `data.json`.
7. Pick the private repo from the list. Tap **Push** on Home when you want to perform the first upload (empty repos are initialized automatically during Push; if GitHub returns HTTP 404, double-check that your token has **Contents: Read and write** on that repo, or enable **Add a README file** when creating the repo).

### Option B: GitHub App Login (Device Flow)

Useful if you prefer a browser login code with expiring, auto-refreshed tokens and single-repo scoping (no client secret required):

1. Go to **Settings > Developer settings > GitHub Apps > New GitHub App**.
2. Fill in a name and any homepage URL (for example, `https://example.com`).
3. Turn off **Webhook > Active**.
4. Check **Enable Device Flow**.
5. Under **Repository permissions**, set **Contents** to **Read and write**.
6. Under **Where can this GitHub App be installed?**, select **Only on this account**, then create the app.
7. Copy the **Client ID** (starts with `Iv...`).
8. Open **Install App** and install it on **Only select repositories** (your private sync repo).
9. In AstralSync, choose **GitHub App Login**, paste the Client ID, tap **Sign in**, enter the one-time code on GitHub, and approve.

## 4. Google Drive Sync

Because AstralSync has no central servers or shared API keys, you connect your own free Google Cloud OAuth client:

1. Open Google Cloud Console (`https://console.cloud.google.com`) and create a new project (for example, `AstralSync`).
2. **Enable Google Drive API**: open **APIs & Services > Library**, search for **Google Drive API**, and click **Enable**.
3. **Configure the OAuth consent screen (Google Auth Platform)**:
   - Choose **External** (or **Internal** on Google Workspace).
   - Enter an app name (for example, `AstralSync`), your user support email, and your developer contact email.
   - Under **Data Access / Scopes**, add **only** `https://www.googleapis.com/auth/drive.file` (this restricts AstralSync to files it creates — it cannot read the rest of your Drive).
   - Under **Audience / Test users**, add every Gmail address that will sign in. Note: while the app status is **Testing**, Google expires refresh tokens after **7 days** (re-sign in weekly, or publish the app when ready).
4. **Create the OAuth Client ID**:
   - Go to **APIs & Services > Credentials > Create Credentials > OAuth client ID** (or **Google Auth Platform > Clients > Create Client**).
   - **Option 1 (recommended):** pick **Web application**, then add **Authorized redirect URI** `http://127.0.0.1:53682/callback`.
   - **Option 2:** pick **Desktop app**. Google still issues a **Client Secret** for Desktop apps and requires it during token exchange.
   - Copy **both** the **Client ID** (`...apps.googleusercontent.com`) and the **Client Secret** (`GOCSPX-...`).
5. **Sign in inside AstralSync** (in the **Setup Wizard** or **Settings > Google Drive**):
   - Paste your **OAuth Client ID** and **OAuth Client Secret**.
   - Tap **Get login URL** (copies and opens the browser).
   - Sign in with the Gmail address you added as a test user. If Google shows "Google hasn't verified this app", tap **Advanced > Go to AstralSync (unsafe)** — it is your own Google Cloud project.
   - Approve the `drive.file` permission.
   - Your browser will redirect to `http://127.0.0.1:53682/callback?code=...` and show **"This site can't be reached"** or **"Connection refused"** — this is normal because nothing is listening on that local port.
   - Copy the **entire URL** from the browser address bar, paste it into **Authorization code or redirect URL** in AstralSync, and tap **Save code** (or **Save**).
6. **Verify and sync**:
   - In the Setup Wizard, tap **Next** to verify access and automatically detect any existing encrypted vault inside `AstralSyncVault`.
   - In Settings, tap **Test** to verify access to `AstralSyncVault`.
   - Setup never uploads automatically — tap **Sync** on **AstralSync Home** when you want to perform the first upload.

### Google Drive notes and troubleshooting

- **No subfolders inside `AstralSyncVault`:** AstralSync stores flat opaque files directly inside `AstralSyncVault` (`astralsync.vault.json`, `meta_latest.asm`, and `obj_...asb` encrypted blocks) so filenames and folder trees are never exposed.
- **Do not create `AstralSyncVault` manually:** with the `drive.file` scope, an OAuth Client ID can only see files and folders created by **that exact Client ID**. Use the same Client ID and Secret on every device sharing the vault.
- **Access blocked (403):** verify your Gmail address is added under **Audience / Test users** and **Google Drive API** is enabled.
- **`redirect_uri_mismatch`:** for a **Web application** client, confirm `http://127.0.0.1:53682/callback` is listed exactly under **Authorized redirect URIs** (no trailing slash).
- **Token stops working after 7 days:** expected when the Google Cloud app is left in **Testing** mode; sign in again or publish the app.
- **Optional secondary backup:** defaults to **None**. Under **Settings > Sync provider > Backup provider**, choose **Google Drive** (when primary is GitHub) or **GitHub** (when primary is Google Drive) for a one-way backup, which runs only when you tap Push or Sync now. Both directions support encrypted and unencrypted modes.

When Google Drive is set as primary in **Edit** mode, it polls roughly every 30 seconds using `changes.list`, auto-applies non-conflicting additions/edits after saving a backup, and queues conflicts for review. All uploads use Drive's resumable upload endpoint for reliability across Desktop and Mobile.

## 5. Manual Locking, Passwords, and Oversized Files

- **All locking and unlocking is manual**: there are no background or idle auto-lock timers.
- **Vault Lock / Unlock (Home header)**: tap **Lock** at the top of **AstralSync Home** to encrypt notes and attachments (up to the configured limit) on disk with a live progress bar, clear keys from memory, and open the master password page. Obsidian settings, themes, and plugins in `.obsidian/` are **never** encrypted locally so Obsidian keeps working. Custom-locked notes and folders are left untouched under their own passwords.
- **Optional launch screen lock**: when the vault is unlocked, the master password page stays hidden by default for fast launches. If you still want a launch password prompt without encrypting local files, turn on **Settings > Require master password on launch (screen lock)**.
- **Full vault config backup**: **Settings > Backup Obsidian settings, themes, and plugins** (on by default) includes safe `.obsidian/` files (`app.json`, appearance, themes, snippets, and other plugins) in remote sync. AstralSync's own folder (`plugins/astralsync/`), `workspace*.json`, `obsidian.json`, caches, logs, and `node_modules/` are always excluded. After setup/restore, later **Push** runs upload only changed files/settings/themes/plugins.
- **Master password page**: it cannot be closed or skipped with Close, Escape or app hotkeys; enter the master password to continue. When your data is encrypted, the page says it must be decrypted to unlock; with only the screen lock, that message is not shown. A live progress bar is shown while vault-locked files are decrypted back to normal readable files.
- **Custom passwords**: when locking a note or folder, you can reuse your main password or set a custom password just for that item. Unlocking the vault or a folder does not unlock child items that have their own password.
- **Attachments and oversized files**: locking encrypts binary attachments raw (`ASENC` without armor) and verifies round-trip decryption before overwriting disk. The default limit is **15 MiB** for mobile (Android/iOS) and low-RAM safety; you can override it (`1-200 MiB`) in **Settings > Max file size for encryption (MiB)** on Desktop. Files above the limit are skipped without canceling Push, Lock, or Unlock, and listed with exact sizes in a warning box on Home (**View all** / **Dismiss**) and a modal. On encrypt/push skips, reduce file size, move/remove the file, or raise the limit on Desktop. On decrypt skips, the file is still encrypted (not corrupted) — decrypt it on Desktop or with `scripts/offline-decrypt.mjs`.
- **Local names stay visible**: remote filenames are encrypted as random IDs, while local file and folder names remain plaintext on disk so Obsidian links and backlinks keep working. Use neutral names for sensitive notes and folders (for example, `Entry-001` or `Folder-A`).
- **Two-layer encryption (locked + encrypted backup)**: locking a note, folder, or vault encrypts it on disk (`lock-payload`), and encrypted **Push** wraps it inside a second `sync-blob` layer (both Argon2id + XChaCha20-Poly1305-IETF) with remote filenames hidden. Using a separate custom password on locked items keeps them unreadable even if someone obtains the master sync password (if both share one password, guessing that password unlocks both).
- **Removing a lock**: tap **Remove** next to any locked item in AstralSync Home (or right-click a locked note/folder in File Explorer). AstralSync scans only that scope, shows a progress bar, saves encrypted backups, decrypts files back to normal, and removes the lock scope.

## 6. Push, Pull, History, and Recovery

- **Block packing and changed-files-only Push**: on initial encrypted upload, AstralSync packs files `<= 7 MiB` into `7-8 MiB` encrypted `ASPK` + `ASENC` blocks and splits files `> 7 MiB` (up to the configured limit) into `<= 7 MiB` encrypted segments. On later **Push** runs, unchanged files stay referenced in existing immutable blocks/segments so only new or edited files are encrypted and uploaded. Deletions only update the encrypted manifest, and pushing with zero changes skips creating an empty commit.
- **Push** (GitHub): checks the remote branch before pushing, displays live scan/encrypt/upload progress per block, and enforces a 30-second cooldown.
- **Pull**: always checks the latest commit by default and opens a difference table when remote changes exist. Deletions and large replacements ask for confirmation and save backups first. Only Markdown (`.md`) base snapshots are kept locally for 3-way merge.
- **Commit history limit**: defaults to `7` commits (set `0` to keep all history). Trimming uses GitHub GraphQL `updateRefs` with `beforeOid` so it refuses to overwrite concurrent pushes. It is not guaranteed secure erasure on GitHub's servers.
- **Restore from commit**: tap **History** on AstralSync Home (or **Restore commit** in Settings) to browse older commits and preview or restore files through the difference table.
- **Offline export and block extraction**: tap **Export** to save a single `.asexport` archive you can decrypt without Obsidian using `scripts/offline-decrypt.mjs`. Use `--extract-pack <out-dir> --vault-header astralsync.vault.json` to extract files from an encrypted remote `ASPK` block.

## 7. Safety Notes

- **Encrypted files cannot be decrypted without their password.** There is no reset or recovery key, and this also applies to encrypted backups and `.asexport` archives. Store your password safely.
- If you forget it and the master password page blocks Obsidian, close the app and rename `main.js` inside `.obsidian/plugins/astralsync/`. This only disables the plugin. Encrypted files stay encrypted, so keep them and `data.json` in case you remember the password later.
- Do not run another sync tool (Obsidian Sync, iCloud, Dropbox, Syncthing, Git) on the same vault.
- Check Obsidian's File Recovery plugin, search caches, device backups, and other installed plugins, as they may retain copies of unlocked text.
