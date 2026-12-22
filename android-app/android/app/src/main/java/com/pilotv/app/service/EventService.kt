package com.pilotv.app.service

import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import com.pilotv.app.PilotVApp

/**
 * 只做一件事：让进程活着，好让 WebSocket 收到「任务完成 / 待授权」。
 *
 * 为什么需要它：Android 会把后台进程回收，socket 一断就收不到通知 ——
 * 而「手机放桌上，agent 跑完提醒我」正是这个客户端存在的理由。
 * 前台服务是唯一被系统允许长期存活的方式；代价是常驻一条通知，
 * 所以这条通知刻意做成最低权重、不可展开。
 */
class EventService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val text = intent?.getStringExtra(EXTRA_TEXT) ?: "实时通道保持中"
        val notification = Notifier.serviceNotification(this, text)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceCompat.startForeground(
                this,
                Notifier.serviceId(),
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            startForeground(Notifier.serviceId(), notification)
        }
        return START_STICKY
    }

    override fun onDestroy() {
        // 退出前台但不结束进程：Activity 还活着时不要把连接一起停掉。
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    companion object {
        const val EXTRA_TEXT = "text"

        fun start(context: android.content.Context, text: String = "实时通道保持中") {
            val intent = Intent(context, EventService::class.java).putExtra(EXTRA_TEXT, text)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: android.content.Context) {
            context.stopService(Intent(context, EventService::class.java))
        }
    }
}
