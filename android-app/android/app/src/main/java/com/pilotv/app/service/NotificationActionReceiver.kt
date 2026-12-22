package com.pilotv.app.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.pilotv.app.PilotVApp

/**
 * 通知栏上的「允许 / 拒绝」。
 *
 * 注意：这里只能处理低/中风险。高风险请求在仓库层会改走会话内原生授权，
 * 不能靠一条通知的按钮就放行 —— 那等于把「谁在什么上下文里批的」抹掉。
 */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_DECIDE) return
        val requestId = intent.getStringExtra(EXTRA_REQUEST_ID) ?: return
        val sessionId = intent.getStringExtra(EXTRA_SESSION_ID) ?: return
        val allow = intent.getBooleanExtra(EXTRA_ALLOW, false)
        val repo = (context.applicationContext as? PilotVApp)?.repo ?: return

        val request = repo.approvals.value.firstOrNull { it.id == requestId }
        if (request == null) {
            // 请求可能已经过期/被别处处理；给用户一个明确的交代而不是静默失败。
            Notifier.clearApproval(context, requestId)
            return
        }
        // 风险等级由服务端判定，客户端不在这里「降级」：一旦本地改写风险，
        // 通知栏的按钮就能绕过高风险必须回源会话的约束。
        repo.decide(request, allow)
        Notifier.clearApproval(context, requestId)
    }

    companion object {
        const val ACTION_DECIDE = "com.pilotv.app.DECIDE"
        const val EXTRA_REQUEST_ID = "requestId"
        const val EXTRA_SESSION_ID = "sessionId"
        const val EXTRA_ALLOW = "allow"
    }
}
