import { unwrapEnvelope } from "../wasmBridge.mjs";
import { t } from "../i18n.mjs";
import { loadLanguage, saveRegistry } from "../store.mjs";
import { createDropdownMenu } from "./dropdownMenu.mjs";
import { escapeHtml } from "./runtime.mjs";

// Lucide icons (ISC), https://github.com/lucide-icons/lucide
const lucide = (paths) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICON_CHECK = lucide('<path d="M20 6 9 17l-5-5"/>');
const ICON_LOCK = lucide('<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>');

/**
 * Manages Multi-Profile Vault UI, Stealth PIN Pad, `.tachibk` decode preview,
 * and the Rust WASM Normalizer Lab.
 */
export function createProfileVaultView(ctx) {
  const { state, $, showToast, onActiveProfileChanged } = ctx;
  const profileMenus = [];
  let pinTargetId = null;

  async function handleTachibkFile(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return handleTachibkBytes(bytes, file?.name || "backup.tachibk");
  }

  async function handleTachibkBytes(bytes, label = "backup.tachibk") {
    if (!state.bridge) {
      showToast("Rust WASM is still loading…");
      return;
    }
    try {
      const data = unwrapEnvelope(state.bridge.importTachibkBytes(bytes, state.deviceId, Date.now()));
      const coverByWorkId = new Map();
      const coverByUrl = new Map();
      for (const op of data.syncOps || []) {
        const thumb = op?.mangaMeta?.thumbnailUrl;
        if (!thumb) continue;
        if (op.mangaMeta.workId && !coverByWorkId.has(op.mangaMeta.workId)) {
          coverByWorkId.set(op.mangaMeta.workId, thumb);
        }
        if (op.manga?.url && !coverByUrl.has(op.manga.url)) {
          coverByUrl.set(op.manga.url, thumb);
        }
      }
      const normalizedWorks = (data.works || []).map((w) => {
        const bindings = Array.isArray(w.sourceBindings) ? w.sourceBindings : [];
        const bindingCover = bindings.map((b) => coverByUrl.get(b.url)).find(Boolean) || null;
        return {
          workId: w.workId,
          canonicalTitle: w.titles?.canonical || w.canonicalTitle || "Untitled",
          author: (w.properties?.authors || [])[0] || w.author || null,
          artist: (w.properties?.artists || [])[0] || w.artist || null,
          coverUrl: w.coverUrl || coverByWorkId.get(w.workId) || bindingCover || null,
          canonicalTags: Array.isArray(w.canonicalTags) ? w.canonicalTags : [],
          externalIds: w.externalIds || {},
          sourceBindings: bindings,
        };
      });
      state.pendingTachibk = { ...data, works: normalizedWorks };
      $("tachibk-summary-text").textContent =
        `${normalizedWorks.length} Canonical Works (${data.importedMangaCount} manga entries merged, ${data.importedChapterProgressCount} chapters, ${data.importedHistoryCount} history)`;
      $("tachibk-preview-json").textContent = JSON.stringify(
        normalizedWorks.slice(0, 5).map((w) => ({
          workId: w.workId,
          title: w.canonicalTitle,
          externalIds: w.externalIds,
          sources: w.sourceBindings.length,
          tags: w.canonicalTags,
        })),
        null,
        2,
      );
      $("tachibk-result").hidden = false;
      showToast(`Decoded ${label} in Rust WASM!`);
    } catch (err) {
      showToast(`Failed to decode .tachibk: ${err.message}`);
    }
  }

  function updateNormalizerLab() {
    if (!state.bridge) return;
    try {
      const tagRes = unwrapEnvelope(state.bridge.canonicalizeTag($("input-norm-tag").value));
      $("out-norm-tag").textContent = JSON.stringify(tagRes, null, 2);
    } catch (err) {
      $("out-norm-tag").textContent = err.message;
    }
    try {
      const chRes = unwrapEnvelope(state.bridge.parseChapterNumber($("input-norm-chapter").value));
      $("out-norm-chapter").textContent = JSON.stringify(chRes, null, 2);
    } catch (err) {
      $("out-norm-chapter").textContent = err.message;
    }
  }

  function renderPinDots() {
    const wrap = $("pin-dots");
    const len = Math.max(4, state.pinBuffer.length);
    wrap.innerHTML = "";
    for (let i = 0; i < len; i++) {
      const dot = document.createElement("span");
      dot.className = `pin-dot${i < state.pinBuffer.length ? " filled" : ""}`;
      wrap.appendChild(dot);
    }
  }

  /** `profile` is the one the person picked; without it any profile's PIN is accepted equally. */
  function openPinModal(profile = null) {
    pinTargetId = profile?.profileId || null;
    const lang = loadLanguage();
    $("pin-modal-title").textContent = profile
      ? t("pinOpenProfile", lang).replace("{name}", () => profile.displayName)
      : t("pinUnlockTitle", lang);
    state.pinBuffer = "";
    $("pin-error").textContent = "";
    renderPinDots();
    $("modal-pin").classList.add("open");
  }

  function lockToSafeProfile() {
    if (!state.session) return;
    if (state.session.onAppBackground()) {
      saveRegistry(state.session.registry);
      document.body.classList.remove("privacy-shield");
      onActiveProfileChanged();
      showToast("Vault locked — returned to Main profile");
    }
  }

  function submitPinUnlock() {
    if (!state.session || state.pinBuffer.length < 4) {
      $("pin-error").textContent = "Enter at least 4 digits.";
      return;
    }
    try {
      const unlocked = state.session.unlockByPin(state.pinBuffer, { preferredProfileId: pinTargetId });
      if (unlocked) {
        saveRegistry(state.session.registry);
        $("modal-pin").classList.remove("open");
        state.pinBuffer = "";
        onActiveProfileChanged();
        showToast(`Unlocked profile: ${unlocked.displayName}`);
      } else {
        state.pinBuffer = "";
        renderPinDots();
        $("pin-error").textContent = "Invalid PIN.";
      }
    } catch (err) {
      $("pin-error").textContent = err.message;
    }
  }

  function openProfile(prof) {
    if (prof.authPolicy !== "NONE") {
      openPinModal(prof);
      return;
    }
    state.session.switchToOpenProfile(prof.profileId);
    saveRegistry(state.session.registry);
    onActiveProfileChanged();
    showToast(`Switched to ${prof.displayName}`);
  }

  /** Lists visible profiles, plus the hidden one only while it is the one in use. */
  function renderProfileMenu(list) {
    list.innerHTML = "";
    if (!state.session) return;
    const active = state.session.activeProfile;
    const profiles = state.session.visibleProfiles;
    if (active.isHidden) profiles.unshift(active);
    for (const prof of profiles) {
      const isActive = prof.profileId === active.profileId;
      const item = document.createElement("button");
      item.type = "button";
      item.className = "dropdown-item profile-menu-item";
      item.setAttribute("role", "menuitemradio");
      item.setAttribute("aria-checked", String(isActive));
      const initial = (prof.displayName || "M").trim().charAt(0).toUpperCase() || "M";
      const needsPin = !isActive && prof.authPolicy !== "NONE";
      if (needsPin) item.setAttribute("aria-label", `${prof.displayName}, PIN`);
      item.innerHTML = `
        <span class="avatar-badge sm" aria-hidden="true">${escapeHtml(initial)}</span>
        <span class="profile-menu-name">${escapeHtml(prof.displayName)}</span>
        ${isActive ? ICON_CHECK : needsPin ? ICON_LOCK : ""}
      `;
      item.addEventListener("click", () => {
        if (!isActive) openProfile(prof);
      });
      list.appendChild(item);
    }
  }

  function bindProfileMenu(button, menu, { onManage, onSettings }) {
    if (!button || !menu) return;
    const list = menu.querySelector("[data-profile-menu-list]");
    profileMenus.push(createDropdownMenu(button, menu, { onBeforeOpen: () => renderProfileMenu(list) }));
    menu.querySelector("[data-profile-menu-pin]").addEventListener("click", () => openPinModal());
    menu.querySelector("[data-profile-menu-manage]").addEventListener("click", onManage);
    menu.querySelector("[data-profile-menu-settings]").addEventListener("click", onSettings);
  }

  /** Returns true when a menu was open, so Android back can stop there. */
  function closeProfileMenus() {
    const open = profileMenus.filter((menu) => menu.isOpen());
    open.forEach((menu) => menu.close());
    return open.length > 0;
  }

  function renderVault() {
    if (!state.session) return;
    const list = $("vault-profile-list");
    list.innerHTML = "";
    const active = state.session.activeProfile;
    const visible = state.session.visibleProfiles;

    const copyProfileId = async (profileId) => {
      try {
        await navigator.clipboard.writeText(profileId);
        showToast(`Copied Sync ID: ${profileId}`);
      } catch {
        prompt("Copy Sync Namespace ID:", profileId);
      }
    };

    for (const prof of visible) {
      const isActive = prof.profileId === active.profileId;
      const item = document.createElement("div");
      item.className = `profile-item${isActive ? " active" : ""}`;
      const lockBadge = prof.authPolicy === "NONE" ? "Open" : "PIN Locked";
      const e2eBadge = prof.e2eEncryptedSync ? `<span class="tag-badge amber">E2E .mse2</span>` : "";
      const idRow =
        prof.profileId !== "default"
          ? `<div class="mono" style="font-size:11.5px; color:var(--ink-faint); margin-top:4px;">ID: ${escapeHtml(prof.profileId)}</div>`
          : "";
      item.innerHTML = `
        <div>
          <div style="font-weight:600;">${escapeHtml(prof.displayName)}</div>
          <div class="row" style="margin-top:4px; gap:6px;">
            <span class="tag-badge">${lockBadge}</span>
            <span class="tag-badge">${escapeHtml(prof.nsfwPolicy)}</span>
            ${e2eBadge}
          </div>
          ${idRow}
        </div>
        <div class="row" style="gap:6px;">
          ${prof.profileId !== "default" ? `<button class="btn btn-sm btn-ghost" data-copy-id="${escapeHtml(prof.profileId)}">Copy ID</button>` : ""}
          ${
            isActive
              ? `<span class="tag-badge accent">Active</span>`
              : `<button class="btn btn-sm" data-switch-prof="1">${prof.authPolicy === "NONE" ? "Switch" : "Unlock"}</button>`
          }
        </div>
      `;
      const copyBtn = item.querySelector("[data-copy-id]");
      if (copyBtn) {
        copyBtn.addEventListener("click", () => copyProfileId(prof.profileId));
      }
      const switchBtn = item.querySelector("[data-switch-prof]");
      if (switchBtn) {
        switchBtn.addEventListener("click", () => openProfile(prof));
      }
      list.appendChild(item);
    }

    if (active.isHidden) {
      const stealthCard = document.createElement("div");
      stealthCard.className = "profile-item active";
      stealthCard.innerHTML = `
        <div>
          <div style="font-weight:600;">${escapeHtml(active.displayName)} (Stealth Session)</div>
          <div class="row" style="margin-top:4px; gap:6px;">
            <span class="tag-badge accent">Hidden Vault</span>
            <span class="tag-badge amber">Auto-locks on tab switch</span>
            ${active.e2eEncryptedSync ? `<span class="tag-badge amber">E2E .mse2</span>` : ""}
          </div>
          <div class="mono" style="font-size:11.5px; color:var(--ink-faint); margin-top:4px;">ID: ${escapeHtml(active.profileId)}</div>
        </div>
        <div class="row" style="gap:6px;">
          <button class="btn btn-sm btn-ghost" data-copy-stealth="1">Copy ID</button>
          <button class="btn btn-sm" id="btn-lock-stealth-inline">Lock Now</button>
        </div>
      `;
      stealthCard.querySelector("[data-copy-stealth]").addEventListener("click", () => copyProfileId(active.profileId));
      stealthCard.querySelector("#btn-lock-stealth-inline").addEventListener("click", lockToSafeProfile);
      list.prepend(stealthCard);
    }
  }

  return {
    handleTachibkFile,
    handleTachibkBytes,
    updateNormalizerLab,
    renderVault,
    lockToSafeProfile,
    openPinModal,
    bindProfileMenu,
    closeProfileMenus,
    renderPinDots,
    submitPinUnlock,
  };
}
