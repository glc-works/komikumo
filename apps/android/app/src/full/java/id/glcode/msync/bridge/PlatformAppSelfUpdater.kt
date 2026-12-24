package id.glcode.msync.bridge

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import id.glcode.msync.DownloadForegroundService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class PlatformAppSelfUpdater(private val context: Context) : AppSelfUpdater {
    override val isSupported: Boolean = true

    private val updateInProgress = AtomicBoolean(false)

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .build()
    }

    private fun hasValidZipHeader(file: File): Boolean {
        if (!file.exists() || file.length() < 4L || file.length() > MAX_APK_BYTES) return false
        val header = ByteArray(4)
        val read = runCatching {
            FileInputStream(file).use { it.read(header) }
        }.getOrDefault(0)
        return read == 4 &&
            header[0] == 0x50.toByte() &&
            header[1] == 0x4B.toByte() &&
            header[2] == 0x03.toByte() &&
            header[3] == 0x04.toByte()
    }

    private fun openTrustedDownloadResponse(initialUrl: String): okhttp3.Response {
        var currentUrl = initialUrl
        for (hop in 0..MAX_REDIRECTS) {
            if (!AppUpdateChecker.isTrustedUpdateUrl(currentUrl)) {
                error("Untrusted update redirect target.")
            }
            val request = Request.Builder()
                .url(currentUrl)
                .header("User-Agent", "Komikumo-Android-Updater")
                .build()
            val resp = client.newCall(request).execute()
            if (resp.code in 300..399) {
                val location = resp.header("Location")?.trim()
                val nextHttpUrl = location?.let { resp.request.url.resolve(it)?.toString() }
                resp.close()
                if (nextHttpUrl.isNullOrBlank()) {
                    error("Update redirect missing Location header")
                }
                if (hop == MAX_REDIRECTS) {
                    error("Too many update redirects")
                }
                currentUrl = nextHttpUrl
                continue
            }
            return resp
        }
        error("Too many update redirects")
    }

    override suspend fun downloadAndInstall(
        downloadUrl: String,
        versionTag: String,
        onProgress: (phase: String, downloadedBytes: Long, totalBytes: Long, message: String) -> Unit,
    ) {
        if (!AppUpdateChecker.isTrustedUpdateUrl(downloadUrl)) {
            onProgress("error", 0L, 0L, "Untrusted update download URL.")
            return
        }

        if (!updateInProgress.compareAndSet(false, true)) {
            return
        }

        try {
            val updatesDir = File(context.cacheDir, "updates").apply { mkdirs() }
            val apkFile = File(updatesDir, "msync-update.apk")
            val metaFile = File(updatesDir, "msync-update.meta")
            val tempFile = File(updatesDir, "msync-update.apk.part")
            val expectedMeta = "$versionTag\n$downloadUrl"

            val cachedSize = withContext(Dispatchers.IO) {
                val metaMatches = metaFile.exists() &&
                    runCatching { metaFile.readText(Charsets.UTF_8) }.getOrNull() == expectedMeta
                if (metaMatches && hasValidZipHeader(apkFile)) apkFile.length() else 0L
            }

            val finalSize: Long = if (cachedSize > 0L) {
                cachedSize
            } else {
                onProgress("downloading", 0L, 0L, "Downloading $versionTag…")
                DownloadForegroundService.update(
                    context = context,
                    title = "Downloading Komikumo Exp $versionTag",
                    body = "Starting download…",
                    progress = 0,
                    max = 100,
                )

                val downloadResult = try {
                    val bytesWritten = withContext(Dispatchers.IO) {
                        openTrustedDownloadResponse(downloadUrl).use { resp ->
                            if (!resp.isSuccessful) {
                                error("Download failed (HTTP ${resp.code})")
                            }
                            val body = resp.body
                            val total = body.contentLength().coerceAtLeast(0L)
                            if (total > MAX_APK_BYTES) {
                                error("APK exceeds safety size cap")
                            }

                            var downloaded = 0L
                            var lastEmitMs = 0L
                            val buf = ByteArray(16 * 1024)
                            val headerCheck = ByteArray(4)
                            var headerRead = 0

                            FileOutputStream(tempFile).use { out ->
                                body.byteStream().use { input ->
                                    while (true) {
                                        val read = input.read(buf)
                                        if (read <= 0) break
                                        if (headerRead < 4) {
                                            val copy = minOf(read, 4 - headerRead)
                                            System.arraycopy(buf, 0, headerCheck, headerRead, copy)
                                            headerRead += copy
                                        }
                                        downloaded += read
                                        if (downloaded > MAX_APK_BYTES) {
                                            error("APK exceeds safety size cap")
                                        }
                                        out.write(buf, 0, read)

                                        val now = System.currentTimeMillis()
                                        if (now - lastEmitMs >= 160L) {
                                            lastEmitMs = now
                                            val pct = if (total > 0L) ((downloaded * 100L) / total).toInt().coerceIn(0, 100) else 0
                                            val mbDone = String.format(java.util.Locale.US, "%.1f", downloaded / 1_048_576.0)
                                            val label = if (total > 0L) {
                                                val mbTot = String.format(java.util.Locale.US, "%.1f", total / 1_048_576.0)
                                                "Downloading $versionTag · $mbDone / $mbTot MB ($pct%)"
                                            } else {
                                                "Downloading $versionTag · $mbDone MB"
                                            }
                                            onProgress("downloading", downloaded, total, label)
                                            DownloadForegroundService.update(
                                                context = context,
                                                title = "Downloading Komikumo Exp $versionTag",
                                                body = label,
                                                progress = pct,
                                                max = 100,
                                            )
                                        }
                                    }
                                }
                                out.flush()
                            }

                            // Verify APK ZIP magic header (PK\x03\x04)
                            if (headerRead < 4 ||
                                headerCheck[0] != 0x50.toByte() ||
                                headerCheck[1] != 0x4B.toByte() ||
                                headerCheck[2] != 0x03.toByte() ||
                                headerCheck[3] != 0x04.toByte()
                            ) {
                                tempFile.delete()
                                error("Downloaded file is not a valid APK archive")
                            }

                            if (apkFile.exists()) apkFile.delete()
                            if (!tempFile.renameTo(apkFile)) {
                                tempFile.copyTo(apkFile, overwrite = true)
                                tempFile.delete()
                            }
                            runCatching { metaFile.writeText(expectedMeta, Charsets.UTF_8) }
                            downloaded
                        }
                    }
                    Result.success(bytesWritten)
                } catch (e: CancellationException) {
                    tempFile.delete()
                    throw e
                } catch (e: Exception) {
                    tempFile.delete()
                    Result.failure(e)
                } finally {
                    DownloadForegroundService.stop(context)
                }

                if (downloadResult.isFailure) {
                    val msg = downloadResult.exceptionOrNull()?.message ?: "Download failed"
                    onProgress("error", 0L, 0L, msg)
                    return
                }
                downloadResult.getOrDefault(0L)
            }

            // Check unknown-sources install permission on Android 8+
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
                onProgress(
                    "permission_required",
                    finalSize,
                    finalSize,
                    "Allow Komikumo Exp to install updates in Settings, then tap Download & Install again.",
                )
                runCatching {
                    val permIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                        data = Uri.parse("package:${context.packageName}")
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(permIntent)
                }
                return
            }

            onProgress("installing", finalSize, finalSize, "Opening Android installer…")
            val launchRes = runCatching {
                val contentUri = FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.updateprovider",
                    apkFile,
                )
                val installIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(contentUri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(installIntent)
            }
            if (launchRes.isFailure) {
                onProgress("error", finalSize, finalSize, launchRes.exceptionOrNull()?.message ?: "Could not launch installer")
            }
        } finally {
            updateInProgress.set(false)
        }
    }

    companion object {
        private const val MAX_APK_BYTES = 120L * 1024L * 1024L
        private const val MAX_REDIRECTS = 5
    }
}
