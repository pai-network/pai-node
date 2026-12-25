// Timestamps as the protocol writes and reads them (RFC 3339 with an offset).
//
// The rules are those of the reference node's validator, step by step, so
// that the two agree on every string: digits are ASCII, the separator may be
// "T", "t" or white space, the offset may be written with or without a colon.
package net.painetwork.device

private class Parts(val year: Int, val month: Int, val day: Int, val hour: Int, val minute: Int, val second: Int, val millis: Int, val sign: Int, val offsetHours: Int, val offsetMinutes: Int)

private val DATE_TIME = Pattern("""^(\d{4})-(\d{2})-(\d{2})[tT\s](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[zZ]|([+-])(\d{2})(?::?(\d{2}))?)$""")

private fun parts(text: String): Parts? {
    val g = DATE_TIME.groups(text) ?: return null
    fun n(i: Int) = g[i]?.toInt() ?: 0
    // Milliseconds are the first three digits of the fraction; what follows is dropped, not rounded.
    val millis = g[7]?.let { (it + "00").take(3).toInt() } ?: 0
    return Parts(n(1), n(2), n(3), n(4), n(5), n(6), millis, if (g[8] == "-") -1 else 1, n(9), n(10))
}

private fun isLeap(year: Int) = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)

private val DAYS = intArrayOf(0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)

private fun validDate(p: Parts) = p.month in 1..12 && p.day >= 1 && p.day <= (if (p.month == 2 && isLeap(p.year)) 29 else DAYS[p.month])

/**
 * Whether a string is a real RFC 3339 date-time with an offset: a real calendar date, a real time of day, an offset
 * of at most 23:59, and a second of 60 only as a leap second, at 23:59:60 UTC.
 */
internal fun isDateTime(text: String): Boolean {
    val p = parts(text) ?: return false
    if (!validDate(p) || p.offsetHours > 23 || p.offsetMinutes > 59) return false
    if (p.hour <= 23 && p.minute <= 59 && p.second < 60) return true
    val utcMinute = p.minute - p.sign * p.offsetMinutes
    val utcHour = p.hour - p.sign * p.offsetHours - (if (utcMinute < 0) 1 else 0)
    return (utcHour == 23 || utcHour == -1) && (utcMinute == 59 || utcMinute == -1) && p.second < 61
}

/**
 * Milliseconds since the epoch for a date-time that [isDateTime] accepts, or null when it names no instant a clock
 * can be compared with (a leap second). Callers treat null as "already past": nothing is kept alive by a time nobody
 * can interpret.
 */
internal fun parseTime(text: String?): Long? {
    if (text == null || !isDateTime(text)) return null
    val p = parts(text) ?: return null
    if (p.hour > 23 || p.minute > 59 || p.second > 59) return null
    val seconds = (daysFromEpoch(p.year, p.month, p.day) * 24 + p.hour) * 3600 + p.minute * 60 + p.second
    return seconds * 1000 + p.millis - p.sign * (p.offsetHours * 60 + p.offsetMinutes) * 60000L
}

/** Days since 1970-01-01 in the Gregorian calendar, which is used for every year, as ECMAScript does. */
private fun daysFromEpoch(year: Int, month: Int, day: Int): Long {
    val y = if (month <= 2) year - 1 else year
    val era = Math.floorDiv(y, 400)
    val yearOfEra = y - era * 400
    val dayOfYear = (153 * (month + (if (month > 2) -3 else 9)) + 2) / 5 + day - 1
    return era * 146_097L + yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear - 719_468
}

/** RFC 3339 in UTC with milliseconds, as the node writes its own timestamps. */
internal fun timestamp(ms: Long): String {
    val rest = Math.floorMod(ms, 86_400_000L)
    // The inverse of daysFromEpoch.
    val z = Math.floorDiv(ms, 86_400_000L) + 719_468
    val era = Math.floorDiv(z, 146_097L)
    val dayOfEra = z - era * 146_097
    val yearOfEra = (dayOfEra - dayOfEra / 1460 + dayOfEra / 36524 - dayOfEra / 146_096) / 365
    val dayOfYear = dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100)
    val shifted = (5 * dayOfYear + 2) / 153
    val month = if (shifted < 10) shifted + 3 else shifted - 9
    val year = yearOfEra + era * 400 + (if (month <= 2) 1 else 0)
    // Not String.format: it writes the digits of the phone's language.
    fun pad(value: Long, width: Int) = value.toString().padStart(width, '0')
    return "${pad(year, 4)}-${pad(month, 2)}-${pad(dayOfYear - (153 * shifted + 2) / 5 + 1, 2)}T${pad(rest / 3_600_000, 2)}:${pad(rest / 60_000 % 60, 2)}:${pad(rest / 1000 % 60, 2)}.${pad(rest % 1000, 3)}Z"
}

/** The time now, in milliseconds since 1970. */
public fun systemClock(): Long = System.currentTimeMillis()
