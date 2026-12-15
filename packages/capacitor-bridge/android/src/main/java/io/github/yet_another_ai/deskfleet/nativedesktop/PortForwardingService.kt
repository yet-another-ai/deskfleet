package io.github.yet_another_ai.deskfleet.nativedesktop

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

class PortForwardingService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        isRunning = true
        val content = buildPortNotificationContent(tracker.snapshot())
        ServiceCompat.startForeground(
            this,
            NOTIFICATION_ID,
            buildNotification(content),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
        )
        if (content == null) {
            stopServiceInternal(callStopSelf = true)
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        stopServiceInternal(callStopSelf = true)
    }

    override fun onDestroy() {
        stopServiceInternal(callStopSelf = false)
        super.onDestroy()
    }

    private fun stopServiceInternal(callStopSelf: Boolean) {
        isRunning = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        if (callStopSelf) stopSelf()
    }

    private fun buildNotification(content: PortNotificationContent?): Notification {
        ensureNotificationChannel()
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.stat_notify_sync)
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)

        if (content == null) {
            return builder
                .setContentTitle("DeskFleet")
                .setContentText("Stopping port forwarding")
                .build()
        }

        builder
            .setContentTitle(content.title)
            .setContentText(content.text)
            .setContentIntent(openUrlPendingIntent(content.primaryUrl, requestCode = 0))
        content.expandedText?.let { expanded ->
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(expanded))
        }
        content.actions.forEachIndexed { index, action ->
            builder.addAction(0, action.label, openUrlPendingIntent(action.url, requestCode = 100 + index))
        }
        return builder.build()
    }

    private fun ensureNotificationChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Port forwarding", NotificationManager.IMPORTANCE_LOW).apply {
                setShowBadge(false)
                enableVibration(false)
                setSound(null, null)
            },
        )
    }

    private fun openUrlPendingIntent(url: String, requestCode: Int): PendingIntent {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return PendingIntent.getActivity(
            this,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    companion object {
        private const val CHANNEL_ID = "deskfleet_port_forwarding"
        private const val NOTIFICATION_ID = 47702

        internal val tracker = PortForwardingTracker()

        @Volatile var isRunning: Boolean = false
            private set

        fun sync(context: Context) {
            val appContext = context.applicationContext
            val intent = Intent(appContext, PortForwardingService::class.java)
            if (tracker.snapshot().isNotEmpty()) {
                runCatching { ContextCompat.startForegroundService(appContext, intent) }
            } else if (isRunning) {
                runCatching { appContext.stopService(intent) }
            }
        }
    }
}
