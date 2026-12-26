#!/usr/bin/env node
/**
 * Zero-dependency headless Chrome (CDP) boot smoke test for the assembled MSync web+WASM bundle.
 * Catches broken ES module exports, WASM init failures, frozen Home screens, broken tab navigation,
 * and mobile horizontal overflow before Android APK, Desktop, or Web releases ship.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assembleAndroidAssets } from "./assemble-android-assets.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error(`No Chrome/Chromium binary found (checked: ${candidates.join(", ")})`);
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      let rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
      if (!rel || rel.endsWith("/")) rel += "index.html";
      const filePath = path.resolve(rootDir, rel);
      if (!filePath.startsWith(path.resolve(rootDir)) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      fs.createReadStream(filePath).pipe(res);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function launchChrome(chromeBin, userDataDir) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.DBUS_SESSION_BUS_ADDRESS;
    const proc = spawn(
      chromeBin,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-extensions",
        "--disable-sync",
        "--disable-background-networking",
        "--disable-default-apps",
        "--metrics-recording-only",
        "--mute-audio",
        "--no-first-run",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"], env },
    );

    let stderrBuf = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`Timed out waiting for Chrome DevTools port. stderr:\n${stderrBuf}`));
    }, 30_000);

    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ proc, port: Number(match[2]) });
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early with code ${code}. stderr:\n${stderrBuf}`));
    });
  });
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", (ev) => reject(new Error(`CDP WS error: ${ev.message || "failed"}`)), {
        once: true,
      });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const text = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
      throw new Error(`Page evaluation failed: ${text}`);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function waitFor(fn, timeoutMs = 12_000, label = "condition") {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function main() {
  const startedAt = Date.now();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "msync-smoke-"));
  const bundleDir = path.join(tmpRoot, "bundle");
  const chromeProfile = path.join(tmpRoot, "chrome-profile");
  fs.mkdirSync(chromeProfile, { recursive: true });

  assembleAndroidAssets(bundleDir);
  const chromeBin = findChromeBinary();
  const { server, port: httpPort } = await startStaticServer(bundleDir);
  let chromeProc = null;
  let cdp = null;

  try {
    const launched = await launchChrome(chromeBin, chromeProfile);
    chromeProc = launched.proc;

    const targets = await (await fetch(`http://127.0.0.1:${launched.port}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === "page");
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("Could not find Chrome page target for CDP");
    }

    cdp = new CdpSession(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();

    const pageErrors = [];
    const moduleConsoleErrors = [];
    cdp.on("Runtime.exceptionThrown", (params) => {
      const details = params.exceptionDetails || {};
      pageErrors.push(details.exception?.description || details.text || JSON.stringify(details));
    });
    cdp.on("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
        if (!text.includes("msync-api.glcode.id") && !text.includes("ERR_FAILED")) {
          moduleConsoleErrors.push(text);
        }
      }
    });

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });

    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${httpPort}/` });

    await waitFor(
      () =>
        cdp.eval(
          `Boolean(document.querySelector("#wasm-dot.ready"))`,
        ),
      15_000,
      "WASM engine ready (#wasm-dot.ready)",
    );

    if (pageErrors.length > 0) {
      throw new Error(`Uncaught JS/module errors on boot:\n${pageErrors.join("\n")}`);
    }
    if (moduleConsoleErrors.length > 0) {
      throw new Error(`Unexpected console.error on boot:\n${moduleConsoleErrors.join("\n")}`);
    }

    const report = await cdp.eval(`(() => {
      const onboardModal = document.getElementById("modal-onboarding");
      const modalWasOpen = Boolean(onboardModal?.classList.contains("open"));
      const choiceKey = "msync.v1.catalogContribConsent";
      const normalizeQuestion = { before: localStorage.getItem(choiceKey) };
      if (modalWasOpen) {
        document.getElementById("btn-onboard-skip")?.click();
        // Leaving the welcome step must ask about normalization before anything else happens.
        const step = document.getElementById("onboard-step-normalize");
        normalizeQuestion.asked = Boolean(onboardModal.classList.contains("open") && step && !step.hidden);
        normalizeQuestion.pending = localStorage.getItem(choiceKey);
        document.getElementById("btn-normalize-no")?.click();
        normalizeQuestion.after = localStorage.getItem(choiceKey);
        normalizeQuestion.closed = !onboardModal.classList.contains("open");
        normalizeQuestion.badge = document.getElementById("account-catalog-contrib-badge")?.textContent;
      }
      // Fresh empty profiles guide straight to Browse ("Add Your First Source") after onboarding.
      const browseGuided = Boolean(document.getElementById("view-browse")?.classList.contains("active"));

      const navChecks = {};
      for (const view of ["library", "browse", "search", "home"]) {
        const btn = document.querySelector(\`[data-view="\${view}"]\`);
        btn?.click();
        navChecks[view] = {
          active: Boolean(document.getElementById(\`view-\${view}\`)?.classList.contains("active")),
          title: document.getElementById("topbar-title")?.textContent?.trim() || "",
        };
      }
      const homeOnboard = document.getElementById("home-onboarding");
      const homeVisible = Boolean(
        browseGuided || (homeOnboard && !homeOnboard.hidden && homeOnboard.getBoundingClientRect().height > 40),
      );

      document.getElementById("btn-topbar-account")?.click();
      document.querySelector("#topbar-profile-menu [data-profile-menu-settings]")?.click();
      const accountOpen = Boolean(document.getElementById("modal-account")?.classList.contains("open"));

      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      return {
        modalWasOpen,
        normalizeQuestion,
        homeVisible,
        navChecks,
        accountOpen,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        overflow,
      };
    })()`);

    const nq = report.normalizeQuestion;
    if (
      !report.modalWasOpen ||
      nq.before !== null ||
      !nq.asked ||
      nq.pending !== null ||
      nq.after !== "no" ||
      !nq.closed ||
      nq.badge !== "Off"
    ) {
      throw new Error(`First-run normalization question failed: ${JSON.stringify(report)}`);
    }
    if (!report.homeVisible) {
      throw new Error(`Home screen stayed empty/hidden after boot: ${JSON.stringify(report)}`);
    }
    for (const view of ["library", "browse", "search", "home"]) {
      if (!report.navChecks[view]?.active) {
        throw new Error(`Bottom navigation failed to activate view '${view}': ${JSON.stringify(report.navChecks)}`);
      }
    }
    if (!report.accountOpen) {
      throw new Error("Settings did not open from the profile menu under #btn-topbar-account");
    }
    if (report.overflow) {
      throw new Error(`Horizontal overflow on mobile 390px: scrollWidth=${report.scrollWidth} > innerWidth=${report.innerWidth}`);
    }

    // Profile menu: an open profile switches at once, a PIN profile stays shut until its own PIN
    // is entered (two share one here), and an inactive hidden profile is never listed.
    await cdp.eval(`(() => {
      const $ = (id) => document.getElementById(id);
      window.__MSYNC_ANDROID_BACK__(); // leaves Settings
      for (const [name, pin, hidden] of [["Smoke Open", "", false], ["Smoke A", "2580", false], ["Smoke B", "2580", false], ["Smoke Hidden", "9911", true]]) {
        $("btn-open-create-profile").click();
        $("new-prof-name").value = name;
        $("new-prof-pin").value = pin;
        $("new-prof-hidden").checked = hidden;
        $("btn-submit-create-profile").click();
      }
    })()`);
    const profileMenu = await cdp.eval(`(() => {
      const $ = (id) => document.getElementById(id);
      const menu = $("topbar-profile-menu");
      const items = () => [...menu.querySelectorAll('[role="menuitemradio"]')];
      const nameOf = (el) => el?.querySelector(".profile-menu-name").textContent;
      const active = () => $("active-profile-name").textContent;
      const open = () => { if (menu.hidden) $("btn-topbar-account").click(); };
      const pick = (name) => { open(); items().find((el) => nameOf(el) === name).click(); };
      const enter = (pin) => {
        for (const d of pin) document.querySelector('#pin-grid [data-digit="' + d + '"]').click();
        $("pin-submit").click();
      };
      const out = {};
      open();
      out.listed = items().map(nameOf).join();
      const box = menu.getBoundingClientRect();
      out.onScreen = box.height > 100 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
      out.backClosed = window.__MSYNC_ANDROID_BACK__() && menu.hidden;
      pick("Smoke Open");
      out.openSwitch = active();
      pick("Smoke B");
      out.askedPin = $("modal-pin").classList.contains("open");
      out.beforePin = active();
      enter("1111");
      out.wrongPin = active();
      enter("2580");
      out.rightPin = active();
      open();
      menu.querySelector("[data-profile-menu-pin]").click();
      enter("9911");
      out.hiddenByPin = active();
      open();
      out.hiddenListed = items().map(nameOf).join();
      pick("Main");
      out.backToMain = active();
      return out;
    })()`);
    const expectedMenu = {
      listed: "Main,Smoke Open,Smoke A,Smoke B",
      onScreen: true,
      backClosed: true,
      openSwitch: "Smoke Open",
      askedPin: true,
      beforePin: "Smoke Open",
      wrongPin: "Smoke Open",
      rightPin: "Smoke B",
      hiddenByPin: "Smoke Hidden",
      hiddenListed: "Smoke Hidden,Main,Smoke Open,Smoke A,Smoke B",
      backToMain: "Main",
    };
    if (JSON.stringify(profileMenu) !== JSON.stringify(expectedMenu)) {
      throw new Error(`Profile menu failed: ${JSON.stringify(profileMenu)}`);
    }

    // Seed a work with a broken cover URL + Android extension binding to guard against
    // broken-image icons and cramped Work Detail callout regressions.
    await cdp.eval(`(() => {
      const sample = [{
        workId: "work_smoke_broken",
        canonicalTitle: "Absolute Regression",
        coverUrl: window.location.origin + "/__nonexistent_cover_404.jpg",
        author: "Smoke Author",
        canonicalTags: ["action", "fantasy"],
        sourceBindings: [{ sourceId: 6247824327199706000, url: "/manga/absolute-regression" }],
      }];
      localStorage.setItem("msync.v1.profile.default.library", JSON.stringify(sample));
      localStorage.setItem("msync.v1.onboardingSeen", "1");
    })()`);
    await cdp.send("Page.reload");
    await waitFor(
      () => cdp.eval(`Boolean(document.querySelector("#wasm-dot.ready"))`),
      15_000,
      "WASM engine ready after reload",
    );
    await cdp.eval(`document.querySelector('[data-view="library"]')?.click()`);
    const coverCheck = await waitFor(
      () =>
        cdp.eval(`(() => {
          const host = document.querySelector("#library-grid .work-cover[data-cover-host]");
          const img = host?.querySelector("img.cover-img");
          if (!host || !img || !host.classList.contains("cover-failed")) return null;
          return {
            failedClass: host.classList.contains("cover-failed"),
            imgDisplay: getComputedStyle(img).display,
            altText: img.getAttribute("alt"),
          };
        })()`),
      8_000,
      "broken cover graceful fallback (.cover-failed)",
    );
    if (coverCheck.imgDisplay !== "none" || coverCheck.altText !== "") {
      throw new Error(`Broken cover did not hide cleanly: ${JSON.stringify(coverCheck)}`);
    }

    // Verify Library multi-select bulk action bar activates cleanly and stays within viewport bounds
    const bulkCheck = await cdp.eval(`(() => {
      document.getElementById("btn-toggle-select")?.click();
      document.querySelector("#library-grid .work-card")?.click();
      const bar = document.getElementById("library-bulk-bar");
      const rect = bar?.getBoundingClientRect();
      const countText = document.getElementById("bulk-selected-count")?.textContent?.trim() || "";
      const visible = Boolean(bar && !bar.hidden && rect && rect.height > 30);
      const inBounds = Boolean(rect && rect.left >= 0 && rect.right <= window.innerWidth + 1);
      document.getElementById("btn-bulk-cancel")?.click();
      return { visible, inBounds, left: Math.round(rect?.left || 0), right: Math.round(rect?.right || 0), countText, hiddenAfterCancel: Boolean(bar?.hidden) };
    })()`);
    if (!bulkCheck.visible || !bulkCheck.inBounds || !bulkCheck.countText.includes("1") || !bulkCheck.hiddenAfterCancel) {
      throw new Error(`Library bulk selection bar check failed: ${JSON.stringify(bulkCheck)}`);
    }

    await cdp.eval(`document.querySelector("#library-grid .work-card")?.click()`);
    const detailCheck = await waitFor(
      () =>
        cdp.eval(`(() => {
          const modal = document.getElementById("modal-work-detail");
          const notice = document.getElementById("detail-apk-notice");
          const body = notice?.querySelector(".detail-callout-body");
          const linkTrackerBtn = document.getElementById("btn-detail-link-tracker");
          if (!modal?.classList.contains("open") || !notice || notice.hidden || !body) return null;
          const rect = body.getBoundingClientRect();
          if (rect.width < 10) return null;
          return {
            bodyWidth: Math.round(rect.width),
            noticeWidth: Math.round(notice.getBoundingClientRect().width),
            hasLinkTrackerBtn: Boolean(linkTrackerBtn && !linkTrackerBtn.hidden),
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          };
        })()`),
      6_000,
      "Work Detail modal & APK callout layout",
    );
    if (detailCheck.bodyWidth < 220 || !detailCheck.hasLinkTrackerBtn) {
      throw new Error(`Work Detail callout or Link Tracker check failed: ${JSON.stringify(detailCheck)}`);
    }
    if (detailCheck.overflow) {
      throw new Error(`Horizontal overflow with Work Detail open: ${JSON.stringify(detailCheck)}`);
    }

    // Verify the title options menu is fully reachable (its last item was once clipped by the hero)
    // and that Escape or a press outside closes only the menu, not the sheet.
    const menuCheck = await cdp.eval(`(() => {
      const sheet = document.getElementById("modal-work-detail");
      const btn = document.getElementById("btn-detail-more");
      const menu = document.getElementById("detail-dropdown");
      const snap = () => ({
        menuOpen: !menu.hidden,
        expanded: btn.getAttribute("aria-expanded"),
        sheetOpen: sheet.classList.contains("open"),
      });
      // Titles merged from several sources show this extra item, which makes the menu its tallest.
      document.getElementById("btn-detail-split").hidden = false;
      btn.click();
      const opened = snap();
      const blocked = [...menu.querySelectorAll('[role="menuitem"]')]
        .filter((item) => !item.hidden)
        .filter((item) => {
          const r = item.getBoundingClientRect();
          return [r.top + 3, r.bottom - 3].some(
            (y) => !item.contains(document.elementFromPoint(r.left + r.width / 2, y)),
          );
        })
        .map((item) => item.id);
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const afterEscape = snap();
      btn.click();
      document.getElementById("detail-title").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const afterOutside = snap();
      return { opened, blocked, afterEscape, afterOutside };
    })()`);
    const menuClosedSheetOpen = (s) => !s.menuOpen && s.expanded === "false" && s.sheetOpen;
    if (
      !menuCheck.opened.menuOpen ||
      menuCheck.opened.expanded !== "true" ||
      menuCheck.blocked.length ||
      !menuClosedSheetOpen(menuCheck.afterEscape) ||
      !menuClosedSheetOpen(menuCheck.afterOutside)
    ) {
      throw new Error(`Title options menu check failed: ${JSON.stringify(menuCheck)}`);
    }

    // Verify Search view layout geometry (guards against flex-column flex-basis void,
    // misaligned search/clear icons, and bogus localhost Suwayomi hints).
    const searchCheck = await cdp.eval(`(() => {
      document.getElementById("modal-work-detail")?.classList.remove("open");
      document.querySelector('#mobile-nav [data-view="search"]')?.click();
      const wrap = document.querySelector("#view-search .search-input-wrap")?.getBoundingClientRect();
      const inp = document.querySelector("#global-search-input");
      const inpRect = inp?.getBoundingClientRect();
      const svg = document.querySelector("#view-search .search-input-wrap svg")?.getBoundingClientRect();
      const pills = document.querySelector(".search-scope-pills")?.getBoundingClientRect();
      const zeroOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;

      inp.value = "regression";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      const clr = document.querySelector("#btn-clear-global-search");
      const clrRect = clr?.getBoundingClientRect();
      const matchesCount = document.querySelectorAll("#search-library-results .work-card").length;
      const onlineHint = document.getElementById("search-online-hint")?.textContent?.trim() || "";
      const resultsOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;

      clr?.click();
      const exploreRestored = Boolean(!document.getElementById("search-explore")?.hidden);

      return {
        wrapH: Math.round(wrap?.height || 0),
        inpH: Math.round(inpRect?.height || 0),
        svgDeltaY: svg && inpRect ? Math.abs((svg.top + svg.height / 2) - (inpRect.top + inpRect.height / 2)) : 999,
        clrDeltaY: clrRect && clrRect.height > 0 && inpRect ? Math.abs((clrRect.top + clrRect.height / 2) - (inpRect.top + inpRect.height / 2)) : 999,
        gapToPills: pills && inpRect ? Math.round(pills.top - inpRect.bottom) : 999,
        matchesCount,
        onlineHint,
        exploreRestored,
        zeroOverflow,
        resultsOverflow,
      };
    })()`);
    if (
      searchCheck.wrapH < 36 ||
      searchCheck.wrapH > 70 ||
      Math.abs(searchCheck.wrapH - searchCheck.inpH) > 4 ||
      searchCheck.svgDeltaY > 4 ||
      searchCheck.clrDeltaY > 4 ||
      searchCheck.gapToPills > 24 ||
      searchCheck.matchesCount !== 1 ||
      searchCheck.onlineHint.includes("127.0.0.1:4567") ||
      !searchCheck.exploreRestored ||
      searchCheck.zeroOverflow ||
      searchCheck.resultsOverflow
    ) {
      throw new Error(`Search view layout/geometry QC failed: ${JSON.stringify(searchCheck)}`);
    }

    // Verify Post-Sign-In OAuth redirect shows syncing skeleton immediately (never blank onboarding)
    // and recovers cleanly when PKCE session is missing/expired.
    await cdp.eval(`(async () => {
      localStorage.removeItem("msync.v1.profile.default.library");
      localStorage.removeItem("msync.v1.profile.default.progress");
      localStorage.setItem("msync.v1.onboardingSeen", "1");
      // Looks like an install from before the normalization question existed, with the feature on.
      localStorage.removeItem("msync.v1.catalogContribConsent");
      localStorage.setItem("msync.v1.catalogAutoContribute", "true");
      const db = await new Promise((res, rej) => {
        const req = indexedDB.open("msync-offline-cbz-v1", 3);
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      await new Promise((res, rej) => {
        const tx = db.transaction("profileData", "readwrite");
        tx.objectStore("profileData").clear();
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
    })()`);
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${httpPort}/?code=smoke_oauth_code&state=smoke_state` });
    await waitFor(
      () => cdp.eval(`Boolean(document.querySelector("#wasm-dot.ready"))`),
      15_000,
      "WASM engine ready after OAuth redirect",
    );
    const upgradeCheck = await waitFor(
      () =>
        cdp.eval(`(() => {
          const modal = document.getElementById("modal-onboarding");
          if (!modal?.classList.contains("open")) return null;
          const result = {
            onlyQuestion:
              document.getElementById("onboard-step-welcome").hidden &&
              !document.getElementById("onboard-step-normalize").hidden,
            before: localStorage.getItem("msync.v1.catalogContribConsent"),
          };
          // A no also keeps the made-up library below away from the live catalog.
          document.getElementById("btn-normalize-no").click();
          result.after = localStorage.getItem("msync.v1.catalogContribConsent");
          result.closed = !modal.classList.contains("open");
          return result;
        })()`),
      10_000,
      "normalization question for an existing install",
    );
    if (!upgradeCheck.onlyQuestion || upgradeCheck.before !== null || upgradeCheck.after !== "no" || !upgradeCheck.closed) {
      throw new Error(`Existing install must be asked before anything is sent: ${JSON.stringify(upgradeCheck)}`);
    }
    // After expired PKCE state clears, loading skeleton must not stay stuck
    const oauthRecover = await waitFor(
      () =>
        cdp.eval(`(() => {
          const loading = document.getElementById("home-sync-loading");
          const onboard = document.getElementById("home-onboarding");
          if (!loading || !onboard) return null;
          if (!loading.hidden) return null;
          return { loadingHidden: loading.hidden, onboardVisible: !onboard.hidden };
        })()`),
      6_000,
      "OAuth loading skeleton recovery",
    );
    if (!oauthRecover.loadingHidden || !oauthRecover.onboardVisible) {
      throw new Error(`Post-sign-in loading skeleton failed to recover cleanly: ${JSON.stringify(oauthRecover)}`);
    }

    // Heavy-library mobile responsiveness QC gate (300 works x 15,000 chapters under 4x CPU throttling)
    await cdp.eval(`(async () => {
      const works = [];
      const progress = {};
      const now = Date.now();
      for (let w = 0; w < 300; w++) {
        const workId = "msw_qc_" + w;
        const url = "/manga/qc-series-" + w;
        works.push({
          workId,
          canonicalTitle: "QC Synced Series " + w,
          author: "Author " + (w % 25),
          coverUrl: window.location.origin + "/__nonexistent_qc_" + w + ".jpg",
          canonicalTags: ["action", "fantasy", "genre-" + (w % 12)],
          categories: ["Reading", "Cat " + (w % 4)],
          sourceBindings: [{ sourceId: 6970911198 + (w % 6), url }],
        });
        for (let c = 1; c <= 50; c++) {
          progress[(6970911198 + (w % 6)) + "|" + url + "|ch-" + c] = {
            workId, mangaUrl: url, mangaSource: 6970911198 + (w % 6),
            chapterName: "Chapter " + c, chapterNumber: c,
            read: c <= 40, page: c === 41 ? 5 : 0,
            readAtMs: now - (300 - w) * 60000 + c * 100,
            updatedAt: now - (300 - w) * 60000 + c * 100,
          };
        }
      }
      const db = await new Promise((res, rej) => {
        const req = indexedDB.open("msync-offline-cbz-v1", 3);
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      await new Promise((res, rej) => {
        const tx = db.transaction("profileData", "readwrite");
        tx.objectStore("profileData").put({ key: "msync.v1.profile.default.library", value: works, updatedAt: now });
        tx.objectStore("profileData").put({ key: "msync.v1.profile.default.progress", value: progress, updatedAt: now });
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
    })()`);

    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await cdp.send("Page.reload");
    await waitFor(
      () => cdp.eval(`Boolean(document.querySelector("#home-dashboard:not([hidden])") && document.querySelector("#wasm-dot.ready"))`),
      20_000,
      "Heavy-library Home dashboard & WASM ready under 4x CPU throttle",
    );

    const perfCheck = await cdp.eval(`(async () => {
      const timings = [];
      for (const view of ["library", "browse", "search", "home", "library", "home"]) {
        const t0 = performance.now();
        document.querySelector('#mobile-nav [data-view="' + view + '"]')?.click();
        const clickSyncMs = performance.now() - t0;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const paintMs = performance.now() - t0;
        timings.push({
          view,
          clickSyncMs: Math.round(clickSyncMs),
          paintMs: Math.round(paintMs),
          active: Boolean(document.getElementById("view-" + view)?.classList.contains("active")),
        });
      }
      return {
        timings,
        maxClickSyncMs: Math.max(...timings.map((t) => t.clickSyncMs)),
        maxPaintMs: Math.max(...timings.map((t) => t.paintMs)),
      };
    })()`);

    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });

    for (const entry of perfCheck.timings) {
      if (!entry.active) {
        throw new Error(`Heavy-library tab switch failed for '${entry.view}': ${JSON.stringify(perfCheck)}`);
      }
    }
    if (perfCheck.maxClickSyncMs > 60) {
      throw new Error(
        `Main-thread navigation click freeze detected under 4x CPU throttle (maxClickSyncMs=${perfCheck.maxClickSyncMs}ms > 60ms): ${JSON.stringify(perfCheck)}`,
      );
    }

    if (pageErrors.length > 0) {
      throw new Error(`Uncaught JS errors during interaction:\n${pageErrors.join("\n")}`);
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(
      `MSync headless Chrome boot smoke PASS in ${elapsedSec}s (0 JS errors, WASM ready, 4 tabs + Account modal + broken-cover fallback + Work Detail callout ${detailCheck.bodyWidth}px wide + Search layout ${searchCheck.wrapH}px/gap ${searchCheck.gapToPills}px + heavy 300w/15k-ch 4x-CPU nav maxClick=${perfCheck.maxClickSyncMs}ms/maxPaint=${perfCheck.maxPaintMs}ms, width ${report.scrollWidth}/${report.innerWidth}px).`,
    );
  } finally {
    cdp?.close();
    if (chromeProc) {
      chromeProc.kill("SIGKILL");
      await new Promise((r) => {
        chromeProc.once("exit", r);
        setTimeout(r, 500);
      });
    }
    server.close();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore temp cleanup race after process exit
    }
  }
}

main().catch((err) => {
  console.error(`SMOKE FAILED: ${err.message}`);
  process.exit(1);
});
