# MSync Exp (`id.glcode.msync`)

**MSync Exp** is the experimental Android client. It packages the unified **MSync** casual reader UI (`apps/web` + Rust WASM `msync-core`) inside a lightweight native Android shell with:

- **Side-by-side install** alongside the main **MSync** Android app (`id.glcode.mihonsync`, [`glc-works/mihon-sync`](https://github.com/glc-works/mihon-sync)) and official Mihon (`app.mihon`).
- **CORS-free native HTTP** via OkHttp (`NativeHttpClient`) with SSRF redirect protection.
- **GLC Cloud Sync OAuth2/PKCE** out-of-the-box on the verified `https://msync-app.glcode.id/` origin.
- **Only 2 permissions**: `INTERNET` and `ACCESS_NETWORK_STATE` (Storage Access Framework for `.tachibk` / `.cbz` / `.msync-src.json`, native `FLAG_SECURE` privacy shield).

The launcher name is **MSync Exp** so a phone with both Android apps installed shows **MSync** and **MSync Exp** as separate icons. The package ID stays `id.glcode.msync`.

## Choosing Between the Two Android Editions

| Edition | Launcher name | Package ID | Best For |
| --- | --- | --- | --- |
| **MSync** (`glc-works/mihon-sync`) | MSync | `id.glcode.mihonsync` | Users familiar with Mihon who want full Mihon APK extensions + GLC Cloud Sync |
| **MSync Exp** (`glc-works/msync`) | MSync Exp | `id.glcode.msync` | Casual readers wanting the new Webtoon/Apple Books UI (100% shared with Web & Desktop), bilingual ID/EN, portable non-APK sources, and zero CORS |

## Local Build

```bash
npm run build:android-assets
cd apps/android
./gradlew :app:testDebugUnitTest :app:assembleDebug
```
