package ru.sirius.biotech

import java.time.Instant

internal enum class NoticeTarget(val button: String) {
    Chats("Открыть чаты"), Meetings("Открыть встречи"), Program("Открыть программу"),
}

internal fun noticeTarget(action: String, hasSession: Boolean = false, hasMeeting: Boolean = false): NoticeTarget? =
    when {
        action == "message" -> NoticeTarget.Chats
        hasSession || action == "program15" || action == "program5" -> NoticeTarget.Program
        hasMeeting || action in meetingActions -> NoticeTarget.Meetings
        else -> null
    }

private val meetingActions = setOf("pending", "counter", "confirmed", "reminder",
    "declined", "withdrawn", "cancelled", "completed", "expired")

// A proposal can change direction, be accepted or move to history after the notice was sent.
internal fun meetingDestination(action: String, meeting: Meeting?): MeetingSection =
    meeting?.section ?: when (action) {
        "pending", "counter" -> MeetingSection.Incoming
        "confirmed", "reminder" -> MeetingSection.Confirmed
        else -> MeetingSection.History
    }

internal fun incomingProposals(meetings: List<Meeting>, now: Instant): Set<String> = buildSet {
    for (meeting in meetings) {
        if (meeting.section == MeetingSection.Incoming && meeting.startsAt > now) {
            add("${meeting.id}:${meeting.version}")
        }
    }
}
