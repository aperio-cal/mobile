import CoreGraphics
import EventKit
import Foundation

/// iOS implementation of the Rust `DeviceEventStoreBridge` foreign trait — the
/// platform half of the device-local calendar + reminders adapter
/// (adapter-device-calendar). It reaches the device's own EventKit store
/// (`EKEvent` / `EKReminder`); the Rust adapter maps the small intermediate JSON
/// it exchanges here onto the full `cal_core` types, exactly as `IosKeychain`
/// backs the `SecretStore` seam.
///
/// `requestAccess` runs the real OS permission prompt; `supportsReminders` is
/// `true`. Reads (P1/P2) emit the intermediate calendar/event/reminder shape;
/// writes (P3) decode the intermediate write shape, apply it to EventKit, and
/// return the resulting item (which round-trips through the tested Rust read
/// mapping). Marked `@unchecked Sendable` because it holds an `EKEventStore`
/// (not `Sendable`); every read and write holds `gate`'s read side while it
/// uses the store, a reset holds its write side, and no reset runs while a
/// permission request is pending.
final class IosDeviceEventStore: DeviceEventStoreBridge, @unchecked Sendable {
  /// The one EventKit store of this run (decision 186).
  ///
  /// Apple asks for one store per app. A store opened before the user granted
  /// access keeps seeing nothing, and on a phone Aperio was moved to the store
  /// opened at launch, before the start prompt. So the store used to be
  /// REPLACED whenever an entity had turned full since it was made. On the
  /// phone that made two new stores within a second of the start prompt
  /// (three in the run) and dropped the one that had just received the
  /// reminders grant; from then on
  /// iOS stated "never asked" for the reminders, and answered every later
  /// request with "granted" without a prompt, until Aperio was started anew.
  /// Apple's own step for data after a grant is `reset()` on the same store,
  /// so that is what happens now: after a granted request, and in `openStore`
  /// whenever an entity has turned full since the store last loaded (a grant
  /// in the iOS settings while Aperio kept running) or a catalog came back
  /// empty after that (`reloadOwed`). Never while a request is pending
  /// (`requestsPending`): the store receiving a grant is not disturbed.
  private let store = EKEventStore()
  /// Every call holds the read side while it uses `store`; `reload` takes the
  /// write side, so a reset never lands in the middle of a call.
  private let gate: UnsafeMutablePointer<pthread_rwlock_t> = {
    let gate = UnsafeMutablePointer<pthread_rwlock_t>.allocate(capacity: 1)
    pthread_rwlock_init(gate, nil)
    return gate
  }()
  /// Serialises the decision to reset, so one arrival of access resets once.
  private let loadLock = NSLock()
  /// Permission requests running on `store` now. Guarded by `loadLock`; while
  /// one runs, `openStore` resets nothing and leaves an owed reset owed, and
  /// the request resets the store itself once it is answered.
  private var requestsPending = 0
  /// The entities that were full when the store last loaded. Only raised:
  /// a grant cannot be taken back while Aperio runs (taking it back in the
  /// settings ends the app), so a later lower reading is no reason to reset.
  private var fullAtLoad = IosDeviceEventStore.fullAccessNow()
  private let grantLock = NSLock()
  /// The entities a request answered "granted" in this run, reported with the
  /// status (`granted_this_run`, decision 187). iOS has been seen stating
  /// "never asked" after granting; the core's rule
  /// (`os_access::settled_by_grant`) then goes by the grant. Never kept
  /// beyond the run.
  private var grantedThisRun = (events: false, reminders: false)
  private let owedLock = NSLock()
  /// A catalog came back empty after access arrived: the store did not load
  /// what the OS allows (`reset()` after a grant has been reported not to be
  /// enough every time), so the next call resets it once more before it
  /// reads. Once per arrival (`owedAllowed`): if a second reset does not help
  /// either, more would not, and a device with truly no lists would reset on
  /// every pass. Its own lock, because a call sets it while holding `gate`'s
  /// read side, and `loadLock` is held while waiting for that side to be free.
  private var reloadOwed = false
  private var owedAllowed = false

  deinit {
    pthread_rwlock_destroy(gate)
    gate.deallocate()
  }

  /// The store, reset first if access has arrived since it last loaded or a
  /// reset is owed, with `gate`'s read side held. Pair every call with
  /// `closeStore()`.
  private func openStore() -> EKEventStore {
    let now = Self.fullAccessNow()
    loadLock.lock()
    if requestsPending == 0 {
      let arrived =
        (now.events && !fullAtLoad.events) || (now.reminders && !fullAtLoad.reminders)
      let owed = takeReloadOwed()
      if arrived || owed {
        reload()
      }
      if arrived {
        allowOneOwedReload()
      }
      fullAtLoad = (fullAtLoad.events || now.events, fullAtLoad.reminders || now.reminders)
    }
    loadLock.unlock()
    pthread_rwlock_rdlock(gate)
    return store
  }

  private func closeStore() {
    pthread_rwlock_unlock(gate)
  }

  private func noteReloadOwed() {
    owedLock.lock()
    if owedAllowed {
      reloadOwed = true
      owedAllowed = false
    }
    owedLock.unlock()
  }

  private func allowOneOwedReload() {
    owedLock.lock()
    owedAllowed = true
    owedLock.unlock()
  }

  private func takeReloadOwed() -> Bool {
    owedLock.lock()
    let owed = reloadOwed
    reloadOwed = false
    owedLock.unlock()
    return owed
  }

  /// `reset()` with no call inside the store: the objects a call holds stay
  /// valid until it is done, and a call that starts afterwards sees the store
  /// as it loads anew. The caller holds `loadLock`.
  private func reload() {
    pthread_rwlock_wrlock(gate)
    store.reset()
    pthread_rwlock_unlock(gate)
  }

  private static func fullAccessNow() -> (events: Bool, reminders: Bool) {
    (accessToken(.event) == "full_access", accessToken(.reminder) == "full_access")
  }

  /// The OS's access state in the words the Rust side maps
  /// (`adapter_device_calendar::map_access_token`). By raw value, so one
  /// switch covers iOS 17 (`fullAccess`, `writeOnly`) and before (3 was
  /// `authorized`, full access in all but name).
  private static func accessToken(_ type: EKEntityType) -> String {
    let raw = EKEventStore.authorizationStatus(for: type).rawValue
    switch raw {
    case 0: return "not_determined"
    case 1: return "restricted"
    case 2: return "denied"
    case 3: return "full_access"
    case 4: return "write_only"
    default: return "unknown_\(raw)"
    }
  }

  /// What the OS allows right now, asking nobody, and what it granted in this
  /// run. The shape is pinned in `shared/contracts/deviceAccessStatus.json`.
  func accessStatus() -> String {
    grantLock.lock()
    let granted = grantedThisRun
    grantLock.unlock()
    let payload: [String: Any] = [
      "events": Self.accessToken(.event),
      "reminders": Self.accessToken(.reminder),
      "granted_this_run": ["events": granted.events, "reminders": granted.reminders],
    ]
    return (try? Self.encode(payload)) ?? "{}"
  }

  /// The UniFFI boundary is synchronous, but EventKit's permission API is
  /// completion-based — block on a semaphore until it answers (the documented
  /// "native side owns the async" pattern). `events`/`reminders` select which
  /// entity types to request; both must be granted for the call to return true.
  func requestAccess(events: Bool, reminders: Bool) throws -> Bool {
    var granted = true
    if events {
      granted = requestEntity(.event) && granted
    }
    if reminders {
      granted = requestEntity(.reminder) && granted
    }
    return granted
  }

  /// On the one store, outside `gate`: the prompt waits for the user, and
  /// reads must not wait for the prompt. Counted in `requestsPending`, so no
  /// reset lands on the store while it receives the answer.
  private func requestEntity(_ type: EKEntityType) -> Bool {
    loadLock.lock()
    requestsPending += 1
    loadLock.unlock()
    let semaphore = DispatchSemaphore(value: 0)
    var result = false
    let handler: EKEventStoreRequestAccessCompletionHandler = { ok, error in
      if let error {
        NSLog("Aperio: EventKit access request failed: \(error.localizedDescription)")
      }
      result = ok
      semaphore.signal()
    }
    if #available(iOS 17.0, *) {
      switch type {
      case .event:
        store.requestFullAccessToEvents(completion: handler)
      case .reminder:
        store.requestFullAccessToReminders(completion: handler)
      @unknown default:
        store.requestAccess(to: type, completion: handler)
      }
    } else {
      store.requestAccess(to: type, completion: handler)
    }
    semaphore.wait()
    if result {
      grantLock.lock()
      if type == .event { grantedThisRun.events = true }
      if type == .reminder { grantedThisRun.reminders = true }
      grantLock.unlock()
    }
    loadLock.lock()
    requestsPending -= 1
    if result {
      // Apple's step for data after a grant, on the store that received it.
      reload()
      allowOneOwedReload()
      fullAtLoad = (
        fullAtLoad.events || type == .event, fullAtLoad.reminders || type == .reminder
      )
    }
    loadLock.unlock()
    return result
  }

  func supportsReminders() -> Bool { true }

  /// Resolve a calendar/list identifier, giving the store ONE chance to
  /// finish loading its sources first. At cold launch
  /// `calendar(withIdentifier:)` can transiently return `nil` before the
  /// EKEventStore has loaded — treating that as "no such calendar → no
  /// items" poisoned the host's snapshot cache: the empty result replaced
  /// the warm rows and was stamped fresh, so the visible count collapsed
  /// until a later refresh repopulated it. `refreshSourcesIfNecessary()`
  /// nudges the load; a calendar that is STILL unresolvable afterwards is
  /// reported to the caller as an ERROR (the host then marks the container
  /// errored and keeps serving the cached rows) rather than as an empty
  /// collection. A genuinely removed calendar keeps erroring until the next
  /// listing refresh drops it from the catalog — after which nothing reads
  /// it anymore. Access is not the question here: the Rust adapter refuses
  /// before any call reaches this bridge unless the OS states full access, or
  /// states never asked for an entity it granted in this run.
  private func resolveCalendar(_ identifier: String, in store: EKEventStore) -> EKCalendar? {
    if let calendar = store.calendar(withIdentifier: identifier) {
      return calendar
    }
    store.refreshSourcesIfNecessary()
    return store.calendar(withIdentifier: identifier)
  }

  /// Enumerate an entity type's calendars, nudging a not-yet-loaded store
  /// once (see resolveCalendar): a transiently EMPTY catalog at cold launch
  /// would replace the cached listing with nothing — the device calendars
  /// vanish from the sidebar (and their events out of the day views) until
  /// the next refresh. `refreshSourcesIfNecessary` is NOT documented as a
  /// synchronous load barrier, so an empty catalog after the nudge is still
  /// ambiguous — and a granted-access device virtually always has at least
  /// one calendar / reminder list (iOS maintains defaults). Treat empty as
  /// an ERROR: the host marks the listing errored and KEEPS the cached
  /// catalog, and the next refresh retries; after access arrived, the first
  /// empty catalog also resets the store before the next call
  /// (`reloadOwed`). On the rare device with truly zero lists the retry just
  /// keeps an already-empty cache empty (plus a log line per pass) — the safe
  /// side of the trade. Without full access the catalog is empty too, which
  /// is why the Rust adapter asks first and never gets here then (a grant in
  /// this run counts as full, see `grantedThisRun`).
  private func loadedCalendars(
    for type: EKEntityType, in store: EKEventStore
  ) throws -> [EKCalendar] {
    let calendars = store.calendars(for: type)
    if !calendars.isEmpty {
      return calendars
    }
    store.refreshSourcesIfNecessary()
    let retried = store.calendars(for: type)
    if retried.isEmpty {
      // Only full access reaches here (the Rust adapter refuses every other
      // state first; a status stated as never asked after a grant in this
      // run counts as full), so an empty catalog is EventKit's own answer.
      // The state still rides along, read now, in case it changed meanwhile,
      // and after access arrived the next call resets the store first
      // (`reloadOwed`).
      noteReloadOwed()
      throw DeviceCalError.Backend(
        detail: "EventKit returned no calendars (authorization: \(Self.accessToken(type)))")
    }
    return retried
  }

  // ── Calendar reads (P1) ──

  /// The zone names Foundation knows, exactly as it spells them: the zones an
  /// event here can keep (DESIGN-event-time-zone.md, P2). Rust reads them into
  /// the calendar's zones and spells a create with them; the same list on every
  /// calendar row (shared/contracts/deviceEventZones.json).
  private static let zoneNames: [String] = TimeZone.knownTimeZoneIdentifiers

  func listCalendars() throws -> String {
    let store = openStore()
    defer { closeStore() }
    let payload: [[String: Any]] = try loadedCalendars(for: .event, in: store).map { cal in
      var dict: [String: Any] = [
        "id": cal.calendarIdentifier,
        "name": cal.title,
        "read_only": !cal.allowsContentModifications,
        // EventKit keeps one zone per event: no zone of its own at the end
        // (DESIGN-event-time-zone.md, T8; shared/contracts/deviceEventZones.json).
        "end_zone": false,
        "zone_names": Self.zoneNames,
      ]
      if let hex = Self.hexString(from: cal.cgColor) {
        dict["color_hex"] = hex
      }
      return dict
    }
    return try Self.encode(payload)
  }

  func getEvents(calendarId: String, start: String, end: String) throws -> String {
    let store = openStore()
    defer { closeStore() }
    guard let calendar = resolveCalendar(calendarId, in: store) else {
      // NOT "no events": an unresolvable identifier is an error, so the
      // host keeps its cached snapshot instead of replacing it with empty
      // (see resolveCalendar).
      throw DeviceCalError.Backend(
        detail: "calendar \(calendarId) not found in EventKit")
    }
    guard let startDate = Self.parseDate(start),
      let endDate = Self.parseDate(end)
    else {
      throw DeviceCalError.Backend(detail: "invalid event range: \(start)…\(end)")
    }
    let predicate = store.predicateForEvents(
      withStart: startDate, end: endDate, calendars: [calendar])
    // EventKit returns concrete (already-expanded) occurrences in the window.
    let dates = store.events(matching: predicate)
    var payload: [[String: Any]] = []
    for series in Set(dates.filter(Self.isOfSeries).map(Self.seriesId)) {
      if let first = Self.first(of: series, in: store, calendars: [calendar]) {
        payload.append(Self.seriesDict(first, calendarId: calendarId))
      }
    }
    payload += dates.map { Self.dateDict($0, calendarId: calendarId) }
    return try Self.encode(payload)
  }

  /// One series with every date it has, by what EventKit says nowhere which
  /// were deleted: up to four years from now, as far as one question reaches.
  func getSeries(calendarId: String, series: String) throws -> String {
    let store = openStore()
    defer { closeStore() }
    guard let calendar = resolveCalendar(calendarId, in: store) else {
      throw DeviceCalError.Backend(
        detail: "calendar \(calendarId) not found in EventKit")
    }
    guard let first = Self.first(of: series, in: store, calendars: [calendar]) else {
      throw DeviceCalError.Outdated(detail: "the series is gone")
    }
    let until = max(Date(), first.startDate).addingTimeInterval(Self.reach)
    // One that was changed may stand for a slot long before the first that was not.
    let dates = Self.dates(
      of: series, from: first.startDate.addingTimeInterval(-Self.reach), to: until, in: store,
      calendars: [calendar]
    ).filter { $0.isDetached || $0.startDate >= first.startDate }
    return try Self.encode([
      "series": Self.seriesDict(first, calendarId: calendarId),
      "dates": dates.map { date -> [String: Any] in
        var dict = Self.dateDict(date, calendarId: calendarId)
        dict["detached"] = date.isDetached
        return dict
      },
      "listed_until": Self.iso.string(from: until),
    ])
  }

  func zone() -> String { TimeZone.current.identifier }

  // ── The series of a calendar ──

  /// As long a span as EventKit answers for at once (four years), short of a
  /// day for the leap it may hold.
  private static let reach: TimeInterval = 4 * 365 * 24 * 60 * 60

  /// How far from its slot a date is looked for that was moved on its own.
  private static let around: TimeInterval = 60 * 24 * 60 * 60

  private static func isOfSeries(_ event: EKEvent) -> Bool {
    event.hasRecurrenceRules || event.isDetached
  }

  private static func baseId(_ event: EKEvent) -> String {
    event.eventIdentifier ?? event.calendarItemIdentifier
  }

  /// The identifier a series and its dates share. That of a date changed on its
  /// own says after it which one it was.
  private static func seriesId(_ event: EKEvent) -> String {
    let id = baseId(event)
    return id.range(of: "/RID=").map { String(id[..<$0.lowerBound]) } ?? id
  }

  /// The time the rule gives a date, wherever it stands by now.
  private static func slot(_ date: EKEvent) -> Date {
    guard date.isDetached, let was = date.occurrenceDate else { return date.startDate }
    return date.isAllDay ? Calendar.current.startOfDay(for: was) : was
  }

  /// The first date of a series that follows its rule, which is what the series
  /// is told and changed by. Of a series `event(withIdentifier:)` answers with
  /// the first occurrence, and Apple does not say what it does where that one
  /// was changed or deleted (TN3130): only one that is listed counts.
  private static func first(
    of series: String, in store: EKEventStore, calendars: [EKCalendar]?
  ) -> EKEvent? {
    guard let known = store.event(withIdentifier: series), let start = known.startDate else {
      return nil
    }
    let day: TimeInterval = 24 * 60 * 60
    for span in [day, reach] {
      let predicate = store.predicateForEvents(
        withStart: start.addingTimeInterval(-day), end: start.addingTimeInterval(span),
        calendars: calendars)
      let dates = store.events(matching: predicate).filter {
        seriesId($0) == series && $0.hasRecurrenceRules && !$0.isDetached
      }
      if let first = dates.min(by: { $0.startDate < $1.startDate }) { return first }
    }
    return nil
  }

  /// The dates of a series the rule has from `from` to `to`. One may have been
  /// moved by some weeks.
  private static func dates(
    of series: String, from: Date, to: Date, in store: EKEventStore, calendars: [EKCalendar]?
  ) -> [EKEvent] {
    var found: [Date: EKEvent] = [:]
    var start = from.addingTimeInterval(-around)
    let last = to.addingTimeInterval(around)
    while start < last {
      let end = min(start.addingTimeInterval(reach), last)
      let predicate = store.predicateForEvents(withStart: start, end: end, calendars: calendars)
      for date in store.events(matching: predicate) where seriesId(date) == series {
        found[slot(date)] = date
      }
      start = end
    }
    return found.filter { $0.key >= from && $0.key <= to }.sorted { $0.key < $1.key }
      .map { $0.value }
  }

  /// The date a series has at `slot` by its rule, none where it has none there
  /// any more.
  private static func date(
    of series: String, at slot: Date, in store: EKEventStore
  ) -> EKEvent? {
    let day: TimeInterval = 24 * 60 * 60
    for span in [day, reach / 2] {
      let predicate = store.predicateForEvents(
        withStart: slot.addingTimeInterval(-span), end: slot.addingTimeInterval(span),
        calendars: nil)
      let meant = store.events(matching: predicate).first {
        seriesId($0) == series && abs(Self.slot($0).timeIntervalSince(slot)) < 1
      }
      if let meant = meant { return meant }
    }
    return nil
  }

  /// Runs a write of several steps: what one that failed left undone in the
  /// store is not to go along with the next.
  private func atOnce<T>(_ write: (EKEventStore) throws -> T) throws -> T {
    let store = openStore()
    let written = Result { try write(store) }
    closeStore()
    if case .failure = written {
      loadLock.lock()
      if requestsPending == 0 { reload() }
      loadLock.unlock()
    }
    return try written.get()
  }

  private static func save(_ event: EKEvent, in store: EKEventStore) throws {
    do {
      // All of a series from its first date on.
      let span: EKSpan = event.hasRecurrenceRules && !event.isDetached ? .futureEvents : .thisEvent
      try store.save(event, span: span, commit: true)
    } catch {
      throw DeviceCalError.Backend(detail: "save event: \(error.localizedDescription)")
    }
  }

  private static func updateSeries(
    _ series: String, _ write: EventWrite, in store: EKEventStore
  ) throws -> [String: Any] {
    guard let first = Self.first(of: series, in: store, calendars: nil) else {
      throw DeviceCalError.Outdated(detail: "the series is gone")
    }
    for slot in write.dropped ?? [] {
      guard let slot = parseDate(slot), let date = Self.date(of: series, at: slot, in: store)
      else {
        continue
      }
      try remove(date, span: .thisEvent, in: store, commit: false)
    }
    try apply(write, to: first)
    do {
      try store.save(first, span: .futureEvents, commit: true)
    } catch {
      throw DeviceCalError.Backend(detail: "save series: \(error.localizedDescription)")
    }
    let calendarId = first.calendar.calendarIdentifier
    guard first.hasRecurrenceRules else {
      return dateDict(first, calendarId: calendarId)
    }
    let now = Self.first(of: seriesId(first), in: store, calendars: [first.calendar])
    return seriesDict(now ?? first, calendarId: calendarId)
  }

  /// All of a series, or with `from` what the rule has there and later: the first
  /// date nobody changed is among that.
  private static func deleteSeries(
    _ series: String, from: Date?, in store: EKEventStore
  ) throws {
    guard let known = store.event(withIdentifier: series), let start = known.startDate else {
      return  // Already gone — idempotent.
    }
    let calendars = known.calendar.map { [$0] }
    let until = max(Date(), start).addingTimeInterval(reach)
    let dates = Self.dates(
      of: series, from: from ?? start.addingTimeInterval(-reach), to: until, in: store,
      calendars: calendars)
    for date in dates where date.isDetached {
      try remove(date, span: .thisEvent, in: store, commit: false)
    }
    let rest = Self.first(of: series, in: store, calendars: calendars)
    if let rest = rest ?? (from == nil ? known : nil) {
      try remove(rest, span: .futureEvents, in: store, commit: false)
    }
    do {
      try store.commit()
    } catch {
      throw DeviceCalError.Backend(detail: "remove event: \(error.localizedDescription)")
    }
  }

  private static func remove(
    _ event: EKEvent, span: EKSpan, in store: EKEventStore, commit: Bool
  ) throws {
    do {
      try store.remove(event, span: span, commit: commit)
    } catch {
      throw DeviceCalError.Backend(detail: "remove event: \(error.localizedDescription)")
    }
  }

  // ── Reminders reads (P2) ──

  func listReminderLists() throws -> String {
    let store = openStore()
    defer { closeStore() }
    let payload: [[String: Any]] = try loadedCalendars(for: .reminder, in: store).map { list in
      var dict: [String: Any] = [
        "id": list.calendarIdentifier,
        "name": list.title,
        "read_only": !list.allowsContentModifications,
      ]
      if let hex = Self.hexString(from: list.cgColor) {
        dict["color_hex"] = hex
      }
      return dict
    }
    return try Self.encode(payload)
  }

  func getReminders(listId: String) throws -> String {
    let store = openStore()
    defer { closeStore() }
    guard let list = resolveCalendar(listId, in: store) else {
      // See getEvents: an unresolvable identifier must not read as an
      // empty list — that would clobber the cached snapshot.
      throw DeviceCalError.Backend(
        detail: "reminder list \(listId) not found in EventKit")
    }
    // fetchReminders is completion-based — block on a semaphore across the sync
    // FFI boundary (as for the permission request).
    let predicate = store.predicateForReminders(in: [list])
    let semaphore = DispatchSemaphore(value: 0)
    var fetched: [EKReminder] = []
    store.fetchReminders(matching: predicate) { reminders in
      fetched = reminders ?? []
      semaphore.signal()
    }
    semaphore.wait()
    let payload = fetched.map { Self.reminderDict($0, listId: listId) }
    return try Self.encode(payload)
  }

  // ── Calendar writes (P3) ──

  func createEvent(calendarId: String, eventJson: String) throws -> String {
    let store = openStore()
    defer { closeStore() }
    let write = try Self.decode(EventWrite.self, eventJson)
    guard let calendar = store.calendar(withIdentifier: write.calendarId) else {
      throw DeviceCalError.Backend(detail: "unknown calendar \(write.calendarId)")
    }
    let event = EKEvent(eventStore: store)
    event.calendar = calendar
    try Self.apply(write, to: event)
    try Self.save(event, in: store)
    return try Self.encode(Self.written(event))
  }

  func updateEvent(eventJson: String) throws -> String {
    let write = try Self.decode(EventWrite.self, eventJson)
    return try Self.encode(
      atOnce { store -> [String: Any] in
        if let series = write.series, write.slot == nil {
          return try Self.updateSeries(series, write, in: store)
        }
        guard let event = try Self.event(write.id, write.series, write.slot, in: store) else {
          throw DeviceCalError.Outdated(detail: "the event is gone")
        }
        let isDate = Self.isOfSeries(event)
        if isDate && write.repeat != nil {
          throw DeviceCalError.OccurrenceNotWritable(detail: "date-repeats")
        }
        try Self.apply(write, to: event)
        guard isDate else {
          try Self.save(event, in: store)
          return Self.written(event)
        }
        do {
          try store.save(event, span: .thisEvent, commit: true)
        } catch {
          throw DeviceCalError.Backend(detail: "save event: \(error.localizedDescription)")
        }
        var dict = Self.eventDict(event, calendarId: event.calendar.calendarIdentifier)
        // It is the date it was, whatever EventKit calls it from now on.
        if let series = write.series, let slot = write.slot {
          dict["series"] = series
          dict["slot"] = slot
        }
        return dict
      })
  }

  func deleteEvent(reference: String) throws {
    let what = try Self.decode(EventReference.self, reference)
    try atOnce { store in
      if let series = what.series, what.slot == nil || what.following == true {
        let from = what.slot.flatMap(Self.parseDate)
        if what.slot != nil && from == nil {
          throw DeviceCalError.Backend(detail: "a date at no time")
        }
        return try Self.deleteSeries(series, from: from, in: store)
      }
      guard let event = try Self.event(what.id, what.series, what.slot, in: store) else {
        // Already gone — delete is idempotent.
        return
      }
      try Self.remove(event, span: .thisEvent, in: store, commit: true)
    }
  }

  // ── Reminder writes (P3) ──

  func createReminder(listId: String, taskJson: String) throws -> String {
    let store = openStore()
    defer { closeStore() }
    let write = try Self.decode(ReminderWrite.self, taskJson)
    guard let list = store.calendar(withIdentifier: write.listId) else {
      throw DeviceCalError.Backend(detail: "unknown reminder list \(write.listId)")
    }
    let reminder = EKReminder(eventStore: store)
    reminder.calendar = list
    try Self.apply(write, to: reminder)
    do {
      try store.save(reminder, commit: true)
    } catch {
      throw DeviceCalError.Backend(detail: "save reminder: \(error.localizedDescription)")
    }
    return try Self.encode(Self.reminderDict(reminder, listId: list.calendarIdentifier))
  }

  func updateReminder(taskJson: String) throws -> String {
    let store = openStore()
    defer { closeStore() }
    let write = try Self.decode(ReminderWrite.self, taskJson)
    guard let id = write.id,
      let reminder = store.calendarItem(withIdentifier: id) as? EKReminder
    else {
      throw DeviceCalError.Backend(detail: "reminder not found for update")
    }
    try Self.apply(write, to: reminder)
    do {
      try store.save(reminder, commit: true)
    } catch {
      throw DeviceCalError.Backend(detail: "save reminder: \(error.localizedDescription)")
    }
    return try Self.encode(
      Self.reminderDict(reminder, listId: reminder.calendar.calendarIdentifier))
  }

  func deleteReminder(taskId: String) throws {
    let store = openStore()
    defer { closeStore() }
    guard let reminder = store.calendarItem(withIdentifier: taskId) as? EKReminder else {
      return  // Already gone — idempotent.
    }
    do {
      try store.remove(reminder, commit: true)
    } catch {
      throw DeviceCalError.Backend(detail: "remove reminder: \(error.localizedDescription)")
    }
  }

  // ── Write payloads (the small cal_core→native shape; snake_case) ──

  /// What a write or a deletion is of (`shared/contracts/deviceEventSeries.json`):
  /// an event, a date of a series, or a series.
  private struct EventReference: Decodable {
    let id: String?
    let series: String?
    let slot: String?
    let following: Bool?
  }

  private struct EventWrite: Decodable {
    let id: String?
    let series: String?
    let slot: String?
    let calendarId: String
    let title: String
    let description: String?
    let location: String?
    /// All three absent where a series keeps its times.
    let start: String?
    let end: String?
    let allDay: Bool?
    /// The start's zone, null where Aperio knows none (3e). `end_tzid` is not
    /// read: EventKit keeps one zone per event, and the Rust adapter logs an
    /// end it could not store (F3).
    let tzid: String?
    /// Absent where the rule stays as it is.
    let `repeat`: EventRepeatWrite?
    /// The slots of changed dates that go with the write.
    let dropped: [String]?
  }

  private struct EventRepeatWrite: Decodable {
    /// `clear` or `set`.
    let change: String
    /// Absent where EventKit cannot hold the rule.
    let fields: RuleWrite?
    /// The last day of a series of days, otherwise an instant.
    let until: String?
  }

  /// A rule as `cal_core::RuleFields` has it. A list nothing stands in is absent.
  private struct RuleWrite: Decodable {
    let frequency: String
    let interval: Int
    let months: [Int]?
    let weeks: [Int]?
    let yearDays: [Int]?
    let monthDays: [Int]?
    let weekdays: [String]?
    let positions: [Int]?
    let count: Int?
  }

  private struct ReminderWrite: Decodable {
    let id: String?
    let listId: String
    let title: String
    let description: String?
    let completed: Bool
    let priority: Int
    let dueDate: String?
    let dueTime: String?
    /// Absent where the repeat stays as it is.
    let `repeat`: RepeatWrite?
  }

  /// What becomes of a reminder's repeat. The Rust adapter decides, and sends
  /// only what EventKit can hold.
  private struct RepeatWrite: Decodable {
    /// `clear`, `end` (the rule ends otherwise, the rest of it stays) or `set`.
    let change: String
    let frequency: String?
    let interval: Int?
    /// Two letters each, as in an RRULE.
    let weekdays: [String]?
    let dayOfMonth: Int?
    /// Neither: the rule has no end.
    let count: Int?
    /// The last day, `YYYY-MM-DD`.
    let until: String?
  }

  private static func apply(_ write: EventWrite, to event: EKEvent) throws {
    event.title = write.title
    event.notes = write.description
    event.location = write.location
    if let repeats = write.repeat {
      event.recurrenceRules = try rules(repeats, now: event.recurrenceRules ?? [])
    }
    guard let from = write.start, let to = write.end, let allDay = write.allDay else { return }
    guard let start = iso.date(from: from), let end = iso.date(from: to) else {
      throw DeviceCalError.Backend(detail: "invalid event dates: \(from)…\(to)")
    }
    event.isAllDay = allDay
    // The zone before the dates, so they are set on the clock the event keeps
    // (the trap Exchange showed, decision 240). Only a zone this device knows,
    // and only where it changes. Never nil: without a zone from Aperio the
    // event keeps EventKit's, and a new one gets Apple's default (F6); a name
    // Foundation does not know leaves it as it is, too.
    if !allDay, let name = write.tzid, let zone = TimeZone(identifier: name),
      event.timeZone?.identifier != zone.identifier
    {
      event.timeZone = zone
    }
    event.startDate = start
    // Aperio ends an all-day event at the next midnight, EventKit at the last
    // second before it: the midnight might count as one more day.
    event.endDate = allDay && end > start ? end.addingTimeInterval(-1) : end
  }

  private static let frequencies: [String: EKRecurrenceFrequency] = [
    "daily": .daily, "weekly": .weekly, "monthly": .monthly, "yearly": .yearly,
  ]

  private static func rules(
    _ write: EventRepeatWrite, now: [EKRecurrenceRule]
  ) throws -> [EKRecurrenceRule]? {
    if write.change == "clear" { return nil }
    if write.change == "end" {
      // The rule stays as it is, and with it what EventKit takes from nobody: the first day
      // of its weeks.
      let end = try write.until.map(lastDate).map { EKRecurrenceEnd(end: $0) }
      for rule in now { rule.recurrenceEnd = end }
      return now
    }
    guard let fields = write.fields, let frequency = frequencies[fields.frequency] else {
      throw DeviceCalError.RuleNotStorable(detail: "no-such-rule")
    }
    let numbers = { (list: [Int]?) in list.map { $0.map { NSNumber(value: $0) } } }
    var end: EKRecurrenceEnd?
    if let count = fields.count {
      end = EKRecurrenceEnd(occurrenceCount: count)
    } else if let until = write.until {
      end = EKRecurrenceEnd(end: try lastDate(until))
    }
    return [
      EKRecurrenceRule(
        recurrenceWith: frequency,
        interval: fields.interval,
        daysOfTheWeek: try fields.weekdays.map { try $0.map(weekday) },
        daysOfTheMonth: numbers(fields.monthDays),
        monthsOfTheYear: numbers(fields.months),
        weeksOfTheYear: numbers(fields.weeks),
        daysOfTheYear: numbers(fields.yearDays),
        setPositions: numbers(fields.positions),
        end: end)
    ]
  }

  /// The calendar a day is named by here, whichever one the phone shows.
  private static var gregorian: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .current
    return calendar
  }

  /// The last moment a repeat may fall on: an instant, or a day, which counts whole.
  private static func lastDate(_ until: String) throws -> Date {
    let day = dueComponents(date: until, time: "23:59:59")
    guard let last = parseDate(until) ?? day.flatMap({ gregorian.date(from: $0) }) else {
      throw DeviceCalError.Backend(detail: "invalid end of a repeat \(until)")
    }
    return last
  }

  /// A weekday as an RRULE names it: `MO`, or `2MO` for the second Monday.
  private static func weekday(_ token: String) throws -> EKRecurrenceDayOfWeek {
    guard let day = weekdayTokens.first(where: { $0.value == token.suffix(2) })?.key else {
      throw DeviceCalError.Backend(detail: "unknown weekday \(token)")
    }
    return EKRecurrenceDayOfWeek(day, weekNumber: Int(token.dropLast(2)) ?? 0)
  }

  private static func apply(_ write: ReminderWrite, to reminder: EKReminder) throws {
    reminder.title = write.title
    reminder.notes = write.description
    reminder.isCompleted = write.completed
    reminder.priority = write.priority
    let due = dueComponents(date: write.dueDate, time: write.dueTime)
    reminder.dueDateComponents = due
    // Apple: "On iOS, Event Kit requires that a start date is set if the due
    // date is set." Aperio has been writing due-only and the saves went
    // through, so the requirement is not enforced at runtime — but a reminder
    // that contradicts its own store's documented shape is a bad thing to keep
    // producing, and the start is also what Apple's own grouping reads.
    //
    // The day, never a time: a start time would be a second clock Aperio does
    // not hold and the user never chose. And only when the reminder has NO
    // start yet — one set in Reminders or another client is that client's
    // statement about the task, and overwriting it with our due day would
    // silently move it.
    if let due = due, reminder.startDateComponents == nil {
      var start = DateComponents()
      start.year = due.year
      start.month = due.month
      start.day = due.day
      reminder.startDateComponents = start
    }
    if let change = write.repeat {
      try apply(change, to: reminder)
    }
  }

  private static func apply(_ write: RepeatWrite, to reminder: EKReminder) throws {
    switch write.change {
    case "clear":
      reminder.recurrenceRules = nil
    case "end":
      guard let rule = reminder.recurrenceRules?.first else {
        throw DeviceCalError.Backend(detail: "no repeat rule to end")
      }
      reminder.recurrenceRules = [
        EKRecurrenceRule(
          recurrenceWith: rule.frequency,
          interval: rule.interval,
          daysOfTheWeek: rule.daysOfTheWeek,
          daysOfTheMonth: rule.daysOfTheMonth,
          monthsOfTheYear: rule.monthsOfTheYear,
          weeksOfTheYear: rule.weeksOfTheYear,
          daysOfTheYear: rule.daysOfTheYear,
          setPositions: rule.setPositions,
          end: recurrenceEnd(write))
      ]
    case "set":
      guard let frequency = write.frequency.flatMap({ frequencies[$0] }) else {
        throw DeviceCalError.Backend(detail: "unknown repeat \(write.frequency ?? "")")
      }
      let weekdays = write.weekdays?.compactMap { token in
        weekdayTokens.first { $0.value == token }.map { EKRecurrenceDayOfWeek($0.key) }
      }
      reminder.recurrenceRules = [
        EKRecurrenceRule(
          recurrenceWith: frequency,
          interval: write.interval ?? 1,
          daysOfTheWeek: weekdays,
          daysOfTheMonth: write.dayOfMonth.map { [NSNumber(value: $0)] },
          monthsOfTheYear: nil,
          weeksOfTheYear: nil,
          daysOfTheYear: nil,
          setPositions: nil,
          end: recurrenceEnd(write))
      ]
    default:
      throw DeviceCalError.Backend(detail: "unknown change of a repeat \(write.change)")
    }
  }

  /// The last day whole: a reminder may be due late on it.
  private static func recurrenceEnd(_ write: RepeatWrite) -> EKRecurrenceEnd? {
    if let count = write.count {
      return EKRecurrenceEnd(occurrenceCount: count)
    }
    let last = dueComponents(date: write.until, time: "23:59:59")
    return last.flatMap { Calendar(identifier: .gregorian).date(from: $0) }
      .map { EKRecurrenceEnd(end: $0) }
  }

  // ── Shared dict builders (read responses + write responses) ──

  private static func eventDict(_ event: EKEvent, calendarId: String) -> [String: Any] {
    // EventKit ends an all-day event within its last day, Aperio at the midnight
    // after it.
    var end: Date = event.endDate
    if event.isAllDay {
      let last = Calendar.current.startOfDay(for: end)
      if last != end || end <= event.startDate {
        end = Calendar.current.date(byAdding: .day, value: 1, to: last) ?? end
      }
    }
    var dict: [String: Any] = [
      "id": eventId(event),
      "calendar_id": calendarId,
      "title": event.title ?? "",
      "start": iso.string(from: event.startDate),
      "end": iso.string(from: end),
      "all_day": event.isAllDay,
    ]
    if let notes = event.notes { dict["description"] = notes }
    if let location = event.location { dict["location"] = location }
    if let created = event.creationDate { dict["created_at"] = iso.string(from: created) }
    if let modified = event.lastModifiedDate { dict["updated_at"] = iso.string(from: modified) }
    // The event's zone as EventKit names it; none for a floating event (3e).
    // One zone per event, so no end key: the Rust adapter gives the end the
    // start's.
    if let zone = event.timeZone { dict["tzid"] = zone.identifier }
    return dict
  }

  /// A date as a listing has it: beside its own keys those that name its series.
  private static func dateDict(_ date: EKEvent, calendarId: String) -> [String: Any] {
    var dict = eventDict(date, calendarId: calendarId)
    if isOfSeries(date) {
      dict["series"] = seriesId(date)
      dict["slot"] = iso.string(from: slot(date))
    }
    return dict
  }

  /// A series, by its first date.
  private static func seriesDict(_ first: EKEvent, calendarId: String) -> [String: Any] {
    var dict = eventDict(first, calendarId: calendarId)
    dict["id"] = seriesId(first)
    let rules = (first.recurrenceRules ?? []).map { ruleDict($0, ofDays: first.isAllDay) }
    dict["repeats"] = ["rules": rules]
    return dict
  }

  /// What was made of a write, as a series or as an event.
  private static func written(_ event: EKEvent) -> [String: Any] {
    let calendarId: String = event.calendar.calendarIdentifier
    return event.hasRecurrenceRules
      ? seriesDict(event, calendarId: calendarId) : eventDict(event, calendarId: calendarId)
  }

  private static func ruleDict(_ rule: EKRecurrenceRule, ofDays: Bool) -> [String: Any] {
    var dict: [String: Any] = ["interval": rule.interval]
    dict["frequency"] = frequencies.first { $0.value == rule.frequency }?.key ?? "daily"
    let lists: [(String, [NSNumber]?)] = [
      ("months", rule.monthsOfTheYear), ("weeks", rule.weeksOfTheYear),
      ("year_days", rule.daysOfTheYear), ("month_days", rule.daysOfTheMonth),
      ("positions", rule.setPositions),
    ]
    for (key, numbers) in lists {
      if let numbers = numbers { dict[key] = numbers.map { $0.intValue } }
    }
    if let days = rule.daysOfTheWeek {
      dict["weekdays"] = days.map { day -> String in
        let week = day.weekNumber == 0 ? "" : String(day.weekNumber)
        return week + (weekdayTokens[day.dayOfTheWeek] ?? "")
      }
    }
    // Nothing where nobody chose it.
    if let start = EKWeekday(rawValue: rule.firstDayOfTheWeek) {
      dict["week_start"] = weekdayTokens[start]
    }
    if let end = rule.recurrenceEnd {
      if end.occurrenceCount > 0 {
        dict["count"] = end.occurrenceCount
      } else if let last = end.endDate {
        let day = dateComponentsStrings(
          gregorian.dateComponents([.year, .month, .day], from: last)
        ).date
        dict["until"] = ofDays ? day : iso.string(from: last)
      }
    }
    return dict
  }

  private static func reminderDict(_ reminder: EKReminder, listId: String) -> [String: Any] {
    let due = dateComponentsStrings(reminder.dueDateComponents)
    var dict: [String: Any] = [
      "id": reminder.calendarItemIdentifier,
      "list_id": listId,
      "title": reminder.title ?? "",
      "completed": reminder.isCompleted,
      "priority": reminder.priority,
    ]
    if let notes = reminder.notes { dict["description"] = notes }
    if let date = due.date { dict["due_date"] = date }
    if let time = due.time { dict["due_time"] = time }
    if let completion = reminder.completionDate {
      dict["completed_at"] = iso.string(from: completion)
    }
    dict["created_at"] = iso.string(from: reminder.creationDate ?? Date())
    dict["updated_at"] = iso.string(
      from: reminder.lastModifiedDate ?? reminder.creationDate ?? Date())
    if let modified = reminder.lastModifiedDate {
      dict["version"] = isoFractional.string(from: modified)
    }
    // iOS Reminders carry at most one rule; expose it as an RRULE body so
    // cal_core can recognise the repeat and Aperio can offer a scoped delete.
    if let rule = reminder.recurrenceRules?.first {
      dict["recurrence"] = Self.rrule(from: rule)
    }
    return dict
  }

  /// The day of an RRULE `UNTIL` on this device, without dashes: cal_core parses
  /// `%Y%m%d`, and another shape would silently drop the end.
  private static let rruleUntil: DateFormatter = {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.dateFormat = "yyyyMMdd"
    f.timeZone = TimeZone.autoupdatingCurrent
    f.locale = Locale(identifier: "en_US_POSIX")
    return f
  }()

  /// The weekdays as an RRULE names them.
  private static let weekdayTokens: [EKWeekday: String] = [
    .monday: "MO", .tuesday: "TU", .wednesday: "WE", .thursday: "TH", .friday: "FR",
    .saturday: "SA", .sunday: "SU",
  ]

  /// Serialize an EventKit recurrence rule to an RFC-5545 RRULE body (no
  /// `RRULE:` prefix). Only the parts cal_core models are emitted — FREQ,
  /// INTERVAL, BYDAY, BYMONTHDAY, and COUNT or UNTIL; richer EventKit parts
  /// (e.g. relative "2nd Monday", BYMONTH, setpos) are dropped, matching the
  /// structured model's documented lossiness.
  static func rrule(from rule: EKRecurrenceRule) -> String {
    var parts: [String] = []
    switch rule.frequency {
    case .daily: parts.append("FREQ=DAILY")
    case .weekly: parts.append("FREQ=WEEKLY")
    case .monthly: parts.append("FREQ=MONTHLY")
    case .yearly: parts.append("FREQ=YEARLY")
    @unknown default: parts.append("FREQ=DAILY")
    }
    if rule.interval > 1 {
      parts.append("INTERVAL=\(rule.interval)")
    }
    if let days = rule.daysOfTheWeek, !days.isEmpty {
      let byday = days.compactMap { Self.weekdayTokens[$0.dayOfTheWeek] }.joined(separator: ",")
      parts.append("BYDAY=\(byday)")
    }
    if let monthDays = rule.daysOfTheMonth, !monthDays.isEmpty {
      let byMonthDay = monthDays.map { "\($0.intValue)" }.joined(separator: ",")
      parts.append("BYMONTHDAY=\(byMonthDay)")
    }
    if let end = rule.recurrenceEnd {
      if end.occurrenceCount > 0 {
        parts.append("COUNT=\(end.occurrenceCount)")
      } else if let endDate = end.endDate {
        parts.append("UNTIL=\(Self.rruleUntil.string(from: endDate))")
      }
    }
    return parts.joined(separator: ";")
  }

  // ── Encoding / decoding helpers ──

  private static let iso: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    return formatter
  }()

  /// RFC-3339 with fractional seconds. `iso` above rejects them (an
  /// ISO8601DateFormatter only parses the exact shape its options
  /// describe), but the Rust host derives range endpoints from
  /// `Utc::now()`-precision timestamps in places — the whole-second and
  /// fractional variants must BOTH parse or a refresh window silently
  /// becomes "invalid event range".
  private static let isoFractional: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()

  /// Parse an RFC-3339 timestamp with or without fractional seconds.
  private static func parseDate(_ value: String) -> Date? {
    iso.date(from: value) ?? isoFractional.date(from: value)
  }

  /// EventKit reuses `eventIdentifier` across a recurring series' occurrences, so
  /// suffix the occurrence start to give each expanded instance a distinct
  /// id. Rust names a date by its series and slot instead wherever it can read the
  /// rule; [`occurrence`] finds the others again for writes.
  private static func eventId(_ event: EKEvent) -> String {
    "\(baseId(event))#\(Int(event.startDate.timeIntervalSince1970))"
  }

  /// What a reference of the Rust adapter names, but for a whole series.
  private static func event(
    _ id: String?, _ series: String?, _ slot: String?, in store: EKEventStore
  ) throws -> EKEvent? {
    if let id = id { return try occurrence(id, in: store) }
    guard let series = series, let at = slot.flatMap(parseDate) else {
      throw DeviceCalError.Backend(detail: "a write of nothing")
    }
    if let date = date(of: series, at: at, in: store) { return date }
    if store.event(withIdentifier: series) == nil { return nil }
    throw DeviceCalError.Outdated(detail: "no occurrence there any more")
  }

  /// The event an id `eventId` gave names, none where it is gone. It is looked
  /// for around its start: of a series `event(withIdentifier:)` answers with
  /// the FIRST occurrence, whichever was meant, and Apple does not say what it
  /// does where that one was changed or deleted (TN3130). Throws where the
  /// series is there and has none at that time any more.
  private static func occurrence(_ id: String, in store: EKEventStore) throws -> EKEvent? {
    guard let hash = id.lastIndex(of: "#"),
      let start = TimeInterval(id[id.index(after: hash)...])
    else {
      return store.event(withIdentifier: id)
    }
    let day: TimeInterval = 24 * 60 * 60
    let predicate = store.predicateForEvents(
      withStart: Date(timeIntervalSince1970: start - day),
      end: Date(timeIntervalSince1970: start + day),
      calendars: nil)
    if let meant = store.events(matching: predicate).first(where: { eventId($0) == id }) {
      return meant
    }
    guard let event = store.event(withIdentifier: String(id[..<hash])) else { return nil }
    if event.hasRecurrenceRules || event.isDetached {
      throw DeviceCalError.Outdated(detail: "no occurrence there any more")
    }
    // One that does not repeat, and was moved since.
    return event
  }

  /// `YYYY-MM-DD` (+ optional `HH:MM:SS`) → due `DateComponents`, or nil for no
  /// due date.
  ///
  /// No `timeZone` is set, and that is a choice rather than an omission. Apple
  /// documents both "a nil time zone represents a floating date" and "by
  /// default, the due date is set to the system time zone", which cannot both
  /// be the whole story — but floating is what Aperio actually holds: a naive
  /// wall clock the user typed, with no zone attached. It is the same answer
  /// the CalDAV task writer gives for the same reason, and it is the one that
  /// keeps "09:00" reading as 09:00 wherever the phone happens to be.
  ///
  /// A reminder's `startDateComponents` is not read back into the model: with
  /// the due mapped to `scheduled_date` there is no slot left for it, and the
  /// write path deliberately leaves an existing one alone rather than
  /// overwriting what another client stored.
  private static func dueComponents(date: String?, time: String?) -> DateComponents? {
    guard let date = date else { return nil }
    let dateParts = date.split(separator: "-")
    guard dateParts.count == 3, let year = Int(dateParts[0]),
      let month = Int(dateParts[1]), let day = Int(dateParts[2])
    else {
      return nil
    }
    var components = DateComponents()
    components.year = year
    components.month = month
    components.day = day
    if let time = time {
      let timeParts = time.split(separator: ":")
      if timeParts.count >= 2, let hour = Int(timeParts[0]), let minute = Int(timeParts[1]) {
        components.hour = hour
        components.minute = minute
        if timeParts.count >= 3, let second = Int(timeParts[2]) {
          components.second = second
        }
      }
    }
    return components
  }

  private static func encode(_ object: Any) throws -> String {
    let data = try JSONSerialization.data(withJSONObject: object, options: [])
    guard let json = String(data: data, encoding: .utf8) else {
      throw DeviceCalError.Backend(detail: "could not encode device payload as UTF-8")
    }
    return json
  }

  private static func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    guard let data = json.data(using: .utf8) else {
      throw DeviceCalError.Backend(detail: "write payload was not valid UTF-8")
    }
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    do {
      return try decoder.decode(T.self, from: data)
    } catch {
      throw DeviceCalError.Backend(detail: "decode write payload: \(error.localizedDescription)")
    }
  }

  /// A reminder's `dueDateComponents` → (`YYYY-MM-DD`, optional `HH:MM:SS`).
  private static func dateComponentsStrings(
    _ components: DateComponents?
  ) -> (date: String?, time: String?) {
    guard let components = components, let year = components.year,
      let month = components.month, let day = components.day
    else {
      return (nil, nil)
    }
    let date = String(format: "%04d-%02d-%02d", year, month, day)
    if let hour = components.hour, let minute = components.minute {
      let second = components.second ?? 0
      return (date, String(format: "%02d:%02d:%02d", hour, minute, second))
    }
    return (date, nil)
  }

  /// `#RRGGBB` from an EKCalendar's CGColor (RGB color spaces only; grayscale /
  /// unknown spaces yield nil → the calendar renders without a colour).
  private static func hexString(from cgColor: CGColor?) -> String? {
    guard let components = cgColor?.components, components.count >= 3 else {
      return nil
    }
    let r = Int((components[0] * 255).rounded())
    let g = Int((components[1] * 255).rounded())
    let b = Int((components[2] * 255).rounded())
    return String(format: "#%02x%02x%02x", r, g, b)
  }
}
