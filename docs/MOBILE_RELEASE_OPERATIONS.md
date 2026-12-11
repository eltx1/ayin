# Mobile release operations and external setup

This runbook describes the implemented release path. It is not evidence that a credential, membership, store submission, SDK event or physical device has been verified. Use the accompanying release evidence report for actual results.

## Stable app identities

- Android phone/tablet: `stream.ayin.live`. Existing Google TV/Fire TV identifiers remain separate.
- iOS: `net.ayin.app.ios`; incoming-video Share Extension: `net.ayin.app.ios.share`; shared local container: `group.net.ayin.app.ios.sharing`. Existing tvOS remains separate.
- Main hosted UI: `https://ayin.stream`; API: `https://api.ayin.stream`; media: `https://media.ayin.stream`.
- Source of runtime configuration: AYIN admin mobile controls; API `/mobile/config`, through the web's existing `/api` proxy where used. There is no second Firebase Remote Config source.

## AYIN Play Android upload identity

The mobile application ID is `stream.ayin.live`. The upload certificate is
`platforms/android/store/ayin-play-upload.pem`. Keep the private keystore and its
password outside version control. The Android workflow checks the upload key against
this certificate before signing. Use the certificate issued by Play App Signing for
the installed app's Digital Asset Links. Set its fingerprints in
`AYIN_PLAY_APP_LINKS_SHA256_FINGERPRINTS`; existing app associations keep their own setting.

For the Android workflow, supply the `AYIN_PLAY_FIREBASE_ANDROID_APP_ID`,
`AYIN_PLAY_FIREBASE_PROJECT_ID` and `AYIN_PLAY_FIREBASE_SENDER_ID` environment variables
in GitHub Actions (configuration variables). Set `AYIN_PLAY_FIREBASE_API_KEY`,
`AYIN_PLAY_ANDROID_KEYSTORE_BASE64`, `AYIN_PLAY_ANDROID_KEYSTORE_PASSWORD`,
`AYIN_PLAY_ANDROID_KEY_PASSWORD` and `AYIN_PLAY_ANDROID_KEY_ALIAS` as protected Actions secrets.
Use the AYIN Play Android client's configuration. Optional Play API upload uses
`AYIN_PLAY_SERVICE_ACCOUNT_JSON` for the publisher owning this listing.

## Google Ad Manager app controls

The native shell supports Google Mobile Ads **25.5.0 Android / 13.11.0 iOS** with actual GAM banner and interstitial classes. No new SDK or mediation adapter was added. AdMob remains supported independently for each placement. GAM is not the web GPT/VAST/IMA inventory; this change does not add native in-stream IMA or rewarded/native-feed formats.

1. Deploy the reviewed API and hosted web together, then install the GAM-capable shell. Source on the PR is not proof of production deployment. The previous binary cannot gain GAM classes from an admin edit.
2. Sign in as **SUPERADMIN**, open `/admin/mobile` (also linked as **App ads / إعلانات التطبيق** from the advertising pages), verify the admin session and choose **Read settings and readiness**.
3. Choose **Use Google Ad Manager test units (android)** or `(ios)`. This fills `/21775744923/example/adaptive-banner` and `/21775744923/example/interstitial` and enables test mode; it does not enable delivery or save.
4. Explicitly choose general audience only if it matches the product, enable app ads, the desired platform and banner. Leave interstitial off unless the browsing transition placement is desired. Set a reason, save, and verify the read-back values. No account creation, publisher ID or inventory is fabricated.
5. On the installed test build, use an eligible adult profile and the account privacy controls to request consent. Check a home/search/channel page for the adaptive banner. Optional interstitials load at a browsing transition and can show only on a later home/search/channel transition; never initial load, watch, Clips or upload. Native cooldown/session limits still apply.
6. Verify an actual Google test creative on a device. Capture no-fill/load errors separately from consent/configuration blocking. Saving a unit and passing mocked tests do not prove an SDK impression.
7. Only after device acceptance, replace test paths with **app inventory paths from the owner's GAM account**, per platform and format. Keep test mode enabled until production delivery is intentionally approved. Debug builds always force official test units. App IDs remain the GMA `ca-app-pub-…~…` identifiers embedded at build time; the existing `AYIN_ADMOB_*_APP_ID` variable names are retained for compatibility and are not unit paths.

GAM paths are bounded to 256 characters and `/numeric_network/segment[/segment]`, with alphanumeric, underscore, dot or hyphen segments. Web URLs/HTML and whitespace are rejected. Provider labels are inferred from validated units. Older shells lacking `ads.gam` receive an in-memory compatible copy with all GAM units removed and ads disabled, preserving Firebase/push configuration. The server's saved configuration is unchanged.

Unit IDs, enabled flags, timeouts and limits can change remotely within installed capabilities. New SDKs, formats, adapters, embedded app IDs and signing require a new binary. Compatible hosted clients check configuration at initialization, every five minutes while visible, on focus/resume after at least 30 seconds, and through the manual check. A validated revision waits for a safe boundary outside playback, uploads, consent forms and active ads; this is not an instant broadcast. To roll back delivery, disable app ads in admin, save/read back, and verify the applied revision in the app. Older clients may require a fresh app session. Native ads cannot initialize without their required app configuration and consent.

## WebView and native ads together

These are separate inventories and controls. `/admin/advertising` controls website GPT page placements and their web GAM units; `/admin/video-ads` controls existing HTML5 IMA/VAST video placements. `/admin/mobile` adds four independent permissions for those placements inside the app: `webViewAds.android.pageAdsEnabled`, `webViewAds.android.videoAdsEnabled`, and the equivalent iOS flags. All four default to false, including settings saved before this addition. The regular website/PWA retains its existing controls.

The **Native SDK advertising and analytics** section on `/admin/mobile` controls the additional native GMA banner/interstitial inventory. Its global enable switch does not enable WebView ads, and the WebView switches do not enable native inventory. Use separate web and app GAM inventory even when path syntax looks similar. Existing native capability checks, audience gates, UMP consent, cooldowns, media/upload exclusions and session limits continue to apply.

Deploy API and web together, install a shell advertising the WebView capability, configure web units in their existing editors, then explicitly permit the required WebView platform and format. Save with a reason and read back the persisted values. Configure native units separately. Turning on both paths is not proof of SDK delivery: validate actual test creatives and load/show/dismiss behavior on Android and iPhone, including simultaneous-content layouts, fullscreen media, background/resume and denied consent.

Google's WebView API registration connects GPT/HTML5 IMA tags to supported app signals; it does **not** automatically propagate native UMP consent to the web tags. The website's consent flow must independently satisfy its own requirements before requesting ads. Never equate native consent with web consent or enable personalized web requests merely because native UMP permits requests. See the official [Android WebView API](https://developers.google.com/ad-manager/mobile-ads-sdk/android/browser/webview/api-for-ads) and [iOS WebView API](https://developers.google.com/ad-manager/mobile-ads-sdk/ios/browser/webview/api-for-ads) guidance. These apps also show native ads and therefore retain their actual GMA App IDs rather than using a WebView-only initialization bypass.

## Reusing the Android upload key

For `stream.ayin.live`, check **Play Console → App integrity → App signing → Upload key certificate** before provisioning a key. Compare its SHA-256 with the certificate in the existing keystore using `keytool -list -v -keystore upload.jks -alias YOUR_ALIAS`. Play's app signing certificate serves a different purpose. If Play has registered an upload certificate and the private key is lost, use Play's upload-key reset process. For the first upload, create one dedicated upload key and retain it for subsequent releases.

In the repository's `mobile-production` environment, store the keystore bytes encoded as single-line Base64 under `AYIN_ANDROID_KEYSTORE_BASE64`, plus `AYIN_ANDROID_KEYSTORE_PASSWORD`, `AYIN_ANDROID_KEY_ALIAS`, and `AYIN_ANDROID_KEY_PASSWORD`. Store the Android Firebase client configuration value in `AYIN_FIREBASE_API_KEY`. Use the environment secret editor or authenticated `gh secret set --env mobile-production` with values supplied by standard input. Keep an encrypted recovery copy of the keystore and its credentials in the owner's password manager or secret vault. GitHub Actions secrets are write-only and cannot serve as the recovery copy. Record the public SHA-256 and the recovery entry name after verification.

For the next release, update `platforms/mobile-release.json` on main with an unused increasing build number. The workflow signs the AAB and verifies the signature. From the Actions artifact, check the signer with `keytool -printcert -jarfile AYIN-release.aab` and compare it to the upload certificate. Upload that same AAB to the intended Play draft and verify the version code there before submitting.

## Uploading an Android release to Google Play (draft)

The Android job can upload the signed AAB and its R8 mapping straight to a Play track as a **draft** release. It never sends anything for review or rolls it out: the owner opens the draft in Play Console, checks the version code and release notes, and submits it.

1. Google Cloud Console (the project linked to Play): create a service account and a JSON key.
2. Play Console → Users and permissions → Invite new user → the service account email → grant access to `stream.ayin.live` with release permissions for the intended tracks.
3. Store the whole JSON key as the `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` secret in the `mobile-production` environment.
4. Run the workflow on `main` with platform `android`, an unused increasing build number, signing enabled and `play_track` set (`internal` for a first check, `production` for the store draft).

The job prints the upload certificate SHA-256 so it can be compared with Play Console → App integrity → App signing → Upload key certificate before submitting.

## Secure configuration

Set values through GitHub repository/environment settings and the deployment secret store, never in a chat message, tracked file, PR, or build log. Client Firebase identifiers are embedded app configuration; backend sender keys and signing keys are secrets. Use the `mobile-production` GitHub environment. A distinct staging host/session setup is not currently configured; debug validation is a separate test build, not a claim that staging exists.

| Location                           | Exact field                                                                                                             | Purpose                                                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| GitHub environment variable        | `AYIN_ADMOB_ANDROID_APP_ID`                                                                                             | Android Google Mobile Ads app registration, `ca-app-pub-…~…`                                                        |
| GitHub environment variable        | `AYIN_ADMOB_IOS_APP_ID`                                                                                                 | Separate iOS Google Mobile Ads app registration                                                                     |
| GitHub environment variables       | `AYIN_FIREBASE_ANDROID_APP_ID`, `AYIN_FIREBASE_PROJECT_ID`, `AYIN_FIREBASE_SENDER_ID`                                   | Firebase Android client matching the stable package                                                                 |
| GitHub environment secret          | `AYIN_FIREBASE_API_KEY`                                                                                                 | Android Firebase client configuration, restricted as appropriate in Google Cloud                                    |
| GitHub environment secret          | `AYIN_IOS_FIREBASE_PLIST_BASE64`                                                                                        | Firebase-generated GoogleService-Info.plist for the stable iOS bundle                                               |
| GitHub environment variable        | `AYIN_IOS_TEAM_ID`                                                                                                      | Apple developer team identifier                                                                                     |
| GitHub environment secrets         | `AYIN_ANDROID_KEYSTORE_BASE64`, `AYIN_ANDROID_KEYSTORE_PASSWORD`, `AYIN_ANDROID_KEY_ALIAS`, `AYIN_ANDROID_KEY_PASSWORD` | Android upload-key signing                                                                                          |
| GitHub environment secrets         | `AYIN_IOS_CERTIFICATE_BASE64`, `AYIN_IOS_CERTIFICATE_PASSWORD`                                                          | Password-protected Apple Distribution `.p12`, including the private key                                             |
| GitHub environment secret          | `AYIN_IOS_PROFILE_BASE64`                                                                                               | App Store profile for `net.ayin.app.ios`, production push and the AYIN sharing App Group                            |
| GitHub environment secret          | `AYIN_IOS_SHARE_PROFILE_BASE64`                                                                                         | Separate App Store profile for `net.ayin.app.ios.share`, same team/certificate and AYIN sharing App Group           |
| Backend secret mount / environment | `GOOGLE_APPLICATION_CREDENTIALS`, `FCM_PROJECT_ID`                                                                      | Path to a server-only service-account JSON with Firebase messaging permission, and matching project                 |
| Backend environment                | `MOBILE_PUSH_WORKER_ENABLED=true`                                                                                       | Explicit opt-in to dispatch existing eligible account notifications; keep false during isolated manual-device tests |
| Web server environment             | `ANDROID_APP_LINKS_SHA256_FINGERPRINTS`                                                                                 | JSON array of actual Play App Signing certificate SHA-256 fingerprints; upload/debug certificates are different     |
| Web server environment             | `IOS_APP_LINKS_TEAM_ID`                                                                                                 | Actual team ID for Universal Links association                                                                      |

Also configure Firebase Console → Project settings → Cloud Messaging → Apple app APNs authentication key. Its `.p8` material, Key ID and Team ID belong in Firebase's secure form, not the repository. Enable Push Notifications for the Apple App ID and regenerate profiles. Confirm development/production APNs environments agree with signing.

Configure UMP privacy messages in AdMob for each registered app. Ad unit IDs are separate Android/iOS app inventory and are set in AYIN mobile admin. Do not paste GAM web ad unit paths into these fields. Configure the true Google publisher/seller record through the existing AYIN authorized-seller editor; verify `https://ayin.stream/app-ads.txt` and the developer website listed in each store agree. The implementation does not invent a publisher ID.

## Owner setup for the first signed build

Start with non-secret account facts: whether Google Play Console and an active Apple Developer membership/App Store Connect team are available, whether AYIN already has a listing on either store, and the highest build number already uploaded. Repository inspection does not verify these accounts or the existence/configuration of the `mobile-production` environment.

### Android

1. Confirm the Play app's package is `stream.ayin.live`. For an existing listing, use its registered upload key; generating an unrelated key will not authorize an update. If the key is lost, complete the Play upload-key reset through the authorized owner before building. For a new listing, prepare a dedicated upload key in a secure local environment and retain an encrypted owner-controlled backup; enroll the app in Play App Signing.
2. In GitHub repository **Settings → Environments → mobile-production**, set the four `AYIN_ANDROID_KEYSTORE_*` / `AYIN_ANDROID_KEY_*` secrets listed above, plus the Android Firebase and AdMob configuration. Do not send the keystore, passwords or base64 values in chat. Base64 is transport encoding, not encryption.
3. Run the signed production build after validated changes reach `main`. Check the AAB's signer fingerprint against the upload certificate registered in Play Console. `jarsigner -verify` checks signature integrity; it does not establish that the account accepts that identity. Upload the AAB to **internal testing**, then install the Play-delivered app on the test device.
4. Use the **Play app signing certificate**, which can differ from the upload certificate, when configuring Android App Links and any Firebase/OAuth certificate restrictions. Validate links against the Play-installed build.

### iOS

1. Confirm active Apple Developer membership, the correct team, an explicit main App ID `net.ayin.app.ios`, and the matching App Store Connect app record. Enable **Push Notifications**, **Associated Domains**, and **App Groups** on the main App ID. Register the separate explicit extension App ID `net.ayin.app.ios.share` with **App Groups** enabled. Register `group.net.ayin.app.ios.sharing` and assign this exact group to both App IDs. The extension is embedded in AYIN; do not create a separate store listing or enable push for it.
2. Prepare an **Apple Distribution signing identity** exported as password-protected `.p12` containing both certificate and private key. A downloaded `.cer` alone is insufficient. Generate **two distinct App Store Connect distribution provisioning profiles**, one per exact App ID, using the same team/distribution certificate and the group above. Regenerate an older main profile after adding the App Group; enabling it only in Xcode is insufficient. Populate `AYIN_IOS_TEAM_ID`, `AYIN_IOS_CERTIFICATE_BASE64`, `AYIN_IOS_CERTIFICATE_PASSWORD`, `AYIN_IOS_PROFILE_BASE64` (main), and `AYIN_IOS_SHARE_PROFILE_BASE64` (extension) through GitHub environment settings, together with the iOS Firebase and AdMob configuration. Do not paste any `.p12`, profile, password, or base64 value into chat.
3. Configure the **APNs authentication key `.p8` in Firebase Console** separately. It authorizes push delivery; it is not the `.p12` signing identity and does not sign the IPA. Confirm the Firebase app, Apple team and bundle ID agree.
4. The GitHub macOS job builds the signed archive and exports an App Store IPA. Upload using authorized Xcode/Transporter access, then distribute through **TestFlight**. An App Store IPA is not a direct sideload package. Ad hoc distribution would require a different profile with registered device UDIDs and an additional export path; the current workflow does not implement it.

The signing installer validates exact bundle/team, App Store distribution, expiration, main production APNs, and App Group entitlements before installing either profile. It refuses to overwrite an existing runner profile, installs both temporarily, and exports a two-bundle provisioning map. `AYIN_IOS_PROFILE_UUID` and `AYIN_IOS_SHARE_PROFILE_UUID` are generated CI values, not owner secrets: each target resolves its own profile from `project.yml`. Do not pass a global `PROVISIONING_PROFILE_SPECIFIER` on the archive command, which would incorrectly apply the main profile to the extension. Cleanup accepts both the old single-profile state and the new two-profile state and runs even after a failed build. Native signing/export still must succeed on macOS; synthetic validation tests do not prove Apple account readiness.

The workflow creates artifacts only; automatic Play/App Store uploads and their API credentials are not configured. Manual authorized upload is the initial path, so store-upload service-account/API keys are not prerequisites for building these artifacts. No membership purchase or account permission change is performed by the workflow. Rebuild with the real production configuration; merely signing a prior debug/test artifact does not convert its SDK configuration into a production release. Signed builds and real-device SDK acceptance remain unverified until these steps actually run.

Official references: [Android app signing](https://developer.android.com/studio/publish/app-signing), [Apple App Store provisioning profiles](https://developer.apple.com/help/account/provisioning-profiles/create-an-app-store-provisioning-profile/), [Apple signing identity export](https://developer.apple.com/documentation/xcode/sharing-your-teams-signing-certificates), [App Store Connect uploads](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/), and [Firebase APNs setup](https://firebase.google.com/docs/cloud-messaging/ios/get-started#upload_your_apns_authentication_key).

## Build and promote

1. Run PR validation. It creates a debug APK, minified unsigned AAB, simulator app, unsigned iOS archive, test results, dependency locks and metadata where jobs succeed. Debug builds use official Google test inventory. Missing Firebase project config must leave core content available.
2. Review and commit the actual generated Gradle lock and SPM Package.resolved. Repeat exact-head validation after a lock changes. A workflow refusing a missing lock is a release safeguard, not a successful release.
3. After review/merge, run **Mobile release artifacts (optional Google Play draft upload)** on `main`, choose Android or iOS, supply a new monotonically increasing build number and marketing version. Set signing only after the secure environment is configured. The workflow does not purchase accounts or submit to stores.
4. Verify signing identity, minified startup, mapping/dSYMs, Android 16 KB ELF/ZIP checks, package/bundle IDs and SHA metadata. Successful static alignment is not a substitute for a real 16 KB device/emulator run.
5. Upload signed AAB to Google Play internal testing and IPA/archive through App Store Connect/TestFlight using authorized account access. Developer membership, certificates and store account readiness must be checked in the actual consoles.
6. Install the distributed builds on dedicated Android/iPhone test devices. Use only test ads and specific test-device registrations. Capture evidence below. Never send a test campaign to all users.
7. Public rollout requires a separate owner decision based on the release evidence, populated reviewer-visible content, privacy disclosures and reviewer access.

## Provider acceptance evidence to collect

| Feature            | Required evidence                                                                                                                               | What does not prove it                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| AdMob              | Visible official test creative, load/show/dismiss callbacks, consent/no-fill/timeout checks, device + app version                               | SDK dependency or mocked callback                          |
| Firebase Analytics | DebugView native event received once with approved parameters, user ID cleared on logout, no SDK-owned revenue duplication                      | Calling logEvent locally                                   |
| FCM Android        | Targeted send record + device receipt/open in foreground/background/terminated; permission denial/revocation and force-stop limitation recorded | FCM HTTP 200 alone                                         |
| FCM/APNs iOS       | Correct FCM token from Firebase, APNs binding, signed physical iPhone receipt/open and cold launch                                              | APNs token mistaken for FCM token or simulator-only result |
| Crashlytics        | Controlled test crash from a test build, mapped native stack/dSYM association                                                                   | SDK installed or mapping file saved                        |
| Upload             | Actual selected video, interruption/reselection/resume, completed file byte integrity, no premature READY                                       | Storage-provider unit mock                                 |

For Android Analytics DebugView, use `adb shell setprop debug.firebase.analytics.app stream.ayin.live` on the test device and clear it afterwards with `.none.`. On iOS, use Firebase's debug launch argument in the test scheme and inspect the linked project's DebugView. Do not enable debug diagnostics for public production sessions.

## Limits that need explicit release decisions

- General-audience configuration does not establish a viewer's age. Optional native ad/analytics operation is blocked for unknown/Kids contexts; the web asks for an explicit adult affirmation before enabling the supported adult path. No birth date is logged to Analytics. Owner must still declare the app's real audience and complete store age-rating questionnaires.
- Web GPT/HTML5 IMA placements in compatible mobile hosts are independently opt-in through the WebView controls above. Native banner/interstitial do not provide content preroll/midroll; the enabled web video path remains HTML5 IMA. A separate native in-stream IMA/player integration is not claimed shipped and would require its own validation and potentially a new binary.
- Rich image notifications are disabled (`richMedia:false`). A Notification Service Extension is not claimed shipped; enabling rich images later needs a tested extension and signed build.
- Rewarded, App Open, in-feed native ad templates, extra mediation adapters, camera/microphone capture, Cast and guaranteed background uploads are not implemented preemptively. No unused camera/microphone permission is requested. Each new native capability can require a new binary.
- The incoming iOS Share Extension stores one video locally, streams the provider copy with a 2 GiB limit, expires sources after 24 hours, and never uploads automatically. User opens AYIN and explicitly chooses Upload. On iOS 18.4+, the supported WK file picker offers the owned shared source or a recoverable prior file; on iOS 17–18.3 the main app offers export to Files and explicit reselection through the stock picker. The original provider file is never deleted. Installing/testing the extension requires the matching App Group profiles above; no physical-device receipt has been established by source checks.
- Browser uploads use sliced files and existing server multipart authority; process-termination recovery is not OS-managed background uploading. Persisted file/bookmark access can expire or be revoked and then requires reselection. Explicit logout/actual account switch clears app-owned sources through `upload.clear`, while initial native auth reconciliation must not erase a newly shared source. There is no promise of unlimited background execution.
- Android force-stop and iOS background/silent delivery are OS-controlled; do not promise delivery or wakeups. An already queued OS alert cannot be recalled by logout; ordinary push content is intentionally generic and destinations are resolved only after authenticated ownership checks.
- iOS's retained native fallback and hosted web session are separate. It is not a silent single-sign-on implementation.

## Rollback

Turn off platform-specific ads, analytics or notifications in AYIN mobile admin for a feature rollback. Compatible hosted clients refresh on the bounded schedule described above and defer application until a safe boundary; verify the applied revision rather than assuming immediate delivery. Invalid, expired or offline fallback configuration cannot enable optional native collection or ads. The server push dispatcher separately rechecks configuration before sending. Keep the push worker disabled until delivery configuration is accepted. Do not force an active ad, playback or upload to reload. Existing in-flight OS push delivery is not recallable.

For a WebView-only ad rollback, turn off the affected platform's page/video WebView switches and save/read back, then verify a newly initialized app session. Native SDK inventory is controlled separately. Use the existing website ad editors to stop the corresponding web placement everywhere if required.

For hosted UI regressions, use the established AYIN server release rollback and retain backward-compatible bridge handling. Do not force-reload active uploads or playback. Native optional features fail closed on unsupported config; old PWA/native clients retain their existing fallbacks. A bundled retry screen is not a last-known-good offline copy of the full SSR site.

For binary defects, pause store rollout and submit a corrected signed build with a higher build number. Stores do not provide a universal downgrade mechanism for already installed apps. Database migrations here are additive; prefer disabling new runtime features to destructive rollback of device/audit tables.
