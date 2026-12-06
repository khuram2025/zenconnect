package com.zenconnect.core.collab

import com.zenconnect.core.collab.MessageText.Piece
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MessageTextTest {
    private val names = mapOf("aaaaaaaa-0000-0000-0000-000000000001" to "Alice Agent", "bbbbbbbb-0000-0000-0000-000000000002" to "Bob")
    private val a = "aaaaaaaa-0000-0000-0000-000000000001"

    @Test fun parsesMentionsFormattingAndLinks() {
        val p = MessageText.parse("Hi <@$a>, see **this** and _that_ in `ticket-42` at https://crm.example.com/t/42.", names::get)
        assertEquals(
            listOf(
                Piece.Plain("Hi "),
                Piece.Mention(a, "@Alice Agent"),
                Piece.Plain(", see "),
                Piece.Plain("this", bold = true),
                Piece.Plain(" and "),
                Piece.Plain("that", italic = true),
                Piece.Plain(" in "),
                Piece.Plain("ticket-42", code = true),
                Piece.Plain(" at "),
                Piece.Link("https://crm.example.com/t/42"),
                Piece.Plain("."),
            ),
            p,
        )
        assertEquals("Hi @Alice Agent, see this and that in ticket-42 at https://crm.example.com/t/42.", MessageText.plain("Hi <@$a>, see **this** and _that_ in `ticket-42` at https://crm.example.com/t/42.", names::get))
        // snake_case words are not italic
        assertEquals(listOf(Piece.Plain("call snake_case_name now")), MessageText.parse("call snake_case_name now", names::get))
        assertEquals("@someone", MessageText.plain("<@cccccccc-0000-0000-0000-000000000009>", names::get))
    }

    @Test fun mentionsRoundTripThroughTheComposer() {
        val picked = mapOf("Alice Agent" to a, "Bob" to "bbbbbbbb-0000-0000-0000-000000000002")
        val body = MessageText.encodeMentions("@Alice Agent and @Bob, not @Bobby or email@Bob", picked)
        assertEquals("<@$a> and <@bbbbbbbb-0000-0000-0000-000000000002>, not @Bobby or email@Bob", body)
        assertTrue(MessageText.mentions(body, a))
        assertFalse(MessageText.mentions("hi", a))
        val (text, back) = MessageText.decodeMentions("<@$a> hi", names::get)
        assertEquals("@Alice Agent hi", text)
        assertEquals(mapOf("Alice Agent" to a), back)
    }

    @Test fun findsTheMentionBeingTyped() {
        assertEquals(6 to "Al", MessageText.mentionQuery("hello @Al", 9))
        assertEquals(0 to "", MessageText.mentionQuery("@", 1))
        assertNull(MessageText.mentionQuery("mail@Al", 7))
        assertNull(MessageText.mentionQuery("hello", 5))
        assertEquals(0 to "Alice Ag", MessageText.mentionQuery("@Alice Ag", 9))
    }

    @Test fun initialsAndSizes() {
        assertEquals("AA", MessageText.initials("Alice Agent"))
        assertEquals("B", MessageText.initials("bob"))
        assertEquals("JS", MessageText.initials("john.m.smith"))
        assertEquals("?", MessageText.initials(""))
        assertEquals("12 KB", MessageText.fileSize(12_000))
        assertEquals("2.5 MB", MessageText.fileSize(2_621_440))
    }
}
