# AstralSync

Encrypted backup and optional local locking for Obsidian (desktop and mobile). Uses Argon2id and XChaCha20-Poly1305-IETF (`libsodium-wrappers-sumo`) with your own GitHub or Google Drive account. No AstralSync servers, telemetry, or subscriptions.

> Status: early prototype. It has not had an independent security review. Test locking, syncing, restore, and offline recovery on a throwaway vault before using it for important notes.

> mobile testest properly evey settings work and mobile layout is not broken pc still left to check
> Ios not checked yet.

## Who It Is For (Example Use Cases)

AstralSync is designed for **small vaults, journaling, and private notes** — not very large projects.

- **200-300 MB journal or vault (phone + PC):** Keep notes, photos, and short videos etc **each individual file is under 15 MiB**. Keep your active vault **unlocked locally** for fast daily writing; AstralSync encrypts and backs everything up when you tap **Push**.

- **Or Multi-vault workflow:** Keep separate vaults such as `2025`, `2026`, monthly, or weekly vaults. When you finish one and plan to close it for a long time, tap **Lock** to encrypt its files on disk while keeping your active daily vault unlocked for speed. *You can lock and unlock anytime*, though locking large vaults is slow on mobile (*like teasted with a 500mb vault takes 30sec on mid range mobile phone and 9sec on s22ultra*,) so avoid locking big vaults if you use them daily.

  
- **Larger projects (PC / Windows only):** If you only use Windows/PC and do not sync to a phone, larger vaults are practical because PC encrypts and decrypts much faster than Android/iOS. The default **15 MiB per-file limit** still applies unless you raise it in Settings on Desktop.

## How It Works

- **Unlocked locally = fast:** Normal editing runs with zero encryption overhead. The master password page does **not** appear on launch unless the vault is locked (or you turn on the optional **screen lock** toggle in Settings).
- **Manual Lock / Unlock:** Tap **Lock** on **AstralSync Home** to encrypt notes and attachments on disk with a live progress bar (Obsidian settings, themes, and plugins in `.obsidian/` are **never** encrypted locally so Obsidian keeps working — they are backed up encrypted on **Push**). There are no background or idle auto-lock timers. When locked, the closeable master password page appears on launch (3 tries, then a 1-minute lockout) and decrypts files back with a live progress bar.
- **Two-layer encryption (locked + encrypted backup):** When a note, folder, or vault is **locked** locally (`lock-payload`) and uploaded with **encrypted backup** enabled (`sync-blob`), the remote copy is wrapped in **two independent Argon2id + XChaCha20-Poly1305-IETF layers** with remote filenames hidden inside the encrypted manifest. Use a **separate custom password** on locked items for strongest protection — even someone with your master sync password cannot read them. (If both layers share the same password, guessing that one password unlocks both.)
- **Full vault backup:** **Push** encrypts vault files plus safe Obsidian config (`app.json`, appearance, themes, snippets, and other plugins) into `7-8 MiB` `ASPK` + `ASENC` blocks (files `> 7 MiB` split into segments). AstralSync's own folder (`plugins/astralsync/`), workspace layouts, caches, and vault paths are always excluded. Later **Push** runs upload only new or changed files.
- **First-time restore:** When Setup connects to a repo with an existing vault, it verifies your master password and lets you **restore the full vault** or **only themes, plugins, and settings** (without copying vault paths or workspace files). Setup never uploads files automatically.
- **Oversized files:** Files above the limit (default `15 MiB` for Android/iOS and low-RAM safety; overridable `1-200 MiB` in Settings for Desktop) are skipped without canceling Push, Lock, or Unlock, never uploaded unencrypted, and listed in a warning box and modal.

## Installation

Once listed in the Obsidian directory, install from **Settings > Community plugins > Browse**.

Manual install:

1. Download `manifest.json`, `main.js`, and `styles.css`.
2. Copy them into `<your-vault>/.obsidian/plugins/astralsync/` (or your custom config folder).
3. Enable **AstralSync** in **Settings > Community plugins**.

## Quick Start

1. Follow the 3-step setup wizard: pick **GitHub**, **Google Drive**, or **Local only**.
2. Choose **Use encrypted backup** (sets a master password) or **Not encrypted**.
3. If an existing vault is detected, enter your master password and choose **Restore full vault**, **Themes, plugins & settings only**, or **Do not restore**. Otherwise tap **Finish** and press **Push** manually on Home when ready.

Full instructions are in [docs/SETUP_GUIDE.md](docs/SETUP_GUIDE.md).

## Network Endpoints and Permissions

Requests are sent only when you configure and use sync:

- **GitHub:** `https://api.github.com`, `https://github.com/login/device/code`, `https://github.com/login/oauth/access_token`
- **Google Drive:** `https://accounts.google.com/o/oauth2/v2/auth`, `https://oauth2.googleapis.com/token`, `https://www.googleapis.com/drive/v3`, `https://www.googleapis.com/upload/drive/v3` (`drive.file` scope)

GitHub tokens are stored via Obsidian's Keychain (`SecretStorage`), not plaintext in `data.json`. Google Drive OAuth tokens are stored locally in plugin `data.json`. All credentials are excluded from sync payloads.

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

## Limitations

- Forgotten passwords cannot be recovered.
- Do not rely on AstralSync for very large projects on mobile (Android/iOS). Default `15 MiB` per-file limit applies because Obsidian buffers whole files in memory.
- Local file and folder names remain plaintext on disk so Obsidian links keep working (remote filenames are random IDs when encrypted backup is enabled).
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
