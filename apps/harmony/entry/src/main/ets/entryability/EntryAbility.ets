import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';

/**
 * HarmonyOS NEXT EntryAbility:
 * - Captures `id.glcode.msync://oauth/callback` for GLC OIDC PKCE sign-in.
 * - Triggers `onBackground` auto-lock so private/NSFW profiles lock back to `default`
 *   and re-enable normal window mode when switching apps.
 */
export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.handleOAuthWant(want);
  }

  onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.handleOAuthWant(want);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.getMainWindow().then((win) => {
      this.mainWindow = win;
      AppStorage.setOrCreate<window.Window>('msyncMainWindow', win);
    });
    windowStage.loadContent('pages/Index');
  }

  onBackground(): void {
    // Signal ArkUI session controller to lock protected profiles back to `default`.
    AppStorage.setOrCreate<number>('msyncBackgroundLockTick', Date.now());
    this.mainWindow?.setWindowPrivacyMode(false).catch(() => {});
  }

  private handleOAuthWant(want: Want): void {
    const uri = want.uri;
    if (uri && uri.startsWith('id.glcode.msync://oauth/callback')) {
      AppStorage.setOrCreate<string>('msyncPendingOAuthCallbackUri', uri);
    }
  }
}
