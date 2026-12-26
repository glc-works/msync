# Komikumo (コミクモ) — Cross-Platform Manga, Manhwa & Manhua Reader & Sync Clients

Unified multi-platform client monorepo for **Komikumo Exp (experimental Android)**, iOS, HarmonyOS NEXT (5+), **Komikumo Desktop** (Windows/macOS/Linux), and **Komikumo Web Reader**, all sharing the pure-Rust core in [`glc-works/komikumo-core`](https://github.com/glc-works/komikumo-core).

> **Komikumo (コミクモ)** — formerly **MSync** — is a local-first cross-platform reader for **Manga, Manhwa, Manhua**, and comics with zero-server multi-device **Sync v1**, encrypted Private Vaults, and seamless `.tachibk` migration from [Mihon](https://github.com/mihonapp/mihon).

> The main Android app is **Komikumo** ([`glc-works/komikumo-android`](https://github.com/glc-works/komikumo-android), `id.glcode.mihonsync`). The experimental Android client in this repo is labeled **Komikumo Exp** (`id.glcode.msync`) so both apps can sit side-by-side on one phone. Every client in this repo shares the exact same Sync v1 wire protocol (`devices/` for `default` profile, `profiles/<profileId>/devices/` for additional profiles) and preserves full backwards compatibility with `msync://` alongside `komikumo://` deep links.

## Repository Layout

| Path | Target Platforms | Core Bridge | Status |
| :--- | :--- | :--- | :--- |
| `packages/core-ts/` | Browser & HarmonyOS NEXT shared logic | `MsyncCoreBridge` (`msync-wasm` / `libmsync_napi`) | Implemented & unit-tested |
| `apps/web/` | **Komikumo Web Reader** ([Live at app.komikumo.com](https://app.komikumo.com/)) | `msync-wasm` (`wasm-bindgen`) + Portable BYOR plugins + Suwayomi / Komga | Production-deployed PWA |
| `apps/android/` | **Komikumo Exp** — experimental Android (`id.glcode.msync`) | WebView + OkHttp + `msync-sources` v2 (Ed25519/SHA-256) + CBZ + MSE2 Sync v1 | Universal APK · Minimal permissions |
| `apps/harmony/` | **HarmonyOS NEXT (5+ / API 12+)** | NAPI C++ (`msync_napi.cpp` → `libmsync_ffi.so`) + HUKS + `userAuth` | Full C ABI NAPI parity + ArkUI shell |
| `apps/mobile-desktop/` | **Android, iOS, Windows, macOS, Linux** | `msync-ffi` (`msync_ffi.h`) + `msync` native Desktop CLI (`glc-works/komikumo-core` releases) | C ABI & native Desktop CLI ready |

## Key Capabilities

- **Unlimited $N$-Profile Privacy Vault**: Visible & stealth hidden profiles, Argon2id PIN / native Biometric unlock, cross-device custom `profileId` pairing, `FLAG_SECURE` / `setWindowPrivacyMode`, auto-lock back to `default` on background, and **MSE2 (`AES-256-GCM`)** + **MSE1 (`XChaCha20-Poly1305`)** E2E encrypted Sync v1 (WebDAV, GLC Drive, and S3/R2 SigV4).
- **Zero-Friction Migration from Mihon**: 2-way `.tachibk` import/export, zero-copy dual-read for loose-image folders & `.cbz`, 1-click **Pack to .cbz** (`ComicInfo.xml` + `msync.json`) in Web PWA and `msync compact` on Desktop CLI.
- **Canonical Work, Normalized Tag Search & Layer-2 Anchor Catalog**: Self-owned `CanonicalWork` (`msw_...`), conservative `WorkMatcher` auto-link + reversible merge/split, EN/ID/romaji `TagNormalizer`, normalized chapter numbers, and offline anonymous Curated Anchor Catalog enrichment (`USER_OVERRIDE` never overwritten).
- **Portable Non-APK Plugin Repos (BYOR)**: Zero bundled sites — add separate third-party Ed25519-signed repositories (`index.json`) or `.msync-src.json` declarative JSON/HTML bundles verified & sandboxed inside Rust WASM/FFI (SHA-256 checked, HTTPS-only, anti-SSRF, profile NSFW-isolated). See the standalone GitHub Pages starter template at [`glc-works/komikumo-plugin-repo-template`](https://github.com/glc-works/komikumo-plugin-repo-template).
- **Online Companion Servers (Optional)**: Full search, source listing, chapter/book listing, and page streaming from self-hosted **Suwayomi** (Tachidesk) and **Komga**.

## Verification

```bash
npm test && npm run check:web
```

> Note: HarmonyOS NEXT `.hap` compilation and Huawei AGC signing require Huawei DevEco Studio / HarmonyOS SDK (`hvigorw`).

### Anonymous usage stats

Set `UMAMI_WEBSITE_ID` in the web deploy's build environment to count screen opens with the self-hosted Umami at `analytics.glcode.id`. Without it the build sends nothing. Komikumo Exp for Android has its own setup, in [`apps/android/README.md`](./apps/android/README.md#usage-stats-and-crash-reports-full-flavor-only). What is counted, and when it stays silent, is in [`apps/web/src/modules/usageStats.mjs`](./apps/web/src/modules/usageStats.mjs) and the [privacy policy](./apps/web/privacy.html).

---

## License

Copyright © 2026 **GLC Works**.

This repository is dual-licensed:

- **Open Source (`AGPL-3.0-only`):** Licensed under the [GNU Affero General Public License v3.0](./LICENSE). You are free to use, study, modify, and self-host Komikumo, provided that any distributed or network-hosted modifications are also made available under the AGPL-3.0 license.
- **Commercial License:** If you wish to use, embed, white-label, or host Komikumo in a proprietary/closed-source commercial product or service without the obligations of AGPL-3.0, please contact **GLC Works** (<https://glcode.id>) to obtain a separate commercial license.
- **Third-Party Notices:** Files in `apps/android/app/src/full/java/` adapted from [Mihon](https://github.com/mihonapp/mihon) retain their original `Apache-2.0` copyright and license headers.
- **Icons:** The Settings icons in `apps/web/index.html` are from [Lucide](https://lucide.dev), under the ISC and MIT licenses in [`LUCIDE-LICENSE.txt`](./apps/web/assets/icons/LUCIDE-LICENSE.txt).

