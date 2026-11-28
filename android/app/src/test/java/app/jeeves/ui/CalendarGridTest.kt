package app.jeeves.ui

import app.jeeves.CalendarDay
import app.jeeves.CalendarRange
import app.jeeves.CalendarRun
import app.jeeves.ChatReplies
import app.jeeves.FiredReminder
import app.jeeves.UpcomingItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.LocalDate
import java.time.YearMonth
import java.util.TimeZone

class CalendarGridTest {
    private fun run(id: Long, at: String, status: String = "ok") = CalendarRun(id, "wf", "schedule", status, at)
    private fun sched(at: String, status: String = "will_run") = UpcomingItem(kind = "schedule", at = at, workflow_id = "wf", status = status)

    @Test fun gridStartsOnMondayAndHas42Days() {
        val nov = gridDays(YearMonth.of(2026, 11))
        assertEquals(42, nov.size)
        assertEquals(LocalDate.of(2026, 10, 26), nov.first())
        assertEquals(LocalDate.of(2026, 12, 6), nov.last())
    }

    @Test fun gridStartsOnTheFirstWhenItIsAMonday() {
        val jun = gridDays(YearMonth.of(2026, 6))
        assertEquals(LocalDate.of(2026, 6, 1), jun.first())
        assertEquals(42, jun.size)
    }

    @Test fun gridCoversLeapFebruary() {
        val feb = gridDays(YearMonth.of(2028, 2))
        assertEquals(LocalDate.of(2028, 1, 31), feb.first())
        assertEquals(42, feb.size)
        assertTrue(feb.contains(LocalDate.of(2028, 2, 29)))
    }

    @Test fun byDateKeepsTheServersDateWhateverTheDeviceZone() {
        val saved = TimeZone.getDefault()
        try {
            TimeZone.setDefault(TimeZone.getTimeZone("Pacific/Auckland"))
            val item = sched("2026-03-28T23:30:00Z")
            val range = CalendarRange("Europe/London", "2026-03-27", listOf(CalendarDay("2026-03-28", upcoming = listOf(item))))
            val map = byDate(range)
            assertEquals(setOf(LocalDate.of(2026, 3, 28)), map.keys)
            assertEquals(listOf(item), map.getValue(LocalDate.of(2026, 3, 28)).upcoming)
        } finally {
            TimeZone.setDefault(saved)
        }
    }

    @Test fun marksCountChatRepliesAndLeaveOutSchedulesThatWontRun() {
        val day = CalendarDay(
            "2026-11-13",
            runs = listOf(run(1, "2026-11-13T09:00:00Z"), run(2, "2026-11-13T10:00:00Z", "failed")),
            chat_replies = ChatReplies(count = 3, failed = 1),
            upcoming = listOf(sched("2026-11-13T18:00:00Z"), sched("2026-11-13T19:00:00Z", "will_skip")),
        )
        assertEquals(DayMarks(ok = 3, failed = 2, upcoming = 1, reminders = 0), marksFor(day))
    }

    @Test fun failureTakesPriorityAndThereAreNeverMoreThanThreeMarks() {
        assertEquals(listOf(Mark.Failed, Mark.Ok, Mark.Upcoming), visibleMarks(DayMarks(ok = 2, failed = 1, upcoming = 4, reminders = 1)))
        assertEquals(listOf(Mark.Failed), visibleMarks(DayMarks(0, 1, 0, 0)))
        assertEquals(emptyList<Mark>(), visibleMarks(DayMarks(0, 0, 0, 0)))
        assertEquals(listOf(Mark.Ok, Mark.Reminder), visibleMarks(DayMarks(1, 0, 0, 2)))
    }

    @Test fun firedAndPendingRemindersBothMarkTheDay() {
        val day = CalendarDay(
            "2026-11-14",
            reminders_fired = listOf(FiredReminder(at = "2026-11-14T08:00:00Z")),
            upcoming = listOf(UpcomingItem(kind = "reminder", at = "2026-11-14T20:00:00Z")),
        )
        assertEquals(DayMarks(0, 0, 0, 2), marksFor(day))
    }

    @Test fun nowDividerSitsBetweenPastAndComingOnTodayOnly() {
        val day = CalendarDay(
            "2026-11-14",
            runs = listOf(run(2, "2026-11-14T10:00:00Z"), run(1, "2026-11-14T09:00:00Z")),
            chat_replies = ChatReplies(count = 2, failed = 0),
            reminders_fired = listOf(FiredReminder(at = "2026-11-14T09:30:00Z")),
            upcoming = listOf(sched("2026-11-14T18:00:00Z"), sched("2026-11-14T15:00:00Z")),
        )
        val now = Instant.parse("2026-11-14T12:00:00Z")
        val rows = agendaRows(day, now, isToday = true)
        assertEquals(1, rows.count { it is AgendaRow.ChatSummary })
        assertTrue(rows.first() is AgendaRow.ChatSummary)
        val nowAt = rows.indexOfFirst { it is AgendaRow.Now }
        assertEquals(listOf(1L, 2L), rows.take(nowAt).filterIsInstance<AgendaRow.Run>().map { it.run.id })
        assertEquals(1, rows.take(nowAt).count { it is AgendaRow.Fired })
        assertEquals(
            listOf("2026-11-14T15:00:00Z", "2026-11-14T18:00:00Z"),
            rows.drop(nowAt + 1).filterIsInstance<AgendaRow.Coming>().map { it.item.at },
        )
        assertEquals(rows.size, nowAt + 3)

        val other = agendaRows(day, now, isToday = false)
        assertFalse(other.any { it is AgendaRow.Now })
        assertEquals(1, other.count { it is AgendaRow.ChatSummary })
    }

    @Test fun emptyDayHasNoRows() {
        assertEquals(emptyList<AgendaRow>(), agendaRows(CalendarDay("2026-11-20"), Instant.parse("2026-11-14T12:00:00Z"), isToday = false))
    }
}
