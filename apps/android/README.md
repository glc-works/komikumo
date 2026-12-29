# Komikumo Exp (`id.glcode.msync`)

**Komikumo Exp** (formerly MSync Exp) is the experimental Android client. It packages the unified **Komikumo** casual reader UI (`apps/web` + Rust WASM `msync-core`) inside a lightweight native Android shell with:

- **Side-by-side install** alongside the main **Komikumo** Android app (`id.glcode.mihonsync`, [`glc-works/komikumo-android`](https://github.com/glc-works/komikumo-android)) and official Mihon (`app.mihon`).
- **CORS-free native HTTP** via OkHttp (`NativeHttpClient`) with SSRF redirect protection.
- **GLC Cloud Sync OAuth2/PKCE** out-of-the-box on the verified `https://msync-app.glcode.id/` origin.
- **Few permissions**: both flavors ask for internet access and network state, notifications, biometric unlock, and a foreground service for downloads. Only the `full` flavor adds `QUERY_ALL_PACKAGES` and `REQUEST_INSTALL_PACKAGES` to find installed extensions and install updates. Files are opened through the system picker (Storage Access Framework for `.tachibk` / `.cbz` / `.msync-src.json`, native `FLAG_SECURE` privacy shield).

The launcher name is **Komikumo Exp** so a phone with both Android apps installed shows **Komikumo** and **Komikumo Exp** as separate icons. The package ID stays `id.glcode.msync`.

## Choosing Between the Two Android Editions

| Edition | Launcher name | Package ID | Best For |
| --- | --- | --- | --- |
| **Komikumo** (`glc-works/komikumo-android`) | Komikumo | `id.glcode.mihonsync` | Users familiar with Mihon who want full Mihon APK extensions + GLC Cloud Sync |
| **Komikumo Exp** (`glc-works/komikumo`) | Komikumo Exp | `id.glcode.msync` | Casual readers wanting the new Webtoon/Apple Books UI (100% shared with Web & Desktop), 7-language UI, portable non-APK sources, and zero CORS |

## Local Build

```bash
npm run build:android-assets
cd apps/android
./gradlew :app:testDebugUnitTest :app:assembleDebug
```

## Usage Stats and Crash Reports (`full` flavor only)

The `store` flavor never contains any of this. Both parts are off until they are set up:

- **Firebase Analytics and Crashlytics**: register `id.glcode.msync` in the Firebase project and commit its config as `app/src/full/google-services.json`. Without that file the `full` flavor builds with a no-op.
- **Umami**: set the repository variable `UMAMI_WEBSITE_ID` to the website ID made for Komikumo Exp. The release workflow passes it to the build.

Collection starts disabled and is switched on only when the active profile, incognito state, and the user's **Account → Anonymous Usage Stats** choice allow it (`apps/web/src/modules/usageStats.mjs`).
