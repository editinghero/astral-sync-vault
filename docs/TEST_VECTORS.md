# AstralSync v1 Deterministic Test Vectors

> **Warning**: Fixed salts, nonces, and DEKs below are strictly for verifying cross-implementation decryption. Never reuse them in real encryption.

## Vector 1: `lock-payload-argon2id-64mib-3iter-single-chunk`
- **Password**: `correct horse battery staple`
- **KDF**: Argon2id v1.3 (`opsLimit = 3`, `memLimit = 67108864` / 64 MiB)
- **Salt (hex)**: `11111111111111111111111111111111`
- **Derived KEK (hex)**: `52788f97e33c4b7303bf44bb477bf48441100c40f106ed6509fd2c02f8f5e298`
- **DEK (hex)**: `4444444444444444444444444444444444444444444444444444444444444444`
- **Plaintext BLAKE2b-256**: `6873f3ad39642f782ce8a45419e6e54a6399abe5c4e3c0bca527d31abe3301ea`
- **Envelope BLAKE2b-256**: `cc065c49b75047e736e6c6ccb28655cd94489ed1e47995d839440a86cac86a00`

Full JSON payload (including `envelopeBase64` and `armoredMarkdown`): [TEST_VECTORS.json](./TEST_VECTORS.json)
