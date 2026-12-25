package ru.sirius.biotech

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.time.format.DateTimeFormatter
import java.util.Locale

private val detailDate = DateTimeFormatter.ofPattern("d MMMM yyyy", Locale.forLanguageTag("ru"))

@Composable
private fun ProgramTitle(title: String, maxLines: Int, modifier: Modifier = Modifier) {
    Text(title, modifier, fontWeight = FontWeight.Bold, color = Ink, fontSize = 18.sp, lineHeight = 24.sp,
        maxLines = maxLines, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun ProgramHeading(session: ProgramSession, saved: Boolean, enabled: Boolean, onSave: () -> Unit,
    titleLines: Int = Int.MAX_VALUE, compact: Boolean = false) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        if (compact) {
            ProgramTitle(session.title, 1, Modifier.weight(1f))
        } else Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Default.Schedule, null, tint = Teal, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(7.dp))
            Text(session.timeAndRoom.ifBlank { session.date.format(detailDate) },
                maxLines = if (titleLines == Int.MAX_VALUE) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis,
                color = Teal, fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.SemiBold)
        }
        IconButton(onClick = onSave, enabled = enabled) {
            Icon(if (saved) Icons.Default.Bookmark else Icons.Default.BookmarkBorder,
                if (saved) "Убрать из избранного" else "Добавить в избранное", tint = Teal)
        }
    }
    if (!compact) ProgramTitle(session.title, titleLines)
}

@Composable
private fun SpeakerRow(person: ProgramSpeaker, onChat: (ChatPeer) -> Unit, preview: Boolean = false) {
    Row(Modifier.fillMaxWidth().background(Mint, RoundedCornerShape(14.dp)).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(person.name, color = Ink, fontWeight = FontWeight.Bold, fontSize = 15.sp, lineHeight = 20.sp,
                maxLines = if (preview) 1 else Int.MAX_VALUE, overflow = TextOverflow.Ellipsis)
            Text(person.subtitle, color = Color(0xFF12635F), fontSize = 13.sp, lineHeight = 18.sp,
                fontWeight = FontWeight.Medium, maxLines = if (preview) 2 else Int.MAX_VALUE, overflow = TextOverflow.Ellipsis)
        }
        person.peer?.let { peer ->
            IconButton(onClick = { onChat(peer) }, colors = IconButtonDefaults.iconButtonColors(
                containerColor = Color.White, contentColor = Teal)) {
                Icon(Icons.Default.Chat, "Открыть чат с ${person.name}", Modifier.size(21.dp))
            }
        }
    }
}

@Composable
private fun DetailsButton(onDetails: () -> Unit, compact: Boolean) {
    Button(onClick = onDetails, shape = RoundedCornerShape(50),
        modifier = Modifier.heightIn(min = 44.dp),
        contentPadding = PaddingValues(horizontal = if (compact) 14.dp else 24.dp, vertical = if (compact) 6.dp else 10.dp),
        colors = ButtonDefaults.buttonColors(containerColor = Teal, contentColor = Color.White)) {
        Text("Подробнее", fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
internal fun ProgramSessionCard(session: ProgramSession, saved: Boolean, enabled: Boolean, viewport: Dp,
    onSave: () -> Unit, onDetails: () -> Unit, onChat: (ChatPeer) -> Unit) {
    val height = (viewport - 12.dp).coerceAtLeast(1.dp)
    val scale = LocalDensity.current.fontScale.coerceAtLeast(1f)
    val compact = height < 104.dp + 44.dp * scale
    val titleLines = if (height >= 305.dp * scale) 3 else if (height >= 210.dp * scale) 2 else 1
    // Reserve the bookmark, footer and padding before fitting speaker previews.
    val available = height - 140.dp - 24.dp * scale * titleLines
    val visible = (available / (38.dp + 60.dp * scale)).toInt().coerceIn(0, 2)
    val remaining = (session.speakers.size - visible).coerceAtLeast(0)
    Card(onClick = onDetails, modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).heightIn(max = height),
        shape = RoundedCornerShape(20.dp), colors = CardDefaults.cardColors(containerColor = Color.White)) {
        // Very short split-screen windows only have room for a single row.
        if (height < 124.dp) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                ProgramTitle(session.title, 1, Modifier.weight(1f))
                DetailsButton(onDetails, compact = true)
            }
            return@Card
        }
        Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = if (compact) 8.dp else 16.dp)) {
            Column(Modifier.weight(1f, fill = false)) {
                ProgramHeading(session, saved, enabled, onSave, titleLines, compact)
                session.speakers.take(visible).forEach { person ->
                    Spacer(Modifier.height(10.dp))
                    SpeakerRow(person, onChat, preview = true)
                }
            }
            Row(Modifier.fillMaxWidth().padding(top = if (compact) 4.dp else 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
                    val showTime = compact && session.startTime.isNotBlank()
                    if (!showTime && remaining > 0 && visible == 0) {
                        Icon(Icons.Default.Group, "Спикеры", Modifier.size(18.dp), tint = Teal)
                        Spacer(Modifier.width(5.dp))
                    }
                    if (showTime || remaining > 0) {
                        val label = when {
                            showTime -> session.startTime
                            visible == 0 -> remaining.toString()
                            else -> "Ещё $remaining"
                        }
                        Text(label, color = Teal, fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.SemiBold,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                DetailsButton(onDetails, compact || scale > 1.3f)
            }
        }
    }
}

// The organizer often puts one speaker line and an affiliation after each talk.
// Replace only exact lines, retaining the order and all free-form program text.
internal data class ProgramPart(val text: String = "", val person: ProgramSpeaker? = null)

internal fun programParts(session: ProgramSession): List<ProgramPart> = buildList {
    val lines = session.description.lines()
    val used = mutableSetOf<ProgramSpeaker>()
    val paragraph = mutableListOf<String>()
    fun flush() {
        val text = paragraph.joinToString("\n").trim()
        if (text.isNotBlank()) {
            // Keep each lazy item small even for an unbroken document pasted into the panel.
            var start = 0
            while (start < text.length) {
                var end = minOf(start + 2000, text.length)
                if (end < text.length) {
                    val split = text.lastIndexOfAny(charArrayOf(' ', '\n'), end - 1)
                    if (split > start + 1000) end = split + 1
                    if (text[end - 1].isHighSurrogate()) end--
                }
                add(ProgramPart(text.substring(start, end)))
                start = end
            }
        }
        paragraph.clear()
    }
    var i = 0
    while (i < lines.size) {
        val raw = lines[i++]
        val name = raw.trim().trimEnd(',', ';').removePrefix("Модератор:").removePrefix("Ведущий:")
            .removePrefix("Спикер:").trim()
        val person = session.speakers.singleOrNull { it.name == name }
        if (person == null) paragraph.add(raw) else {
            flush()
            add(ProgramPart(person = person))
            used.add(person)
            if (person.affiliation.isNotBlank() && lines.getOrNull(i)?.trim() == person.affiliation) i++
        }
    }
    flush()
    session.speakers.filterNot(used::contains).forEach { add(ProgramPart(person = it)) }
}

@Composable
internal fun ProgramDetailDialog(session: ProgramSession, saved: Boolean, enabled: Boolean,
    onSave: () -> Unit, onChat: (ChatPeer) -> Unit, onDismiss: () -> Unit) {
    val parts = remember(session) { programParts(session) }
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Box(Modifier.matchParentSize().clearAndSetSemantics {}.clickable(onClick = onDismiss))
            ProgramDetailBody(session, saved, enabled, onSave, onChat, onDismiss, parts)
        }
    }
}

@Composable
private fun ProgramDetailBody(session: ProgramSession, saved: Boolean, enabled: Boolean,
    onSave: () -> Unit, onChat: (ChatPeer) -> Unit, onDismiss: () -> Unit, parts: List<ProgramPart>) {
    BoxWithConstraints(Modifier.fillMaxSize().safeDrawingPadding().padding(14.dp), contentAlignment = Alignment.Center) {
        Surface(Modifier.widthIn(max = 600.dp).fillMaxWidth().heightIn(max = minOf(maxHeight, 760.dp)),
            shape = RoundedCornerShape(24.dp), color = Color.White) {
            Column(Modifier.padding(horizontal = 18.dp, vertical = 12.dp)) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(session.date.format(detailDate), Modifier.weight(1f), color = Muted,
                        fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    IconButton(onClick = onDismiss) { Icon(Icons.Default.Close, "Закрыть", tint = Ink) }
                }
                HorizontalDivider(color = Line)
                LazyColumn(Modifier.weight(1f, fill = false), contentPadding = PaddingValues(bottom = 10.dp)) {
                    item { ProgramHeading(session, saved, enabled, onSave) }
                    if (saved && session.startTime.isNotBlank()) item {
                        Text("Напоминания за 15 и 5 минут до начала", Modifier.padding(top = 10.dp),
                            color = Teal, fontSize = 13.sp)
                    }
                    if (session.description.isBlank()) item {
                        Text("Организатор пока не добавил описание.", Modifier.padding(top = 12.dp), color = Muted)
                    }
                    items(parts) { part ->
                        Spacer(Modifier.height(14.dp))
                        if (part.person != null) SpeakerRow(part.person, onChat)
                        else Text(part.text, color = Ink, fontSize = 15.sp, lineHeight = 22.sp)
                    }
                }
            }
        }
    }
}
