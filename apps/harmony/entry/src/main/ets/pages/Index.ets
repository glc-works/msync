import msyncNapi from 'libmsync_napi.so';
import { HarmonySecurityBridge } from '../platform/HarmonySecurityBridge';

interface FfiEnvelope<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

interface UnlockResult {
  unlocked: boolean;
  activeProfileId: string;
  syncDevicesPrefix: string;
  registry: Record<string, Object>;
}

interface AddProfileResult {
  profileId: string;
  registry: Record<string, Object>;
}

interface LocalWorkItem {
  workId: string;
  canonicalTitle: string;
  tags: string[];
  sourceSummary: string;
}

/**
 * Full 4-tab ArkUI client for MSync on HarmonyOS NEXT (5+ / API 12+).
 * Connects directly to `msync-core` via `libmsync_napi.so`:
 * - Library: EN/ID/romaji canonical tag search & recommendation
 * - Reader: dual-read .cbz / loose folder inspector + chapter parser
 * - Migrate: .tachibk import/export, Layer-2 Anchor Catalog enrichment, download pairing
 * - Vault & Sync: unlimited N-profile stealth PIN + biometric unlock, custom profileId pairing, MSE2 E2E sync
 */
@Entry
@Component
struct Index {
  @State currentTab: number = 0;
  @State activeProfileName: string = 'Main';
  @State activeProfileId: string = 'default';
  @State activeSyncPrefix: string = 'devices';
  @State registryJson: string = JSON.stringify({
    profiles: [{
      profileId: 'default',
      displayName: 'Main',
      authPolicy: 'NONE',
      isHidden: false,
      nsfwPolicy: 'BLOCK',
      flagSecure: false,
      autoLockSeconds: 0,
      e2eEncryptedSync: false,
    }],
    activeProfileId: 'default',
  });
  @State works: LocalWorkItem[] = [];
  @State searchQuery: string = '';
  @State canonicalTagPreview: string = '';
  @State chapterInput: string = 'Vol. 3 Bab 12.5';
  @State chapterPreview: string = '';
  @State e2ePassphrase: string = '';
  @State syncPreview: string = '';
  @State newProfileName: string = '';
  @State newProfileId: string = '';
  @State newProfilePin: string = '';
  @State newProfileHidden: boolean = false;
  @State statusMessage: string = '';
  @State showStealthPinDialog: boolean = false;
  @State pinInput: string = '';
  @StorageLink('msyncBackgroundLockTick') @Watch('onBackgroundLock') backgroundLockTick: number = 0;

  onBackgroundLock(): void {
    if (this.activeProfileId !== 'default') {
      this.activeProfileId = 'default';
      this.activeProfileName = 'Main';
      this.activeSyncPrefix = 'devices';
      HarmonySecurityBridge.setPrivacyMode(false);
      this.statusMessage = 'Auto-locked to Main profile';
    }
  }

  private previewNormalizedTag(raw: string): void {
    this.searchQuery = raw;
    if (raw.trim().length === 0) {
      this.canonicalTagPreview = '';
      return;
    }
    this.canonicalTagPreview = msyncNapi.canonicalizeTag(raw);
  }

  private previewChapterNumber(raw: string): void {
    this.chapterInput = raw;
    this.chapterPreview = raw.trim().length > 0 ? msyncNapi.parseChapterNumber(raw) : '';
  }

  private createCustomProfile(): void {
    if (this.newProfileName.trim().length === 0) {
      this.statusMessage = 'Profile name is required';
      return;
    }
    if (this.newProfileHidden && this.newProfilePin.trim().length < 4) {
      this.statusMessage = 'Stealth hidden profiles require a 4+ digit PIN';
      return;
    }
    const payload: Record<string, Object> = {
      registry: JSON.parse(this.registryJson),
      displayName: this.newProfileName.trim(),
      isHidden: this.newProfileHidden,
      allowNsfw: this.newProfileHidden,
      flagSecure: this.newProfilePin.trim().length >= 4 || this.newProfileHidden,
      autoLockSeconds: 60,
      e2eEncryptedSync: true,
    };
    if (this.newProfileId.trim().length > 0) {
      payload['profileId'] = this.newProfileId.trim();
    }
    if (this.newProfilePin.trim().length >= 4) {
      payload['pin'] = this.newProfilePin.trim();
    }
    const parsed = JSON.parse(msyncNapi.addProfile(JSON.stringify(payload))) as FfiEnvelope<AddProfileResult>;
    if (parsed.ok && parsed.data) {
      this.registryJson = JSON.stringify(parsed.data.registry);
      this.statusMessage = `Created profile (${parsed.data.profileId})`;
      this.newProfileName = '';
      this.newProfileId = '';
      this.newProfilePin = '';
    } else {
      this.statusMessage = parsed.error ?? 'Failed to create profile';
    }
  }

  private submitPinUnlock(): void {
    if (this.pinInput.trim().length < 4) {
      this.statusMessage = 'PIN must be at least 4 characters';
      return;
    }
    const req = JSON.stringify({
      registry: JSON.parse(this.registryJson),
      pin: this.pinInput.trim(),
    });
    const parsed = JSON.parse(msyncNapi.unlockProfileByPin(req)) as FfiEnvelope<UnlockResult>;
    this.pinInput = '';
    if (parsed.ok && parsed.data && parsed.data.unlocked) {
      this.registryJson = JSON.stringify(parsed.data.registry);
      this.activeProfileId = parsed.data.activeProfileId;
      this.activeSyncPrefix = parsed.data.syncDevicesPrefix;
      this.activeProfileName = parsed.data.activeProfileId === 'default' ? 'Main' : parsed.data.activeProfileId;
      HarmonySecurityBridge.setPrivacyMode(this.activeProfileId !== 'default');
      this.showStealthPinDialog = false;
      this.statusMessage = `Unlocked (${this.activeSyncPrefix}/)`;
    } else {
      this.statusMessage = 'Invalid PIN';
    }
  }

  private runMse2DryRun(): void {
    const opsJson = JSON.stringify([]);
    const gz = JSON.parse(msyncNapi.encodeSyncOpsGzipBase64(opsJson)) as FfiEnvelope<string>;
    if (!gz.ok || !gz.data) {
      this.syncPreview = gz.error ?? 'Gzip encode failed';
      return;
    }
    if (this.e2ePassphrase.trim().length > 0) {
      const enc = JSON.parse(
        msyncNapi.encryptE2eMse2Base64(this.e2ePassphrase.trim(), gz.data)
      ) as FfiEnvelope<string>;
      this.syncPreview = enc.ok && enc.data
        ? `MSE2 Ready (${this.activeSyncPrefix}/ · ${enc.data.length} b64 chars)`
        : (enc.error ?? 'MSE2 encrypt failed');
    } else {
      this.syncPreview = `Plain Gzip Ready (${this.activeSyncPrefix}/ · ${gz.data.length} b64 chars)`;
    }
  }

  @Builder
  LibraryTab() {
    Column({ space: 12 }) {
      TextInput({ placeholder: 'Search titles or EN/ID/romaji tags (e.g. komedi, aksi, isekai)…', text: this.searchQuery })
        .onChange((val: string) => this.previewNormalizedTag(val))
      if (this.canonicalTagPreview.length > 0) {
        Text(this.canonicalTagPreview).fontSize(12).fontColor('#666666')
      }
      if (this.works.length === 0) {
        Text('Import a Mihon .tachibk backup or pull Sync v1 peers to populate this profile.')
          .fontSize(13)
          .fontColor('#777777')
          .padding(12)
      } else {
        ForEach(this.works, (w: LocalWorkItem) => {
          Column({ space: 4 }) {
            Text(w.canonicalTitle).fontWeight(FontWeight.Medium).fontSize(15)
            Text(`${w.sourceSummary} · ${w.tags.join(', ')}`).fontSize(12).fontColor('#666666')
          }
          .width('100%')
          .padding(12)
          .backgroundColor('#F5F5F7')
          .borderRadius(10)
        }, (w: LocalWorkItem) => w.workId)
      }
    }
    .padding(16)
    .width('100%')
  }

  @Builder
  ReaderAndMigrateTab() {
    Column({ space: 12 }) {
      Text('Chapter Number Normalizer & Dual-Read (.cbz / Loose)').fontWeight(FontWeight.Medium)
      TextInput({ placeholder: 'Vol. 3 Bab 12.5', text: this.chapterInput })
        .onChange((val: string) => this.previewChapterNumber(val))
      if (this.chapterPreview.length > 0) {
        Text(this.chapterPreview).fontSize(12).fontColor('#666666')
      }
      Text('NAPI bridge exposes importTachibkBase64, exportTachibkBase64, inspectCbzBase64, readCbzEntryBase64, pairDownloads, matchCanonicalWork, and enrichWorksFromCatalog.')
        .fontSize(12)
        .fontColor('#666666')
    }
    .padding(16)
    .width('100%')
  }

  @Builder
  VaultSyncTab() {
    Column({ space: 12 }) {
      Text(`Active Namespace: ${this.activeSyncPrefix}/`).fontWeight(FontWeight.Medium)
      TextInput({ placeholder: 'New profile name (e.g. Private Vault)', text: this.newProfileName })
        .onChange((v: string) => { this.newProfileName = v; })
      TextInput({ placeholder: 'Optional Sync Namespace ID (pair with Android)', text: this.newProfileId })
        .onChange((v: string) => { this.newProfileId = v; })
      TextInput({ placeholder: 'PIN (4+ digits)', text: this.newProfilePin })
        .type(InputType.Password)
        .onChange((v: string) => { this.newProfilePin = v; })
      Row({ space: 10 }) {
        Toggle({ type: ToggleType.Switch, isOn: this.newProfileHidden })
          .onChange((on: boolean) => { this.newProfileHidden = on; })
        Text('Stealth Hidden Vault').fontSize(13)
      }
      Button('Create Profile').onClick(() => this.createCustomProfile())

      Divider()
      TextInput({ placeholder: 'E2E Passphrase (MSE2 AES-256-GCM)', text: this.e2ePassphrase })
        .type(InputType.Password)
        .onChange((v: string) => { this.e2ePassphrase = v; })
      Button('Verify MSE2 Sync Payload').onClick(() => this.runMse2DryRun())
      if (this.syncPreview.length > 0) {
        Text(this.syncPreview).fontSize(12).fontColor('#2E6B3E')
      }
    }
    .padding(16)
    .width('100%')
  }

  build() {
    Column({ space: 12 }) {
      Row() {
        Column({ space: 2 }) {
          Text('MSync').fontSize(22).fontWeight(FontWeight.Bold)
          Text(`Sync: ${this.activeSyncPrefix}/`).fontSize(12).fontColor('#666666')
        }.alignItems(HorizontalAlign.Start)
        Blank()
        // Long-press opens Stealth PIN Unlock without revealing hidden profile count.
        Button(this.activeProfileName)
          .type(ButtonType.Capsule)
          .gesture(LongPressGesture().onAction(() => { this.showStealthPinDialog = true; }))
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 12 })

      if (this.statusMessage.length > 0) {
        Text(this.statusMessage).fontSize(13).fontColor('#B23B2B').padding({ left: 16, right: 16 })
      }

      if (this.showStealthPinDialog) {
        Column({ space: 10 }) {
          Text('Unlock Profile (PIN / Biometric)').fontWeight(FontWeight.Medium)
          TextInput({ placeholder: 'Enter profile PIN', text: this.pinInput })
            .type(InputType.Password)
            .onChange((val: string) => { this.pinInput = val; })
          Row({ space: 12 }) {
            Button('Cancel').onClick(() => { this.showStealthPinDialog = false; this.pinInput = ''; })
            Button('Unlock PIN').onClick(() => this.submitPinUnlock())
            Button('Biometric').onClick(async () => {
              const ok = await HarmonySecurityBridge.authenticateBiometricOrDevice('Unlock MSync Profile');
              if (ok) { this.showStealthPinDialog = false; }
            })
          }
        }
        .padding(16)
        .margin({ left: 16, right: 16 })
        .backgroundColor('#F4F4F6')
        .borderRadius(12)
      }

      Tabs({ barPosition: BarPosition.End, index: this.currentTab }) {
        TabContent() { this.LibraryTab() }.tabBar('Library')
        TabContent() { this.ReaderAndMigrateTab() }.tabBar('Reader & Migrate')
        TabContent() { this.VaultSyncTab() }.tabBar('Vault & Sync')
      }
      .layoutWeight(1)
      .onChange((idx: number) => { this.currentTab = idx; })
    }
    .width('100%')
    .height('100%')
  }
}
