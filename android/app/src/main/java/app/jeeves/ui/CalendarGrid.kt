package app.jeeves.ui

import app.jeeves.CalendarDay
import app.jeeves.CalendarRange
import app.jeeves.CalendarRun
import app.jeeves.FiredReminder
import app.jeeves.UpcomingItem
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.YearMonth
import java.time.temporal.TemporalAdjusters

// Pure calendar maths, kept free of Compose so it can be unit-tested.

/** The 42 dates (6 Monday-first weeks) shown for [month], so the grid height never changes. */
fun gridDays(month: YearMonth): List<LocalDate> {
    val start = month.atDay(1).with(TemporalAdjusters.previousOrSame(DayOfWeek.MONDAY))
    return List(42) { start.plusDays(it.toLong()) }
}

/** What the grid cell for a day summarises. */
data class DayMarks(val ok: Int, val failed: Int, val upcoming: Int, val reminders: Int)

enum class Mark { Failed, Ok, Upcoming, Reminder }

/**
 * Chat replies count as runs. Upcoming schedules that won't run (skipped, disabled, capped) are left
 * out of the marks and only show in the day's agenda. Reminders are fired ones plus pending ones.
 */
fun marksFor(day: CalendarDay): DayMarks {
    val chat = day.chat_replies
    val failedRuns = day.runs.count { it.status == "failed" }
    val reminders = day.upcoming.count { it.kind == "reminder" }
    return DayMarks(
        ok = day.runs.size - failedRuns + (chat.count - chat.failed),
        failed = failedRuns + chat.failed,
        upcoming = day.upcoming.count { it.kind != "reminder" && (it.kind != "schedule" || it.status == "will_run") },
        reminders = day.reminders_fired.size + reminders,
    )
}

/** At most 3 marks, most important first: a failure, then ok, then upcoming, then a reminder. */
fun visibleMarks(m: DayMarks): List<Mark> = buildList {
    if (m.failed > 0) add(Mark.Failed)
    if (m.ok > 0) add(Mark.Ok)
    if (m.upcoming > 0) add(Mark.Upcoming)
    if (m.reminders > 0) add(Mark.Reminder)
}.take(3)

/**
 * Days keyed by the server's own date string. The server buckets in its configured time zone, so the
 * phone's zone must not move anything between days.
 */
fun byDate(range: CalendarRange): Map<LocalDate, CalendarDay> =
    range.days.mapNotNull { d -> runCatching { LocalDate.parse(d.date) }.getOrNull()?.let { it to d } }.toMap()

sealed class AgendaRow {
    data class Run(val run: CalendarRun) : AgendaRow()
    data class ChatSummary(val count: Int, val failed: Int) : AgendaRow()
    data class Fired(val reminder: FiredReminder) : AgendaRow()
    data class Coming(val item: UpcomingItem) : AgendaRow()
    data class Now(val at: Instant) : AgendaRow()
}

private fun instantOf(iso: String): Instant = runCatching { Instant.parse(iso) }.getOrDefault(Instant.EPOCH)

/**
 * One day's agenda in time order. The chat-replies summary comes first. On today, a [AgendaRow.Now]
 * divider separates what already happened from what is coming (overdue items count as coming).
 */
fun agendaRows(day: CalendarDay, now: Instant, isToday: Boolean): List<AgendaRow> {
    val past = (day.runs.map { instantOf(it.started_at) to AgendaRow.Run(it) } +
        day.reminders_fired.map { instantOf(it.at) to AgendaRow.Fired(it) })
    val coming = day.upcoming.map { instantOf(it.at) to AgendaRow.Coming(it) }
    val rows = buildList<AgendaRow> {
        if (day.chat_replies.count > 0) add(AgendaRow.ChatSummary(day.chat_replies.count, day.chat_replies.failed))
        if (isToday) {
            addAll(past.sortedBy { it.first }.map { it.second })
            add(AgendaRow.Now(now))
            addAll(coming.sortedBy { it.first }.map { it.second })
        } else {
            addAll((past + coming).sortedBy { it.first }.map { it.second })
        }
    }
    return rows
}
