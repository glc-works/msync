package id.glcode.msync.core

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.zip.ZipInputStream

data class CbzPageEntry(
    val name: String,
    val bytes: ByteArray,
)

data class LoadedCbzArchive(
    val title: String,
    val pages: List<CbzPageEntry>,
)

/**
 * Zip-Slip-safe local `.cbz` reader with natural numeric sorting (`2.jpg` before `10.jpg`)
 * and bounded decompression caps. Reads directly from Android SAF [InputStream] with zero storage permissions.
 */
object CbzReaderEngine {

    private val IMAGE_EXTENSIONS = setOf("jpg", "jpeg", "png", "webp", "gif", "avif", "bmp")
    private const val MAX_SINGLE_ENTRY_BYTES = 24 * 1024 * 1024
    private const val MAX_TOTAL_BYTES = 256 * 1024 * 1024
    private val TOKEN_RE = Regex("""(\d+|\D+)""")

    fun isSafeZipEntryName(rawName: String): Boolean {
        val name = rawName.trim()
        if (name.isEmpty() || name.startsWith("/") || name.startsWith("\\")) return false
        if (name.contains('\\') || name.contains('\u0000')) return false
        val segments = name.split('/')
        if (segments.any { it == ".." || it == "." }) return false
        return true
    }

    fun readCbz(input: InputStream, fallbackTitle: String): LoadedCbzArchive {
        val entries = mutableListOf<CbzPageEntry>()
        var seriesTitle: String? = null
        var totalRead = 0L

        ZipInputStream(input).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                if (entry.isDirectory) {
                    zis.closeEntry()
                    continue
                }
                val name = entry.name
                if (!isSafeZipEntryName(name)) {
                    throw SecurityException("Rejected unsafe ZIP entry path: $name")
                }
                val lower = name.lowercase()
                val ext = lower.substringAfterLast('.', "")
                val isImage = ext in IMAGE_EXTENSIONS && !lower.contains("__macosx/")
                val isComicInfo = lower.endsWith("comicinfo.xml")

                if (isImage || isComicInfo) {
                    val data = readBoundedEntry(zis, MAX_SINGLE_ENTRY_BYTES)
                    totalRead += data.size
                    if (totalRead > MAX_TOTAL_BYTES) {
                        throw IllegalStateException("Archive exceeds safe memory limit ($MAX_TOTAL_BYTES bytes)")
                    }
                    if (isComicInfo) {
                        val xml = data.toString(Charsets.UTF_8)
                        seriesTitle = Regex("""<Series>([^<]+)</Series>""").find(xml)?.groupValues?.getOrNull(1)?.trim()
                    } else {
                        entries.add(CbzPageEntry(name = name, bytes = data))
                    }
                }
                zis.closeEntry()
            }
        }

        val sorted = entries.sortedWith { a, b -> compareNatural(a.name, b.name) }
        return LoadedCbzArchive(
            title = seriesTitle?.takeIf { it.isNotBlank() } ?: fallbackTitle,
            pages = sorted,
        )
    }

    private fun readBoundedEntry(stream: InputStream, maxBytes: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        var total = 0
        while (true) {
            val n = stream.read(buf)
            if (n < 0) break
            total += n
            if (total > maxBytes) {
                throw IllegalStateException("Single archive entry exceeds $maxBytes bytes")
            }
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    fun compareNatural(a: String, b: String): Int {
        val ta = TOKEN_RE.findAll(a.lowercase()).map { it.value }.toList()
        val tb = TOKEN_RE.findAll(b.lowercase()).map { it.value }.toList()
        val len = minOf(ta.size, tb.size)
        for (i in 0 until len) {
            val pa = ta[i]
            val pb = tb[i]
            val na = pa.toLongOrNull()
            val nb = pb.toLongOrNull()
            val cmp = if (na != null && nb != null) na.compareTo(nb) else pa.compareTo(pb)
            if (cmp != 0) return cmp
        }
        return ta.size.compareTo(tb.size)
    }
}
