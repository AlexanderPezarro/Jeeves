package app.jeeves.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import app.jeeves.Api
import app.jeeves.CalendarRange
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.LocalDate
import java.time.YearMonth
import java.time.format.TextStyle
import java.util.Locale

/**
 * A month grid of what Jeeves did (past days) and will do (future days), with the selected day's
 * agenda underneath. Today shows both, split by a "Now" divider. Days come from the server, which
 * decides what "today" is; the phone's clock is only used to format times.
 */
@Composable
fun CalendarScreen(api: Api, modifier: Modifier = Modifier, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    var month by remember { mutableStateOf(YearMonth.now()) }
    var selected by remember { mutableStateOf(LocalDate.now()) }
    var serverToday by remember { mutableStateOf<LocalDate?>(null) }
    val cache = remember { mutableStateMapOf<YearMonth, CalendarRange>() }
    var status by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(true) }
    var openRunId by remember { mutableStateOf<Long?>(null) }

    fun refresh(target: YearMonth = month) = scope.launch {
        loading = true
        val grid = gridDays(target)
        status = try {
            val range = api.calendar(grid.first(), grid.last())
            cache[target] = range
            val today = LocalDate.parse(range.today)
            if (serverToday == null) {
                // First load: open on the server's today rather than the phone's.
                serverToday = today
                selected = today
                month = YearMonth.from(today)
            }
            serverToday = today
            null
        } catch (e: Exception) {
            "Couldn't load the calendar: ${e.message}"
        }
        loading = false
    }

    LaunchedEffect(month) { refresh(month) }

    // Moving to another month selects its first day (or today), so the agenda always has a day to show.
    fun goTo(target: YearMonth) {
        month = target
        selected = serverToday?.takeIf { YearMonth.from(it) == target } ?: target.atDay(1)
    }

    val runId = openRunId
    if (runId != null) {
        RunDetailScreen(api, runId, modifier = modifier, onBack = { openRunId = null })
        return
    }
    BackHandler(onBack = onBack)

    val today = serverToday ?: LocalDate.now()
    val range = cache[month]
    val days = remember(range) { range?.let { byDate(it) } ?: emptyMap() }
    val grid = gridDays(month)

    Column(modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        ScreenHeader("Calendar", Modifier.padding(top = 16.dp), onBack = onBack, onRefresh = { refresh() }) {
            TextButton(onClick = { goTo(month.minusMonths(1)) }) { Text("‹") }
            TextButton(onClick = {
                month = YearMonth.from(today)
                selected = today
            }) { Text("Today") }
            TextButton(onClick = { goTo(month.plusMonths(1)) }) { Text("›") }
        }
        Text(
            "${month.month.getDisplayName(TextStyle.FULL, Locale.getDefault())} ${month.year}",
            style = MaterialTheme.typography.titleMedium,
        )
        status?.let { Text(it, modifier = Modifier.padding(vertical = 4.dp), style = MaterialTheme.typography.bodyMedium) }

        Row(Modifier.fillMaxWidth().padding(top = 8.dp)) {
            for (i in 0 until 7) {
                Text(
                    java.time.DayOfWeek.of(i + 1).getDisplayName(TextStyle.SHORT, Locale.getDefault()),
                    modifier = Modifier.weight(1f),
                    textAlign = TextAlign.Center,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        for (week in grid.chunked(7)) {
            Row(Modifier.fillMaxWidth()) {
                for (date in week) {
                    DayCell(
                        date = date,
                        day = days[date],
                        inMonth = YearMonth.from(date) == month,
                        isToday = date == today,
                        isPast = date < today,
                        isSelected = date == selected,
                        modifier = Modifier.weight(1f),
                        onClick = {
                            selected = date
                            if (YearMonth.from(date) != month) month = YearMonth.from(date)
                        },
                    )
                }
            }
        }

        DayHeader(selected, Modifier.padding(top = 12.dp, bottom = 4.dp))
        val day = days[selected]
        val rows = day?.let { agendaRows(it, Instant.now(), isToday = selected == today) }.orEmpty()
        val onlyNow = rows.all { it is AgendaRow.Now }
        if (loading && range == null) {
            Text("Loading…", style = MaterialTheme.typography.bodyMedium)
        } else if (onlyNow) {
            Text("Nothing on this day.", style = MaterialTheme.typography.bodyMedium)
        }
        LazyColumn(contentPadding = PaddingValues(bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            itemsIndexed(rows, key = { i, _ -> "a-$selected-$i" }) { _, row ->
                AgendaItem(row, onOpenRun = { openRunId = it })
            }
        }
    }
}

@Composable
private fun DayCell(
    date: LocalDate,
    day: app.jeeves.CalendarDay?,
    inMonth: Boolean,
    isToday: Boolean,
    isPast: Boolean,
    isSelected: Boolean,
    modifier: Modifier,
    onClick: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(8.dp)
    var cell = modifier.height(52.dp).padding(1.dp)
    if (isSelected) cell = cell.background(scheme.secondaryContainer, shape)
    if (isToday) cell = cell.border(1.5.dp, scheme.primary, shape)
    cell = cell.clickable(onClick = onClick)
    val textColor = when {
        !inMonth -> scheme.outline.copy(alpha = 0.6f)
        isPast -> scheme.onSurfaceVariant
        else -> scheme.onSurface
    }
    Column(cell.padding(top = 4.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(date.dayOfMonth.toString(), style = MaterialTheme.typography.bodyMedium, color = textColor)
        val marks = day?.let { visibleMarks(marksFor(it)) }.orEmpty()
        Row(Modifier.padding(top = 4.dp).alpha(if (inMonth) 1f else 0.5f), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            marks.forEach { MarkDot(it) }
        }
    }
}

@Composable
private fun MarkDot(mark: Mark) {
    val scheme = MaterialTheme.colorScheme
    when (mark) {
        Mark.Ok -> Box(Modifier.size(7.dp).background(scheme.primary, CircleShape))
        Mark.Failed -> Box(Modifier.size(7.dp).background(scheme.error, CircleShape))
        Mark.Upcoming -> Box(Modifier.size(7.dp).border(1.5.dp, scheme.primary, CircleShape))
        Mark.Reminder -> Box(Modifier.size(7.dp).background(scheme.tertiary, RoundedCornerShape(1.dp)))
    }
}

@Composable
private fun AgendaItem(row: AgendaRow, onOpenRun: (Long) -> Unit) {
    when (row) {
        is AgendaRow.Run -> {
            val failed = row.run.status == "failed"
            Card(
                Modifier.fillMaxWidth().clickable { onOpenRun(row.run.id) },
                colors = if (failed) {
                    CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.35f))
                } else CardDefaults.cardColors(),
            ) {
                Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(clockTime(row.run.started_at), style = MaterialTheme.typography.labelMedium)
                        Text(row.run.workflow_id, style = MaterialTheme.typography.bodyLarge)
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        StatusChip(row.run.trigger)
                        StatusChip(row.run.status)
                    }
                }
            }
        }
        is AgendaRow.ChatSummary -> Text(
            "${row.count} chat ${if (row.count == 1) "reply" else "replies"}" + if (row.failed > 0) " (${row.failed} failed)" else "",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        is AgendaRow.Fired -> Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                Text(clockTime(row.reminder.at), style = MaterialTheme.typography.labelMedium)
                Text(row.reminder.text ?: "Reminder", style = MaterialTheme.typography.bodyLarge)
                val sub = listOfNotNull(row.reminder.level?.takeIf { it != "notify" }?.let { "$it reminder" } ?: "reminder", row.reminder.plugin).joinToString(" · ")
                Text(sub, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.outline)
            }
        }
        is AgendaRow.Coming -> ComingUpRow(
            row.item,
            onCancel = null,
            showDay = false,
            dimmed = row.item.kind == "schedule" && row.item.status != "will_run",
        )
        is AgendaRow.Now -> Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.primary)
            Text("Now ${clockTime(row.at.toString())}", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
            HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.primary)
        }
    }
}
