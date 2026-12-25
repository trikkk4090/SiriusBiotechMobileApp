package ru.sirius.biotech

import org.junit.Assert.*
import org.junit.Test
import java.time.LocalDate

class ProgramUiTest {
    private val moderator = ProgramSpeaker("Анна Тестова", "Модератор", "Директор", "Центр", null)
    private val guest = ProgramSpeaker("Иван Примеров", "Спикер", "", "", null)
    private fun session(body: String) = ProgramSession("id", LocalDate.of(2027, 5, 20),
        "Форум", "12:00", "13:00", "Зал 1", body, listOf(moderator, guest))

    @Test fun retainsTalkOrderAndHighlightsEachSpeaker() {
        val parts = programParts(session("Введение\nМодератор: Анна Тестова,\nЦентр\nОбсуждение"))
        assertEquals(listOf(ProgramPart("Введение"), ProgramPart(person = moderator),
            ProgramPart("Обсуждение"), ProgramPart(person = guest)), parts)
        assertEquals("Модератор · Директор · Центр", moderator.subtitle)
    }
    @Test fun preservesFreeTextAndSpeakersWithNoDescription() {
        val body = "Анна Тестова выступит в главном зале"
        assertEquals(body, programParts(session(body)).first().text)
        assertEquals(listOf(moderator,guest), programParts(session("")).map { it.person })
    }
    @Test fun remindersAreDistinct() {
        assertTrue(pushTitle("program15")!!.contains("15 минут"))
        assertTrue(pushTitle("program5")!!.contains("через 5 минут"))
        val name = "Секция молодых исследователей"
        for (minutes in listOf(15, 5)) {
            val type = "program$minutes"
            assertEquals(name, pushTitle(type, name))
            assertEquals("Начало через $minutes минут", programReminder(type))
            assertEquals(pushTitle(type), pushTitle(type, "  "))
        }
        assertEquals(pushTitle("message"), pushTitle("message", name))
        assertNull(programReminder("confirmed"))
    }

    @Test fun longDescriptionIsKeptInFullAndBrokenIntoSafeLayoutItems() {
        val body = "Я".repeat(1999) + "💡" + "Б".repeat(9800) + "\n" + "конец текста ".repeat(1400).trimEnd()
        val parts = programParts(session(body))
        assertEquals(body, parts.joinToString("") { it.text })
        assertTrue(parts.all { it.text.length <= 2000 && it.text.lastOrNull()?.isHighSurrogate() != true })
        assertEquals(listOf(moderator, guest), parts.mapNotNull { it.person })
    }
}
