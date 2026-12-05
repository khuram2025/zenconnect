package com.zenconnect.core

import com.zenconnect.sip.CallInfo
import com.zenconnect.sip.Direction
import com.zenconnect.sip.EndResult
import kotlinx.serialization.Serializable
import java.io.File

@Serializable
data class CallLogEntry(
    val id: String,
    val incoming: Boolean,
    val peer: String,
    val peerName: String? = null,
    val at: Long,
    val seconds: Long = 0,
    /** answered | missed | declined | no_answer | busy | failed | cancelled */
    val result: String,
    val reason: String? = null,
) {
    val missed get() = incoming && result == "missed"

    companion object {
        fun from(c: CallInfo) = CallLogEntry(
            id = c.id,
            incoming = c.direction == Direction.INCOMING,
            peer = c.peer,
            peerName = c.peerName,
            at = c.startedAt,
            seconds = c.durationSeconds,
            result = (c.result ?: EndResult.FAILED).name.lowercase(),
            reason = c.reason,
        )
    }
}

@Serializable
private data class CallLogFile(val entries: List<CallLogEntry> = emptyList(), val seenAt: Long = 0)

/** Recent calls on this phone for one extension (the server keeps no per-user missed-call list yet). */
class CallLog(private val file: File, private val max: Int = 200) {
    private var data: CallLogFile = load()

    val entries: List<CallLogEntry> @Synchronized get() = data.entries
    val unseenMissed: Int @Synchronized get() = data.entries.count { it.missed && it.at > data.seenAt }

    @Synchronized fun add(e: CallLogEntry) {
        data = data.copy(entries = (listOf(e) + data.entries.filter { it.id != e.id }).take(max))
        save()
    }

    @Synchronized fun markSeen(now: Long = System.currentTimeMillis()) {
        data = data.copy(seenAt = now)
        save()
    }

    @Synchronized fun clear() {
        data = CallLogFile()
        save()
    }

    private fun load(): CallLogFile = try {
        if (file.exists()) json.decodeFromString<CallLogFile>(file.readText()) else CallLogFile()
    } catch (_: Exception) {
        CallLogFile()
    }

    private fun save() {
        file.parentFile?.mkdirs()
        val tmp = File(file.path + ".tmp")
        tmp.writeText(json.encodeToString(CallLogFile.serializer(), data))
        if (!tmp.renameTo(file)) { file.writeText(tmp.readText()); tmp.delete() }
    }
}

/** Shows a dialled or received number the way people read it; keeps extensions as they are. */
fun displayNumber(n: String): String = n.trim()

/** Characters that make sense in a number typed or pasted into the keypad. */
fun cleanDialString(s: String): String = s.filter { it.isDigit() || it in "+*#" }
