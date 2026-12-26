package id.glcode.msync

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.Intent
import android.graphics.Color
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.SystemClock
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import id.glcode.msync.bridge.ApkExtensionHost
import id.glcode.msync.bridge.AppSelfUpdater
import id.glcode.msync.bridge.AppIconManager
import id.glcode.msync.bridge.AppTelemetry
import id.glcode.msync.bridge.AppUpdateChecker
import id.glcode.msync.bridge.AssetMimeResolver
import id.glcode.msync.bridge.NativeHttpClient
import id.glcode.msync.bridge.NotificationHelper
import id.glcode.msync.bridge.PlatformApkExtensionHost
import id.glcode.msync.bridge.PlatformAppSelfUpdater
import id.glcode.msync.bridge.PlatformTelemetry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.util.Base64

class MainActivity : ComponentActivity() {
    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private val nativeHttp: NativeHttpClient by lazy {
        NativeHttpClient(
            cookieProvider = { url ->
                runCatching { CookieManager.getInstance().getCookie(url) }.getOrNull()
            },
            cookieSaver = { url, setCookies ->
                runCatching {
                    val cm = CookieManager.getInstance()
                    for (cookie in setCookies) {
                        cm.setCookie(url, cookie)
                    }
                    cm.flush()
                }
            },
        )
    }
    private val apkExtHost: ApkExtensionHost by lazy { PlatformApkExtensionHost(this, nativeHttp) }
    private val selfUpdater: AppSelfUpdater by lazy { PlatformAppSelfUpdater(this) }
    private val telemetry: AppTelemetry by lazy { PlatformTelemetry(applicationContext) }

    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingExportBytes: ByteArray? = null
    @Volatile
    private var volumeKeysEnabled: Boolean = false
    @Volatile
    private var immersiveActive: Boolean = false
    @Volatile
    private var notifPermAsked: Boolean = false
    @Volatile
    private var appReady: Boolean = false
    @Volatile
    private var trustedAppPageActive: Boolean = false
    private var launchStartMs: Long = 0L

    private var lastSafeTopDp: Float = 0f
    private var lastSafeBottomDp: Float = 0f
    private var lastSafeLeftDp: Float = 0f
    private var lastSafeRightDp: Float = 0f
    private var lastImeBottomDp: Float = 0f

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (!isDestroyed && !isFinishing && ::webView.isInitialized) {
            webView.evaluateJavascript(
                "window.__MSYNC_ANDROID_NOTIF_PERM__ && window.__MSYNC_ANDROID_NOTIF_PERM__($granted);",
                null,
            )
        }
    }

    private val openDocumentLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val callback = pendingFileCallback
        pendingFileCallback = null
        if (callback == null) return@registerForActivityResult

        val uris = mutableListOf<Uri>()
        val data = result.data
        if (result.resultCode == RESULT_OK && data != null) {
            data.clipData?.let { clip ->
                for (i in 0 until clip.itemCount) {
                    clip.getItemAt(i).uri?.let { uris.add(it) }
                }
            }
            if (uris.isEmpty()) {
                data.data?.let { uris.add(it) }
            }
        }
        callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private val createDocumentLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val bytes = pendingExportBytes
        pendingExportBytes = null
        val targetUri = if (result.resultCode == RESULT_OK) result.data?.data else null
        if (bytes == null || targetUri == null) return@registerForActivityResult

        lifecycleScope.launch {
            val saved = runCatching {
                withContext(Dispatchers.IO) {
                    contentResolver.openOutputStream(targetUri)?.use { out ->
                        out.write(bytes)
                        out.flush()
                    } ?: error("Could not open destination file")
                }
            }
            if (saved.isSuccess) {
                Toast.makeText(
                    this@MainActivity,
                    getString(R.string.export_saved_toast),
                    Toast.LENGTH_SHORT,
                ).show()
            } else {
                val msg = saved.exceptionOrNull()?.message ?: "Export error"
                Toast.makeText(this@MainActivity, msg, Toast.LENGTH_LONG).show()
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        launchStartMs = SystemClock.elapsedRealtime()
        val splashScreen = installSplashScreen()
        splashScreen.setKeepOnScreenCondition {
            !appReady && (SystemClock.elapsedRealtime() - launchStartMs) < SPLASH_MAX_HOLD_MS
        }
        super.onCreate(savedInstanceState)

        NotificationHelper.ensureChannels(this)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }

        val uiPrefs = getSharedPreferences(UI_PREFS_NAME, MODE_PRIVATE)
        val initialLight = uiPrefs.getBoolean(PREF_THEME_LIGHT, false)
        val initialBg = uiPrefs.getInt(PREF_THEME_BG, if (initialLight) LIGHT_BG else DARK_BG)

        rootContainer = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(initialBg)
        }

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, insets ->
            // True edge-to-edge: keep container unpadded and forward exact system bar & IME insets to CSS.
            view.setPadding(0, 0, 0, 0)
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            if (immersiveActive) {
                lastSafeTopDp = 0f
                lastSafeBottomDp = 0f
                lastSafeLeftDp = 0f
                lastSafeRightDp = 0f
                lastImeBottomDp = 0f
            } else {
                val bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
                )
                val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
                lastSafeTopDp = bars.top / density
                lastSafeBottomDp = bars.bottom / density
                lastSafeLeftDp = bars.left / density
                lastSafeRightDp = bars.right / density
                lastImeBottomDp = ime.bottom / density
            }
            pushSafeAreaCssInsets()
            insets
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(initialBg)
            overScrollMode = WebView.OVER_SCROLL_NEVER
            isHapticFeedbackEnabled = true
        }
        rootContainer.addView(webView)
        setContentView(rootContainer)
        applySystemBarAppearance(isLight = initialLight, bgColor = initialBg)

        configureWebView(webView)
        registerBackNavigation()

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            val initialUrl = AssetMimeResolver.resolveDeepLinkToAppUrl(intent?.dataString)
                ?: AssetMimeResolver.APP_ORIGIN
            webView.loadUrl(initialUrl)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val resolved = AssetMimeResolver.resolveDeepLinkToAppUrl(intent.dataString) ?: return
        if (!isDestroyed && !isFinishing && ::webView.isInitialized) {
            webView.evaluateJavascript(
                "window.__MSYNC_HANDLE_DEEP_LINK__ && window.__MSYNC_HANDLE_DEEP_LINK__(${JSONObject.quote(resolved)});",
                null,
            )
        }
    }

    private fun pushSafeAreaCssInsets() {
        if (isDestroyed || isFinishing || !::webView.isInitialized) return
        val top = String.format(java.util.Locale.US, "%.1fpx", lastSafeTopDp)
        val bottom = String.format(java.util.Locale.US, "%.1fpx", lastSafeBottomDp)
        val left = String.format(java.util.Locale.US, "%.1fpx", lastSafeLeftDp)
        val right = String.format(java.util.Locale.US, "%.1fpx", lastSafeRightDp)
        val ime = String.format(java.util.Locale.US, "%.1fpx", lastImeBottomDp)
        val js = """
            (function(){
              var s = document.documentElement && document.documentElement.style;
              if (!s) return;
              s.setProperty('--safe-top', '$top');
              s.setProperty('--safe-bottom', '$bottom');
              s.setProperty('--safe-left', '$left');
              s.setProperty('--safe-right', '$right');
              s.setProperty('--ime-bottom', '$ime');
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(wv: WebView) {
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(wv, false)

        with(wv.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
        }

        wv.addJavascriptInterface(MsyncAndroidBridge(), "__MSYNC_ANDROID_BRIDGE__")

        wv.webViewClient = object : WebViewClient() {
            override fun onPageStarted(
                view: WebView?,
                url: String?,
                favicon: android.graphics.Bitmap?,
            ) {
                super.onPageStarted(view, url, favicon)
                trustedAppPageActive = url != null && AssetMimeResolver.isAppAssetUrl(url)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                val isAppOrigin = url != null && AssetMimeResolver.isAppAssetUrl(url)
                trustedAppPageActive = isAppOrigin
                pushSafeAreaCssInsets()
                // Release splash screen even if landing on external OAuth host.
                if (url != null && !isAppOrigin) {
                    appReady = true
                }
            }

            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? {
                val url = request.url ?: return null
                if (!AssetMimeResolver.isAppAssetUrl(url.toString())) {
                    return null
                }
                val resolved = AssetMimeResolver.resolveAppAsset(url.path) ?: return null
                return try {
                    val stream = assets.open(resolved.assetPath)
                    val cacheHeader = if (resolved.assetPath.endsWith(".html")) {
                        "no-cache"
                    } else {
                        "public, max-age=3600"
                    }
                    WebResourceResponse(
                        resolved.mimeType,
                        resolved.encoding,
                        200,
                        "OK",
                        mapOf(
                            "Cache-Control" to cacheHeader,
                            "X-Content-Type-Options" to "nosniff",
                        ),
                        stream,
                    )
                } catch (_: Exception) {
                    WebResourceResponse(
                        "text/plain",
                        "utf-8",
                        404,
                        "Not Found",
                        mapOf("Cache-Control" to "no-store"),
                        ByteArrayInputStream("Not found".toByteArray()),
                    )
                }
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                val target = request.url?.toString() ?: return false
                if (AssetMimeResolver.shouldLoadInWebView(target)) {
                    return false
                }
                openExternalUri(target)
                return true
            }
        }

        wv.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                pendingFileCallback?.onReceiveValue(null)
                pendingFileCallback = filePathCallback
                val allowMultiple = fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
                }
                return try {
                    openDocumentLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    pendingFileCallback = null
                    false
                }
            }

            override fun onJsAlert(
                view: WebView?,
                url: String?,
                message: String?,
                result: JsResult?,
            ): Boolean {
                AlertDialog.Builder(this@MainActivity)
                    .setTitle(R.string.app_name)
                    .setMessage(message ?: "")
                    .setPositiveButton(android.R.string.ok) { _, _ -> result?.confirm() }
                    .setOnCancelListener { result?.cancel() }
                    .show()
                return true
            }

            override fun onJsConfirm(
                view: WebView?,
                url: String?,
                message: String?,
                result: JsResult?,
            ): Boolean {
                AlertDialog.Builder(this@MainActivity)
                    .setTitle(R.string.app_name)
                    .setMessage(message ?: "")
                    .setPositiveButton(android.R.string.ok) { _, _ -> result?.confirm() }
                    .setNegativeButton(android.R.string.cancel) { _, _ -> result?.cancel() }
                    .setOnCancelListener { result?.cancel() }
                    .show()
                return true
            }

            override fun onJsPrompt(
                view: WebView?,
                url: String?,
                message: String?,
                defaultValue: String?,
                result: JsPromptResult?,
            ): Boolean {
                val input = EditText(this@MainActivity).apply {
                    setText(defaultValue ?: "")
                }
                AlertDialog.Builder(this@MainActivity)
                    .setTitle(R.string.app_name)
                    .setMessage(message ?: "")
                    .setView(input)
                    .setPositiveButton(android.R.string.ok) { _, _ ->
                        result?.confirm(input.text?.toString() ?: "")
                    }
                    .setNegativeButton(android.R.string.cancel) { _, _ -> result?.cancel() }
                    .setOnCancelListener { result?.cancel() }
                    .show()
                return true
            }
        }
    }

    private fun registerBackNavigation() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackProgressed(backEvent: BackEventCompat) {
                    if (!::webView.isInitialized) return
                    val currentUrl = webView.url ?: ""
                    if (!AssetMimeResolver.isAppAssetUrl(currentUrl)) return
                    val p = String.format(java.util.Locale.US, "%.3f", backEvent.progress.coerceIn(0f, 1f))
                    val edge = backEvent.swipeEdge
                    webView.evaluateJavascript(
                        "window.__MSYNC_ANDROID_BACK_PROGRESS__ && window.__MSYNC_ANDROID_BACK_PROGRESS__($p, $edge);",
                        null,
                    )
                }

                override fun handleOnBackCancelled() {
                    if (!::webView.isInitialized) return
                    webView.evaluateJavascript(
                        "window.__MSYNC_ANDROID_BACK_CANCEL__ && window.__MSYNC_ANDROID_BACK_CANCEL__();",
                        null,
                    )
                }

                override fun handleOnBackPressed() {
                    val currentUrl = webView.url ?: ""
                    if (!AssetMimeResolver.isAppAssetUrl(currentUrl)) {
                        if (webView.canGoBack()) {
                            webView.goBack()
                        } else {
                            webView.loadUrl(AssetMimeResolver.APP_ORIGIN)
                        }
                        return
                    }
                    webView.evaluateJavascript(
                        "(function(){return typeof window.__MSYNC_ANDROID_BACK__==='function' && Boolean(window.__MSYNC_ANDROID_BACK__());})()",
                    ) { value ->
                        if (value != "true") {
                            finish()
                        }
                    }
                }
            },
        )
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (volumeKeysEnabled && ::webView.isInitialized) {
            val dir = when (keyCode) {
                KeyEvent.KEYCODE_VOLUME_UP -> "up"
                KeyEvent.KEYCODE_VOLUME_DOWN -> "down"
                else -> null
            }
            if (dir != null) {
                webView.evaluateJavascript(
                    "window.__MSYNC_ANDROID_VOLUME__ && window.__MSYNC_ANDROID_VOLUME__(${JSONObject.quote(dir)});",
                    null,
                )
                return true
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    private fun applySystemBarAppearance(isLight: Boolean, bgColor: Int? = null) {
        val bg = bgColor ?: if (isLight) LIGHT_BG else DARK_BG
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = isLight
        controller.isAppearanceLightNavigationBars = isLight
        if (::rootContainer.isInitialized) {
            rootContainer.setBackgroundColor(bg)
        }
        if (::webView.isInitialized) {
            webView.setBackgroundColor(bg)
        }
        getSharedPreferences(UI_PREFS_NAME, MODE_PRIVATE).edit()
            .putBoolean(PREF_THEME_LIGHT, isLight)
            .putInt(PREF_THEME_BG, bg)
            .apply()
    }

    private fun applyImmersiveMode(enabled: Boolean) {
        immersiveActive = enabled
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (enabled) {
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
        if (::rootContainer.isInitialized) {
            ViewCompat.requestApplyInsets(rootContainer)
        }
    }

    private fun openExternalUri(rawUrl: String) {
        val uri = runCatching { Uri.parse(rawUrl) }.getOrNull() ?: return
        val scheme = uri.scheme?.lowercase() ?: return
        if (scheme != "http" && scheme != "https") return
        runCatching {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::webView.isInitialized) {
            webView.saveState(outState)
        }
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onDestroy() {
        DownloadForegroundService.stop(this)
        pendingFileCallback?.onReceiveValue(null)
        pendingFileCallback = null
        if (::webView.isInitialized) {
            webView.removeJavascriptInterface("__MSYNC_ANDROID_BRIDGE__")
            webView.destroy()
        }
        super.onDestroy()
    }

    private inner class MsyncAndroidBridge {
        private fun isTrustedCaller(): Boolean = trustedAppPageActive

        @JavascriptInterface
        fun nativeFetch(reqId: String, reqJson: String) {
            if (!isTrustedCaller()) {
                runOnUiThread {
                    if (!isDestroyed && !isFinishing && ::webView.isInitialized) {
                        val jsCall = "window.__MSYNC_ANDROID_RESOLVE__ && window.__MSYNC_ANDROID_RESOLVE__(${
                            JSONObject.quote(reqId)
                        }, false, ${JSONObject.quote("Blocked untrusted WebView origin")});"
                        webView.evaluateJavascript(jsCall, null)
                    }
                }
                return
            }
            lifecycleScope.launch {
                val (ok, payload) = try {
                    true to nativeHttp.executeJson(reqJson)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    false to (e.message ?: e::class.simpleName ?: "Native HTTP error")
                }
                if (isDestroyed || isFinishing) return@launch
                val jsCall = "window.__MSYNC_ANDROID_RESOLVE__ && window.__MSYNC_ANDROID_RESOLVE__(${
                    JSONObject.quote(reqId)
                }, $ok, ${JSONObject.quote(payload)});"
                webView.evaluateJavascript(jsCall, null)
            }
        }

        @JavascriptInterface
        fun requestNotificationPermission() {
            if (!isTrustedCaller()) return
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
            if (NotificationHelper.hasNotificationPermission(this@MainActivity)) return
            if (notifPermAsked) return
            notifPermAsked = true
            runOnUiThread {
                runCatching {
                    notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
            }
        }

        @JavascriptInterface
        fun showNotification(channel: String, notifId: Int, title: String, body: String) {
            if (!isTrustedCaller()) return
            NotificationHelper.showNotification(
                context = this@MainActivity,
                channelKey = channel,
                notifId = notifId,
                title = title,
                body = body,
            )
        }

        @JavascriptInterface
        fun updateDownloadProgress(
            active: Boolean,
            title: String,
            body: String,
            progress: Int,
            max: Int,
        ) {
            if (!isTrustedCaller()) return
            if (active) {
                DownloadForegroundService.update(
                    context = this@MainActivity,
                    title = title,
                    body = body,
                    progress = progress,
                    max = max,
                )
            } else {
                DownloadForegroundService.stop(this@MainActivity)
            }
        }

        @JavascriptInterface
        fun setKeepScreenOn(enabled: Boolean) {
            if (!isTrustedCaller()) return
            runOnUiThread {
                if (enabled) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }
            }
        }

        @JavascriptInterface
        fun setImmersiveMode(enabled: Boolean) {
            if (!isTrustedCaller()) return
            runOnUiThread {
                applyImmersiveMode(enabled)
            }
        }

        @JavascriptInterface
        fun setVolumeKeysEnabled(enabled: Boolean) {
            if (!isTrustedCaller()) return
            volumeKeysEnabled = enabled
        }

        @JavascriptInterface
        fun checkAppUpdate(silent: Boolean) {
            if (!isTrustedCaller()) return
            lifecycleScope.launch {
                val result = AppUpdateChecker.checkForUpdate(
                    httpClient = nativeHttp,
                    currentVersion = BuildConfig.VERSION_NAME,
                    preferredFlavor = BuildConfig.DISTRIBUTION_FLAVOR,
                )
                if (!silent && result.hasUpdate && result.latestTag != null) {
                    NotificationHelper.showNotification(
                        context = this@MainActivity,
                        channelKey = "app_update",
                        notifId = 2005,
                        title = getString(R.string.notif_app_update_title, result.latestTag),
                        body = getString(R.string.notif_app_update_body, result.currentVersion),
                    )
                }
                if (isDestroyed || isFinishing) return@launch
                val payload = AppUpdateChecker.toJson(result)
                webView.evaluateJavascript(
                    "window.__MSYNC_ANDROID_UPDATE_RESULT__ && window.__MSYNC_ANDROID_UPDATE_RESULT__(${
                        JSONObject.quote(payload)
                    });",
                    null,
                )
            }
        }

        @JavascriptInterface
        fun canInstallInAppUpdate(): Boolean = isTrustedCaller() && selfUpdater.isSupported

        @JavascriptInterface
        fun startInAppUpdate(downloadUrl: String, versionTag: String) {
            if (!isTrustedCaller()) return
            if (!selfUpdater.isSupported) {
                runOnUiThread { openExternalUri(downloadUrl) }
                return
            }
            lifecycleScope.launch {
                selfUpdater.downloadAndInstall(downloadUrl, versionTag) { phase, done, total, message ->
                    if (isDestroyed || isFinishing || !::webView.isInitialized) return@downloadAndInstall
                    val json = JSONObject().apply {
                        put("phase", phase)
                        put("downloadedBytes", done)
                        put("totalBytes", total)
                        put("message", message)
                    }.toString()
                    runOnUiThread {
                        if (!isDestroyed && !isFinishing && ::webView.isInitialized) {
                            webView.evaluateJavascript(
                                "window.__MSYNC_ANDROID_APP_UPDATE_PROGRESS__ && window.__MSYNC_ANDROID_APP_UPDATE_PROGRESS__(${
                                    JSONObject.quote(json)
                                });",
                                null,
                            )
                        }
                    }
                }
            }
        }

        @JavascriptInterface
        fun isApkExtensionsSupported(): Boolean = isTrustedCaller() && BuildConfig.ENABLE_APK_EXTENSIONS

        @JavascriptInterface
        fun getDistributionFlavor(): String = if (isTrustedCaller()) BuildConfig.DISTRIBUTION_FLAVOR else ""

        @JavascriptInterface
        fun isTelemetrySupported(): Boolean = isTrustedCaller() && telemetry.isSupported

        @JavascriptInterface
        fun setTelemetryEnabled(enabled: Boolean) {
            if (!isTrustedCaller()) return
            telemetry.setEnabled(enabled)
        }

        @JavascriptInterface
        fun getUsageStatsWebsiteId(): String = if (isTrustedCaller()) BuildConfig.UMAMI_WEBSITE_ID else ""

        @JavascriptInterface
        fun apkExtCall(reqId: String, action: String, payloadJson: String) {
            if (!isTrustedCaller()) {
                runOnUiThread {
                    if (!isDestroyed && !isFinishing && ::webView.isInitialized) {
                        val jsCall = "window.__MSYNC_ANDROID_EXT_RESOLVE__ && window.__MSYNC_ANDROID_EXT_RESOLVE__(${
                            JSONObject.quote(reqId)
                        }, false, ${JSONObject.quote("Blocked untrusted WebView origin")});"
                        webView.evaluateJavascript(jsCall, null)
                    }
                }
                return
            }
            lifecycleScope.launch {
                val (ok, payload) = try {
                    true to apkExtHost.handleAction(action, payloadJson)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    false to (e.message ?: e::class.simpleName ?: "APK extension error")
                }
                if (isDestroyed || isFinishing) return@launch
                val jsCall = "window.__MSYNC_ANDROID_EXT_RESOLVE__ && window.__MSYNC_ANDROID_EXT_RESOLVE__(${
                    JSONObject.quote(reqId)
                }, $ok, ${JSONObject.quote(payload)});"
                webView.evaluateJavascript(jsCall, null)
            }
        }

        @JavascriptInterface
        fun setPrivacyMode(enabled: Boolean) {
            if (!isTrustedCaller()) return
            runOnUiThread {
                if (enabled) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
                }
            }
        }

        @JavascriptInterface
        fun setThemeMode(isLight: Boolean) {
            if (!isTrustedCaller()) return
            runOnUiThread {
                applySystemBarAppearance(isLight)
            }
        }

        @JavascriptInterface
        fun setThemeSurface(isLight: Boolean, bgHex: String) {
            if (!isTrustedCaller()) return
            val parsed = runCatching { Color.parseColor(bgHex.trim()) }.getOrNull()
            runOnUiThread {
                applySystemBarAppearance(isLight, parsed)
            }
        }

        @JavascriptInterface
        fun notifyAppReady() {
            if (!isTrustedCaller()) return
            appReady = true
            runOnUiThread {
                pushSafeAreaCssInsets()
            }
        }

        @JavascriptInterface
        fun haptic(kind: String) {
            if (!isTrustedCaller()) return
            val code = resolveHapticConstant(kind)
            runOnUiThread {
                if (!isDestroyed && !isFinishing && ::webView.isInitialized) {
                    webView.performHapticFeedback(code)
                }
            }
        }

        @JavascriptInterface
        fun saveExportFile(filename: String, mimeType: String, base64Data: String) {
            if (!isTrustedCaller()) return
            val safeName = filename.ifBlank { "msync-backup.tachibk" }
            val safeMime = mimeType.ifBlank { "application/octet-stream" }
            val decoded = runCatching { Base64.getDecoder().decode(base64Data) }.getOrNull() ?: return
            runOnUiThread {
                pendingExportBytes = decoded
                val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = safeMime
                    putExtra(Intent.EXTRA_TITLE, safeName)
                }
                runCatching { createDocumentLauncher.launch(intent) }.onFailure {
                    pendingExportBytes = null
                }
            }
        }

        @JavascriptInterface
        fun openCloudflareSolver(reqId: String, targetUrl: String) {
            if (!isTrustedCaller()) {
                resolveCloudflareSolver(reqId, false, "Blocked untrusted WebView origin")
                return
            }
            val clean = targetUrl.trim()
            if (!clean.startsWith("https://", ignoreCase = true) && !clean.startsWith("http://", ignoreCase = true)) {
                resolveCloudflareSolver(reqId, false, "Only http/https URLs are supported")
                return
            }
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                showCloudflareSolverDialog(reqId, clean)
            }
        }

        @JavascriptInterface
        fun configureBackgroundSync(configJson: String) {
            if (!isTrustedCaller()) return
            runCatching {
                SyncBackgroundWorker.configure(this@MainActivity, configJson)
            }
        }

        @JavascriptInterface
        fun consumeRotatedBackgroundTokens(): String {
            if (!isTrustedCaller()) return ""
            return runCatching {
                SyncBackgroundWorker.consumeRotatedTokensJson(this@MainActivity)
            }.getOrDefault("")
        }

        @JavascriptInterface
        fun isBiometricAvailable(): Boolean {
            if (!isTrustedCaller()) return false
            return checkBiometricAvailable()
        }

        @JavascriptInterface
        fun authenticateBiometric(reqId: String, title: String, subtitle: String) {
            if (!isTrustedCaller()) {
                runOnUiThread {
                    if (!isDestroyed && !isFinishing && ::webView.isInitialized) {
                        webView.evaluateJavascript(
                            "window.__MSYNC_ANDROID_BIOMETRIC_RESOLVE__ && window.__MSYNC_ANDROID_BIOMETRIC_RESOLVE__(${
                                JSONObject.quote(reqId)
                            }, false, ${JSONObject.quote("Blocked untrusted WebView origin")});",
                            null,
                        )
                    }
                }
                return
            }
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                showBiometricPrompt(
                    reqId = reqId,
                    title = title.ifBlank { "Unlock Komikumo Exp" },
                    subtitle = subtitle.ifBlank { "Confirm your identity to continue" },
                )
            }
        }

        @JavascriptInterface
        fun openExternalUrl(url: String) {
            if (!isTrustedCaller()) return
            runOnUiThread {
                openExternalUri(url)
            }
        }

        @JavascriptInterface
        fun getAppIcon(): String {
            if (!isTrustedCaller()) return ""
            return AppIconManager.currentPresetId(this@MainActivity)
        }

        @JavascriptInterface
        fun setAppIcon(presetId: String): Boolean {
            if (!isTrustedCaller()) return false
            return AppIconManager.applyPresetId(this@MainActivity, presetId)
        }
    }

    private fun checkBiometricAvailable(): Boolean {
        return try {
            when {
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> {
                    val bm = getSystemService(BiometricManager::class.java) ?: return false
                    val res = bm.canAuthenticate(
                        BiometricManager.Authenticators.BIOMETRIC_WEAK or
                            BiometricManager.Authenticators.DEVICE_CREDENTIAL,
                    )
                    res == BiometricManager.BIOMETRIC_SUCCESS
                }
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> {
                    val bm = getSystemService(BiometricManager::class.java) ?: return false
                    @Suppress("DEPRECATION")
                    bm.canAuthenticate() == BiometricManager.BIOMETRIC_SUCCESS
                }
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.P -> {
                    val km = getSystemService(KeyguardManager::class.java)
                    km?.isDeviceSecure == true
                }
                else -> false
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun resolveBiometricResult(reqId: String, ok: Boolean, message: String) {
        if (isDestroyed || isFinishing || !::webView.isInitialized) return
        val jsCall = "window.__MSYNC_ANDROID_BIO_RESOLVE__ && window.__MSYNC_ANDROID_BIO_RESOLVE__(${
            JSONObject.quote(reqId)
        }, $ok, ${JSONObject.quote(message)});"
        runOnUiThread {
            if (!isDestroyed && !isFinishing && ::webView.isInitialized) {
                webView.evaluateJavascript(jsCall, null)
            }
        }
    }

    private fun showBiometricPrompt(reqId: String, title: String, subtitle: String) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            resolveBiometricResult(reqId, false, "BiometricPrompt requires Android 9+")
            return
        }
        try {
            val builder = BiometricPrompt.Builder(this)
                .setTitle(title)
                .setSubtitle(subtitle)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                builder.setAllowedAuthenticators(
                    BiometricManager.Authenticators.BIOMETRIC_WEAK or
                        BiometricManager.Authenticators.DEVICE_CREDENTIAL,
                )
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                @Suppress("DEPRECATION")
                builder.setDeviceCredentialAllowed(true)
            } else {
                builder.setNegativeButton(getString(android.R.string.cancel), mainExecutor) { _, _ ->
                    resolveBiometricResult(reqId, false, "Cancelled")
                }
            }
            val prompt = builder.build()
            prompt.authenticate(
                CancellationSignal(),
                mainExecutor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult?) {
                        resolveBiometricResult(reqId, true, "Authenticated")
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence?) {
                        resolveBiometricResult(reqId, false, errString?.toString() ?: "Cancelled")
                    }

                    override fun onAuthenticationFailed() {
                        // Framework handles retry feedback automatically
                    }
                },
            )
        } catch (e: Exception) {
            resolveBiometricResult(reqId, false, e.message ?: "Biometric prompt unavailable")
        }
    }

    private fun resolveCloudflareSolver(reqId: String, ok: Boolean, message: String) {
        if (isDestroyed || isFinishing || !::webView.isInitialized) return
        val jsCall = "window.__MSYNC_ANDROID_CF_RESOLVE__ && window.__MSYNC_ANDROID_CF_RESOLVE__(${
            JSONObject.quote(reqId)
        }, $ok, ${JSONObject.quote(message)});"
        runOnUiThread {
            if (!isDestroyed && !isFinishing && ::webView.isInitialized) {
                webView.evaluateJavascript(jsCall, null)
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun showCloudflareSolverDialog(reqId: String, targetUrl: String) {
        var settled = false
        val solverWebView = WebView(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                (resources.displayMetrics.heightPixels * 0.68f).toInt(),
            )
            with(settings) {
                javaScriptEnabled = true
                domStorageEnabled = true
                useWideViewPort = true
                loadWithOverviewMode = true
                userAgentString = DEFAULT_SOLVER_UA
            }
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setAcceptThirdPartyCookies(this, true)
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    CookieManager.getInstance().flush()
                }
            }
        }

        val dialog = AlertDialog.Builder(this)
            .setTitle("Verify in WebView")
            .setView(solverWebView)
            .setPositiveButton("Done · Retry") { d, _ ->
                CookieManager.getInstance().flush()
                if (!settled) {
                    settled = true
                    resolveCloudflareSolver(reqId, true, "Cookies updated")
                }
                d.dismiss()
            }
            .setNegativeButton("Cancel") { d, _ ->
                if (!settled) {
                    settled = true
                    resolveCloudflareSolver(reqId, false, "Cancelled")
                }
                d.dismiss()
            }
            .setOnDismissListener {
                CookieManager.getInstance().flush()
                runCatching { solverWebView.destroy() }
                if (!settled) {
                    settled = true
                    resolveCloudflareSolver(reqId, true, "Closed")
                }
            }
            .create()

        dialog.show()
        solverWebView.loadUrl(targetUrl)
    }

    private fun resolveHapticConstant(kind: String): Int {
        return when (kind.lowercase()) {
            "tick", "tab", "segment" -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    HapticFeedbackConstants.SEGMENT_TICK
                } else {
                    HapticFeedbackConstants.CLOCK_TICK
                }
            }
            "long_press" -> HapticFeedbackConstants.LONG_PRESS
            "threshold", "snap" -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    HapticFeedbackConstants.GESTURE_THRESHOLD_ACTIVATE
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                    HapticFeedbackConstants.TEXT_HANDLE_MOVE
                } else {
                    HapticFeedbackConstants.CLOCK_TICK
                }
            }
            "confirm", "success" -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    HapticFeedbackConstants.CONFIRM
                } else {
                    HapticFeedbackConstants.VIRTUAL_KEY
                }
            }
            "reject", "error" -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    HapticFeedbackConstants.REJECT
                } else {
                    HapticFeedbackConstants.LONG_PRESS
                }
            }
            else -> HapticFeedbackConstants.KEYBOARD_TAP
        }
    }

    companion object {
        private val DARK_BG = Color.parseColor("#0F1116")
        private val LIGHT_BG = Color.parseColor("#F5F6F8")
        private const val UI_PREFS_NAME = "msync_ui_prefs"
        private const val PREF_THEME_LIGHT = "theme_light"
        private const val PREF_THEME_BG = "theme_bg"
        private const val SPLASH_MAX_HOLD_MS = 1400L
        private const val DEFAULT_SOLVER_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    }
}
