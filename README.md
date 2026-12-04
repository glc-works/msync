# MSync — Cross-Platform Manga Reader & Sync Clients

Unified multi-platform client monorepo for **Android, iOS, HarmonyOS NEXT (5+), Desktop (Windows/macOS/Linux), and Browser**, all sharing the pure-Rust core in [`glc-works/msync-core`](https://github.com/glc-works/msync-core).

> Existing Android & HarmonyOS 2–4 (AOSP) users with full Keiyoushi `.apk` extension support continue using [`glc-works/mihon-sync`](https://github.com/glc-works/mihon-sync) (`id.glcode.mihonsync`) — every client in this repo shares the exact same Sync v1 wire protocol (`devices/` for `default` profile, `profiles/<profileId>/devices/` for additional profiles).

## Repository Layout

| Path | Target Platforms | Core Bridge | Status |
| :--- | :--- | :--- | :--- |
| `packages/core-ts/` | Browser & HarmonyOS NEXT shared logic | `MsyncCoreBridge` (`msync-wasm` / `libmsync_napi`) | Implemented & unit-tested |
| `apps/harmony/` | **HarmonyOS NEXT (5+ / API 12+)** | NAPI C++ (`msync_napi.cpp` → `libmsync_ffi.so`) + HUKS + `userAuth` | DevEco project scaffold + NAPI bridge + ArkUI pages |
| `apps/web/` | **Browser / PWA** | `msync-wasm` (`wasm-bindgen`) + Companion Server (Suwayomi/Komga) | Browser shell scaffold |
| `apps/mobile-desktop/` | **Android, iOS, Windows, macOS, Linux** | `msync-ffi` (`msync_ffi.udl` UniFFI / Flutter Rust Bridge) | Architecture & FFI integration scaffold |

## Key Capabilities

- **Unlimited $N$-Profile Privacy Vault**: Visible & stealth hidden profiles, Argon2id PIN / native Biometric unlock, `FLAG_SECURE` / `setWindowPrivacyMode`, auto-lock back to `default` on background, and optional `XChaCha20-Poly1305` E2E encrypted cloud sync.
- **Zero-Friction Migration from Mihon**: 1-tap `.tachibk` import/export and zero-copy dual-read support for both loose-image folders and `.cbz` archives via `msync-migrate`.
- **Canonical Work & Normalized Tag Search**: Self-owned `CanonicalWork` (`msw_...`), EN/ID/romaji `TagNormalizer`, and normalized chapter numbers across sources.

## Verification

```bash
npm test
```

> Note: HarmonyOS NEXT `.hap` compilation and Huawei AGC signing require Huawei DevEco Studio / HarmonyOS SDK (`hvigorw`).
