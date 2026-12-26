/**
 * Shared N-profile session controller for Browser & HarmonyOS NEXT clients.
 * Delegates Argon2id PIN hashing & stealth routing to `msync-core` via `MsyncCoreBridge`.
 */
export class ProfileSessionController {
  /**
   * @param {object} bridge - Implements `addProfile`, `unlockProfileByPin` (wrapping msync-ffi / msync-wasm).
   * @param {object} [initialRegistry]
   * @param {(enabled: boolean) => void} [onPrivacyModeChange]
   */
  constructor(bridge, initialRegistry, onPrivacyModeChange = () => {}) {
    this.bridge = bridge;
    this.onPrivacyModeChange = onPrivacyModeChange;
    this.registry = initialRegistry || {
      profiles: [
        {
          profileId: "default",
          displayName: "Main",
          authPolicy: "NONE",
          isHidden: false,
          nsfwPolicy: "BLOCK",
          flagSecure: false,
          autoLockSeconds: 0,
          e2eEncryptedSync: false,
        },
      ],
      activeProfileId: "default",
    };
  }

  get activeProfile() {
    return (
      this.registry.profiles.find((p) => p.profileId === this.registry.activeProfileId) ||
      this.registry.profiles[0]
    );
  }

  get visibleProfiles() {
    return this.registry.profiles.filter((p) => !p.isHidden);
  }

  get activeSyncDevicesPrefix() {
    const id = this.activeProfile.profileId;
    return id === "default" ? "devices" : `profiles/${id}/devices`;
  }

  addProfile(options) {
    const raw = this.bridge.addProfile(
      JSON.stringify({
        registry: this.registry,
        ...options,
      }),
    );
    const parsed = JSON.parse(raw);
    if (!parsed.ok) {
      throw new Error(parsed.error || "Failed to add profile");
    }
    this.registry = parsed.data.registry;
    return parsed.data.profileId;
  }

  /**
   * Unlocks any visible or stealth hidden profile matching the supplied PIN.
   * Never reveals how many hidden profiles exist on failure.
   *
   * The core opens the first profile whose PIN matches, so `preferredProfileId` is checked first:
   * otherwise picking one of two profiles that share a PIN could open the other one.
   */
  unlockByPin(pin, { preferredProfileId = null } = {}) {
    const isPreferred = (p) => p.profileId === preferredProfileId;
    const { profiles } = this.registry;
    const raw = this.bridge.unlockProfileByPin(
      JSON.stringify({
        registry: {
          ...this.registry,
          profiles: [...profiles.filter(isPreferred), ...profiles.filter((p) => !isPreferred(p))],
        },
        pin,
      }),
    );
    const parsed = JSON.parse(raw);
    if (!parsed.ok) {
      throw new Error(parsed.error || "PIN unlock failed");
    }
    this.registry = { ...this.registry, activeProfileId: parsed.data.registry.activeProfileId };
    if (parsed.data.unlocked) {
      this.onPrivacyModeChange(Boolean(this.activeProfile.flagSecure));
      return this.activeProfile;
    }
    return null;
  }

  /** Switches directly to an unlocked (authPolicy === NONE) profile. */
  switchToOpenProfile(profileId) {
    const target = this.registry.profiles.find((p) => p.profileId === profileId);
    if (!target) throw new Error(`Profile not found: ${profileId}`);
    if (target.authPolicy !== "NONE") {
      throw new Error("Profile requires biometric or PIN authentication");
    }
    this.registry = { ...this.registry, activeProfileId: target.profileId };
    this.onPrivacyModeChange(Boolean(target.flagSecure));
    return target;
  }

  /** Automatically returns to the safe `default` profile when the app backgrounds. */
  onAppBackground() {
    const active = this.activeProfile;
    if (active.profileId !== "default" && active.authPolicy !== "NONE") {
      this.registry = { ...this.registry, activeProfileId: "default" };
      this.onPrivacyModeChange(false);
      return true;
    }
    return false;
  }
}
