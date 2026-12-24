package id.glcode.msync.bridge

import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager

enum class AppIconPreset(
    val id: String,
    val aliasClassName: String,
) {
    DEFAULT("default", "id.glcode.msync.MainActivityAliasDefault"),
    INK("ink", "id.glcode.msync.MainActivityAliasInk"),
    CREAM("cream", "id.glcode.msync.MainActivityAliasCream"),
    GOLD("gold", "id.glcode.msync.MainActivityAliasGold"),
    NAVY("navy", "id.glcode.msync.MainActivityAliasNavy"),
    KUMO("kumo", "id.glcode.msync.MainActivityAliasKumo"),
    BOOKWORM("bookworm", "id.glcode.msync.MainActivityAliasBookworm"),
    NIGHT("night", "id.glcode.msync.MainActivityAliasNight"),
    ;

    companion object {
        fun fromId(raw: String?): AppIconPreset {
            val clean = raw?.trim()?.lowercase().orEmpty()
            return entries.firstOrNull { it.id == clean } ?: DEFAULT
        }
    }
}

object AppIconManager {
    internal fun resolveComponentPlan(target: AppIconPreset): List<Pair<AppIconPreset, Boolean>> {
        return listOf(target to true) + AppIconPreset.entries.filter { it != target }.map { it to false }
    }

    internal fun isEffectivelyEnabled(preset: AppIconPreset, state: Int): Boolean {
        return when (state) {
            PackageManager.COMPONENT_ENABLED_STATE_ENABLED -> true
            PackageManager.COMPONENT_ENABLED_STATE_DISABLED -> false
            PackageManager.COMPONENT_ENABLED_STATE_DEFAULT -> preset == AppIconPreset.DEFAULT
            else -> false
        }
    }

    fun currentPresetId(context: Context): String {
        val pm = context.packageManager
        val pkg = context.packageName
        for (preset in AppIconPreset.entries) {
            val state = pm.getComponentEnabledSetting(ComponentName(pkg, preset.aliasClassName))
            if (state == PackageManager.COMPONENT_ENABLED_STATE_ENABLED) {
                return preset.id
            }
        }
        return AppIconPreset.DEFAULT.id
    }

    fun applyPresetId(context: Context, rawId: String?): Boolean {
        val target = AppIconPreset.fromId(rawId)
        val pm = context.packageManager
        val pkg = context.packageName
        return runCatching {
            for ((item, enable) in resolveComponentPlan(target)) {
                val component = ComponentName(pkg, item.aliasClassName)
                val currentState = pm.getComponentEnabledSetting(component)
                if (isEffectivelyEnabled(item, currentState) == enable) {
                    continue
                }
                val newState = if (enable) {
                    PackageManager.COMPONENT_ENABLED_STATE_ENABLED
                } else {
                    PackageManager.COMPONENT_ENABLED_STATE_DISABLED
                }
                pm.setComponentEnabledSetting(
                    component,
                    newState,
                    PackageManager.DONT_KILL_APP,
                )
            }
            true
        }.getOrDefault(false)
    }
}
