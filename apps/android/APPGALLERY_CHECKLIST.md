# Huawei AppGallery Connect Submission Checklist — MSync (`id.glcode.msync`)

Panduan lengkap untuk mendaftarkan **MSync** ke **Huawei AppGallery Connect** (https://developer.huawei.com/consumer/en/service/josp/agc/index.html) agar mendapatkan *official cloud whitelisting* di Huawei EMUI / HarmonyOS tanpa warning *Threat detected*.

---

## 1. Identitas Aplikasi & Signing Certificate

| Field AppGallery Connect | Nilai Siap Tempel |
|---|---|
| **App Name** | `MSync` |
| **Package Name** | `id.glcode.msync` |
| **App Category** | `Books & Reference` → `Comics` (atau `Tools` → `Document Reader`) |
| **Default Language** | English (`en-US`) + Indonesian (`id-ID`) |
| **APK / AAB File** | Download `msync-android-v0.3.0.aab` (atau `.apk`) dari [GitHub Releases](https://github.com/glc-works/msync/releases/tag/android-v0.3.0) |
| **Signing Key Alias** | `msync-release` (RSA 4096-bit, `SHA256withRSA`, valid s/d 2054) |
| **SHA-256 Certificate Fingerprint** | `2F:21:9D:71:AA:ED:F1:C0:EA:CF:CF:F6:1F:B6:AB:AD:22:D1:5D:89:33:62:67:6A:F6:DF:FD:57:2B:68:A7:0D` |
| **SHA-1 Certificate Fingerprint** | `8D:E5:59:90:9D:76:BF:DB:29:75:31:A4:9E:38:95:8D:3F:2C:D7:07` |

> **Catatan AppGallery App Signing**: Saat upload `.aab` pertama kali, AppGallery Connect akan menawarkan *App Signing*. Kamu bisa memilih **Let AppGallery manage your app signing key** (upload key = `msync-release` yang sudah diset di GitHub Secrets), ATAU mengunggah `.apk` yang sudah ditandatangani langsung dengan `msync-release`.

---

## 2. Privacy & Permissions Declaration

| Field | Nilai |
|---|---|
| **Privacy Policy URL** | `https://glc-works.github.io/msync/privacy.html` |
| **In-App Privacy Policy Link** | Tab **Vault** → kartu **About & Privacy** → tombol **Privacy Policy** |
| **Personal Data Collected** | **None / Zero** (tidak ada login, tidak ada analitik, tidak ada iklan, tidak ada SDK pelacak) |
| **Permissions Declared** | Hanya 2 izin normal: `android.permission.INTERNET` & `android.permission.ACCESS_NETWORK_STATE` |
| **Storage / Package Installer Permissions** | **Tidak ada** (`REQUEST_INSTALL_PACKAGES`, `QUERY_ALL_PACKAGES`, `WRITE_EXTERNAL_STORAGE` = 0) |
| **GMS Dependency** | **None** (100% HMS/EMUI/AOSP compatible) |

### Penjelasan Izin (jika diminta reviewer)
- `INTERNET`: Digunakan hanya saat pengguna mengonfigurasi server WebDAV pribadi untuk sinkronisasi pustaka terenkripsi (MSE2 AES-256-GCM) atau menambahkan URL repositori plugin portabel HTTPS milik pihak ketiga secara manual (BYOR).
- `ACCESS_NETWORK_STATE`: Digunakan untuk mengecek ketersediaan jaringan sebelum memulai sinkronisasi atau penyegaran katalog yang dipicu pengguna.

---

## 3. Store Assets yang Sudah Disiapkan

- **App Icon (216×216 PNG — ukuran resmi AppGallery)**: `apps/android/store-assets/icon-216.png`
- **App Icon (512×512 PNG — ukuran Google Play / Hi-Res)**: `apps/android/store-assets/icon-512.png`
- **Screenshots**: Ambil 3–5 screenshot langsung dari HP Huawei kamu (tab Library, Reader membuka `.cbz`, Sources BYOR, dan Vault Sync) berformat PNG/JPG rasio 9:16 (mis. 1080×1920 atau 1080×2340).

---

## 4. Deskripsi Singkat & Lengkap (Siap Tempel)

### Brief Introduction (≤ 80 karakter)
- **EN**: `Local .cbz comic reader with encrypted WebDAV sync & portable BYOR plugins.`
- **ID**: `Pembaca komik .cbz lokal dengan sinkronisasi WebDAV terenkripsi & plugin BYOR.`

### Full Description (EN)
```text
MSync is a lightweight, privacy-first comic and document reader built for fast local reading and cross-device synchronization.

Key Features:
• Local CBZ/ZIP Reader: Open local .cbz comic archives directly via the Android file picker with zero broad storage permissions, supporting both vertical Webtoon scroll and paged modes.
• Multi-Profile Privacy Vault: Separate reading profiles with optional PIN protection and screen-capture protection.
• End-to-End Encrypted WebDAV Sync: Synchronize reading progress and library metadata across Android, Web PWA, and Desktop using AES-256-GCM encryption on your own WebDAV server.
• Portable Non-APK Plugin Architecture (BYOR): Zero bundled third-party sites and zero APK extensions. Optionally connect user-chosen HTTPS repositories verified with Ed25519 signatures and SHA-256 hashes.
• Clean & Lightweight: Zero ads, zero tracking, zero Google Play Services dependency.
```

### Full Description (ID)
```text
MSync adalah pembaca komik dan dokumen lokal yang ringan, mengutamakan privasi, dan mendukung sinkronisasi lintas perangkat.

Fitur Utama:
• Pembaca CBZ/ZIP Lokal: Buka arsip komik .cbz langsung melalui pemilih berkas Android tanpa izin akses seluruh penyimpanan, mendukung mode Webtoon vertikal dan mode halaman.
• Vault Privasi Multi-Profil: Pisahkan profil pustaka dengan perlindungan PIN opsional.
• Sinkronisasi WebDAV Terenkripsi E2E: Sinkronkan progres baca antar Android, Web PWA, dan Desktop menggunakan enkripsi AES-256-GCM ke server WebDAV milik Anda sendiri.
• Arsitektur Plugin Portabel Non-APK (BYOR): Tanpa situs pihak ketiga bawaan dan tanpa pemasangan APK tambahan. Opsional menghubungkan repositori HTTPS pilihan pengguna dengan verifikasi tanda tangan Ed25519 & SHA-256.
• Bersih & Ringan: Bebas iklan, bebas pelacakan, dan berjalan penuh di perangkat Huawei EMUI tanpa Google Play Services.
```

---

## 5. Content Rating & Copyright Notes untuk Reviewer

- **Zero Bundled Content**: Aplikasi tidak menyertakan situs komik, katalog, atau konten berhak cipta bawaan. Pengguna membaca arsip `.cbz` lokal milik mereka sendiri atau menghubungkan server/repositori pribadi (BYOR).
- **Test Account**: Tidak diperlukan (aplikasi tidak memakai sistem login).
- **Catatan Backup Keystore**: Production keystore (`msync-release`) sudah terpasang aman di GitHub Secrets repo `glc-works/msync` (`MSYNC_KEYSTORE_BASE64`, `MSYNC_KEYSTORE_PASSWORD`, `MSYNC_KEY_ALIAS`, `MSYNC_KEY_PASSWORD`). Build rilis otomatis telah dinonaktifkan karena pengembangan Android dipusatkan di `glc-works/mihon-sync`; untuk rilis historis/darurat, jalankan workflow `Android Release` secara manual melalui `workflow_dispatch` di GitHub Actions.
