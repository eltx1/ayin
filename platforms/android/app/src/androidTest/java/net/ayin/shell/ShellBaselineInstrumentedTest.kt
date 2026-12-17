package net.ayin.shell

import android.content.ComponentCallbacks2
import android.content.Intent
import android.net.Uri
import android.util.Base64
import android.view.KeyEvent
import android.webkit.CookieManager
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.json.JSONObject

@RunWith(AndroidJUnit4::class)
class ShellBaselineInstrumentedTest {
    @Test
    fun webViewKeepsPlayingWithSoundThroughMuteAndUnmute() {
        if (BuildConfig.SHELL_PLATFORM != "android") return
        // Local VP8 + Opus test pattern and quiet tone. Exercise the actual
        // decoder, Android media session and production web message listener.
        val clip = InstrumentationRegistry.getInstrumentation().context.assets
            .open("focus.webm").use { Base64.encodeToString(it.readBytes(), Base64.NO_WRAP) }
        launch().use { scenario ->
            loadHarness(scenario)
            assertTrue(awaitJsBoolean(scenario, "window.AyinNative.webViewOwnsAudioFocus === true"))
            evaluateJavascript(scenario, """
                (() => {
                  const v = window.focusClip = document.createElement('video');
                  document.body.appendChild(v);
                  window.unexpectedPauses = 0;
                  v.playsInline = true;
                  v.onplaying = () => window.AyinNative.notifyPlaybackState('playing');
                  v.onpause = () => {
                    window.unexpectedPauses++;
                    window.AyinNative.notifyPlaybackState('paused');
                  };
                  v.src = 'data:video/webm;base64,$clip';
                  void v.play();
                })()
            """.trimIndent())
            assertTrue(awaitJsBoolean(scenario, "focusClip.videoWidth > 0 && !focusClip.muted && focusClip.currentTime > 1.25", 12_000))
            assertTrue(awaitActivity(scenario, predicate = { it.webView.keepScreenOn }))
            for (muted in listOf(true, false, true, false)) {
                evaluateJavascript(scenario, "window.beforeToggle = focusClip.currentTime; focusClip.muted = $muted; true")
                assertTrue(awaitJsBoolean(scenario,
                    "!focusClip.paused && !focusClip.error && focusClip.muted === $muted && " +
                        "focusClip.currentTime > beforeToggle + 0.85 && unexpectedPauses === 0"))
            }
            evaluateJavascript(scenario, "focusClip.pause(); true")
            assertTrue(awaitActivity(scenario, predicate = { !it.webView.keepScreenOn }))
            assertTrue(awaitJsBoolean(scenario, "focusClip.paused && unexpectedPauses === 1"))
        }
    }

    @Test
    fun explicitSourceCleanupRejectsArgumentsAndPreservesSourceOnSessionReset() {
        if (BuildConfig.SHELL_PLATFORM != "android") return
        launch().use { scenario ->
            loadHarness(scenario)
            assertTrue(awaitJsBoolean(scenario, "window.AyinMobile.capabilities.includes('upload.sources')"))
            scenario.onActivity { activity ->
                activity.getSharedPreferences("ayin_selected_video_v1", android.content.Context.MODE_PRIVATE)
                    .edit().putString("uri", "content://synthetic.example/selected-video")
                    .putLong("selectedAt", System.currentTimeMillis()).commit()
            }
            evaluateJavascript(scenario, """
                window.__sourceResponses = {};
                window.addEventListener('ayin:mobile-response', e => { window.__sourceResponses[e.detail.id] = e.detail; });
                window.AyinMobile.request({id:'source_bad',method:'upload.clear',params:{unexpected:true}});
                window.AyinMobile.request({id:'source_reset',method:'session.reset',params:{}});
                true
            """.trimIndent())
            assertTrue(awaitJsBoolean(scenario, "window.__sourceResponses.source_bad?.error === 'INVALID_PARAMETERS' && window.__sourceResponses.source_reset?.ok === true"))
            scenario.onActivity { activity ->
                assertTrue(activity.getSharedPreferences("ayin_selected_video_v1", android.content.Context.MODE_PRIVATE).contains("uri"))
            }
            evaluateJavascript(scenario, "window.AyinMobile.request({id:'source_clear',method:'upload.clear',params:{}}); true")
            assertTrue(awaitJsBoolean(scenario, "window.__sourceResponses.source_clear?.ok === true && window.__sourceResponses.source_clear?.result.cleared === true"))
            scenario.onActivity { activity ->
                assertFalse(activity.getSharedPreferences("ayin_selected_video_v1", android.content.Context.MODE_PRIVATE).contains("uri"))
            }
        }
    }

    @Test
    fun nativeSharingRejectsPrivateDestinationsAndPipRejectsExtraArguments() {
        if (BuildConfig.SHELL_PLATFORM != "android") return
        launch().use { scenario ->
            loadHarness(scenario)
            assertTrue(awaitJsBoolean(scenario, "window.AyinMobile.capabilities.includes('share')"))
            evaluateJavascript(scenario, """
                window.__invalidNative = {};
                window.addEventListener('ayin:mobile-response', e => { window.__invalidNative[e.detail.id] = e.detail; });
                window.AyinMobile.request({id:'share_private',method:'share.open',params:{url:'https://ayin.stream/account?token=secret'}});
                window.AyinMobile.request({id:'pip_extra',method:'media.pip',params:{unexpected:true}});
                true
            """.trimIndent())
            assertTrue(awaitJsBoolean(scenario, "window.__invalidNative.share_private?.ok === false && window.__invalidNative.share_private?.error === 'INVALID_PARAMETERS'"))
            assertTrue(awaitJsBoolean(scenario, "window.__invalidNative.pip_extra?.ok === false && window.__invalidNative.pip_extra?.error === 'INVALID_PARAMETERS'"))
        }
    }

    @Test
    fun activeWebAdBlocksNativeFullscreenBeforeSdkDispatch() {
        if (BuildConfig.SHELL_PLATFORM != "android") return
        launch().use { scenario ->
            loadHarness(scenario)
            val requestId = "web_ad_busy_" + UUID.randomUUID().toString()
            evaluateJavascript(scenario, """
                document.documentElement.dataset.ayinWebAdActive = 'true';
                const receiveBusyResponse = (event) => {
                  if (event.detail.id !== '$requestId') return;
                  window.__webAdBusy = event.detail;
                  window.removeEventListener('ayin:mobile-response', receiveBusyResponse);
                };
                window.addEventListener('ayin:mobile-response', receiveBusyResponse);
                window.AyinMobile.request({id:'$requestId',method:'ads.interstitial',params:{placement:'browse_transition',naturalTransition:true}});
                window.addEventListener('ayin:mobile-response', e => { if (e.detail.id === 'config_while_web_ad') window.__busyConfig = e.detail; });
                window.AyinMobile.request({id:'config_while_web_ad',method:'runtime.configure',params:{config:{}}});
                true
            """.trimIndent())
            assertTrue(awaitJsBoolean(scenario, "window.__webAdBusy?.ok === false && window.__webAdBusy?.error === 'SENSITIVE_OPERATION'"))
            assertTrue(awaitJsBoolean(scenario, "window.__busyConfig?.ok === false && window.__busyConfig?.error === 'SENSITIVE_OPERATION'"))
            evaluateJavascript(scenario, "delete document.documentElement.dataset.ayinWebAdActive; true")
        }
    }

    @Test
    fun bridgeDpadMediaBackFullscreenAndLifecycleStayShared() {
        launch().use { scenario ->
            loadHarness(scenario)
            assertTrue(awaitJsBoolean(scenario, "typeof window.AyinNative === 'object'"))
            if (BuildConfig.SHELL_PLATFORM == "android") {
                assertTrue(awaitJsBoolean(scenario, "typeof window.AyinMobile === 'object' && window.AyinMobile.version === 1"))
                // Real SDK registration occurs before bootstrap; this is not a mocked capability.
                assertTrue(awaitJsBoolean(scenario, "window.AyinMobile.capabilities.includes('ads.webview')"))
                val invalidId = "invalid_" + UUID.randomUUID().toString()
                val validId = "valid_" + UUID.randomUUID().toString()
                evaluateJavascript(scenario, """
                    const receiveTestResponse = (event) => {
                      if (event.detail.id === '$invalidId') window.__invalidMobile = event.detail;
                      if (event.detail.id === '$validId') window.__validMobile = event.detail;
                      if (window.__invalidMobile && window.__validMobile) {
                        window.removeEventListener('ayin:mobile-response', receiveTestResponse);
                      }
                    };
                    window.addEventListener('ayin:mobile-response', receiveTestResponse);
                    window.AyinMobile.request({id:'$invalidId',method:'eval',params:{}});
                    window.AyinMobile.request({id:'$validId',method:'session.reset',params:{}});
                    true
                """.trimIndent())
                assertTrue(awaitJsBoolean(scenario, "window.__invalidMobile?.ok === false && window.__invalidMobile?.error === 'INVALID_REQUEST'"))
                assertTrue(awaitJsBoolean(scenario, "window.__validMobile?.ok === true && window.__validMobile?.result?.detached === true"))
            } else {
                // Mobile-only feature detection must never disable existing TV/Fire web behavior.
                assertTrue(awaitJsBoolean(scenario, "typeof window.AyinMobile === 'undefined'"))
            }
            assertEquals(
                JSONObjectQuote(BuildConfig.SHELL_PLATFORM),
                evaluateJavascript(scenario, "window.AyinNative.getPlatform()"),
            )

            InstrumentationRegistry.getInstrumentation()
                .sendKeyDownUpSync(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE)
            assertTrue(awaitJsBoolean(scenario, "window.__lastRemote === 'PLAY_PAUSE'"))

            InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(KeyEvent.KEYCODE_DPAD_RIGHT)
            assertTrue(awaitJsBoolean(scenario, "window.__lastKeyCode === 39"))

            evaluateJavascript(
                scenario,
                "window.AyinNative.setFullscreen(true); true",
            )
            assertTrue(awaitActivity(scenario, predicate = { it.shellFullscreenForTests() }))
            evaluateJavascript(
                scenario,
                "window.AyinNative.setFullscreen(false); true",
            )
            assertTrue(awaitActivity(scenario, predicate = { !it.shellFullscreenForTests() }))

            evaluateJavascript(
                scenario,
                """
                window.addEventListener('ayin:native-remote', (event) => {
                  if (event.detail.key === 'BACK') {
                    window.__backConsumed = true;
                    event.preventDefault();
                  }
                }, { once: true });
                true
                """.trimIndent(),
            )
            scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
            assertTrue(awaitJsBoolean(scenario, "window.__backConsumed === true"))
            scenario.onActivity { assertFalse(it.isFinishing) }

            scenario.moveToState(Lifecycle.State.CREATED)
            scenario.moveToState(Lifecycle.State.RESUMED)
            assertTrue(awaitJsBoolean(scenario, "window.__lastLifecycle === 'resume'"))

            scenario.onActivity {
                it.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            }
            assertTrue(awaitJsBoolean(scenario, "window.__lastLifecycle === 'memory-pressure'"))

            scenario.onActivity { it.emitNetworkForTests(false) }
            assertTrue(awaitJsBoolean(scenario, "window.__lastNetwork === false"))
            scenario.onActivity { it.emitNetworkForTests(true) }
            assertTrue(awaitJsBoolean(scenario, "window.__lastNetwork === true"))
        }
    }

    @Test
    fun cookieSessionAndRendererRecoverySurviveActivityChanges() {
        launch().use { scenario ->
            val cookies = CookieManager.getInstance()
            scenario.onActivity {
                cookies.setCookie(
                    BuildConfig.AYIN_ORIGIN,
                    "ayin_task77_session=baseline; Path=/; Secure; SameSite=Lax",
                )
                cookies.flush()
            }
            scenario.recreate()
            assertTrue(
                CookieManager.getInstance()
                    .getCookie(BuildConfig.AYIN_ORIGIN)
                    .orEmpty()
                    .contains("ayin_task77_session=baseline"),
            )

            val harnessId = loadHarness(scenario)
            evaluateJavascript(
                scenario,
                "history.pushState({}, '', '/watch/task77-spa-route'); true",
            )
            assertTrue(
                awaitActivity(
                    scenario,
                    predicate = {
                        it.currentTrustedUrlForTests()
                            .endsWith("/watch/task77-spa-route")
                    },
                ),
            )

            var before = 0
            scenario.onActivity {
                before = System.identityHashCode(it.webView)
                it.simulateRendererRecoveryForTests()
            }
            assertTrue(
                awaitActivity(
                    scenario,
                    predicate = { System.identityHashCode(it.webView) != before },
                ),
            )
            scenario.onActivity {
                assertTrue(it.lastTrustedUrlForTests().endsWith("/watch/task77-spa-route"))
            }
            assertTrue(awaitJsBoolean(scenario, "document.readyState === 'complete' && window.__ayinHarnessId === '$harnessId'"))
            scenario.onActivity {
                assertEquals(BuildConfig.AYIN_ORIGIN + "/watch/task77-spa-route", it.webView.url)
            }
            assertTrue(
                CookieManager.getInstance()
                    .getCookie(BuildConfig.AYIN_ORIGIN)
                    .orEmpty()
                    .contains("ayin_task77_session=baseline"),
            )
        }
    }

    @Test
    fun deepLinksStayCanonical() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val deepLink =
            Intent(context, MainActivity::class.java)
                .setAction(Intent.ACTION_VIEW)
                .setData(Uri.parse("ayin://live/task-77?autoplay=1"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        ActivityScenario.launch<MainActivity>(deepLink).use { scenario ->
            scenario.onActivity {
                assertEquals(
                    "https://ayin.stream/live/task-77?autoplay=1",
                    it.lastTrustedUrlForTests(),
                )
            }
        }
    }

    @Test
    fun googleTvDirectBackExitsInOnePressWhenRequested() {
        if (!ShellNavigation.isTvPlatform()) return
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val deepLink =
            Intent(context, MainActivity::class.java)
                .setAction(Intent.ACTION_VIEW)
                .setData(Uri.parse("ayin://live/task-77?exit_on_back=true"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        ActivityScenario.launch<MainActivity>(deepLink).use { scenario ->
            scenario.onActivity {
                it.onBackPressedDispatcher.onBackPressed()
                assertTrue(it.isFinishing)
            }
        }
    }

    private fun launch(): ActivityScenario<MainActivity> {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        return ActivityScenario.launch(
            Intent(context, MainActivity::class.java)
                .putExtra(MainActivity.TEST_FIXTURE_MODE, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }

    private fun loadHarness(scenario: ActivityScenario<MainActivity>): String {
        val harnessId = System.nanoTime().toString()
        var harnessUrl = ""
        scenario.onActivity {
            harnessUrl = it.loadTestHtmlForTests(
                """
                <!doctype html>
                <html>
                  <body>
                    <button id="first" autofocus>First</button>
                    <button id="second">Second</button>
                    <script>
                      window.__lastRemote = null;
                      window.__lastLifecycle = null;
                      window.__lastKeyCode = null;
                      window.__lastNetwork = null;
                      window.__backConsumed = false;
                      window.addEventListener('ayin:native-remote', (event) => {
                        window.__lastRemote = event.detail.key;
                      });
                      window.addEventListener('ayin:native-lifecycle', (event) => {
                        window.__lastLifecycle = event.detail.state;
                      });
                      window.addEventListener('ayin:native-network', (event) => {
                        window.__lastNetwork = event.detail.online;
                      });
                      window.addEventListener('keydown', (event) => {
                        window.__lastKeyCode = event.keyCode;
                      });
                      document.getElementById('first').focus();
                      window.__ayinHarnessId = '$harnessId';
                    </script>
                  </body>
                </html>
                """.trimIndent(),
            )
        }
        assertTrue(awaitJsBoolean(scenario, "document.readyState === 'complete' && window.__ayinHarnessId === '$harnessId'"))
        scenario.onActivity {
            assertEquals("Harness must have the exact trusted HTTPS fixture URL", harnessUrl, it.webView.url)
            it.webView.requestFocus()
        }
        assertTrue(awaitJsBoolean(scenario, "location.href === ${JSONObject.quote(harnessUrl)}"))
        assertTrue(awaitJsBoolean(scenario, "location.origin === ${JSONObject.quote(BuildConfig.AYIN_ORIGIN)}"))
        return harnessId
    }

    private fun awaitJsBoolean(
        scenario: ActivityScenario<MainActivity>,
        expression: String,
        timeoutMs: Long = 5_000,
    ): Boolean {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (System.nanoTime() < deadline) {
            if (evaluateJavascript(scenario, expression) == "true") return true
            Thread.sleep(50)
        }
        var nativeUrl: String? = null
        scenario.onActivity { nativeUrl = it.webView.url }
        val bridgeResponses = evaluateJavascript(scenario, "JSON.stringify({invalid:window.__invalidMobile,valid:window.__validMobile})")
        throw AssertionError("WebView condition failed: $expression; nativeUrl=$nativeUrl; location=" +
            evaluateJavascript(scenario, "location.href") + "; bridgeResponses=$bridgeResponses")
    }

    private fun evaluateJavascript(
        scenario: ActivityScenario<MainActivity>,
        expression: String,
    ): String {
        val latch = CountDownLatch(1)
        var result = "null"
        scenario.onActivity {
            it.webView.evaluateJavascript(expression) { value ->
                result = value
                latch.countDown()
            }
        }
        assertTrue("JavaScript evaluation timed out", latch.await(5, TimeUnit.SECONDS))
        return result
    }

    private fun awaitActivity(
        scenario: ActivityScenario<MainActivity>,
        predicate: (MainActivity) -> Boolean,
        timeoutMs: Long = 5_000,
    ): Boolean {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (System.nanoTime() < deadline) {
            var matched = false
            scenario.onActivity { matched = predicate(it) }
            if (matched) return true
            Thread.sleep(50)
        }
        return false
    }

    private fun JSONObjectQuote(value: String): String = JSONObject.quote(value)
}
