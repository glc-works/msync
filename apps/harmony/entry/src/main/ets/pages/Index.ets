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

/**
 * Main ArkUI entry page for MSync on HarmonyOS NEXT (5+ / API 12+).
 * Connects directly to `msync-core` via `libmsync_napi.so` for normalized tag search,
 * unlimited N-profile stealth PIN unlock, cross-device profileId pairing, .tachibk import/export,
 * and cross-platform MSE2 encrypted Sync v1.
 */
@Entry
@Component
struct Index {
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
  @State searchQuery: string = '';
  @State canonicalTagPreview: string = '';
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

  build() {
    Column({ space: 16 }) {
      Row() {
        Column({ space: 2 }) {
          Text('MSync')
            .fontSize(24)
            .fontWeight(FontWeight.Bold)
          Text(`Sync: ${this.activeSyncPrefix}/`)
            .fontSize(12)
            .fontColor('#666666')
        }
        .alignItems(HorizontalAlign.Start)
        Blank()
        // Long-press opens Stealth PIN Unlock for hidden profiles without revealing they exist.
        Button(this.activeProfileName)
          .type(ButtonType.Capsule)
          .gesture(
            LongPressGesture().onAction(() => {
              this.showStealthPinDialog = true;
            })
          )
      }
      .width('100%')

      TextInput({ placeholder: 'Search titles or EN/ID tags (e.g. fiksi, aksi, isekai)…', text: this.searchQuery })
        .onChange((val: string) => this.previewNormalizedTag(val))

      if (this.canonicalTagPreview.length > 0) {
        Text(this.canonicalTagPreview)
          .fontSize(12)
          .fontColor('#666666')
      }

      if (this.statusMessage.length > 0) {
        Text(this.statusMessage)
          .fontSize(13)
          .fontColor('#B23B2B')
      }

      if (this.showStealthPinDialog) {
        Column({ space: 10 }) {
          Text('Unlock Profile (PIN / Biometric)')
            .fontWeight(FontWeight.Medium)
          TextInput({ placeholder: 'Enter profile PIN', text: this.pinInput })
            .type(InputType.Password)
            .onChange((val: string) => {
              this.pinInput = val;
            })
          Row({ space: 12 }) {
            Button('Cancel').onClick(() => {
              this.showStealthPinDialog = false;
              this.pinInput = '';
            })
            Button('Unlock PIN').onClick(() => this.submitPinUnlock())
            Button('Biometric').onClick(async () => {
              const ok = await HarmonySecurityBridge.authenticateBiometricOrDevice('Unlock MSync Profile');
              if (ok) {
                this.showStealthPinDialog = false;
              }
            })
          }
        }
        .padding(16)
        .backgroundColor('#F4F4F6')
        .borderRadius(12)
      }
    }
    .padding(20)
    .width('100%')
    .height('100%')
  }
}
