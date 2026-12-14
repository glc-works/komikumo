# MSync Android (Experimental — `id.glcode.msync`)

MSync Android Experimental packages the unified **MSync** casual reader UI (`apps/web` + Rust WASM `msync-core`) inside a lightweight native Android shell with:

- **Side-by-side install** alongside **Mihon Sync** (`id.glcode.mihonsync`) and official Mihon (`app.mihon`).
- **CORS-free native HTTP** via OkHttp (`NativeHttpClient`) with SSRF redirect protection.
- **GLC Cloud Sync OAuth2/PKCE** out-of-the-box on the verified `https://msync-app.glcode.id/` origin.
- **Only 2 permissions**: `INTERNET` and `ACCESS_NETWORK_STATE` (Storage Access Framework for `.tachibk` / `.cbz` / `.msync-src.json`, native `FLAG_SECURE` privacy shield).

## Choosing Between the Two Android Editions

| Edition | Package ID | Best For |
| --- | --- | --- |
| **Mihon Sync (Stable)** (`glc-works/mihon-sync`) | `id.glcode.mihonsync` | Users familiar with Mihon who want full Mihon APK extensions + GLC Cloud Sync |
| **MSync Android (Experimental)** (`glc-works/msync`) | `id.glcode.msync` | Casual readers wanting the new Webtoon/Apple Books UI (100% shared with Web & Desktop), bilingual ID/EN, portable non-APK sources, and zero CORS |

## Local Build

```bash
npm run build:android-assets
cd apps/android
./gradlew :app:testDebugUnitTest :app:assembleDebug
```
