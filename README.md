# MSync — Cross-Platform Manga Reader & Sync Clients

Unified multi-platform client monorepo for **Android, iOS, HarmonyOS NEXT (5+), Desktop (Windows/macOS/Linux), and Browser**, all sharing the pure-Rust core in [`glc-works/msync-core`](https://github.com/glc-works/msync-core).

> Existing Android & HarmonyOS 2–4 (AOSP) users with full Keiyoushi `.apk` extension support continue using [`glc-works/mihon-sync`](https://github.com/glc-works/mihon-sync) (`id.glcode.mihonsync`) — every client in this repo shares the exact same Sync v1 wire protocol (`devices/` for `default` profile, `profiles/<profileId>/devices/` for additional profiles).

## Repository Layout

| Path | Target Platforms | Core Bridge | Status |
| :--- | :--- | :--- | :--- |
| `packages/core-ts/` | Browser & HarmonyOS NEXT shared logic | `MsyncCoreBridge` (`msync-wasm` / `libmsync_napi`) | Implemented & unit-tested |
| `apps/web/` | **Browser / PWA** ([Live on GitHub Pages](https://glc-works.github.io/msync/)) | `msync-wasm` (`wasm-bindgen`) + Portable BYOR plugins + Suwayomi / Komga | Production-deployed PWA |
| `apps/android/` | **Native Android (`id.glcode.msync`)** — Huawei AppGallery & Play Store ready | Pure Jetpack Compose + Material 3 + `msync-sources` v2 (Ed25519/SHA-256) + CBZ + MSE2 Sync v1 | 1.8 MB R8 APK · 2 permissions (`INTERNET`, `ACCESS_NETWORK_STATE`) |
| `apps/harmony/` | **HarmonyOS NEXT (5+ / API 12+)** | NAPI C++ (`msync_napi.cpp` → `libmsync_ffi.so`) + HUKS + `userAuth` | Full C ABI NAPI parity + ArkUI shell |
| `apps/mobile-desktop/` | **Android, iOS, Windows, macOS, Linux** | `msync-ffi` (`msync_ffi.h`) + `msync` native Desktop CLI (`glc-works/msync-core` releases) | C ABI & native Desktop CLI ready |

## Key Capabilities

- **Unlimited $N$-Profile Privacy Vault**: Visible & stealth hidden profiles, Argon2id PIN / native Biometric unlock, cross-device custom `profileId` pairing, `FLAG_SECURE` / `setWindowPrivacyMode`, auto-lock back to `default` on background, and **MSE2 (`AES-256-GCM`)** + **MSE1 (`XChaCha20-Poly1305`)** E2E encrypted Sync v1 (WebDAV, GLC Drive, and S3/R2 SigV4).
- **Zero-Friction Migration from Mihon**: 2-way `.tachibk` import/export, zero-copy dual-read for loose-image folders & `.cbz`, 1-click **Pack to .cbz** (`ComicInfo.xml` + `msync.json`) in Web PWA and `msync compact` on Desktop CLI.
- **Canonical Work, Normalized Tag Search & Layer-2 Anchor Catalog**: Self-owned `CanonicalWork` (`msw_...`), conservative `WorkMatcher` auto-link + reversible merge/split, EN/ID/romaji `TagNormalizer`, normalized chapter numbers, and offline anonymous Curated Anchor Catalog enrichment (`USER_OVERRIDE` never overwritten).
- **Portable Non-APK Plugin Repos (BYOR)**: Zero bundled sites — add separate third-party Ed25519-signed repositories (`index.json`) or `.msync-src.json` declarative JSON/HTML bundles verified & sandboxed inside Rust WASM/FFI (SHA-256 checked, HTTPS-only, anti-SSRF, profile NSFW-isolated). See the standalone GitHub Pages starter template at [`glc-works/msync-plugin-repo-template`](https://github.com/glc-works/msync-plugin-repo-template).
- **Online Companion Servers (Optional)**: Full search, source listing, chapter/book listing, and page streaming from self-hosted **Suwayomi** (Tachidesk) and **Komga**.

## Verification

```bash
npm test
```

> Note: HarmonyOS NEXT `.hap` compilation and Huawei AGC signing require Huawei DevEco Studio / HarmonyOS SDK (`hvigorw`).
