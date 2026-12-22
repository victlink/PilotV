package com.pilotv.app.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.pilotv.app.MainActivity
import com.pilotv.app.R
import com.pilotv.app.data.Alert
import com.pilotv.app.data.ApprovalRequest

/**
 * 通知只做两件事：任务结束、等你授权。
 *
 * 为什么不用「所有事件都推」：手机通知栏是稀缺资源。一条 agent 跑 40 分钟
 * 会产生上千条增量事件，全推等于把通知栏关掉。这里只在「需要人」的时刻响：
 * 回合结束（turn_completed）、授权请求（permission_request）。
 */
object Notifier {
    const val CHANNEL_TASKS = "pilotv.tasks"
    const val CHANNEL_APPROVALS = "pilotv.approvals"
    const val CHANNEL_SERVICE = "pilotv.service"
    private const val SERVICE_NOTIFICATION_ID = 1001
    private const val APPROVAL_BASE_ID = 2000

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_TASKS, context.getString(R.string.channel_tasks), NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = context.getString(R.string.channel_tasks_desc)
            }
        )
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_APPROVALS, context.getString(R.string.channel_approvals), NotificationManager.IMPORTANCE_HIGH).apply {
                description = context.getString(R.string.channel_approvals_desc)
                enableVibration(true)
            }
        )
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_SERVICE, "连接保持", NotificationManager.IMPORTANCE_MIN).apply {
                setShowBadge(false)
            }
        )
    }

    fun serviceNotification(context: Context, text: String): Notification =
        NotificationCompat.Builder(context, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_stat_pilotv)
            .setContentTitle("PilotV 已连接")
            .setContentText(text)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(openApp(context, null))
            .build()

    fun post(context: Context, alert: Alert) {
        when (alert) {
            is Alert.TaskDone -> {
                val notification = NotificationCompat.Builder(context, CHANNEL_TASKS)
                    .setSmallIcon(R.drawable.ic_stat_pilotv)
                    .setContentTitle("任务已完成 · ${alert.host}")
                    .setContentText(alert.title)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(alert.title))
                    .setAutoCancel(true)
                    .setContentIntent(openApp(context, alert.sessionId))
                    .build()
                notifySafely(context, alert.sessionId.hashCode() and 0xffff, notification)
            }

            is Alert.Approval -> {
                val request = alert.request
                val notification = NotificationCompat.Builder(context, CHANNEL_APPROVALS)
                    .setSmallIcon(R.drawable.ic_stat_pilotv)
                    .setContentTitle("等你授权 · ${request.toolName}")
                    .setContentText("${alert.host} · ${request.summary}")
                    .setStyle(
                        NotificationCompat.BigTextStyle()
                            .bigText("${alert.host}\n${request.summary}\n风险：${request.risk.name}")
                    )
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setAutoCancel(true)
                    .setContentIntent(openApproval(context, request))
                    .addAction(0, "允许", decisionIntent(context, request, allow = true))
                    .addAction(0, "拒绝", decisionIntent(context, request, allow = false))
                    .build()
                notifySafely(context, APPROVAL_BASE_ID + (request.id.hashCode() and 0x3ff), notification)
            }

            is Alert.Failure -> {
                val notification = NotificationCompat.Builder(context, CHANNEL_TASKS)
                    .setSmallIcon(R.drawable.ic_stat_pilotv)
                    .setContentTitle("${alert.host} 连接异常")
                    .setContentText(alert.message)
                    .setAutoCancel(true)
                    .build()
                notifySafely(context, 3001, notification)
            }
        }
    }

    fun clearApproval(context: Context, requestId: String) {
        NotificationManagerCompat.from(context).cancel(APPROVAL_BASE_ID + (requestId.hashCode() and 0x3ff))
    }

    private fun notifySafely(context: Context, id: Int, notification: Notification) {
        val manager = NotificationManagerCompat.from(context)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            androidx.core.content.ContextCompat.checkSelfPermission(
                context, android.Manifest.permission.POST_NOTIFICATIONS,
            ) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            // 没授权就安静放弃：抛异常会让事件流整个断掉，代价远大于少一条提醒。
            return
        }
        runCatching { manager.notify(id, notification) }
    }

    private fun openApp(context: Context, sessionId: String?): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (sessionId != null) putExtra(MainActivity.EXTRA_SESSION_ID, sessionId)
        }
        return PendingIntent.getActivity(
            context, sessionId?.hashCode() ?: 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun openApproval(context: Context, request: ApprovalRequest): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(MainActivity.EXTRA_ROUTE, "approvals")
            putExtra(MainActivity.EXTRA_REQUEST_ID, request.id)
        }
        return PendingIntent.getActivity(
            context, request.id.hashCode(), intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun decisionIntent(context: Context, request: ApprovalRequest, allow: Boolean): PendingIntent {
        val intent = Intent(context, NotificationActionReceiver::class.java).apply {
            action = NotificationActionReceiver.ACTION_DECIDE
            putExtra(NotificationActionReceiver.EXTRA_REQUEST_ID, request.id)
            putExtra(NotificationActionReceiver.EXTRA_SESSION_ID, request.sessionId)
            putExtra(NotificationActionReceiver.EXTRA_ALLOW, allow)
        }
        return PendingIntent.getBroadcast(
            context, (request.id + allow).hashCode(), intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    fun serviceId(): Int = SERVICE_NOTIFICATION_ID
}
