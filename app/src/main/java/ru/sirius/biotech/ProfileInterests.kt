package ru.sirius.biotech

internal val popularTags = listOf(
    "Биология", "Биоинженерия",
    "Генетика", "Биоинформатика",
    "Биотехнологии", "Медицина",
    "Геномика", "Нейробиология",
    "Биохимия", "Микробиология",
    "Молекулярная биология", "Клеточная биология",
    "Иммунология", "Фармакология",
    "Биоматериалы", "Биоэтика",
    "Генная терапия", "Диагностика",
    "Клинические исследования", "ИИ в медицине",
    "Анализ данных", "Экология",
    "Стартапы", "Инвестиции",
)

// Both the profile and draft endpoints keep at most 30 interests.
internal const val MAX_PROFILE_INTERESTS = 30

private fun interestKey(value: String) = value.trim().lowercase().replace('ё', 'е')
private val popularByKey = popularTags.associateBy(::interestKey)

private fun normalizeInterests(values: List<String>) = values
    .map(String::trim)
    .filter(String::isNotEmpty)
    .distinctBy(::interestKey)
    .map { popularByKey[interestKey(it)] ?: it }

internal data class ProfileInterests(val picked: List<String>, val text: String) {
    val values = normalizeInterests(picked + text.split(','))
    val selectedTags = values.filter { it in popularTags }

    fun toggle(tag: String): ProfileInterests {
        if (tag !in selectedTags) return copy(picked = picked + tag)
        // A matching tag can also have been entered directly in the text field.
        val remaining = text.split(',').filterNot { interestKey(it) == interestKey(tag) }
        return ProfileInterests(picked - tag, remaining.joinToString(",").trimStart())
    }

    companion object {
        fun fromSaved(interests: List<String>): ProfileInterests {
            val (picked, other) = normalizeInterests(interests).partition { it in popularTags }
            return ProfileInterests(picked, other.joinToString(", "))
        }
    }
}
