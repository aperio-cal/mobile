package expo.modules.calffi

import android.Manifest
import android.content.ContentProviderOperation
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.database.Cursor
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteException
import android.net.Uri
import android.provider.CalendarContract
import android.util.Log
import androidx.core.content.ContextCompat
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import org.json.JSONArray
import org.json.JSONObject
import uniffi.cal_ffi.DeviceCalException
import uniffi.cal_ffi.DeviceEventStoreBridge

/**
 * Android implementation of the Rust [DeviceEventStoreBridge] foreign trait —
 * the platform half of the device-local calendar adapter, over the system
 * CalendarProvider. Calendar-only: Android has no system Reminders app, so
 * [supportsReminders] is `false` and the reminder methods are inert (the host
 * then registers no task surface for the account, see `register_device_adapter`
 * in rust/).
 *
 * It emits the same small intermediate shape the iOS bridge does
 * (`id`/`name`/`read_only`/`color_hex`/`end_zone`/`zone_names` for calendars; `id`/`calendar_id`/`title`/
 * `start`/`end`/… for events); the Rust adapter maps it onto `cal_core`. Dates
 * cross as RFC-3339 (UTC `Instant`s); CalendarProvider stores epoch millis.
 * An event's zones cross raw as `tzid` (`EVENT_TIMEZONE`) and `end_tzid`
 * (`EVENT_END_TIMEZONE`): the rule that reads them, and the one that decides
 * what to write, is the Rust adapter's. [applyZones] applies it, keeps the
 * stored zone where a write names none Android lists (A1), and gives a new
 * row UTC where the provider needs a zone. An all-day event's edges cross as
 * midnights of this device, as EventKit has them; CalendarProvider stores them
 * as midnights in UTC ([deviceMidnight], [utcMidnight]).
 *
 * A series crosses as `shared/contracts/deviceEventSeries.json` has it: its dates, each with
 * the time the rule gives it, and beside them the series with its rule as the provider stores
 * it. The provider keeps a changed or cancelled date as a row of its own, which hides the one
 * the series makes by the series' sync id. A series without one (of a calendar on this device
 * alone, or not synced yet) has such a date taken out of it instead (`EXDATE`), and what is
 * changed stands for itself from then on.
 *
 * The runtime permission REQUEST happens in the RN layer (`PermissionsAndroid`)
 * — when the account is added, at start (once per device, decision 172) and on
 * the account's "Allow access…" — and every such request is noted here
 * ([noteAsked]). [requestAccess] only reports whether access is already
 * granted, and the data methods throw [DeviceCalException.PermissionDenied] if
 * it was revoked.
 */
class AndroidDeviceCalendar(private val context: Context) : DeviceEventStoreBridge {

  override fun requestAccess(events: Boolean, reminders: Boolean): Boolean = hasReadPermission()

  // Android has no system reminders app — the adapter stays calendar-only.
  override fun supportsReminders(): Boolean = false

  // What the OS allows right now. Calendars count as granted only when reading
  // AND writing are. Android itself cannot tell "never asked" from "refused";
  // Aperio's own record of having asked on this device does ([askedBefore]):
  // without it the core reads "not asked" and the start check asks once
  // (decision 172). After asking, "not_granted" reads as undetermined — the
  // user's answer, or a dialog Android will not show again — which the
  // account's "Allow access…" finds out by asking.
  //
  // A grant seen here settles the question on this device, so it is noted:
  // an install from before the record existed was asked when its account was
  // added, and a later revocation in the settings must not be asked about
  // unprompted at the next start.
  override fun accessStatus(): String {
    val events = when {
      hasReadPermission() && hasWritePermission() -> {
        if (!askedBefore(context)) noteAsked(context)
        "granted"
      }
      !askedBefore(context) -> "not_determined"
      else -> "not_granted"
    }
    return JSONObject()
      .put("events", events)
      .put("reminders", JSONObject.NULL)
      .toString()
  }

  override fun zone(): String = ZoneId.systemDefault().id

  companion object {
    private const val TAG = "CalFfi"

    /** The zone names this device's CalendarProvider can store: the ones Java
     *  lists (`java.util.TimeZone`, every API level), exactly as spelled. */
    private val listedZones: Set<String> by lazy { java.util.TimeZone.getAvailableIDs().toHashSet() }

    /** The same names, sorted, as every calendar row lists them for Rust: the
     *  zones an event here can keep (DESIGN-event-time-zone.md, P2;
     *  shared/contracts/deviceEventZones.json). */
    private val zoneNames: List<String> by lazy { listedZones.sorted() }

    /** Aperio's record that it asked for the calendar permission on THIS device.
     *  In noBackupFilesDir on purpose: Auto Backup and a move to a new phone must
     *  not carry it, because the grant does not travel either. */
    private const val ASKED_RECORD = "device_calendar_asked"

    private val STAMP: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'")

    /** What a [Row] reads. */
    private val ROW = arrayOf(
      CalendarContract.Events.CALENDAR_ID,
      CalendarContract.Events.TITLE,
      CalendarContract.Events.DESCRIPTION,
      CalendarContract.Events.EVENT_LOCATION,
      CalendarContract.Events.DTSTART,
      CalendarContract.Events.DTEND,
      CalendarContract.Events.DURATION,
      CalendarContract.Events.ALL_DAY,
      CalendarContract.Events.EVENT_TIMEZONE,
      CalendarContract.Events.EVENT_END_TIMEZONE,
      CalendarContract.Events.STATUS,
      CalendarContract.Events.DELETED,
      CalendarContract.Events.RRULE,
      CalendarContract.Events.RDATE,
      CalendarContract.Events.EXRULE,
      CalendarContract.Events.EXDATE,
      CalendarContract.Events._SYNC_ID,
      CalendarContract.Events.ORIGINAL_ID,
      CalendarContract.Events.ORIGINAL_SYNC_ID,
      CalendarContract.Events.ORIGINAL_INSTANCE_TIME,
      CalendarContract.Events.ORIGINAL_ALL_DAY,
    )

    private val LOOK = arrayOf(
      CalendarContract.Events.EVENT_COLOR,
      CalendarContract.Events.EVENT_COLOR_KEY,
      CalendarContract.Events.AVAILABILITY,
      CalendarContract.Events.ACCESS_LEVEL,
    )

    private val REMINDER =
      arrayOf(CalendarContract.Reminders.MINUTES, CalendarContract.Reminders.METHOD)

    private val ATTENDEE = arrayOf(
      CalendarContract.Attendees.ATTENDEE_NAME,
      CalendarContract.Attendees.ATTENDEE_EMAIL,
      CalendarContract.Attendees.ATTENDEE_RELATIONSHIP,
      CalendarContract.Attendees.ATTENDEE_TYPE,
      CalendarContract.Attendees.ATTENDEE_STATUS,
    )

    private fun uriOf(id: Long): Uri =
      ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, id)

    fun askedBefore(context: Context): Boolean =
      File(context.noBackupFilesDir, ASKED_RECORD).exists()

    /** Note that Aperio asked — whatever the answer, and also when Android
     *  answered without showing its dialog. */
    fun noteAsked(context: Context) {
      runCatching { File(context.noBackupFilesDir, ASKED_RECORD).createNewFile() }
    }
  }

  // ── Calendar reads ──

  override fun listCalendars(): String {
    requireRead()
    val projection = arrayOf(
      CalendarContract.Calendars._ID,
      CalendarContract.Calendars.CALENDAR_DISPLAY_NAME,
      CalendarContract.Calendars.CALENDAR_COLOR,
      CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL,
      // Which device account the calendar belongs to. Not shown unless it
      // DISAMBIGUATES — see below.
      CalendarContract.Calendars.ACCOUNT_NAME,
    )
    // No selection, deliberately: every account the provider exposes, of every
    // type. A phone with two Google accounts should yield both. Where it does
    // not, the calendars are not being shared with this device at all — either
    // the account's calendar sync is off, or Google Calendar's own
    // "share Google Calendar data with other apps" toggle is. Neither is
    // visible to us: an account withheld that way is indistinguishable from an
    // account with no calendars, and there is no API to detect or request it.
    val rows = mutableListOf<JSONObject>()
    val accounts = mutableSetOf<String>()
    context.contentResolver.query(
      CalendarContract.Calendars.CONTENT_URI, projection, null, null, null,
    )?.use { cursor ->
      while (cursor.moveToNext()) {
        val account = cursor.getString(4) ?: ""
        if (account.isNotEmpty()) accounts.add(account)
        val obj = JSONObject()
        obj.put("id", cursor.getLong(0).toString())
        obj.put("name", cursor.getString(1) ?: "")
        obj.put("account", account)
        obj.put(
          "read_only",
          cursor.getInt(3) < CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR,
        )
        if (!cursor.isNull(2)) obj.put("color_hex", hexColor(cursor.getInt(2)))
        // EVENT_END_TIMEZONE: an event's end keeps a zone of its own
        // (DESIGN-event-time-zone.md, T8; shared/contracts/deviceEventZones.json).
        obj.put("end_zone", true)
        obj.put("zone_names", JSONArray(zoneNames))
        rows.add(obj)
      }
    }
    // The account is appended to the name ONLY when more than one is present.
    // Two accounts routinely carry identically named calendars — "Events",
    // "Birthdays" — and a list of duplicates is unusable, especially read
    // aloud. With a single account the same suffix would be noise on every
    // row, so it is left off: the name earns its length or it does not appear.
    val out = JSONArray()
    for (obj in rows) {
      if (accounts.size > 1) {
        val account = obj.optString("account", "")
        if (account.isNotEmpty()) {
          obj.put("name", "${obj.optString("name", "")} ($account)")
        }
      }
      obj.remove("account")
      out.put(obj)
    }
    return out.toString()
  }

  override fun getEvents(calendarId: String, start: String, end: String): String {
    requireRead()
    val startMs = parseInstant(start)
    val endMs = parseInstant(end)
    val builder = CalendarContract.Instances.CONTENT_URI.buildUpon()
    ContentUris.appendId(builder, startMs)
    ContentUris.appendId(builder, endMs)
    val dates = mutableListOf<JSONObject>()
    val series = mutableMapOf<Long, JSONObject>()
    // The Instances table is already recurrence-expanded for the window (the
    // CalendarProvider analogue of EventKit's predicate fetch).
    queryInstances(builder.build(), calendarId)?.use { cursor ->
      while (cursor.moveToNext()) {
        val row = Row(cursor)
        val begin = cursor.getLong(cursor.getColumnIndexOrThrow(CalendarContract.Instances.BEGIN))
        val end = cursor.getLong(cursor.getColumnIndexOrThrow(CalendarContract.Instances.END))
        val id = row.long(CalendarContract.Instances.EVENT_ID) ?: continue
        val date = event(row, "$id#${begin / 1000}", calendarId, begin, end)
        if (row.repeats) {
          series.getOrPut(id) { seriesOf(row, id, calendarId) }
          put(date, id, slot = if (row.allDay) deviceMidnight(begin) else begin)
        } else {
          row.dateOf?.let { put(date, it.series, it.slot) }
        }
        dates.add(date)
      }
    }
    // A window may hold nothing of a series but a date that was changed on its own.
    val unread = dates.filter { it.has("series") }.map { it.getString("series").toLong() }
    for (id in unread.toSet() - series.keys) {
      readRow(id) { if (it.repeats) series[id] = seriesOf(it, id, calendarId) }
    }
    return JSONArray(series.values + dates).toString()
  }

  /**
   * The window's instances. The Instances view carries every Events column, the zones and the
   * rule among them; should a provider refuse them all the same (unmeasured: a projection map
   * refuses a column with an IllegalArgumentException, SQLite itself with an SQLiteException),
   * the rows are read without. The Rust adapter then writes no zone either (A1), and each date
   * stands for itself: a calendar read without them, never a calendar not read.
   */
  private fun queryInstances(uri: Uri, calendarId: String): Cursor? {
    val selection = "${CalendarContract.Instances.CALENDAR_ID} = ?"
    val args = arrayOf(calendarId)
    val plain = arrayOf(
      CalendarContract.Instances.EVENT_ID,
      CalendarContract.Instances.TITLE,
      CalendarContract.Instances.DESCRIPTION,
      CalendarContract.Instances.EVENT_LOCATION,
      CalendarContract.Instances.BEGIN,
      CalendarContract.Instances.END,
      CalendarContract.Instances.ALL_DAY,
    )
    fun readPlain(refusal: RuntimeException): Cursor? {
      Log.w(TAG, "the calendar provider refused columns; reading without them", refusal)
      return context.contentResolver.query(uri, plain, selection, args, null)
    }
    return try {
      context.contentResolver.query(uri, (plain + ROW).distinct().toTypedArray(), selection, args, null)
    } catch (e: IllegalArgumentException) {
      readPlain(e)
    } catch (e: SQLiteException) {
      readPlain(e)
    }
  }

  /**
   * One series with the dates that were changed on their own and those that are deleted. The
   * others are where its rule has them.
   */
  override fun getSeries(calendarId: String, series: String): String {
    requireRead()
    val whole = JSONObject()
    val found = series.toLongOrNull()?.let { id ->
      readRow(id) {
        if (!it.repeats) return@readRow false
        whole.put("series", seriesOf(it, id, calendarId))
        whole.put("exdate", it.text(CalendarContract.Events.EXDATE))
        true
      }
    }
    if (found != true) throw DeviceCalException.Outdated("the series is gone")
    val dates = JSONArray()
    val deleted = JSONArray()
    for (id in rowsOf(series.toLong())) {
      readRow(id) { row ->
        val of = row.dateOf ?: return@readRow
        if (row.isCancelled) {
          deleted.put(iso(of.slot))
          return@readRow
        }
        val date = event(row, "$id#${row.start / 1000}", calendarId, row.start, row.end)
        put(date, of.series, of.slot)
        dates.put(date.put("detached", true))
      }
    }
    return whole.put("dates", dates).put("deleted", deleted).toString()
  }

  // ── Calendar writes ──

  override fun createEvent(calendarId: String, eventJson: String): String {
    requireWrite()
    val write = JSONObject(eventJson)
    val values = ContentValues()
    values.put(CalendarContract.Events.CALENDAR_ID, calendarId.toLong())
    applyTexts(write, values)
    applyTimes(write, values, creating = true)
    write.optJSONObject("repeat")?.let { applyRepeat(it, values) }
    val uri = storing(write) {
      context.contentResolver.insert(CalendarContract.Events.CONTENT_URI, values)
    } ?: throw DeviceCalException.Backend("insert event failed")
    return readEventById(ContentUris.parseId(uri), calendarId)
  }

  override fun updateEvent(eventJson: String): String {
    requireWrite()
    val write = JSONObject(eventJson)
    val calendarId = write.getString("calendar_id")
    val target = target(write) ?: throw DeviceCalException.Outdated("the event is gone")
    val values = ContentValues()
    applyTexts(write, values)
    when (target) {
      is Target.Series -> updateSeries(target.row, write, values)
      is Target.Single -> {
        applyTimes(write, values, creating = false)
        write.optJSONObject("repeat")?.let {
          if (target.row.dateOf != null) {
            throw DeviceCalException.OccurrenceNotWritable("date-repeats")
          }
          applyRepeat(it, values)
        }
        storing(write) { context.contentResolver.update(target.row.uri, values, null, null) }
      }
      is Target.Date -> {
        if (!write.isNull("repeat")) throw DeviceCalException.OccurrenceNotWritable("date-repeats")
        applyTimes(write, values, creating = false)
        return readEventById(writeDate(target, values), calendarId)
      }
    }
    return readEventById(target.row.id, calendarId)
  }

  override fun deleteEvent(reference: String) {
    requireWrite()
    val target = target(JSONObject(reference)) ?: return // Already gone — idempotent.
    val cancelled = ContentValues()
    cancelled.put(CalendarContract.Events.STATUS, CalendarContract.Events.STATUS_CANCELED)
    when {
      target is Target.Date && target.row.isSynced -> writeException(target, cancelled)
      target is Target.Date -> takeOut(target)
      // Deleted, it would give the series its own occurrence back.
      target.row.dateOf != null ->
        context.contentResolver.update(target.row.uri, cancelled, null, null)
      // The provider deletes the changed dates of a series alone that were never synced.
      else -> apply(rowsOf(target.row.id).map(::uriOf).plus(target.row.uri).map { uri ->
        ContentProviderOperation.newDelete(uri).build()
      })
    }
  }

  /**
   * The whole series, or what is left of it where it no longer repeats.
   *
   * The provider lays a series out anew only for a write that names its start, and by the rule
   * that write names: without one the series is a single event to it. So every write that
   * changes the times or the rule has both ([StoredRow.putTimes], [StoredRow.putRule]).
   */
  private fun updateSeries(series: StoredRow, write: JSONObject, values: ContentValues) {
    val repeat = write.optJSONObject("repeat")
    val isMoved = !write.isNull("start")
    if (isMoved) {
      applyTimes(write, values, creating = false)
      // They name the dates as they were. The Rust adapter deletes those again it still has.
      values.putNull(CalendarContract.Events.EXDATE)
    } else if (repeat != null) {
      series.putTimes(values)
    }
    when {
      repeat != null -> applyRepeat(repeat, values)
      isMoved -> {
        series.putRule(values)
        asDuration(values)
      }
    }
    val ends = repeat?.getString("change") == "clear"
    if (ends) values.putNull(CalendarContract.Events.EXDATE)
    val dropped = write.optJSONArray("dropped") ?: JSONArray()
    val slots = (0 until dropped.length()).map { parseInstant(dropped.getString(it)) }.toSet()
    val gone = rowsOf(series.id).filter { id ->
      readRow(id) { row ->
        ends || (row.dateOf?.slot in slots)
      } == true
    }
    val writes = gone.map { ContentProviderOperation.newDelete(uriOf(it)).build() } +
      ContentProviderOperation.newUpdate(series.uri).withValues(values).build()
    storing(write) { apply(writes) }
  }

  /** What a repeat means for a row whose start and end are in [values]. */
  private fun applyRepeat(repeat: JSONObject, values: ContentValues) {
    if (repeat.getString("change") == "clear") {
      values.putNull(CalendarContract.Events.RRULE)
      values.putNull(CalendarContract.Events.DURATION)
      return
    }
    // A day, or an instant: the last one it may fall on.
    val until = if (repeat.isNull("until")) null else repeat.getString("until")
    val end = when {
      until == null -> ""
      until.length == 10 -> ";UNTIL=" + until.replace("-", "")
      else -> ";UNTIL=" + stamp(parseInstant(until))
    }
    values.put(CalendarContract.Events.RRULE, repeat.getString("rrule") + end)
    asDuration(values)
  }

  /** A series, and an exception on its way in, name how long they are instead of their end. */
  private fun asDuration(values: ContentValues) {
    val millis = values.getAsLong(CalendarContract.Events.DTEND) -
      values.getAsLong(CalendarContract.Events.DTSTART)
    values.putNull(CalendarContract.Events.DTEND)
    values.put(CalendarContract.Events.DURATION, "P${millis / 1000}S")
  }

  /** The provider refuses a rule it cannot read with an exception of its own. */
  private fun <T> storing(write: JSONObject, store: () -> T): T =
    try {
      store()
    } catch (e: IllegalArgumentException) {
      if (write.isNull("repeat")) throw e
      Log.w(TAG, "the calendar provider refused a rule", e)
      throw DeviceCalException.RuleNotStorable("provider-refused")
    }

  /** All of them or none. */
  private fun apply(writes: List<ContentProviderOperation>) {
    context.contentResolver.applyBatch(CalendarContract.AUTHORITY, ArrayList(writes))
  }

  /** What a reference of the Rust adapter names. */
  private sealed interface Target {
    val row: StoredRow

    /** A row that is one event: one that stands for itself, or a date changed before. */
    class Single(override val row: StoredRow) : Target

    /** The date the series [row] makes at [millis], as the provider stores its times. */
    class Date(override val row: StoredRow, val millis: Long) : Target

    class Series(override val row: StoredRow) : Target
  }

  /** `null` where it is gone. */
  private fun target(reference: JSONObject): Target? {
    if (reference.isNull("series")) {
      // A date of a series that is not told as one has the id of an event of its own.
      val id = reference.getString("id")
      val row = id.substringBefore("#").toLongOrNull()?.let(::storedRow) ?: return null
      if (!row.repeats) return Target.Single(row)
      val start = id.substringAfter("#", "").toLongOrNull()
        ?: throw DeviceCalException.OccurrenceNotWritable("no-occurrence")
      return Target.Date(row, start * 1000)
    }
    val series = reference.getString("series").toLongOrNull()?.let(::storedRow) ?: return null
    if (!series.repeats) return null
    if (reference.isNull("slot")) return Target.Series(series)
    val slot = parseInstant(reference.getString("slot"))
    for (id in rowsOf(series.id)) {
      val (isIt, isCancelled) =
        readRow(id) { Pair(it.dateOf?.slot == slot, it.isCancelled) } ?: continue
      if (isIt) return if (isCancelled) null else storedRow(id)?.let { Target.Single(it) }
    }
    return Target.Date(series, if (series.allDay) utcMidnight(slot) else slot)
  }

  /** What the provider stores of an event. */
  private class StoredRow(
    val id: Long,
    /** A series: every occurrence that is not an exception has this row. */
    val repeats: Boolean,
    val dateOf: DateOf?,
    val isSynced: Boolean,
    val allDay: Boolean,
    val start: Long,
    val end: Long,
    val zone: String?,
    val endZone: String?,
    val rrule: String?,
    val rdate: String?,
    val exdate: String?,
  ) {
    val uri: Uri = uriOf(id)

    /**
     * The times as they are, for a write the provider lays the event out anew for. It looks at
     * that write alone: one without ALL_DAY has hours to it.
     */
    fun putTimes(values: ContentValues) {
      values.put(CalendarContract.Events.DTSTART, start)
      values.put(CalendarContract.Events.DTEND, end)
      values.put(CalendarContract.Events.ALL_DAY, if (allDay) 1 else 0)
      values.put(CalendarContract.Events.EVENT_TIMEZONE, zone ?: "UTC")
    }

    /** The rule as it is, for a write the provider lays the series out anew for. */
    fun putRule(values: ContentValues) {
      values.put(CalendarContract.Events.RRULE, rrule)
      values.put(CalendarContract.Events.RDATE, rdate)
    }
  }

  private fun storedRow(id: Long): StoredRow? = readRow(id) { row ->
    // A deleted occurrence keeps its row for good.
    if (row.isCancelled && row.dateOf != null) return@readRow null
    StoredRow(
      id, row.repeats, row.dateOf, row.text(CalendarContract.Events._SYNC_ID) != null,
      row.allDay, row.start, row.end, row.text(CalendarContract.Events.EVENT_TIMEZONE),
      row.text(CalendarContract.Events.EVENT_END_TIMEZONE),
      row.text(CalendarContract.Events.RRULE), row.text(CalendarContract.Events.RDATE),
      row.text(CalendarContract.Events.EXDATE),
    )
  }

  /**
   * Whether the series still makes an occurrence at [millis]. The provider does not ask: one
   * that was moved meanwhile would get another beside it, and a deleted one would stay.
   */
  private fun occursAt(seriesId: Long, millis: Long): Boolean {
    val range = CalendarContract.Instances.CONTENT_URI.buildUpon()
    ContentUris.appendId(range, millis)
    ContentUris.appendId(range, millis)
    return context.contentResolver.query(
      range.build(),
      arrayOf(CalendarContract.Instances._ID),
      "${CalendarContract.Instances.EVENT_ID} = ? AND ${CalendarContract.Instances.BEGIN} = ?",
      arrayOf(seriesId.toString(), millis.toString()),
      null,
    )?.use { it.count > 0 } ?: false
  }

  private fun requireOccurrence(date: Target.Date) {
    if (!occursAt(date.row.id, date.millis)) {
      throw DeviceCalException.Outdated("no occurrence there any more")
    }
  }

  /** Writes [values] to a date nobody changed so far, and returns the row that has it now. */
  private fun writeDate(date: Target.Date, values: ContentValues): Long {
    if (date.row.isSynced) {
      asDuration(values)
      values.remove(CalendarContract.Events.DTEND)
      return writeException(date, values)
    }
    requireOccurrence(date)
    val own = ContentValues(values)
    own.put(CalendarContract.Events.CALENDAR_ID, calendarOf(date.row.id))
    if (own.getAsString(CalendarContract.Events.EVENT_TIMEZONE) == null) {
      own.put(CalendarContract.Events.EVENT_TIMEZONE, date.row.zone ?: "UTC")
    }
    if (!own.containsKey(CalendarContract.Events.EVENT_END_TIMEZONE)) {
      own.put(CalendarContract.Events.EVENT_END_TIMEZONE, date.row.endZone)
    }
    // An exception the provider makes has these of its series.
    own.putAll(ownLook(date.row.id))
    val writes = arrayListOf(
      ContentProviderOperation.newInsert(CalendarContract.Events.CONTENT_URI)
        .withValues(own).build(),
      withoutDate(date),
    )
    for (reminder in rowsAt(CalendarContract.Reminders.CONTENT_URI, REMINDER, date.row.id)) {
      writes += ContentProviderOperation.newInsert(CalendarContract.Reminders.CONTENT_URI)
        .withValues(reminder)
        .withValueBackReference(CalendarContract.Reminders.EVENT_ID, 0).build()
    }
    for (guest in rowsAt(CalendarContract.Attendees.CONTENT_URI, ATTENDEE, date.row.id)) {
      writes += ContentProviderOperation.newInsert(CalendarContract.Attendees.CONTENT_URI)
        .withValues(guest)
        .withValueBackReference(CalendarContract.Attendees.EVENT_ID, 0).build()
    }
    val made = context.contentResolver.applyBatch(CalendarContract.AUTHORITY, writes)
    return ContentUris.parseId(
      made[0].uri ?: throw DeviceCalException.Backend("insert event failed"),
    )
  }

  /** Its colour, and how it shows to others. */
  private fun ownLook(id: Long): ContentValues {
    val look = ContentValues()
    context.contentResolver.query(uriOf(id), LOOK, null, null, null)?.use {
      if (it.moveToFirst()) DatabaseUtils.cursorRowToContentValues(it, look)
    }
    for (column in LOOK) if (look.get(column) == null) look.remove(column)
    // The provider finds the colour of a key itself.
    if (look.containsKey(CalendarContract.Events.EVENT_COLOR_KEY)) {
      look.remove(CalendarContract.Events.EVENT_COLOR)
    }
    return look
  }

  /** The [columns] of what the event [id] has in the table [uri]: its reminders, its guests. */
  private fun rowsAt(uri: Uri, columns: Array<String>, id: Long): List<ContentValues> {
    val rows = mutableListOf<ContentValues>()
    context.contentResolver.query(
      uri, columns, "${CalendarContract.Reminders.EVENT_ID} = ?", arrayOf(id.toString()), null,
    )?.use {
      while (it.moveToNext()) {
        rows += ContentValues().also { row -> DatabaseUtils.cursorRowToContentValues(it, row) }
      }
    }
    return rows
  }

  private fun calendarOf(id: Long): Long =
    readRow(id) { it.long(CalendarContract.Events.CALENDAR_ID) }
      ?: throw DeviceCalException.Outdated("the event is gone")

  private fun takeOut(date: Target.Date) {
    // Already gone — idempotent.
    if (date.row.exdate.orEmpty().lines().any { it == stamp(date.millis) }) return
    requireOccurrence(date)
    apply(listOf(withoutDate(date)))
  }

  /** The series without [date]. Its start, length and rule go along, for it to be laid out anew. */
  private fun withoutDate(date: Target.Date): ContentProviderOperation {
    val values = ContentValues()
    val before = date.row.exdate?.let { "$it\n" } ?: ""
    values.put(CalendarContract.Events.EXDATE, before + stamp(date.millis))
    date.row.putTimes(values)
    date.row.putRule(values)
    asDuration(values)
    return ContentProviderOperation.newUpdate(date.row.uri).withValues(values).build()
  }

  /** Gives [date] a row of its own with [values], and returns its id. */
  private fun writeException(date: Target.Date, values: ContentValues): Long {
    requireOccurrence(date)
    values.put(CalendarContract.Events.ORIGINAL_INSTANCE_TIME, date.millis)
    val uri = ContentUris.withAppendedId(
      CalendarContract.Events.CONTENT_EXCEPTION_URI, date.row.id,
    )
    // A series of single dates (RDATE alone) takes none, for one.
    val made = context.contentResolver.insert(uri, values)
      ?: throw DeviceCalException.OccurrenceNotWritable("provider-refused")
    return ContentUris.parseId(made)
  }

  // ── Reminders: unsupported on Android (no system reminders app) ──

  override fun listReminderLists(): String = "[]"
  override fun getReminders(listId: String): String = "[]"
  override fun createReminder(listId: String, taskJson: String): String =
    throw DeviceCalException.Unavailable()
  override fun updateReminder(taskJson: String): String =
    throw DeviceCalException.Unavailable()
  override fun deleteReminder(taskId: String) {
    throw DeviceCalException.Unavailable()
  }

  // ── Helpers ──

  private fun applyTexts(write: JSONObject, values: ContentValues) {
    values.put(CalendarContract.Events.TITLE, write.getString("title"))
    // What is not sent was cleared.
    val text = { key: String -> if (write.isNull(key)) null else write.getString(key) }
    values.put(CalendarContract.Events.DESCRIPTION, text("description"))
    values.put(CalendarContract.Events.EVENT_LOCATION, text("location"))
  }

  private fun applyTimes(write: JSONObject, values: ContentValues, creating: Boolean) {
    val allDay = write.optBoolean("all_day", false)
    val edge = { key: String ->
      parseInstant(write.getString(key)).let { if (allDay) utcMidnight(it) else it }
    }
    values.put(CalendarContract.Events.DTSTART, edge("start"))
    values.put(CalendarContract.Events.DTEND, edge("end"))
    values.put(CalendarContract.Events.ALL_DAY, if (allDay) 1 else 0)
    applyZones(write, values, allDay, creating)
  }

  /**
   * The zones the Rust adapter decided (DESIGN-event-time-zone.md, 3e). An
   * all-day event is stored in UTC, as CalendarProvider asks, and has no end
   * zone: all-day has no zone (46a). A timed edge takes the zone sent where
   * Android lists that name; an edge sent without one, or with a name Android
   * does not list, keeps the zone the row stores, since nothing proves a zone
   * removed (A1). A new row without a start zone Android lists gets UTC
   * there, as the provider asks; beside a start it lists, an end without one
   * gets UTC too, since left empty it would read back as the start's.
   * Otherwise the end stays empty and reads as the start's, as before 3e.
   * The Rust adapter logs every zone the answer does not carry (F3).
   */
  private fun applyZones(
    write: JSONObject,
    values: ContentValues,
    allDay: Boolean,
    creating: Boolean,
  ) {
    if (allDay) {
      values.put(CalendarContract.Events.EVENT_TIMEZONE, "UTC")
      values.putNull(CalendarContract.Events.EVENT_END_TIMEZONE)
      return
    }
    val start = listedZone(write, "tzid")
    when {
      start != null -> values.put(CalendarContract.Events.EVENT_TIMEZONE, start)
      creating -> values.put(CalendarContract.Events.EVENT_TIMEZONE, "UTC")
    }
    val end = listedZone(write, "end_tzid")
    when {
      end != null -> values.put(CalendarContract.Events.EVENT_END_TIMEZONE, end)
      creating && start != null ->
        values.put(CalendarContract.Events.EVENT_END_TIMEZONE, "UTC")
    }
  }

  /** The zone a write names under [key], where Android lists it, exactly as
   *  written: the rule runs in Rust, which never sends a blank name, and a
   *  name with spaces is refused here as on the iPhone. A JSON null is
   *  checked first: org.json's `optString` turns it into the text "null". */
  private fun listedZone(write: JSONObject, key: String): String? {
    if (!write.has(key) || write.isNull(key)) return null
    val name = write.optString(key, "")
    return name.takeIf { it.isNotEmpty() && it in listedZones }
  }

  /** A date of a series as the provider has it: changed on its own, or cancelled. */
  private class DateOf(val series: Long, val slot: Long)

  /** The row of an event under a cursor, whether the events or their instances are read. */
  private inner class Row(private val cursor: Cursor) {
    private fun <T> read(column: String, value: (Int) -> T): T? {
      val at = cursor.getColumnIndex(column)
      return if (at < 0 || cursor.isNull(at)) null else value(at)
    }

    fun text(column: String): String? = read(column, cursor::getString)?.ifEmpty { null }
    fun long(column: String): Long? = read(column, cursor::getLong)

    val repeats = text(CalendarContract.Events.RRULE) != null ||
      text(CalendarContract.Events.RDATE) != null
    val allDay = long(CalendarContract.Events.ALL_DAY) == 1L
    val isCancelled = long(CalendarContract.Events.STATUS) ==
      CalendarContract.Events.STATUS_CANCELED.toLong()

    /** As the provider stores them: days in UTC. */
    val start = long(CalendarContract.Events.DTSTART) ?: 0
    val end = text(CalendarContract.Events.DURATION)?.let { start + millisOf(it) }
      ?: long(CalendarContract.Events.DTEND) ?: start

    /**
     * Without the sync id of the series the provider takes the row for an event like any other,
     * and the date the series makes stands beside it.
     */
    val dateOf: DateOf? = if (text(CalendarContract.Events.ORIGINAL_SYNC_ID) == null) null else {
      val series = long(CalendarContract.Events.ORIGINAL_ID)
      val slot = long(CalendarContract.Events.ORIGINAL_INSTANCE_TIME)
      val isOfDays = long(CalendarContract.Events.ORIGINAL_ALL_DAY) == 1L
      if (series == null || slot == null) null
      else DateOf(series, if (isOfDays) deviceMidnight(slot) else slot)
    }
  }

  /** What [read] makes of the row of the event [id], `null` where it is gone. */
  private fun <T> readRow(id: Long, read: (Row) -> T): T? =
    context.contentResolver.query(uriOf(id), ROW, null, null, null)?.use { cursor ->
      // A deleted event keeps its row until it is synced.
      val deleted = cursor.getColumnIndexOrThrow(CalendarContract.Events.DELETED)
      if (!cursor.moveToFirst() || cursor.getInt(deleted) != 0) null else read(Row(cursor))
    }

  /** The rows of the dates of a series that were changed on their own or cancelled. */
  private fun rowsOf(series: Long): List<Long> {
    val ids = mutableListOf<Long>()
    context.contentResolver.query(
      CalendarContract.Events.CONTENT_URI,
      arrayOf(CalendarContract.Events._ID),
      "${CalendarContract.Events.ORIGINAL_ID} = ? AND ${CalendarContract.Events.DELETED} = 0",
      arrayOf(series.toString()),
      null,
    )?.use { while (it.moveToNext()) ids.add(it.getLong(0)) }
    return ids
  }

  private fun event(row: Row, id: String, calendarId: String, start: Long, end: Long): JSONObject {
    val event = JSONObject()
      .put("id", id)
      .put("calendar_id", calendarId)
      .put("title", row.text(CalendarContract.Events.TITLE) ?: "")
      // What is null leaves no key.
      .put("description", row.text(CalendarContract.Events.DESCRIPTION))
      .put("location", row.text(CalendarContract.Events.EVENT_LOCATION))
      .put("tzid", row.text(CalendarContract.Events.EVENT_TIMEZONE))
      .put("end_tzid", row.text(CalendarContract.Events.EVENT_END_TIMEZONE))
    putTimes(event, start, end, row.allDay)
    return event
  }

  private fun seriesOf(row: Row, id: Long, calendarId: String): JSONObject {
    val repeats = JSONObject()
      .put("rrule", row.text(CalendarContract.Events.RRULE))
      .put("rdate", row.text(CalendarContract.Events.RDATE))
      .put("exrule", row.text(CalendarContract.Events.EXRULE))
    return event(row, id.toString(), calendarId, row.start, row.end).put("repeats", repeats)
  }

  private fun put(date: JSONObject, series: Long, slot: Long) {
    date.put("series", series.toString()).put("slot", iso(slot))
  }

  /** What the provider made of a write: the host keeps it, and hands it to the editor. */
  private fun readEventById(id: Long, calendarId: String): String =
    readRow(id) { row ->
      if (row.repeats) return@readRow seriesOf(row, id, calendarId)
      val event = event(row, "$id#${row.start / 1000}", calendarId, row.start, row.end)
      row.dateOf?.let { put(event, it.series, it.slot) }
      event
    }?.toString() ?: throw DeviceCalException.Backend("event $id not found after write")

  private fun hasReadPermission(): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALENDAR) ==
      PackageManager.PERMISSION_GRANTED

  private fun hasWritePermission(): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_CALENDAR) ==
      PackageManager.PERMISSION_GRANTED

  private fun requireRead() {
    if (!hasReadPermission()) throw DeviceCalException.PermissionDenied()
  }

  private fun requireWrite() {
    if (!hasWritePermission()) throw DeviceCalException.PermissionDenied()
  }

  private fun putTimes(obj: JSONObject, start: Long, end: Long, allDay: Boolean) {
    obj.put("start", iso(if (allDay) deviceMidnight(start) else start))
    obj.put("end", iso(if (allDay) deviceMidnight(end) else end))
    obj.put("all_day", allDay)
  }

  /** The midnight on this device of a day the provider stores as midnight in UTC. */
  private fun deviceMidnight(utc: Long): Long =
    Instant.ofEpochMilli(utc).atZone(ZoneOffset.UTC).toLocalDate()
      .atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()

  /** The midnight in UTC of the day an instant has on this device. */
  private fun utcMidnight(instant: Long): Long =
    Instant.ofEpochMilli(instant).atZone(ZoneId.systemDefault()).toLocalDate()
      .atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()

  /** An RFC 2445 duration (`P3600S`, `P1D`, `PT1H30M`), as the provider keeps how long a
   *  series is. */
  private fun millisOf(duration: String): Long {
    val seconds = mapOf('W' to 604_800L, 'D' to 86_400L, 'H' to 3_600L, 'M' to 60L, 'S' to 1L)
    val parts = Regex("(\\d+)([WDHMS])").findAll(duration)
    return 1000 * parts.sumOf { it.groupValues[1].toLong() * seconds.getValue(it.value.last()) }
  }

  /** Epoch millis as the provider's rules and dates name an instant (`20260621T090000Z`). */
  private fun stamp(epochMillis: Long): String =
    STAMP.format(Instant.ofEpochMilli(epochMillis).atOffset(ZoneOffset.UTC))

  /** RFC-3339 → epoch millis. */
  private fun parseInstant(value: String): Long =
    try {
      Instant.parse(value).toEpochMilli()
    } catch (e: Exception) {
      throw DeviceCalException.Backend("invalid instant $value: ${e.message}")
    }

  /** Epoch millis → RFC-3339 (UTC, e.g. `2026-06-21T09:00:00Z`). */
  private fun iso(epochMillis: Long): String = Instant.ofEpochMilli(epochMillis).toString()

  /** CalendarProvider colour int (ARGB) → `#RRGGBB`. */
  private fun hexColor(argb: Int): String = String.format("#%06X", 0xFFFFFF and argb)
}
