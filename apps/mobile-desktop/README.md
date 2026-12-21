# Komikumo Mobile & Desktop Shell (Android, iOS, Windows, macOS, Linux)

This directory hosts the cross-platform native/Flutter client layer consuming **`msync-ffi`** from [`glc-works/komikumo-core`](https://github.com/glc-works/komikumo-core).

## FFI Binding Targets

| Platform | Library Artifact from `msync-core` | Binding Generator |
| :--- | :--- | :--- |
| **Android** (side-by-side / future Komikumo app) | `libmsync_ffi.so` (`aarch64-linux-android`, `armv7-linux-androideabi`) | UniFFI (`crates/msync-ffi/src/msync_ffi.udl`) or `flutter_rust_bridge` |
| **iOS** | `libmsync_ffi.a` (`aarch64-apple-ios`, `aarch64-apple-ios-sim`) | UniFFI Swift bindings + `LocalAuthentication` (Face ID / Touch ID) + Keychain |
| **Desktop** (Windows / macOS / Linux) | `msync_ffi.dll` / `libmsync_ffi.dylib` / `libmsync_ffi.so` | C ABI / UniFFI / Flutter Rust Bridge |

> Note: The main Android app is **Komikumo** ([`glc-works/komikumo-android`](https://github.com/glc-works/komikumo-android), `id.glcode.mihonsync`). The experimental Android client in this monorepo is **Komikumo Exp** (`id.glcode.msync`). Both share the identical Sync v1 wire format.
