# Setup Guide

Step-by-step instructions for connecting GitHub or Google Drive, setting passwords, and recovering files.

## 1. Encryption vs Private Repo Only

A **private repository or private Drive folder already keeps your vault private from the public**. Enable AstralSync encryption and encrypted uploads primarily for **general notes and journals** when you want extra protection against the cloud host reading file contents.

Know the trade-offs before enabling encryption on a whole vault:

- Large files/attachments (videos, big PDFs, archives) and large databases cannot be encrypted safely on mobile because Obsidian buffers entire files in WebView memory. AstralSync enforces a **15 MiB per-file limit** when encrypting.
- Forgotten passwords cannot be recovered.
- Encrypted images and PDFs do not display inside Obsidian's built-in viewer while locked on disk; use **Remove lock** or `scripts/offline-decrypt.mjs` to open them.
- Search, tags, and outgoing links inside locked notes are unavailable while encrypted.

## 2. First Run

Open Obsidian after enabling AstralSync. The 3-step setup wizard runs automatically:

1. **Sync provider**: pick **GitHub**, **Google Drive**, or **Local only**.
2. **Backup protection**:
   - **Use encrypted backup**: sets a master password. Asked full-screen on every launch (3 tries, then a 1-minute lockout) to unlock sync. Notes or folders explicitly marked locked stay locked until you tap them.
   - **Not encrypted**: skips the launch password and uploads files without an outer sync encryption layer. You can still lock individual notes or folders locally with a password.
3. **Finish**: AstralSync initializes an empty repo if needed and opens **AstralSync Home**.

After setup, each launch asks for a mode:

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
7. Pick the private repo from the list. Newly created repos and empty repos initialize automatically (if GitHub returns HTTP 404, double-check that your token has **Contents: Read and write** on that repo, or enable **Add a README file** when creating the repo).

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

## 5. Passwords and Locking

- **Locked items vs sync password**: in encrypted backup mode, the launch master password unlocks sync only. Any note, folder, or vault you explicitly lock stays locked until you tap it and enter its password (even if it uses the same password).
- **Custom passwords**: when locking a note or folder, you can reuse your main password or set a custom password just for that item. Unlocking a folder or vault does not unlock child items that have their own password.
- **Attachments**: locking encrypts binary attachments raw (`ASENC` without armor) and verifies round-trip decryption before overwriting disk. Files over 15 MiB are skipped and left untouched with a warning notice. Because Obsidian's built-in image and PDF viewers read raw disk bytes directly, use **Remove lock** (or `scripts/offline-decrypt.mjs`) when you need to view a locked attachment.
- **Local names stay visible**: remote filenames are encrypted as random IDs, while local file and folder names remain plaintext on disk so Obsidian links and backlinks keep working. Use neutral names for sensitive notes and folders (for example, `Entry-001` or `Folder-A`).
- **Removing a lock**: tap **Remove** next to any locked item in AstralSync Home. AstralSync backs up encrypted files first, decrypts them back to normal files, and removes the lock scope.

## 6. Push, Pull, History, and Recovery

- **Push** (GitHub): checks the remote branch before pushing, displays a live progress bar, and enforces a 30-second cooldown.
- **Pull**: always checks the latest commit by default and opens a difference table when remote changes exist. Deletions and large replacements ask for confirmation and save backups first.
- **Commit history limit**: defaults to `7` commits (set `0` to keep all history). Trimming uses GitHub GraphQL `updateRefs` with `beforeOid` so it refuses to overwrite concurrent pushes. It is not guaranteed secure erasure on GitHub's servers.
- **Restore from commit**: tap **History** on AstralSync Home (or **Restore commit** in Settings) to browse older commits and preview or restore files through the difference table.
- **Offline export**: tap **Export** to save a single `.asexport` archive you can decrypt without Obsidian using `scripts/offline-decrypt.mjs`.

## 7. Safety Notes

- Forgotten passwords cannot be recovered.
- Do not run another sync tool (Obsidian Sync, iCloud, Dropbox, Syncthing, Git) on the same vault.
- Check Obsidian's File Recovery plugin, search caches, device backups, and other installed plugins, as they may retain copies of unlocked text.
