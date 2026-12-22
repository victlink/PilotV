package com.pilotv.app.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private val Context.hostDataStore: DataStore<Preferences> by preferencesDataStore(name = "pilotv_hosts")

/**
 * 宿主列表只落本机 DataStore（一份 JSON）。
 * 不拆成多表：这里的数据量是个位数，拆表只会让「切设备」这种原子操作变复杂。
 */
class HostStore(private val context: Context) {
    private val key = stringPreferencesKey("host_book")

    val book: Flow<HostBook> = context.hostDataStore.data.map { prefs ->
        prefs[key]?.let { raw ->
            runCatching { PilotJson.decodeFromString(HostBook.serializer(), raw) }.getOrNull()
        } ?: HostBook()
    }

    suspend fun current(): HostBook = book.first()

    suspend fun save(book: HostBook) {
        context.hostDataStore.edit { prefs ->
            prefs[key] = PilotJson.encodeToString(HostBook.serializer(), book)
        }
    }

    suspend fun upsert(host: Host, makeActive: Boolean): HostBook {
        val book = current()
        // 同一台机器换个入口重新扫码（比如从局域网地址换成公网域名）时应当更新旧记录，
        // 而不是并排堆两条 —— 所以除了 id 和主地址，只要有任一候选地址重叠就算同一台。
        val incoming = host.candidates.map { it.origin }.toSet()
        val hosts = book.hosts.filterNot { existing ->
            existing.id == host.id || existing.candidates.any { it.origin in incoming }
        } + host
        val next = book.copy(
            hosts = hosts.sortedByDescending { it.lastSeenAt },
            activeId = if (makeActive) host.id else book.activeId ?: host.id,
        )
        save(next)
        return next
    }

    suspend fun remove(hostId: String): HostBook {
        val book = current()
        val next = book.copy(
            hosts = book.hosts.filterNot { it.id == hostId },
            activeId = if (book.activeId == hostId) null else book.activeId,
        )
        save(next)
        return next
    }

    suspend fun setActive(hostId: String): HostBook {
        val book = current()
        val next = book.copy(activeId = hostId)
        save(next)
        return next
    }

    suspend fun patch(hostId: String, transform: (Host) -> Host): HostBook {
        val book = current()
        val next = book.copy(hosts = book.hosts.map { if (it.id == hostId) transform(it) else it })
        save(next)
        return next
    }
}
