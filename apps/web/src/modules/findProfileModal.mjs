import { saveRegistry } from "../store.mjs";

/** "Find my private profile": a passphrase opens profiles uploaded by the user's other devices. */
export function createFindProfileModal({ state, $, showToast, onActiveProfileChanged, sync }) {
  let found = [];
  let passphrase = "";
  let searchId = 0;

  function showError(message) {
    $("find-prof-error").textContent = message;
    $("find-prof-error").hidden = !message;
  }

  function clearResults() {
    searchId += 1;
    found = [];
    passphrase = "";
    $("find-prof-select").replaceChildren();
    $("find-prof-pin").value = "";
    $("find-prof-result").hidden = true;
    $("btn-find-prof-search").hidden = false;
    $("btn-find-prof-search").disabled = false;
    showError("");
  }

  function open() {
    clearResults();
    $("find-prof-secret").value = "";
    $("modal-find-profile").classList.add("open");
    $("find-prof-secret").focus();
  }

  function close() {
    clearResults();
    $("find-prof-secret").value = "";
    $("modal-find-profile").classList.remove("open");
  }

  async function search() {
    const typed = $("find-prof-secret").value;
    clearResults();
    if (!typed) {
      showError("Enter the profile's passphrase.");
      return;
    }
    const id = searchId;
    $("btn-find-prof-search").disabled = true;
    try {
      const profiles = await sync.findPrivateProfiles(typed);
      if (id !== searchId) return;
      if (profiles.length === 0) {
        showError(
          "Nothing new found for this passphrase. Check it, and open the profile once on your other device after updating the app there.",
        );
        return;
      }
      found = profiles;
      passphrase = typed;
      $("find-prof-select").replaceChildren(
        ...profiles.map((info) => {
          const option = document.createElement("option");
          option.value = info.profileId;
          option.textContent = info.displayName;
          return option;
        }),
      );
      $("find-prof-result").hidden = false;
      $("btn-find-prof-search").hidden = true;
      $("find-prof-pin").focus();
    } catch (err) {
      if (id === searchId) showError(err.message);
    } finally {
      if (id === searchId) $("btn-find-prof-search").disabled = false;
    }
  }

  function add() {
    const info = found.find((p) => p.profileId === $("find-prof-select").value);
    if (!info) return;
    const pin = $("find-prof-pin").value.trim();
    if (!/^\d{4,12}$/.test(pin)) {
      showError("Choose a PIN of 4–12 digits for this device.");
      return;
    }
    try {
      sync.addFoundProfile(info, { pin, passphrase });
      state.session.unlockByPin(pin);
      saveRegistry(state.session.registry);
    } catch (err) {
      showError(err.message);
      return;
    }
    close();
    onActiveProfileChanged();
    showToast(`Added ${info.displayName}. Downloading its library…`);
  }

  $("btn-open-find-profile")?.addEventListener("click", open);
  $("btn-close-find-profile")?.addEventListener("click", close);
  $("btn-find-prof-search")?.addEventListener("click", search);
  $("btn-find-prof-add")?.addEventListener("click", add);
  $("find-prof-secret")?.addEventListener("input", clearResults);
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") close();
  });
  // A vault locks when the app is hidden, so its name must not stay on screen either.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && found.length > 0) close();
  });
}
