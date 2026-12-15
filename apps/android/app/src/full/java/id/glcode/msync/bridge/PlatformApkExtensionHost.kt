// Adapted from https://github.com/mihonapp/mihon
// Copyright The Mihon Open Source Project, Apache-2.0

package id.glcode.msync.bridge

import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import androidx.preference.CheckBoxPreference
import androidx.preference.EditTextPreference
import androidx.preference.ListPreference
import androidx.preference.MultiSelectListPreference
import androidx.preference.PreferenceCategory
import androidx.preference.PreferenceGroup
import androidx.preference.PreferenceManager
import androidx.preference.SwitchPreferenceCompat
import androidx.preference.TwoStatePreference
import dalvik.system.DelegateLastClassLoader
import dalvik.system.PathClassLoader
import eu.kanade.tachiyomi.network.NetworkHelper
import eu.kanade.tachiyomi.source.CatalogueSource
import eu.kanade.tachiyomi.source.ConfigurableSource
import eu.kanade.tachiyomi.source.Source
import eu.kanade.tachiyomi.source.SourceFactory
import eu.kanade.tachiyomi.source.model.Page
import eu.kanade.tachiyomi.source.model.SChapter
import eu.kanade.tachiyomi.source.model.SManga
import eu.kanade.tachiyomi.source.online.HttpSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import uy.kohesive.injekt.Injekt
import uy.kohesive.injekt.api.addSingleton
import uy.kohesive.injekt.api.get
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.Base64

@Serializable
private data class InstalledApkSourceDto(
    val id: String,
    val name: String,
    val lang: String,
    val supportsLatest: Boolean,
    val baseUrl: String = "",
    val pkgName: String,
    val isConfigurable: Boolean = false,
)

@Serializable
private data class SourcePrefItemDto(
    val key: String,
    val type: String, // "switch" | "list" | "text" | "multiselect"
    val title: String,
    val summary: String = "",
    val boolValue: Boolean = false,
    val stringValue: String = "",
    val stringSetValue: List<String> = emptyList(),
    val entries: List<String> = emptyList(),
    val entryValues: List<String> = emptyList(),
)

@Serializable
private data class SourcePrefsResponseDto(
    val sourceId: String,
    val sourceName: String,
    val prefs: List<SourcePrefItemDto>,
)

@Serializable
private data class InstalledApkExtensionDto(
    val name: String,
    val pkgName: String,
    val versionName: String,
    val versionCode: Long,
    val lang: String,
    val nsfw: Boolean,
    val isShared: Boolean,
    val sources: List<InstalledApkSourceDto>,
    val error: String? = null,
)

@Serializable
private data class InstalledListResponseDto(
    val extensions: List<InstalledApkExtensionDto>,
    val sources: List<InstalledApkSourceDto>,
)

@Serializable
private data class RepoListResponseDto(
    val repos: List<String>,
)

@Serializable
private data class CatalogResponseDto(
    val repoUrl: String,
    val items: List<ApkCatalogItemDto>,
)

@Serializable
private data class MangaDto(
    val url: String,
    val title: String,
    val thumbnailUrl: String? = null,
    val author: String? = null,
    val artist: String? = null,
    val description: String? = null,
    val genre: String? = null,
    val status: Int = 0,
)

@Serializable
private data class MangasPageDto(
    val mangas: List<MangaDto>,
    val hasNextPage: Boolean,
)

@Serializable
private data class ChapterDto(
    val url: String,
    val name: String,
    val chapterNumber: Float,
    val scanlator: String? = null,
    val dateUpload: Long = 0L,
)

@Serializable
private data class ChaptersResponseDto(
    val chapters: List<ChapterDto>,
)

@Serializable
private data class PageDto(
    val index: Int,
    val url: String,
    val imageUrl: String? = null,
)

@Serializable
private data class PagesResponseDto(
    val pages: List<PageDto>,
)

@Serializable
private data class ImageResponseDto(
    val contentType: String,
    val bodyBase64: String,
)

@Serializable
private data class StatusResponseDto(
    val ok: Boolean,
    val message: String = "",
    val isShared: Boolean = false,
)

/**
 * Full-flavor opt-in Tachiyomi/Mihon/Keiyoushi `.apk` extension host.
 * Supports 1-tap Private Extensions under `filesDir/exts/<pkg>.ext` (read-only for Android 14+ Safer DCL)
 * and auto-detection of already-installed shared extensions on the device.
 */
class PlatformApkExtensionHost(
    context: Context,
    private val httpClient: NativeHttpClient,
) : ApkExtensionHost {
    private val appContext = context.applicationContext
    private val prefs by lazy {
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    override val isSupported: Boolean = true
    override val distributionFlavor: String = "full"

    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        encodeDefaults = true
    }

    private val loadMutex = Mutex()

    @Volatile
    private var initializedInjekt = false

    private var cachedExtensions: List<InstalledApkExtensionDto> = emptyList()
    private val loadedSources = LinkedHashMap<Long, Source>()

    private fun ensureInjektInitialized() {
        if (initializedInjekt) return
        synchronized(this) {
            if (initializedInjekt) return
            val networkHelper = NetworkHelper(appContext)
            Injekt.addSingleton<Context>(appContext)
            (appContext as? Application)?.let { app ->
                Injekt.addSingleton<Application>(app)
            }
            Injekt.addSingleton(networkHelper)
            Injekt.addSingleton(json)
            initializedInjekt = true
        }
    }

    override suspend fun handleAction(action: String, payloadJson: String): String {
        val payload = if (payloadJson.isBlank()) {
            JsonObject(emptyMap())
        } else {
            json.decodeFromString<JsonObject>(payloadJson)
        }
        return when (action) {
            "listRepos" -> json.encodeToString(RepoListResponseDto.serializer(), RepoListResponseDto(getRepos()))
            "addRepo" -> {
                val url = payload.str("url")
                val normalized = ApkExtensionRepoParser.normalizeRepoIndexUrl(url)
                val updated = (getRepos() + normalized).distinct()
                saveRepos(updated)
                json.encodeToString(RepoListResponseDto.serializer(), RepoListResponseDto(updated))
            }
            "removeRepo" -> {
                val url = payload.str("url")
                val updated = getRepos().filterNot { it == url }
                saveRepos(updated)
                json.encodeToString(RepoListResponseDto.serializer(), RepoListResponseDto(updated))
            }
            "fetchRepoCatalog" -> {
                val url = ApkExtensionRepoParser.normalizeRepoIndexUrl(payload.str("url"))
                val resp = httpClient.execute(
                    NativeFetchRequest(
                        url = url,
                        method = "GET",
                        headers = mapOf(
                            "Accept" to "application/json",
                            "User-Agent" to NetworkHelper.DEFAULT_USER_AGENT,
                        ),
                    ),
                )
                if (resp.status !in 200..299) {
                    throw IOException("Repository HTTP ${resp.status}")
                }
                val raw = String(Base64.getDecoder().decode(resp.bodyBase64), Charsets.UTF_8)
                val items = ApkExtensionRepoParser.parseCatalog(url, raw)
                json.encodeToString(
                    CatalogResponseDto.serializer(),
                    CatalogResponseDto(repoUrl = url, items = items),
                )
            }
            "listInstalled" -> {
                val forceReload = payload["reload"]?.jsonPrimitive?.content == "true"
                val result = loadInstalledExtensions(forceReload = forceReload)
                json.encodeToString(InstalledListResponseDto.serializer(), result)
            }
            "installPrivate" -> {
                val apkUrl = payload.str("apkUrl")
                val expectedPkg = payload.optStr("pkgName")
                installPrivateExtension(apkUrl, expectedPkg)
                val result = loadInstalledExtensions(forceReload = true)
                json.encodeToString(InstalledListResponseDto.serializer(), result)
            }
            "uninstall" -> {
                val pkgName = payload.str("pkgName")
                val status = uninstallExtension(pkgName)
                loadInstalledExtensions(forceReload = true)
                json.encodeToString(StatusResponseDto.serializer(), status)
            }
            "popular" -> {
                val source = requireCatalogueSource(payload.str("sourceId"))
                val page = (payload["page"]?.jsonPrimitive?.intOrNull ?: 1).coerceAtLeast(1)
                val mangasPage = withContext(Dispatchers.IO) { source.getPopularManga(page) }
                json.encodeToString(MangasPageDto.serializer(), mangasPage.toDto())
            }
            "latest" -> {
                val source = requireCatalogueSource(payload.str("sourceId"))
                val page = (payload["page"]?.jsonPrimitive?.intOrNull ?: 1).coerceAtLeast(1)
                val mangasPage = withContext(Dispatchers.IO) {
                    if (source.supportsLatest) source.getLatestUpdates(page) else source.getPopularManga(page)
                }
                json.encodeToString(MangasPageDto.serializer(), mangasPage.toDto())
            }
            "search" -> {
                val source = requireCatalogueSource(payload.str("sourceId"))
                val query = payload.optStr("query")
                val page = (payload["page"]?.jsonPrimitive?.intOrNull ?: 1).coerceAtLeast(1)
                val mangasPage = withContext(Dispatchers.IO) {
                    source.getSearchManga(page, query, source.getFilterList())
                }
                json.encodeToString(MangasPageDto.serializer(), mangasPage.toDto())
            }
            "details" -> {
                val source = requireSource(payload.str("sourceId"))
                val manga = SManga.create().apply {
                    url = payload.str("mangaUrl")
                    title = payload.optStr("title")
                }
                val updated = withContext(Dispatchers.IO) {
                    source.getMangaUpdate(manga, emptyList(), fetchDetails = true, fetchChapters = false).manga
                }
                json.encodeToString(MangaDto.serializer(), updated.toDto())
            }
            "chapters" -> {
                val source = requireSource(payload.str("sourceId"))
                val manga = SManga.create().apply {
                    url = payload.str("mangaUrl")
                    title = payload.optStr("title")
                }
                val chapters = withContext(Dispatchers.IO) {
                    source.getMangaUpdate(manga, emptyList(), fetchDetails = false, fetchChapters = true).chapters
                }
                json.encodeToString(
                    ChaptersResponseDto.serializer(),
                    ChaptersResponseDto(chapters.map { it.toDto() }),
                )
            }
            "pages" -> {
                val source = requireSource(payload.str("sourceId"))
                val chapter = SChapter.create().apply {
                    url = payload.str("chapterUrl")
                    name = payload.optStr("chapterName")
                }
                val pages = withContext(Dispatchers.IO) {
                    val rawPages = source.getPageList(chapter)
                    rawPages.mapIndexed { idx, p ->
                        val resolvedUrl = when {
                            !p.imageUrl.isNullOrBlank() -> p.imageUrl
                            source is HttpSource -> runCatching { source.getImageUrl(p) }.getOrNull()
                            else -> null
                        }
                        PageDto(index = idx, url = p.url, imageUrl = resolvedUrl)
                    }
                }
                json.encodeToString(PagesResponseDto.serializer(), PagesResponseDto(pages))
            }
            "fetchImage" -> {
                val source = requireSource(payload.str("sourceId"))
                val imageUrl = payload.str("imageUrl")
                val imageResp = fetchSourceImage(source, imageUrl)
                json.encodeToString(ImageResponseDto.serializer(), imageResp)
            }
            "getSourcePreferences" -> {
                val source = requireSource(payload.str("sourceId"))
                val resp = readSourcePreferences(source)
                json.encodeToString(SourcePrefsResponseDto.serializer(), resp)
            }
            "setSourcePreference" -> {
                val source = requireSource(payload.str("sourceId"))
                val key = payload.str("key")
                val type = payload.str("type")
                writeSourcePreference(source, key, type, payload)
                json.encodeToString(StatusResponseDto.serializer(), StatusResponseDto(ok = true, message = "Saved"))
            }
            else -> throw IllegalArgumentException("Unknown APK extension action: $action")
        }
    }

    @android.annotation.SuppressLint("RestrictedApi")
    private suspend fun readSourcePreferences(source: Source): SourcePrefsResponseDto {
        if (source !is ConfigurableSource) {
            return SourcePrefsResponseDto(
                sourceId = source.id.toString(),
                sourceName = source.name,
                prefs = emptyList(),
            )
        }
        val prefName = "source_${source.id}"
        val sourcePrefs = appContext.getSharedPreferences(prefName, Context.MODE_PRIVATE)
        val items = withContext(Dispatchers.Main) {
            val pm = PreferenceManager(appContext).apply {
                sharedPreferencesName = prefName
            }
            val screen = pm.createPreferenceScreen(appContext)
            source.setupPreferenceScreen(screen)
            val collected = mutableListOf<SourcePrefItemDto>()
            fun collect(group: PreferenceGroup) {
                for (i in 0 until group.preferenceCount) {
                    val p = group.getPreference(i)
                    if (p is PreferenceCategory) {
                        collect(p)
                        continue
                    }
                    val key = p.key ?: continue
                    val title = p.title?.toString()?.ifBlank { key } ?: key
                    val summary = p.summary?.toString() ?: ""
                    when (p) {
                        is SwitchPreferenceCompat, is CheckBoxPreference, is TwoStatePreference -> {
                            val current = if (sourcePrefs.contains(key)) {
                                sourcePrefs.getBoolean(key, false)
                            } else {
                                (p as? TwoStatePreference)?.isChecked ?: false
                            }
                            collected.add(
                                SourcePrefItemDto(
                                    key = key,
                                    type = "switch",
                                    title = title,
                                    summary = summary,
                                    boolValue = current,
                                ),
                            )
                        }
                        is ListPreference -> {
                            val entries = p.entries?.map { it.toString() } ?: emptyList()
                            val values = p.entryValues?.map { it.toString() } ?: emptyList()
                            val current = sourcePrefs.getString(key, p.value ?: values.firstOrNull().orEmpty()) ?: ""
                            collected.add(
                                SourcePrefItemDto(
                                    key = key,
                                    type = "list",
                                    title = title,
                                    summary = summary,
                                    stringValue = current,
                                    entries = entries,
                                    entryValues = values,
                                ),
                            )
                        }
                        is MultiSelectListPreference -> {
                            val entries = p.entries?.map { it.toString() } ?: emptyList()
                            val values = p.entryValues?.map { it.toString() } ?: emptyList()
                            val current = sourcePrefs.getStringSet(key, p.values)?.toList() ?: emptyList()
                            collected.add(
                                SourcePrefItemDto(
                                    key = key,
                                    type = "multiselect",
                                    title = title,
                                    summary = summary,
                                    stringSetValue = current,
                                    entries = entries,
                                    entryValues = values,
                                ),
                            )
                        }
                        is EditTextPreference -> {
                            val current = sourcePrefs.getString(key, p.text ?: "") ?: ""
                            collected.add(
                                SourcePrefItemDto(
                                    key = key,
                                    type = "text",
                                    title = title,
                                    summary = summary,
                                    stringValue = current,
                                ),
                            )
                        }
                    }
                }
            }
            collect(screen)
            collected
        }
        return SourcePrefsResponseDto(
            sourceId = source.id.toString(),
            sourceName = source.name,
            prefs = items,
        )
    }

    private fun writeSourcePreference(source: Source, key: String, type: String, payload: JsonObject) {
        val prefName = "source_${source.id}"
        val editor = appContext.getSharedPreferences(prefName, Context.MODE_PRIVATE).edit()
        when (type) {
            "switch" -> {
                val boolVal = payload["boolValue"]?.jsonPrimitive?.booleanOrNull ?: false
                editor.putBoolean(key, boolVal)
            }
            "multiselect" -> {
                val values = payload["stringSetValue"]?.jsonArray?.mapNotNull {
                    runCatching { it.jsonPrimitive.content }.getOrNull()
                }?.toSet() ?: emptySet()
                editor.putStringSet(key, values)
            }
            else -> {
                val strVal = payload["stringValue"]?.jsonPrimitive?.content ?: ""
                editor.putString(key, strVal)
            }
        }
        editor.apply()
    }

    private fun getRepos(): List<String> {
        val raw = prefs.getString(KEY_REPOS, "[]") ?: "[]"
        return runCatching { json.decodeFromString<List<String>>(raw) }.getOrDefault(emptyList())
    }

    private fun saveRepos(repos: List<String>) {
        prefs.edit().putString(KEY_REPOS, json.encodeToString(repos)).apply()
    }

    private fun privateExtDir(): File = File(appContext.filesDir, "exts").apply { mkdirs() }

    private suspend fun installPrivateExtension(apkUrl: String, expectedPkg: String) = withContext(Dispatchers.IO) {
        NativeHttpClient.validateHttpUrl(apkUrl)
        val resp = httpClient.execute(
            NativeFetchRequest(
                url = apkUrl,
                method = "GET",
                headers = mapOf("User-Agent" to NetworkHelper.DEFAULT_USER_AGENT),
            ),
        )
        if (resp.status !in 200..299) {
            throw IOException("Failed to download extension APK (HTTP ${resp.status})")
        }
        val bytes = Base64.getDecoder().decode(resp.bodyBase64)
        if (bytes.size < 4 || bytes[0] != 0x50.toByte() || bytes[1] != 0x4B.toByte()) {
            throw IOException("Downloaded file is not a valid APK archive")
        }

        val dir = privateExtDir()
        val staged = File(dir, "staging_${System.currentTimeMillis()}.part")
        try {
            staged.writeBytes(bytes)
            // Android 14+ requires dynamically loaded files to be read-only before PackageManager / ClassLoader inspects them
            staged.setReadOnly()

            val pkgInfo = appContext.packageManager.getPackageArchiveInfo(staged.absolutePath, PACKAGE_FLAGS)
                ?: throw IOException("Could not parse APK manifest")
            if (!isPackageAnExtension(pkgInfo)) {
                throw IOException("${pkgInfo.packageName} is not a Tachiyomi/Mihon extension APK")
            }
            val pkgName = pkgInfo.packageName
            if (expectedPkg.isNotBlank() && pkgName != expectedPkg) {
                throw IOException("Package mismatch: expected $expectedPkg but APK is $pkgName")
            }

            val target = File(dir, "$pkgName.$PRIVATE_EXT_SUFFIX")
            if (target.exists()) {
                target.setWritable(true)
                target.delete()
            }
            if (!staged.renameTo(target)) {
                staged.copyTo(target, overwrite = true)
            }
            target.setReadOnly()
        } catch (e: CancellationException) {
            throw e
        } finally {
            if (staged.exists()) {
                staged.setWritable(true)
                staged.delete()
            }
        }
    }

    private fun uninstallExtension(pkgName: String): StatusResponseDto {
        val safePkg = pkgName.trim()
        if (safePkg.isEmpty() || safePkg.contains('/') || safePkg.contains("..")) {
            throw IllegalArgumentException("Invalid package name")
        }
        val target = File(privateExtDir(), "$safePkg.$PRIVATE_EXT_SUFFIX")
        if (target.exists()) {
            target.setWritable(true)
            target.delete()
            return StatusResponseDto(ok = true, message = "Uninstalled private extension $safePkg")
        }
        return StatusResponseDto(
            ok = false,
            isShared = true,
            message = "This extension is installed as a shared Android app. Uninstall it from Android Settings or Mihon.",
        )
    }

    private suspend fun requireSource(sourceIdStr: String): Source {
        val id = sourceIdStr.trim().toLongOrNull()
            ?: throw IllegalArgumentException("Invalid sourceId: $sourceIdStr")
        loadMutex.withLock {
            loadedSources[id]?.let { return it }
        }
        loadInstalledExtensions(forceReload = false)
        return loadMutex.withLock {
            loadedSources[id] ?: throw IllegalStateException("APK source $id is not installed")
        }
    }

    private suspend fun requireCatalogueSource(sourceIdStr: String): CatalogueSource {
        val src = requireSource(sourceIdStr)
        return src as? CatalogueSource
            ?: throw IllegalStateException("Source ${src.name} does not support catalog browsing")
    }

    private suspend fun fetchSourceImage(source: Source, imageUrl: String): ImageResponseDto =
        withContext(Dispatchers.IO) {
            val response = if (source is HttpSource) {
                source.getImage(Page(0, "", imageUrl))
            } else {
                ensureInjektInitialized()
                val req = eu.kanade.tachiyomi.network.GET(imageUrl)
                Injekt.get<NetworkHelper>().client.newCall(req).execute()
            }
            response.use { resp ->
                if (!resp.isSuccessful) {
                    throw IOException("Image HTTP ${resp.code}")
                }
                val contentType = resp.header("Content-Type") ?: "image/jpeg"
                val out = ByteArrayOutputStream()
                resp.body.byteStream().use { stream ->
                    val buf = ByteArray(16 * 1024)
                    var total = 0
                    while (true) {
                        val read = stream.read(buf)
                        if (read <= 0) break
                        total += read
                        if (total > MAX_IMAGE_BYTES) {
                            throw IOException("Image exceeds maximum size ($MAX_IMAGE_BYTES bytes)")
                        }
                        out.write(buf, 0, read)
                    }
                }
                ImageResponseDto(
                    contentType = contentType,
                    bodyBase64 = Base64.getEncoder().encodeToString(out.toByteArray()),
                )
            }
        }

    private suspend fun loadInstalledExtensions(forceReload: Boolean): InstalledListResponseDto =
        loadMutex.withLock {
            if (!forceReload && cachedExtensions.isNotEmpty()) {
                return@withLock InstalledListResponseDto(
                    extensions = cachedExtensions,
                    sources = cachedExtensions.flatMap { it.sources },
                )
            }
            ensureInjektInitialized()
            withContext(Dispatchers.IO) {
                val pkgManager = appContext.packageManager

                val sharedPkgs = runCatching {
                    val all = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        pkgManager.getInstalledPackages(
                            PackageManager.PackageInfoFlags.of(PACKAGE_FLAGS.toLong()),
                        )
                    } else {
                        @Suppress("DEPRECATION")
                        pkgManager.getInstalledPackages(PACKAGE_FLAGS)
                    }
                    all.filter { isPackageAnExtension(it) }.map { it to true }
                }.getOrDefault(emptyList())

                val privatePkgs = privateExtDir().listFiles()
                    .orEmpty()
                    .filter { it.isFile && it.extension == PRIVATE_EXT_SUFFIX }
                    .mapNotNull { file ->
                        if (file.canWrite()) file.setReadOnly()
                        pkgManager.getPackageArchiveInfo(file.absolutePath, PACKAGE_FLAGS)
                            ?.takeIf { isPackageAnExtension(it) }
                            ?.also { pkg ->
                                pkg.applicationInfo?.fixBasePaths(file.absolutePath)
                            }
                            ?.let { it to false }
                    }

                val byPkg = LinkedHashMap<String, Pair<PackageInfo, Boolean>>()
                for (entry in sharedPkgs) {
                    byPkg[entry.first.packageName] = entry
                }
                for (entry in privatePkgs) {
                    val existing = byPkg[entry.first.packageName]
                    if (existing == null ||
                        PackageInfoCompat.getLongVersionCode(entry.first) >
                        PackageInfoCompat.getLongVersionCode(existing.first)
                    ) {
                        byPkg[entry.first.packageName] = entry
                    }
                }

                loadedSources.clear()
                val extensionsOut = mutableListOf<InstalledApkExtensionDto>()

                for ((pkgInfo, isShared) in byPkg.values) {
                    val dto = loadSingleExtension(pkgManager, pkgInfo, isShared)
                    extensionsOut.add(dto)
                }

                extensionsOut.sortBy { it.name.lowercase() }
                cachedExtensions = extensionsOut
                InstalledListResponseDto(
                    extensions = extensionsOut,
                    sources = extensionsOut.flatMap { it.sources },
                )
            }
        }

    private fun loadSingleExtension(
        pkgManager: PackageManager,
        pkgInfo: PackageInfo,
        isShared: Boolean,
    ): InstalledApkExtensionDto {
        val pkgName = pkgInfo.packageName
        val appInfo = pkgInfo.applicationInfo
        val metaData = appInfo?.metaData
        val extName = metaData?.getString(METADATA_NAME)
            ?: appInfo?.let {
                runCatching { pkgManager.getApplicationLabel(it).toString() }.getOrNull()
                    ?.removePrefix("Tachiyomi: ")
            }
            ?: pkgName
        val versionName = pkgInfo.versionName.orEmpty()
        val versionCode = PackageInfoCompat.getLongVersionCode(pkgInfo)
        val isNsfw = (metaData?.getInt(METADATA_NSFW) ?: 0) == 1 ||
            (metaData?.getInt(METADATA_CONTENT_WARNING) ?: 0) >= 2

        if (appInfo == null || metaData == null || appInfo.sourceDir.isNullOrBlank()) {
            return InstalledApkExtensionDto(
                name = extName,
                pkgName = pkgName,
                versionName = versionName,
                versionCode = versionCode,
                lang = "all",
                nsfw = isNsfw,
                isShared = isShared,
                sources = emptyList(),
                error = "Missing APK metadata or sourceDir",
            )
        }

        val sourceClasses = metaData.getString(METADATA_SOURCE_CLASS)
        if (sourceClasses.isNullOrBlank()) {
            return InstalledApkExtensionDto(
                name = extName,
                pkgName = pkgName,
                versionName = versionName,
                versionCode = versionCode,
                lang = "all",
                nsfw = isNsfw,
                isShared = isShared,
                sources = emptyList(),
                error = "Missing tachiyomi.extension.class metadata",
            )
        }

        return try {
            val classLoader: ClassLoader = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                DelegateLastClassLoader(appInfo.sourceDir, null, appContext.classLoader)
            } else {
                PathClassLoader(appInfo.sourceDir, null, appContext.classLoader)
            }

            val sources = sourceClasses.split(";").flatMap { rawClass ->
                val trimmed = rawClass.trim()
                if (trimmed.isEmpty()) return@flatMap emptyList()
                val fqcn = if (trimmed.startsWith(".")) pkgName + trimmed else trimmed
                val instance = Class.forName(fqcn, false, classLoader)
                    .getDeclaredConstructor()
                    .newInstance()
                when (instance) {
                    is Source -> listOf(instance)
                    is SourceFactory -> instance.createSources()
                    else -> emptyList()
                }
            }

            val sourceDtos = sources.map { src ->
                loadedSources[src.id] = src
                InstalledApkSourceDto(
                    id = src.id.toString(),
                    name = src.name,
                    lang = src.lang.ifBlank { "all" },
                    supportsLatest = src.supportsLatest,
                    baseUrl = (src as? HttpSource)?.baseUrl ?: "",
                    pkgName = pkgName,
                    isConfigurable = src is ConfigurableSource,
                )
            }

            val langs = sourceDtos.map { it.lang }.toSet()
            val extLang = when (langs.size) {
                0 -> "all"
                1 -> langs.first()
                else -> "all"
            }

            InstalledApkExtensionDto(
                name = extName,
                pkgName = pkgName,
                versionName = versionName,
                versionCode = versionCode,
                lang = extLang,
                nsfw = isNsfw,
                isShared = isShared,
                sources = sourceDtos,
            )
        } catch (e: Throwable) {
            InstalledApkExtensionDto(
                name = extName,
                pkgName = pkgName,
                versionName = versionName,
                versionCode = versionCode,
                lang = "all",
                nsfw = isNsfw,
                isShared = isShared,
                sources = emptyList(),
                error = "${e::class.simpleName}: ${e.message ?: "Failed to load extension"}",
            )
        }
    }

    private fun isPackageAnExtension(pkgInfo: PackageInfo): Boolean =
        pkgInfo.reqFeatures.orEmpty().any { it.name == EXTENSION_FEATURE }

    private fun ApplicationInfo.fixBasePaths(apkPath: String) {
        if (sourceDir == null) sourceDir = apkPath
        if (publicSourceDir == null) publicSourceDir = apkPath
    }

    private fun JsonObject.str(key: String): String =
        this[key]?.jsonPrimitive?.content?.trim()?.takeIf { it.isNotEmpty() }
            ?: throw IllegalArgumentException("Missing required field: $key")

    private fun JsonObject.optStr(key: String): String =
        this[key]?.jsonPrimitive?.content?.trim().orEmpty()

    private fun SManga.toDto(): MangaDto = MangaDto(
        url = runCatching { url }.getOrDefault(""),
        title = runCatching { title }.getOrDefault(""),
        thumbnailUrl = thumbnail_url,
        author = author,
        artist = artist,
        description = description,
        genre = genre,
        status = status,
    )

    private fun eu.kanade.tachiyomi.source.model.MangasPage.toDto(): MangasPageDto = MangasPageDto(
        mangas = mangas.map { it.toDto() },
        hasNextPage = hasNextPage,
    )

    private fun SChapter.toDto(): ChapterDto = ChapterDto(
        url = runCatching { url }.getOrDefault(""),
        name = runCatching { name }.getOrDefault(""),
        chapterNumber = chapter_number,
        scanlator = scanlator,
        dateUpload = date_upload,
    )

    companion object {
        private const val PREFS_NAME = "msync_apk_ext_prefs"
        private const val KEY_REPOS = "apk_repos_json"
        private const val PRIVATE_EXT_SUFFIX = "ext"
        private const val EXTENSION_FEATURE = "tachiyomi.extension"
        private const val METADATA_SOURCE_CLASS = "tachiyomi.extension.class"
        private const val METADATA_NSFW = "tachiyomi.extension.nsfw"
        private const val METADATA_NAME = "tachiyomix.name"
        private const val METADATA_CONTENT_WARNING = "tachiyomix.contentWarning"
        private const val MAX_IMAGE_BYTES = 32 * 1024 * 1024

        @Suppress("DEPRECATION")
        private val PACKAGE_FLAGS = PackageManager.GET_CONFIGURATIONS or
            PackageManager.GET_META_DATA or
            PackageManager.GET_SIGNATURES or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) PackageManager.GET_SIGNING_CERTIFICATES else 0)
    }
}
