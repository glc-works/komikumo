package id.glcode.msync

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import id.glcode.msync.bridge.NotificationHelper

/**
 * Lightweight dataSync ForegroundService that keeps active offline chapter downloads alive
 * with a live Android progress notification while the user switches apps or turns off the screen.
 */
class DownloadForegroundService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            else -> {
                val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty()
                val body = intent?.getStringExtra(EXTRA_BODY).orEmpty()
                val progress = intent?.getIntExtra(EXTRA_PROGRESS, 0) ?: 0
                val max = intent?.getIntExtra(EXTRA_MAX, 0) ?: 0
                val notification = NotificationHelper.buildDownloadProgressNotification(
                    context = this,
                    title = title,
                    body = body,
                    progress = progress,
                    max = max,
                )
                val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                } else {
                    0
                }
                runCatching {
                    ServiceCompat.startForeground(
                        this,
                        NotificationHelper.DOWNLOAD_PROGRESS_NOTIF_ID,
                        notification,
                        fgType,
                    )
                }.onFailure {
                    stopSelf()
                }
                return START_NOT_STICKY
            }
        }
    }

    override fun onDestroy() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    companion object {
        private const val ACTION_UPDATE = "id.glcode.msync.action.DOWNLOAD_UPDATE"
        private const val ACTION_STOP = "id.glcode.msync.action.DOWNLOAD_STOP"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_BODY = "body"
        private const val EXTRA_PROGRESS = "progress"
        private const val EXTRA_MAX = "max"

        fun update(context: Context, title: String, body: String, progress: Int, max: Int) {
            val intent = Intent(context, DownloadForegroundService::class.java).apply {
                action = ACTION_UPDATE
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_BODY, body)
                putExtra(EXTRA_PROGRESS, progress)
                putExtra(EXTRA_MAX, max)
            }
            runCatching {
                ContextCompat.startForegroundService(context, intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, DownloadForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            runCatching {
                context.stopService(intent)
            }
            NotificationHelper.cancelNotification(context, NotificationHelper.DOWNLOAD_PROGRESS_NOTIF_ID)
        }
    }
}
