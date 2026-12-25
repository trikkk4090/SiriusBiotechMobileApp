package ru.sirius.biotech

import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val meetingZone = ZoneId.of("Europe/Moscow")
private val meetingLocale = Locale.forLanguageTag("ru")
private val meetingDay = DateTimeFormatter.ofPattern("d MMMM", meetingLocale)
private val meetingTime = DateTimeFormatter.ofPattern("HH:mm", meetingLocale)
private val meetingDateTime = DateTimeFormatter.ofPattern("d MMMM yyyy · HH:mm", meetingLocale)

internal const val MEETING_TOPIC_LIMIT = 160
internal val meetingParticipantId = Regex("[a-f0-9]{32}")

internal data class MeetingSlot(val startsAt: String, val tables: List<String>) {
    val dateTime = Instant.parse(startsAt).atZone(meetingZone)
    val date = dateTime.toLocalDate()
    val dayLabel: String get() = dateTime.format(meetingDay)
    val timeLabel: String get() = dateTime.format(meetingTime)
}

internal data class MeetingAvailability(val slots: List<MeetingSlot>, val durationMinutes: Int, val pendingMeeting: Meeting?)

internal enum class MeetingStatus(val label: String) {
    Pending("Возможная встреча"), Confirmed("Принята"), Declined("Отклонена"),
    Completed("Завершена"), Withdrawn("Отозвана"), Cancelled("Отменена"), Expired("Время истекло"),
}

internal enum class MeetingAction(val endpoint: String) {
    Withdraw("withdraw"), Accept("accept"), Decline("decline"), Cancel("cancel"),
}

internal enum class MeetingSection(val label: String, val emptyMessage: String) {
    Incoming("Входящие", "Здесь появятся приглашения от других участников."),
    Outgoing("Исходящие", "Выберите участника в каталоге, чтобы предложить встречу."),
    Confirmed("Принятые", "Здесь появятся подтверждённые встречи."),
    History("История", "Здесь появятся отменённые, отклонённые и просроченные заявки."),
}

internal data class Meeting(
    val id: Long,
    val outgoing: Boolean,
    val peerId: String,
    val peerName: String,
    val peerOrganization: String,
    val peerHasAvatar: Boolean,
    val startsAt: Instant,
    val tableId: String,
    val topic: String,
    val status: MeetingStatus,
    val version: Int = 1,
    val message: String = "",
    val reason: String = "",
    val changedAt: String = "",
) {
    val initials get() = peerName.split(' ').mapNotNull { it.firstOrNull() }.take(2).joinToString("")
    val dateTimeLabel: String get() = startsAt.atZone(meetingZone).format(meetingDateTime)
    val section: MeetingSection get() = when (status) {
        MeetingStatus.Pending -> if (outgoing) MeetingSection.Outgoing else MeetingSection.Incoming
        MeetingStatus.Confirmed -> MeetingSection.Confirmed
        else -> MeetingSection.History
    }

    companion object {
        fun fromJson(json: JSONObject): Meeting {
            val peer = json.getJSONObject("peer")
            return Meeting(
                json.getLong("id"), json.getBoolean("outgoing"),
                peer.getString("id"), peer.getString("fullName"), peer.getString("organization"),
                peer.getBoolean("hasAvatar"), Instant.parse(json.getString("startsAt")),
                json.getString("tableId"), json.getString("topic"),
                MeetingStatus.valueOf(json.getString("status").replaceFirstChar { it.uppercaseChar() }),
                json.optInt("version", 1), json.optString("message"), json.optString("reason"), json.optString("changedAt"),
            )
        }
    }
}
