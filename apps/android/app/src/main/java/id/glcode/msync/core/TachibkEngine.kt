package id.glcode.msync.core

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

data class TachibkImportResult(
    val works: List<LibraryWork>,
    val chapterProgress: Map<String, ChapterProgressState>,
    val importedWorksCount: Int,
    val importedChaptersCount: Int,
)

/**
 * Pure-Kotlin 2-way Mihon / Tachiyomi `.tachibk` (Gzip Protobuf) importer & exporter.
 * Wire field numbers match upstream Mihon `eu.kanade.tachiyomi.data.backup.models.*` and
 * `msync-core/crates/msync-migrate/src/tachibk.rs` 1:1 with zero external protobuf dependencies.
 */
object TachibkEngine {

    private const val MAX_TACHIBK_DECOMPRESSED_BYTES = 64 * 1024 * 1024

    fun importTachibk(rawBytes: ByteArray, nowMs: Long = System.currentTimeMillis()): TachibkImportResult {
        val payload = if (rawBytes.size >= 2 && rawBytes[0] == 0x1f.toByte() && rawBytes[1] == 0x8b.toByte()) {
            VaultCrypto.gunzip(rawBytes, MAX_TACHIBK_DECOMPRESSED_BYTES)
        } else {
            require(rawBytes.size <= MAX_TACHIBK_DECOMPRESSED_BYTES) {
                ".tachibk payload exceeds 64 MiB safety limit"
            }
            rawBytes
        }

        val works = mutableListOf<LibraryWork>()
        val progress = linkedMapOf<String, ChapterProgressState>()
        val reader = ProtoReader(payload)
        while (reader.hasRemaining()) {
            val tag = reader.readVarint()
            val fieldNum = (tag ushr 3).toInt()
            val wireType = (tag and 0x7L).toInt()
            if (fieldNum == 1 && wireType == 2) {
                val mangaBytes = reader.readLengthDelimited()
                parseBackupManga(mangaBytes, nowMs, works, progress)
            } else {
                reader.skip(wireType)
            }
        }

        return TachibkImportResult(
            works = works,
            chapterProgress = progress,
            importedWorksCount = works.size,
            importedChaptersCount = progress.size,
        )
    }

    fun mergeIntoProfile(
        snapshot: ProfileDataSnapshot,
        imported: TachibkImportResult,
    ): ProfileDataSnapshot {
        val workMap = snapshot.library.associateBy { it.workId }.toMutableMap()
        val normTitleToId = workMap.values.associate { SyncV1Protocol.normalizeTitleKey(it.title) to it.workId }.toMutableMap()
        val workIdRemap = mutableMapOf<String, String>()

        for (w in imported.works) {
            val norm = SyncV1Protocol.normalizeTitleKey(w.title)
            val targetId = workMap[w.workId]?.workId ?: normTitleToId[norm] ?: w.workId
            workIdRemap[w.workId] = targetId
            val existing = workMap[targetId]
            if (existing == null || w.updatedAtMs >= existing.updatedAtMs) {
                workMap[targetId] = LibraryWork(
                    workId = targetId,
                    title = w.title.ifBlank { existing?.title ?: targetId },
                    author = w.author ?: existing?.author,
                    coverUrl = w.coverUrl ?: existing?.coverUrl,
                    tags = (existing?.tags.orEmpty() + w.tags).distinct(),
                    pluginId = existing?.pluginId ?: w.pluginId,
                    mangaId = existing?.mangaId ?: w.mangaId,
                    updatedAtMs = maxOf(w.updatedAtMs, existing?.updatedAtMs ?: 0L),
                )
                normTitleToId[norm] = targetId
            }
        }

        val progressMap = snapshot.chapterProgress.toMutableMap()
        for ((_, cp) in imported.chapterProgress) {
            val mappedWorkId = workIdRemap[cp.workId] ?: cp.workId
            val key = "$mappedWorkId|${cp.chapterUrl}"
            val existing = progressMap[key]
            if (existing == null || cp.updatedAtMs >= existing.updatedAtMs) {
                progressMap[key] = cp.copy(chapterKey = key, workId = mappedWorkId)
            }
        }

        return snapshot.copy(
            library = workMap.values.sortedByDescending { it.updatedAtMs },
            chapterProgress = progressMap,
        )
    }

    fun exportTachibk(
        works: List<LibraryWork>,
        chapterProgress: Map<String, ChapterProgressState>,
        nowMs: Long = System.currentTimeMillis(),
    ): ByteArray {
        val root = ProtoWriter()
        val progressByWork = chapterProgress.values.groupBy { it.workId }

        for (w in works) {
            val mangaBuf = ProtoWriter()
            mangaBuf.writeInt64(1, 0L)
            mangaBuf.writeString(2, w.mangaId ?: w.workId)
            mangaBuf.writeString(3, w.title)
            w.author?.takeIf { it.isNotBlank() }?.let { mangaBuf.writeString(5, it) }
            for (tag in w.tags) {
                if (tag.isNotBlank()) mangaBuf.writeString(7, tag)
            }
            w.coverUrl?.takeIf { it.isNotBlank() }?.let { mangaBuf.writeString(9, it) }
            val ts = w.updatedAtMs.takeIf { it > 0L } ?: nowMs
            mangaBuf.writeInt64(13, ts)

            val chapters = progressByWork[w.workId].orEmpty()
            chapters.forEachIndexed { idx, ch ->
                val chBuf = ProtoWriter()
                chBuf.writeString(1, ch.chapterUrl.ifBlank { ch.chapterKey })
                chBuf.writeString(2, ch.chapterName.ifBlank { "Chapter ${idx + 1}" })
                if (ch.read) chBuf.writeBool(4, true)
                if (ch.lastPageRead > 0) chBuf.writeInt64(6, ch.lastPageRead.toLong())
                ch.chapterNumber?.let { chBuf.writeFloat(9, it.toFloat()) }
                chBuf.writeInt64(10, idx.toLong())
                mangaBuf.writeMessage(16, chBuf.toByteArray())

                if (ch.updatedAtMs > 0L) {
                    val histBuf = ProtoWriter()
                    histBuf.writeString(1, ch.chapterUrl.ifBlank { ch.chapterKey })
                    histBuf.writeInt64(2, ch.updatedAtMs)
                    mangaBuf.writeMessage(104, histBuf.toByteArray())
                }
            }

            mangaBuf.writeBool(100, true)
            mangaBuf.writeInt64(107, ts)
            root.writeMessage(1, mangaBuf.toByteArray())
        }

        return VaultCrypto.gzip(root.toByteArray())
    }

    private fun parseBackupManga(
        bytes: ByteArray,
        nowMs: Long,
        outWorks: MutableList<LibraryWork>,
        outProgress: MutableMap<String, ChapterProgressState>,
    ) {
        var source = 0L
        var url = ""
        var title = ""
        var author: String? = null
        var thumbnailUrl: String? = null
        val genres = mutableListOf<String>()
        var dateAdded = 0L
        var favorite = true
        var favoriteModifiedAt: Long? = null

        data class RawCh(
            val url: String,
            val name: String,
            val read: Boolean,
            val lastPageRead: Int,
            val chapterNumber: Double?,
        )
        val chapters = mutableListOf<RawCh>()
        val historyTimestamps = mutableMapOf<String, Long>()

        val reader = ProtoReader(bytes)
        while (reader.hasRemaining()) {
            val tag = reader.readVarint()
            val fieldNum = (tag ushr 3).toInt()
            val wireType = (tag and 0x7L).toInt()
            when {
                fieldNum == 1 && wireType == 0 -> source = reader.readVarint()
                fieldNum == 2 && wireType == 2 -> url = reader.readString()
                fieldNum == 3 && wireType == 2 -> title = reader.readString()
                fieldNum == 5 && wireType == 2 -> author = reader.readString().takeIf { it.isNotBlank() }
                fieldNum == 7 && wireType == 2 -> reader.readString().trim().takeIf { it.isNotEmpty() }?.let { genres.add(it) }
                fieldNum == 9 && wireType == 2 -> thumbnailUrl = reader.readString().takeIf { it.isNotBlank() }
                fieldNum == 13 && wireType == 0 -> dateAdded = reader.readVarint()
                fieldNum == 16 && wireType == 2 -> {
                    val chReader = ProtoReader(reader.readLengthDelimited())
                    var chUrl = ""
                    var chName = ""
                    var chRead = false
                    var chLastPage = 0
                    var chNum: Double? = null
                    while (chReader.hasRemaining()) {
                        val cTag = chReader.readVarint()
                        val cField = (cTag ushr 3).toInt()
                        val cWire = (cTag and 0x7L).toInt()
                        when {
                            cField == 1 && cWire == 2 -> chUrl = chReader.readString()
                            cField == 2 && cWire == 2 -> chName = chReader.readString()
                            cField == 4 && cWire == 0 -> chRead = chReader.readVarint() != 0L
                            cField == 6 && cWire == 0 -> chLastPage = chReader.readVarint().toInt().coerceAtLeast(0)
                            cField == 9 && cWire == 5 -> chNum = chReader.readFloat().toDouble()
                            else -> chReader.skip(cWire)
                        }
                    }
                    if (chUrl.isNotBlank() && (chRead || chLastPage > 0)) {
                        chapters.add(RawCh(chUrl, chName.ifBlank { chUrl }, chRead, chLastPage, chNum))
                    }
                }
                fieldNum == 100 && wireType == 0 -> favorite = reader.readVarint() != 0L
                fieldNum == 104 && wireType == 2 -> {
                    val hReader = ProtoReader(reader.readLengthDelimited())
                    var hUrl = ""
                    var hLastRead = 0L
                    while (hReader.hasRemaining()) {
                        val hTag = hReader.readVarint()
                        val hField = (hTag ushr 3).toInt()
                        val hWire = (hTag and 0x7L).toInt()
                        when {
                            hField == 1 && hWire == 2 -> hUrl = hReader.readString()
                            hField == 2 && hWire == 0 -> hLastRead = hReader.readVarint()
                            else -> hReader.skip(hWire)
                        }
                    }
                    if (hUrl.isNotBlank() && hLastRead > 0L) historyTimestamps[hUrl] = hLastRead
                }
                fieldNum == 107 && wireType == 0 -> favoriteModifiedAt = reader.readVarint()
                else -> reader.skip(wireType)
            }
        }

        if (!favorite || title.isBlank()) return

        val normKey = SyncV1Protocol.normalizeTitleKey(title)
        val workId = "work_${VaultCrypto.sha256Hex(normKey.toByteArray(Charsets.UTF_8)).take(12)}"
        val updatedAt = favoriteModifiedAt?.takeIf { it > 0L } ?: dateAdded.takeIf { it > 0L } ?: nowMs
        outWorks.add(
            LibraryWork(
                workId = workId,
                title = title.trim(),
                author = author,
                coverUrl = thumbnailUrl,
                tags = genres.distinct(),
                mangaId = url.takeIf { it.isNotBlank() } ?: "$source|$normKey",
                updatedAtMs = updatedAt,
            ),
        )

        for (ch in chapters) {
            val key = "$workId|${ch.url}"
            val chTs = historyTimestamps[ch.url] ?: updatedAt
            outProgress[key] = ChapterProgressState(
                chapterKey = key,
                workId = workId,
                chapterUrl = ch.url,
                chapterName = ch.name,
                chapterNumber = ch.chapterNumber,
                lastPageRead = ch.lastPageRead,
                read = ch.read,
                updatedAtMs = chTs,
            )
        }
    }

    private class ProtoReader(private val data: ByteArray) {
        private var pos = 0

        fun hasRemaining(): Boolean = pos < data.size

        fun readVarint(): Long {
            var result = 0L
            var shift = 0
            while (shift < 64 && pos < data.size) {
                val b = data[pos++].toInt() and 0xFF
                result = result or ((b and 0x7F).toLong() shl shift)
                if ((b and 0x80) == 0) return result
                shift += 7
            }
            throw IllegalArgumentException("Malformed protobuf varint")
        }

        fun readLengthDelimited(): ByteArray {
            val len = readVarint().toInt()
            require(len >= 0 && pos + len <= data.size) { "Truncated protobuf length-delimited field" }
            val out = data.copyOfRange(pos, pos + len)
            pos += len
            return out
        }

        fun readString(): String = readLengthDelimited().toString(Charsets.UTF_8)

        fun readFloat(): Float {
            require(pos + 4 <= data.size) { "Truncated protobuf fixed32" }
            val value = ByteBuffer.wrap(data, pos, 4).order(ByteOrder.LITTLE_ENDIAN).float
            pos += 4
            return value
        }

        fun skip(wireType: Int) {
            when (wireType) {
                0 -> readVarint()
                1 -> {
                    require(pos + 8 <= data.size) { "Truncated protobuf fixed64" }
                    pos += 8
                }
                2 -> {
                    val len = readVarint().toInt()
                    require(len >= 0 && pos + len <= data.size) { "Truncated protobuf bytes" }
                    pos += len
                }
                5 -> {
                    require(pos + 4 <= data.size) { "Truncated protobuf fixed32" }
                    pos += 4
                }
                else -> throw IllegalArgumentException("Unsupported protobuf wire type: $wireType")
            }
        }
    }

    private class ProtoWriter {
        private val out = ByteArrayOutputStream()

        fun writeInt64(fieldNum: Int, value: Long) {
            writeTag(fieldNum, 0)
            writeVarint(value)
        }

        fun writeBool(fieldNum: Int, value: Boolean) {
            writeTag(fieldNum, 0)
            writeVarint(if (value) 1L else 0L)
        }

        fun writeFloat(fieldNum: Int, value: Float) {
            writeTag(fieldNum, 5)
            val buf = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putFloat(value).array()
            out.write(buf)
        }

        fun writeString(fieldNum: Int, value: String) {
            writeMessage(fieldNum, value.toByteArray(Charsets.UTF_8))
        }

        fun writeMessage(fieldNum: Int, bytes: ByteArray) {
            writeTag(fieldNum, 2)
            writeVarint(bytes.size.toLong())
            out.write(bytes)
        }

        fun toByteArray(): ByteArray = out.toByteArray()

        private fun writeTag(fieldNum: Int, wireType: Int) {
            writeVarint(((fieldNum.toLong()) shl 3) or wireType.toLong())
        }

        private fun writeVarint(rawValue: Long) {
            var v = rawValue
            while (true) {
                if ((v and 0x7FL.inv()) == 0L) {
                    out.write(v.toInt())
                    return
                }
                out.write(((v.toInt() and 0x7F) or 0x80))
                v = v ushr 7
            }
        }
    }
}
