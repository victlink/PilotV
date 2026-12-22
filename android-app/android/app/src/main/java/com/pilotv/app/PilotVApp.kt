package com.pilotv.app

import android.app.Application
import com.pilotv.app.data.PilotVRepository
import com.pilotv.app.service.Notifier
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class PilotVApp : Application() {
    lateinit var repo: PilotVRepository
        private set

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    override fun onCreate() {
        super.onCreate()
        Notifier.ensureChannels(this)
        repo = PilotVRepository(this)
        repo.start()
        // 通知与界面共用一个事件源：即使界面没打开，前台服务也在收。
        appScope.launch {
            repo.alerts.collect { alert ->
                Notifier.post(this@PilotVApp, alert)
            }
        }
    }
}
