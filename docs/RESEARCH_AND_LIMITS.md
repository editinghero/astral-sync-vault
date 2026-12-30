# Platform Notes and Licenses

Notes collected before implementation.

## Reference Repositories

No source code was copied from any of these projects. AstralSync is MIT-licensed and bundles only `libsodium-wrappers-sumo` (ISC).

| Repository | License | How it was used |
|---|---|---|
| `flo-wolf/obsidian-enclave` | None declared | Behavior reference only (per-item locks, keeping local filenames for links) |
| `danzar/Obsidian-Locker` (Lockbox) | GPL-3.0-or-later | Behavior reference only (test-decrypt check before overwriting disk) |
| `qing3962/password-protection` | MIT | Behavior reference only (intercepting `openFile` to block locked items) |
| `solidens/gitvault-sync` | MIT | Sync flow comparison |
| `livan116/github-valut-sync` | MIT | GitHub sync comparison |
| `richardx366/Obsidian-Google-Drive` | 0-BSD | Drive API / mobile OAuth comparison |
| `marckfp/obsidian-proton-sync` | GPL-3.0-or-later | Future reference only (Proton Drive excluded in v1) |
| `libsodium-wrappers-sumo` 0.9.0 | ISC | Bundled cryptographic primitives |

## Obsidian Mobile Limits

- No Node.js built-ins (`fs`, `crypto`, `path`, `Buffer`) on mobile. Core code uses Web APIs and bundled libsodium WASM.
- `requestUrl` buffers full responses in memory (no streaming). Envelope encryption chunks payloads at 1 MiB, sync uploads pack files `<= 7 MiB` into `7-8 MiB` `ASPK` blocks, and files `> 7 MiB` split into `<= 7 MiB` segments. Default per-file limit is `15 MiB` (overridable `1-200 MiB` in Settings for Desktop; PC encrypts/decrypts much faster than Android/iOS).
- Android biometrics without PIN/pattern fallback require native Android `BiometricPrompt` code, which community plugins cannot ship inside Capacitor WebView, so biometrics are omitted.
- `MetadataCache` reads raw bytes from disk directly, so outgoing links inside encrypted files are not indexed while locked.
- Mobile OAuth uses external browser sign-in plus pasting the redirect URL or authorization code because Capacitor cannot bind a loopback HTTP server.
- GitHub REST `PATCH /git/refs` has no `expectedOldSha` parameter, so history trimming uses GraphQL `updateRefs` with `beforeOid`.
