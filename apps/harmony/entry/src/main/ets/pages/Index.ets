import msyncNapi from 'libmsync_napi.so';
import { HarmonySecurityBridge } from '../platform/HarmonySecurityBridge';

/**
 * Main ArkUI entry page for MSync on HarmonyOS NEXT (5+ / API 12+).
 * Connects directly to `msync-core` via `libmsync_napi.so` for normalized tag search,
 * unlimited N-profile stealth PIN unlock, .tachibk import, and Mihon Sync v1 sync.
 */
@Entry
@Component
struct Index {
  @State activeProfileName: string = 'Main';
  @State searchQuery: string = '';
  @State canonicalTagPreview: string = '';
  @State showStealthPinDialog: boolean = false;
  @State pinInput: string = '';
  @StorageLink('msyncBackgroundLockTick') @Watch('onBackgroundLock') backgroundLockTick: number = 0;

  onBackgroundLock(): void {
    if (this.activeProfileName !== 'Main') {
      this.activeProfileName = 'Main';
      HarmonySecurityBridge.setPrivacyMode(false);
    }
  }

  private previewNormalizedTag(raw: string): void {
    this.searchQuery = raw;
    if (raw.trim().length === 0) {
      this.canonicalTagPreview = '';
      return;
    }
    const envelope = msyncNapi.canonicalizeTag(raw);
    this.canonicalTagPreview = envelope;
  }

  build() {
    Column({ space: 16 }) {
      Row() {
        Text('MSync')
          .fontSize(24)
          .fontWeight(FontWeight.Bold)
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
