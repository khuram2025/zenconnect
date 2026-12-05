package com.zenconnect.core.collab

/**
 * Message bodies are plain text with `<@user_id>` mentions; apps render **bold**, _italic_,
 * `code` and links (openapi.yaml). These helpers turn a body into styled pieces and back.
 */
object MessageText {
    private val MENTION = Regex("<@([0-9a-fA-F-]{8,64})>")
    private val URL = Regex("""\bhttps?://[^\s<>"]+[^\s<>".,;:!?)\]]""")
    private val INLINE = Regex("""`([^`\n]+)`|\*\*([^*\n]+)\*\*|(?<![\w])_([^_\n]+)_(?![\w])""")

    sealed class Piece {
        abstract val text: String
        data class Plain(override val text: String, val bold: Boolean = false, val italic: Boolean = false, val code: Boolean = false) : Piece()
        data class Mention(val userId: String, override val text: String) : Piece()
        data class Link(val url: String) : Piece() { override val text: String get() = url }
    }

    /** Splits a body into pieces; [nameOf] gives the display name for a mention. */
    fun parse(body: String, nameOf: (String) -> String?): List<Piece> {
        val out = mutableListOf<Piece>()
        var i = 0
        for (m in MENTION.findAll(body)) {
            if (m.range.first > i) inline(body.substring(i, m.range.first), out)
            val id = m.groupValues[1]
            out.add(Piece.Mention(id, "@" + (nameOf(id) ?: "someone")))
            i = m.range.last + 1
        }
        if (i < body.length) inline(body.substring(i), out)
        return out
    }

    private fun inline(s: String, out: MutableList<Piece>) {
        var i = 0
        for (m in INLINE.findAll(s)) {
            if (m.range.first > i) links(s.substring(i, m.range.first), out)
            when {
                m.groups[1] != null -> out.add(Piece.Plain(m.groupValues[1], code = true))
                m.groups[2] != null -> links(m.groupValues[2], out, bold = true)
                else -> links(m.groupValues[3], out, italic = true)
            }
            i = m.range.last + 1
        }
        if (i < s.length) links(s.substring(i), out)
    }

    private fun links(s: String, out: MutableList<Piece>, bold: Boolean = false, italic: Boolean = false) {
        var i = 0
        for (m in URL.findAll(s)) {
            if (m.range.first > i) out.add(Piece.Plain(s.substring(i, m.range.first), bold, italic))
            out.add(Piece.Link(m.value))
            i = m.range.last + 1
        }
        if (i < s.length) out.add(Piece.Plain(s.substring(i), bold, italic))
    }

    /** One-line text for previews and notifications: mentions as @Name, formatting marks dropped. */
    fun plain(body: String, nameOf: (String) -> String?): String =
        parse(body, nameOf).joinToString("") { it.text }.replace(Regex("\\s+"), " ").trim()

    /** True if [userId] is mentioned in [body]. */
    fun mentions(body: String, userId: String): Boolean = MENTION.findAll(body).any { it.groupValues[1].equals(userId, true) }

    /**
     * What the composer shows (`@Alice Agent`) back to what the server stores (`<@id>`). [picked]
     * maps the display names chosen from the mention list to user ids; longer names are replaced
     * first so "@Ann Lee" wins over "@Ann".
     */
    fun encodeMentions(text: String, picked: Map<String, String>): String {
        var s = text
        for ((name, id) in picked.entries.sortedByDescending { it.key.length }) {
            s = s.replace(Regex("(?<![\\w@])@" + Regex.escape(name) + "(?![\\w])"), "<@$id>")
        }
        return s
    }

    /** The reverse of [encodeMentions] for editing a message: returns the text and the names used. */
    fun decodeMentions(body: String, nameOf: (String) -> String?): Pair<String, Map<String, String>> {
        val picked = mutableMapOf<String, String>()
        val text = MENTION.replace(body) { m ->
            val id = m.groupValues[1]
            val name = nameOf(id) ?: return@replace m.value
            picked[name] = id
            "@$name"
        }
        return text to picked
    }

    /**
     * The mention being typed at the caret: the text after the last '@' that starts a word, if it
     * has no line break and at most three words. Returns (start index of '@', query).
     */
    fun mentionQuery(text: String, caret: Int): Pair<Int, String>? {
        val c = caret.coerceIn(0, text.length)
        val at = text.lastIndexOf('@', c - 1)
        if (at < 0) return null
        if (at > 0 && !text[at - 1].isWhitespace()) return null
        val q = text.substring(at + 1, c)
        if (q.contains('\n') || q.count { it == ' ' } > 2 || q.length > 40) return null
        return at to q
    }

    /** Initials for an avatar: "Alice Agent" -> "AA", "bob" -> "B". */
    fun initials(name: String): String {
        val parts = name.trim().split(Regex("[\\s._-]+")).filter { it.isNotEmpty() && it[0].isLetterOrDigit() }
        return when {
            parts.isEmpty() -> "?"
            parts.size == 1 -> parts[0].take(1).uppercase()
            else -> (parts.first().take(1) + parts.last().take(1)).uppercase()
        }
    }

    fun fileSize(bytes: Long): String = when {
        bytes < 1024 -> "$bytes B"
        bytes < 1024 * 1024 -> "${(bytes + 512) / 1024} KB"
        else -> String.format(java.util.Locale.US, "%.1f MB", bytes / 1048576.0)
    }
}
