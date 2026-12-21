package id.glcode.msync.bridge

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import id.glcode.msync.MainActivity
import id.glcode.msync.R

/**
 * Manages native Android NotificationChannels and notifications for chapter updates,
 * offline chapter download progress, and cloud sync / app update notices.
 */
object NotificationHelper {
    const val CHANNEL_UPDATES = "msync_updates"
    const val CHANNEL_DOWNLOADS = "msync_downloads"
    const val CHANNEL_SYNC = "msync_sync"
    const val DOWNLOAD_PROGRESS_NOTIF_ID = 2100

    fun resolveChannelId(channelKey: String): String = when (channelKey.lowercase()) {
        "downloads", CHANNEL_DOWNLOADS -> CHANNEL_DOWNLOADS
        "sync", "app_update", CHANNEL_SYNC -> CHANNEL_SYNC
        else -> CHANNEL_UPDATES
    }

    fun hasNotificationPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun ensureChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val channels = listOf(
            NotificationChannel(
                CHANNEL_UPDATES,
                context.getString(R.string.notif_channel_updates),
                NotificationManager.IMPORTANCE_DEFAULT,
            ),
            NotificationChannel(
                CHANNEL_DOWNLOADS,
                context.getString(R.string.notif_channel_downloads),
                NotificationManager.IMPORTANCE_LOW,
            ),
            NotificationChannel(
                CHANNEL_SYNC,
                context.getString(R.string.notif_channel_sync),
                NotificationManager.IMPORTANCE_DEFAULT,
            ),
        )
        manager.createNotificationChannels(channels)
    }

    private fun launchPendingIntent(context: Context, requestCode: Int): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    fun buildDownloadProgressNotification(
        context: Context,
        title: String,
        body: String,
        progress: Int,
        max: Int,
    ): Notification {
        ensureChannels(context)
        val safeTitle = title.ifBlank { context.getString(R.string.notif_downloading_fallback) }
        return NotificationCompat.Builder(context, CHANNEL_DOWNLOADS)
            .setSmallIcon(R.drawable.komikumo_adaptive_monochrome)
            .setContentTitle(safeTitle)
            .setContentText(body)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setProgress(max.coerceAtLeast(0), progress.coerceAtLeast(0), max <= 0)
            .setContentIntent(launchPendingIntent(context, DOWNLOAD_PROGRESS_NOTIF_ID))
            .build()
    }

    fun showNotification(
        context: Context,
        channelKey: String,
        notifId: Int,
        title: String,
        body: String,
    ) {
        if (!hasNotificationPermission(context)) return
        ensureChannels(context)
        val channelId = resolveChannelId(channelKey)
        val notification = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.komikumo_adaptive_monochrome)
            .setContentTitle(title.ifBlank { context.getString(R.string.app_name) })
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(launchPendingIntent(context, notifId))
            .build()
        runCatching {
            NotificationManagerCompat.from(context).notify(notifId, notification)
        }
    }

    fun cancelNotification(context: Context, notifId: Int) {
        runCatching {
            NotificationManagerCompat.from(context).cancel(notifId)
        }
    }
}
