# AstralSync

Private journaling for Obsidian. Lock your notes with a password and back them up, encrypted, to **your own** GitHub or Google Drive. No AstralSync servers, telemetry or subscriptions.

> **Early release.** Not independently security audited. Tested on Android; desktop testing is still in progress and iOS is untested. Try it on a spare vault first. **Forgotten passwords cannot be recovered.**

| Home | Locks | Unlock |
|---|---|---|
| ![Home](docs/screenshots/1-home.png) | ![Locks](docs/screenshots/2-locks.png) | ![Unlock](docs/screenshots/3-unlock.png) |

| Sync | GitHub |
|---|---|
| ![Sync](docs/screenshots/4-sync.png) | ![GitHub](docs/screenshots/5-github.png) |

## What you can do

- **Lock** a note, folder or the whole vault, with the master password or a separate one.
- **Write at normal speed** while unlocked. Nothing is encrypted until you lock or back up.
- **Back up** to a private GitHub repo or Google Drive, and review differences before applying changes.
- **Recover offline** from an exported archive, without Obsidian.
- **Backup Full Vault** all the setting plugin and configuration, with easy restore option 

## Quick start

1. Install **AstralSync** from **Settings > Community plugins > Browse**.
2. In the setup wizard, choose **GitHub**, **Google Drive** or **Local only**.
3. Choose encrypted or unencrypted backup. For encrypted, set a master password and keep it safe.
4. Tap **Push** (GitHub) or **Sync now** (Google Drive) for your first backup.

Step-by-step token and OAuth instructions: [Setup Guide](docs/SETUP_GUIDE.md).

## Is it right for you?

It suits journals and small or medium vaults (around 200-300 MB). Each file can be up to **15 MiB** by default (adjustable on desktop). Locking large vaults is slow on phones: a 500 MB test took about 30 s on a mid-range phone and 9 s on an S22 Ultra. For long-term storage, consider one vault per year and lock the finished ones.

## How It Works

- **Unlocked locally = fast:** Normal editing runs with zero encryption overhead. The master password page does **not** appear on launch unless the vault is locked (or you turn on the optional **screen lock** toggle in Settings).
- **Manual Lock / Unlock:** Tap **Lock** on **AstralSync Home** to encrypt notes and attachments on disk with a live progress bar (Obsidian settings, themes, and plugins in `.obsidian/` are **never** encrypted locally so Obsidian keeps working — they are backed up encrypted on **Push**). There are no background or idle auto-lock timers. When locked, the master password page (which cannot be closed) appears on launch (3 tries, then a 1-minute lockout) and decrypts files back with a live progress bar.
- **Two-layer encryption (locked + encrypted backup):** When a note, folder, or vault is **locked** locally (`lock-payload`) and uploaded with **encrypted backup** enabled (`sync-blob`), the remote copy is wrapped in **two independent Argon2id + XChaCha20-Poly1305-IETF layers** with remote filenames hidden inside the encrypted manifest. Use a **separate custom password** on locked items for strongest protection — even someone with your master sync password cannot read them. (If both layers share the same password, guessing that one password unlocks both.)
- **Full vault backup:** **Push** encrypts vault files plus safe Obsidian config (`app.json`, appearance, themes, snippets, and other plugins) into `7-8 MiB` `ASPK` + `ASENC` blocks (files `> 7 MiB` split into segments). AstralSync's own folder (`plugins/astralsync/`), workspace layouts, caches, and vault paths are always excluded. Later **Push** runs upload only new or changed files.
- **First-time restore:** When Setup connects to a repo with an existing vault, it verifies your master password and lets you **restore the full vault** or **only themes, plugins, and settings** (without copying vault paths or workspace files). Setup never uploads files automatically.
- **Oversized files:** Files above the limit (default `15 MiB` for Android/iOS and low-RAM safety; overridable `1-200 MiB` in Settings for Desktop) are skipped without canceling Push, Lock, or Unlock, never uploaded unencrypted, and listed in a warning box and modal.

## Manual installation


1. Download `manifest.json`, `main.js`, and `styles.css`.
2. Copy them into `<your-vault>/.obsidian/plugins/astralsync/` (or your custom config folder).
3. Enable **AstralSync** in **Settings > Community plugins**.

## Network Endpoints and Permissions

Requests are sent only when you configure and use sync:

- **GitHub:** `https://api.github.com`, `https://github.com/login/device/code`, `https://github.com/login/oauth/access_token`
- **Google Drive:** `https://accounts.google.com/o/oauth2/v2/auth`, `https://oauth2.googleapis.com/token`, `https://www.googleapis.com/drive/v3`, `https://www.googleapis.com/upload/drive/v3` (`drive.file` scope)

GitHub and Google Drive tokens/secrets are stored via Obsidian's Keychain (`SecretStorage`), not plaintext in `data.json`, and all credentials are excluded from sync payloads.

Flagged APIs used:
- `vault.getFiles`: lists vault files for locking, export, and sync comparison.
- `navigator.clipboard.writeText`: write-only when tapping **Copy code** (GitHub Device Flow) or **Get login URL** (Google Drive).

## Offline Recovery

Requires Node.js and `libsodium-wrappers-sumo`:

```bash
# Locked note or attachment
node scripts/offline-decrypt.mjs path/to/note.md recovered.md

# Single remote blob or manifest
node scripts/offline-decrypt.mjs obj/<id>.asb recovered.bin --vault-header astralsync.vault.json

# Multi-file ASPK sync block
node scripts/offline-decrypt.mjs obj/<id>.asb --extract-pack ./recovered-files --vault-header astralsync.vault.json

# Export archive (.asexport)
node scripts/offline-decrypt.mjs backup.asexport --extract-export ./recovered-vault
```

## Forgot your password?

**Encrypted files cannot be decrypted without their password.** There is no reset, backdoor or recovery key, and nobody (including the developer) can recover them. This also applies to encrypted backups on GitHub or Google Drive, `.asexport` archives and the offline decrypt script.

- Store your password in a password manager or another safe place.
- Items locked with their own separate password need that password, not the master password.
- Files that were never locked stay readable in a file manager.

The master password page cannot be closed. To open Obsidian again without the password, close the app and rename `main.js` inside `.obsidian/plugins/astralsync/` (your file manager must show hidden folders). This does **not** decrypt anything. Keep `data.json` and your encrypted files in case you remember the password later.

## Limitations

- Forgotten passwords cannot be recovered.
- Do not rely on AstralSync for very large projects on mobile (Android/iOS). Default `15 MiB` per-file limit applies because Obsidian buffers whole files in memory.
- Local file and folder names remain plaintext on disk(**when forgot to lock the vault before closing it** but **the "locked file/folder" are always encrypted, unlocking only in temp storage then locked even the app crashes then also**) so Obsidian links keep working (remote filenames are *always* encrypted with random IDs **when encrypted backup is enabled**).
- Encrypted images and PDFs do not render inline in Obsidian until unlocked, removed, or offline-decrypted.
- Obsidian settings/themes/plugins are never encrypted locally on disk (and other plugins' `data.json` files are included when config backup is enabled).
- The optional launch screen lock does not encrypt files on disk; only tapping **Lock** encrypts local files.
- Do not run another sync tool (Obsidian Sync, iCloud, Dropbox, Syncthing, Git) on the same vault.
- GitHub history trimming is not secure erasure.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
node scripts/benchmark-kdf.mjs
```

Docs: [SETUP_GUIDE.md](docs/SETUP_GUIDE.md) | [FORMAT_SPEC.md](docs/FORMAT_SPEC.md) | [THREAT_MODEL.md](docs/THREAT_MODEL.md) | [BENCHMARKS.md](docs/BENCHMARKS.md) | [TEST_VECTORS.md](docs/TEST_VECTORS.md) | [RESEARCH_AND_LIMITS.md](docs/RESEARCH_AND_LIMITS.md) | [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

## License

MIT. See [LICENSE](LICENSE).
