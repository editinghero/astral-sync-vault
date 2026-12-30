# Setup Guide

Step-by-step instructions for connecting GitHub or Google Drive, setting passwords, and recovering files.

## 1. Encryption vs Private Repo Only

A **private repository or private Drive folder already keeps your vault private from the public**. Enable AstralSync encryption and encrypted uploads primarily for **general notes and journals** when you want extra protection against the cloud host reading file contents.

Know the trade-offs before enabling encryption on a whole vault:

- Large files/attachments (videos, big PDFs, archives) and large databases cannot be encrypted safely on mobile (Android/iOS) because Obsidian buffers entire files in WebView memory. AstralSync defaults to a **15 MiB per-file limit** (overridable `1-200 MiB` in **Settings > Max file size for encryption (MiB)** for Desktop). Files over the limit are skipped without canceling the run and listed in a warning box and modal.
- Forgotten passwords cannot be recovered.
- Encrypted images and PDFs do not display inside Obsidian's built-in viewer while locked on disk; use **Unlock**, **Remove lock**, or `scripts/offline-decrypt.mjs` to open them.
- Search, tags, and outgoing links inside locked notes are unavailable while encrypted.

## 2. First Run

Open Obsidian after enabling AstralSync. The 3-step setup wizard runs automatically:

1. **Sync provider**: pick **GitHub**, **Google Drive**, or **Local only**.
2. **Backup protection**:
   - **Use encrypted backup**: sets a master password used for encrypted cloud uploads and vault Lock/Unlock.
   - **Not encrypted**: skips the master password for cloud uploads. You can still lock individual notes, folders, or the vault locally with a password.
3. **Finish**: shows a progress bar while deriving the master key verifier and saving settings. Setup **never uploads files automatically**. It opens **AstralSync Home** right away so you can tap **Push** or **Lock** manually when ready.

After setup, launches show the closeable master password page (3 wrong tries, then a 1-minute lockout) when the vault is locked or encrypted backup has a master password, followed by mode selection if enabled:

- **Edit**: normal writing and syncing.
- **Pull**: check a server backup or changes from another device before editing.
- **Read-only**: view notes only; editing and network calls are blocked.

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

1. Create a project in Google Cloud Console and enable **Google Drive API**.
2. Configure the OAuth consent screen with only the `https://www.googleapis.com/auth/drive.file` scope.
3. Create an OAuth Client ID with redirect URI `http://127.0.0.1:53682/callback`.
   - If you pick **Desktop app**, Google also gives you a **Client Secret** and still requires it during token exchange.
4. Paste the **Client ID** (and **Client Secret** if Google issued one) into **Settings > Google Drive**.
5. Tap **Get login URL**, sign in in your browser, copy the full redirected URL from the address bar (the browser may show "site can't be reached" at `127.0.0.1:53682`, which is normal), paste it into AstralSync, and tap **Save**.
6. Tap **Test** in Settings to verify access to the `AstralSyncVault` folder.

When Google Drive is set as primary in **Edit** mode, it polls roughly every 15 seconds using `changes.list`, auto-applies non-conflicting additions/edits after saving a backup, and queues conflicts for review. Files larger than 4 MiB use Drive's resumable upload endpoint.

## 5. Manual Locking, Passwords, and Oversized Files

- **All locking and unlocking is manual**: there are no background or idle auto-lock timers.
- **Vault Lock / Unlock (Home header)**: tap **Lock** at the top of **AstralSync Home** to encrypt every unlocked file (up to the configured limit) on disk with a live progress bar, clear keys from memory, and open the master password page. Custom-locked notes and folders are left untouched under their own passwords.
- **Closeable master password page**: tap **Close** (or press Escape when not decrypting) to dismiss the page while keeping the vault locked. Reopen it anytime from **Unlock** on Home, **Unlock** in the File Explorer strip, or the command palette (**Open master password / Unlock vault**). Entering the master password shows a live progress bar while decrypting vault-locked files back to normal readable files.
- **Custom passwords**: when locking a note or folder, you can reuse your main password or set a custom password just for that item. Unlocking the vault or a folder does not unlock child items that have their own password.
- **Attachments and oversized files**: locking encrypts binary attachments raw (`ASENC` without armor) and verifies round-trip decryption before overwriting disk. The default limit is **15 MiB** for mobile (Android/iOS) and low-RAM safety; you can override it (`1-200 MiB`) in **Settings > Max file size for encryption (MiB)** on Desktop. Files above the limit are skipped without canceling Push, Lock, or Unlock, and listed with exact sizes in a warning box on Home (**View all** / **Dismiss**) and a modal. On encrypt/push skips, reduce file size, move/remove the file, or raise the limit on Desktop. On decrypt skips, the file is still encrypted (not corrupted) — decrypt it on Desktop or with `scripts/offline-decrypt.mjs`.
- **Local names stay visible**: remote filenames are encrypted as random IDs, while local file and folder names remain plaintext on disk so Obsidian links and backlinks keep working. Use neutral names for sensitive notes and folders (for example, `Entry-001` or `Folder-A`).
- **Removing a lock**: tap **Remove** next to any locked item in AstralSync Home. AstralSync backs up encrypted files first, decrypts them back to normal files, and removes the lock scope.

## 6. Push, Pull, History, and Recovery

- **Block packing and changed-files-only Push**: on initial encrypted upload, AstralSync packs files `<= 7 MiB` into `7-8 MiB` encrypted `ASPK` + `ASENC` blocks and splits files `> 7 MiB` (up to the configured limit) into `<= 7 MiB` encrypted segments. On later **Push** runs, unchanged files stay referenced in existing immutable blocks/segments so only new or edited files are encrypted and uploaded. Deletions only update the encrypted manifest, and pushing with zero changes skips creating an empty commit.
- **Push** (GitHub): checks the remote branch before pushing, displays live scan/encrypt/upload progress per block, and enforces a 30-second cooldown.
- **Pull**: always checks the latest commit by default and opens a difference table when remote changes exist. Deletions and large replacements ask for confirmation and save backups first. Only Markdown (`.md`) base snapshots are kept locally for 3-way merge.
- **Commit history limit**: defaults to `7` commits (set `0` to keep all history). Trimming uses GitHub GraphQL `updateRefs` with `beforeOid` so it refuses to overwrite concurrent pushes. It is not guaranteed secure erasure on GitHub's servers.
- **Restore from commit**: tap **History** on AstralSync Home (or **Restore commit** in Settings) to browse older commits and preview or restore files through the difference table.
- **Offline export and block extraction**: tap **Export** to save a single `.asexport` archive you can decrypt without Obsidian using `scripts/offline-decrypt.mjs`. Use `--extract-pack <out-dir> --vault-header astralsync.vault.json` to extract files from an encrypted remote `ASPK` block.

## 7. Safety Notes

- Forgotten passwords cannot be recovered.
- Do not run another sync tool (Obsidian Sync, iCloud, Dropbox, Syncthing, Git) on the same vault.
- Check Obsidian's File Recovery plugin, search caches, device backups, and other installed plugins, as they may retain copies of unlocked text.
