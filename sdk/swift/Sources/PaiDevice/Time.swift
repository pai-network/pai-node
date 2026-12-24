// Timestamps as the protocol writes and reads them (RFC 3339 with an offset).
//
// The rules are those of the reference node's validator, step by step, so
// that the two agree on every string: digits are ASCII, the separator may be
// "T", "t" or white space, the offset may be written with or without a colon.
import Foundation

private struct Parts {
    var year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, millis = 0, sign = 1, offsetHours = 0, offsetMinutes = 0
}

private let dateTime = Pattern(known: #"^(\d{4})-(\d{2})-(\d{2})[tT\s](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[zZ]|([+-])(\d{2})(?::?(\d{2}))?)$"#)

private func parts(_ text: String) -> Parts? {
    guard let g = dateTime.groups(text) else { return nil }
    func n(_ i: Int) -> Int { g[i].flatMap { Int($0) } ?? 0 }
    // Milliseconds are the first three digits of the fraction; what follows is dropped, not rounded.
    let millis = g[7].map { Int(($0 + "00").prefix(3))! } ?? 0
    return Parts(year: n(1), month: n(2), day: n(3), hour: n(4), minute: n(5), second: n(6), millis: millis, sign: g[8] == "-" ? -1 : 1, offsetHours: n(9), offsetMinutes: n(10))
}

private func isLeap(_ year: Int) -> Bool { year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) }

private func validDate(_ p: Parts) -> Bool {
    let days = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    return (1...12).contains(p.month) && p.day >= 1 && p.day <= (p.month == 2 && isLeap(p.year) ? 29 : days[p.month])
}

/// Whether a string is a real RFC 3339 date-time with an offset: a real calendar date, a real time of day, an
/// offset of at most 23:59, and a second of 60 only as a leap second, at 23:59:60 UTC.
func isDateTime(_ text: String) -> Bool {
    guard let p = parts(text), validDate(p), p.offsetHours <= 23, p.offsetMinutes <= 59 else { return false }
    if p.hour <= 23, p.minute <= 59, p.second < 60 { return true }
    let utcMinute = p.minute - p.sign * p.offsetMinutes
    let utcHour = p.hour - p.sign * p.offsetHours - (utcMinute < 0 ? 1 : 0)
    return (utcHour == 23 || utcHour == -1) && (utcMinute == 59 || utcMinute == -1) && p.second < 61
}

/// Milliseconds since the epoch for a date-time that `isDateTime` accepts, or nil when it names no instant a
/// clock can be compared with (a leap second). Callers treat nil as "already past": nothing is kept alive by a
/// time nobody can interpret.
func parseTime(_ text: String?) -> Int? {
    guard let text, isDateTime(text), let p = parts(text), p.hour <= 23, p.minute <= 59, p.second <= 59 else { return nil }
    let seconds = (daysFromEpoch(p.year, p.month, p.day) * 24 + p.hour) * 3600 + p.minute * 60 + p.second
    return seconds * 1000 + p.millis - p.sign * (p.offsetHours * 60 + p.offsetMinutes) * 60000
}

/// Days since 1970-01-01 in the Gregorian calendar, which is used for every year, as ECMAScript does.
/// (Foundation's own calendar changes to the Julian one before 1582.)
private func daysFromEpoch(_ year: Int, _ month: Int, _ day: Int) -> Int {
    let y = month <= 2 ? year - 1 : year
    let era = (y >= 0 ? y : y - 399) / 400
    let yearOfEra = y - era * 400
    let dayOfYear = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
    return era * 146_097 + yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear - 719_468
}

/// RFC 3339 in UTC with milliseconds, as the node writes its own timestamps.
func timestamp(_ ms: Int) -> String {
    let day = Int((Double(ms) / 86_400_000).rounded(.down))
    let rest = ms - day * 86_400_000
    // The inverse of daysFromEpoch.
    let z = day + 719_468
    let era = (z >= 0 ? z : z - 146_096) / 146_097
    let dayOfEra = z - era * 146_097
    let yearOfEra = (dayOfEra - dayOfEra / 1460 + dayOfEra / 36524 - dayOfEra / 146_096) / 365
    let dayOfYear = dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100)
    let shifted = (5 * dayOfYear + 2) / 153
    let month = shifted < 10 ? shifted + 3 : shifted - 9
    let year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0)
    func pad(_ value: Int, _ width: Int) -> String {
        let text = String(value)
        return String(repeating: "0", count: max(0, width - text.count)) + text
    }
    return "\(pad(year, 4))-\(pad(month, 2))-\(pad(dayOfYear - (153 * shifted + 2) / 5 + 1, 2))T\(pad(rest / 3_600_000, 2)):\(pad(rest / 60_000 % 60, 2)):\(pad(rest / 1000 % 60, 2)).\(pad(rest % 1000, 3))Z"
}
