import { userAuth } from '@kit.UserAuthenticationKit';
import { window } from '@kit.ArkUI';

/**
 * HarmonyOS NEXT native biometric/PIN gate (`@kit.UserAuthenticationKit`) and
 * privacy screen toggle (`setWindowPrivacyMode`, equivalent to Android `FLAG_SECURE`).
 */
export class HarmonySecurityBridge {
  static async setPrivacyMode(enabled: boolean): Promise<void> {
    const win = AppStorage.get<window.Window>('msyncMainWindow');
    if (win) {
      await win.setWindowPrivacyMode(enabled);
    }
  }

  static authenticateBiometricOrDevice(title: string): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        const challenge = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const authParam: userAuth.AuthParam = {
          challenge,
          authType: [
            userAuth.UserAuthType.FACE,
            userAuth.UserAuthType.FINGERPRINT,
            userAuth.UserAuthType.PIN,
          ],
          authTrustLevel: userAuth.AuthTrustLevel.ATL3,
        };
        const widgetParam: userAuth.WidgetParam = { title };
        const instance = userAuth.getUserAuthInstance(authParam, widgetParam);
        instance.on('result', {
          onResult(result: userAuth.UserAuthResult) {
            resolve(result.result === userAuth.UserAuthResultCode.SUCCESS);
          },
        });
        instance.start();
      } catch {
        resolve(false);
      }
    });
  }
}
