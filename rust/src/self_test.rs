//! The self-test of the series in the phone's own calendars. What EventKit and Android's
//! provider make of a changed or deleted date when its series changes stands in no
//! documentation, only a phone shows it: a button in the test builds has one series after
//! another made, changed, moved and deleted there, the way Aperio does it, and tells what came
//! of it. To be removed with its screen (`SelfTestScreen.tsx`) once that is known.
//!
//! It touches only what it made itself, by a title nobody else gives an event.

use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::future::Future;
use std::ops::RangeInclusive;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration as Pause;

use adapter_device_calendar::{DeviceAdapter, DeviceCalendarProvider};
use cal_core::{
    device_zone, rule_until_text, series_master_id, split_override_id, CalendarFeature, DateRange,
    Error, Event, EventRecurrence, ItemRef, NewEvent, Result, WallPolicy, Zone,
};
use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveTime, Utc};
use serde::Serialize;
use tokio::runtime::Handle;

/// What the title of everything it makes begins with.
pub(crate) const TITLE: &str = "Aperio-Selbstprobe";

/// How often, and how long after each other, Android's calendar is asked whether its account has
/// taken a new series in.
const LOOKS: usize = 18;
const BETWEEN_LOOKS: Pause = Pause::from_secs(10);

/// How far a run got.
#[derive(Debug, Clone, Default, Serialize)]
struct State {
    running: bool,
    done: usize,
    of: usize,
    /// How many steps came out otherwise than expected, of how many.
    differs: usize,
    steps: usize,
    /// How many of its events it could not delete again.
    left: usize,
    report: String,
}

#[derive(Default)]
pub(crate) struct SelfTest {
    phone: Mutex<Option<Arc<dyn DeviceCalendarProvider>>>,
    state: Arc<Mutex<State>>,
}

fn locked<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(PoisonError::into_inner)
}

impl SelfTest {
    pub(crate) fn on(&self, phone: Arc<dyn DeviceCalendarProvider>) {
        *locked(&self.phone) = Some(phone);
    }

    fn phone(&self) -> Result<Arc<dyn DeviceCalendarProvider>> {
        let phone = locked(&self.phone).clone();
        phone.ok_or_else(|| Error::Unsupported("no calendars of this phone".into()))
    }

    /// The calendars it may write to, as JSON `[{id, name}]`.
    pub(crate) fn calendars(&self, handle: &Handle) -> Result<String> {
        let phone = DeviceAdapter::new(self.phone()?);
        let calendars = handle.block_on(phone.list_calendars())?;
        let open = calendars.into_iter().filter(|it| !it.read_only);
        let named = open.map(|it| serde_json::json!({ "id": it.id, "name": it.name }));
        Ok(serde_json::Value::from_iter(named).to_string())
    }

    /// Starts a run in the calendar `start_in` where none is under way, and says as JSON how far
    /// it is ([`State`]).
    pub(crate) fn state(&self, start_in: Option<String>, handle: &Handle) -> Result<String> {
        if let Some(calendar) = start_in {
            let phone = self.phone()?;
            let mut state = locked(&self.state);
            if !state.running {
                *state = State {
                    running: true,
                    ..State::default()
                };
                let (handle, state) = (handle.clone(), Arc::clone(&self.state));
                std::thread::spawn(move || {
                    run(phone, &calendar, Utc::now(), &handle, &state, BETWEEN_LOOKS);
                    locked(&state).running = false;
                });
            }
        }
        let state = locked(&self.state).clone();
        serde_json::to_string(&state).map_err(|err| Error::internal(err.to_string()))
    }
}

/// A series it makes: of half an hour at nine, or of whole days.
struct Made {
    rule: &'static str,
    days: Option<i64>,
}

const DAILY: Made = Made {
    rule: "FREQ=DAILY;COUNT=6",
    days: None,
};

type Steps = fn(&Probe<'_>) -> Result<()>;

/// What is done, each to a series of its own. A date is told as `2@10:00=einzeln`: that of the
/// third day, at ten, titled "einzeln".
const SCENARIOS: [(&str, Made, Steps); 15] = [
    ("one date at a time", DAILY, |p| {
        p.look(
            "as made",
            Ok(()),
            "0@09:00 1@09:00 2@09:00 3@09:00 4@09:00 5@09:00",
        );
        p.look(
            "date 2 an hour later",
            p.change(2, a_later_one),
            "0@09:00 1@09:00 2@10:00=einzeln 3@09:00 4@09:00 5@09:00",
        );
        p.look(
            "date 2 titled anew",
            p.change(2, |it| titled(it, "nochmal")),
            "0@09:00 1@09:00 2@10:00=nochmal 3@09:00 4@09:00 5@09:00",
        );
        p.look(
            "date 3 deleted",
            p.delete(3),
            "0@09:00 1@09:00 2@10:00=nochmal 4@09:00 5@09:00",
        );
        p.look(
            "date 2 deleted",
            p.delete(2),
            "0@09:00 1@09:00 4@09:00 5@09:00",
        );
        Ok(())
    }),
    ("the series titled anew, 2 changed, 3 deleted", DAILY, |p| {
        p.change(2, a_later_one)?;
        p.delete(3)?;
        p.look(
            "titled anew",
            p.rewrite(|it| titled(it, "neu")),
            "0@09:00=neu 1@09:00=neu 2@10:00=einzeln 4@09:00=neu 5@09:00=neu",
        );
        Ok(())
    }),
    (
        "the series an hour later, 2 changed, 3 deleted",
        DAILY,
        |p| {
            p.change(2, |it| titled(it, "einzeln"))?;
            p.delete(3)?;
            p.look(
                "an hour later",
                p.rewrite(|it| later(it, Duration::hours(1))),
                p.either(
                    "0@10:00 1@10:00 2@09:00=einzeln 4@10:00 5@10:00",
                    "0@10:00 1@10:00 2@10:00 4@10:00 5@10:00",
                ),
            );
            Ok(())
        },
    ),
    ("the series a day later, 3 deleted", DAILY, |p| {
        p.delete(3)?;
        p.look(
            "a day later",
            p.rewrite(|it| later(it, Duration::days(1))),
            "1@09:00 2@09:00 3@09:00 5@09:00 6@09:00",
        );
        Ok(())
    }),
    (
        "the series titled anew, its first date changed",
        DAILY,
        |p| {
            p.change(0, a_later_one)?;
            p.look(
                "titled anew",
                p.rewrite(|it| titled(it, "neu")),
                "0@10:00=einzeln 1@09:00=neu 2@09:00=neu 3@09:00=neu 4@09:00=neu 5@09:00=neu",
            );
            Ok(())
        },
    ),
    (
        "the series titled anew, its first date deleted",
        DAILY,
        |p| {
            p.delete(0)?;
            p.look(
                "titled anew",
                p.rewrite(|it| titled(it, "neu")),
                "1@09:00=neu 2@09:00=neu 3@09:00=neu 4@09:00=neu 5@09:00=neu",
            );
            Ok(())
        },
    ),
    (
        "the series an hour later, its first date deleted",
        DAILY,
        |p| {
            p.delete(0)?;
            p.look(
                "an hour later",
                p.rewrite(|it| later(it, Duration::hours(1))),
                "1@10:00 2@10:00 3@10:00 4@10:00 5@10:00",
            );
            Ok(())
        },
    ),
    ("cut at 3, 1 and 4 changed", DAILY, |p| {
        p.change(1, |it| titled(it, "einzeln"))?;
        p.change(4, |it| titled(it, "einzeln"))?;
        p.look(
            "ends before 3",
            p.cut(3),
            p.either(
                "0@09:00 1@09:00=einzeln 2@09:00 4@09:00=einzeln",
                "0@09:00 1@09:00=einzeln 2@09:00",
            ),
        );
        Ok(())
    }),
    ("cut at the first date nobody changed", DAILY, |p| {
        p.change(0, a_later_one)?;
        p.look_for("ends before 1", p.cut(1), "0@10:00=einzeln", 0..=1);
        Ok(())
    }),
    ("another rule, 1 deleted", DAILY, |p| {
        p.delete(1)?;
        let shorter = |it: &mut Event| {
            it.recurrence = Some(EventRecurrence::new("FREQ=DAILY;COUNT=3".into(), vec![]));
        };
        p.look("three dates", p.rewrite(shorter), "0@09:00 2@09:00");
        Ok(())
    }),
    ("it repeats no longer", DAILY, |p| {
        let once = p.rewrite(|it| it.recurrence = None);
        p.look_for("one event", once, "0@09:00", 0..=0);
        Ok(())
    }),
    (
        "days, 1 changed, 2 deleted",
        Made {
            rule: "FREQ=DAILY;COUNT=5",
            days: Some(1),
        },
        |p| {
            p.look("as made", Ok(()), "0@1d 1@1d 2@1d 3@1d 4@1d");
            p.change(1, |it| titled(it, "einzeln"))?;
            p.look("date 2 deleted", p.delete(2), "0@1d 1@1d=einzeln 3@1d 4@1d");
            p.look(
                "titled anew",
                p.rewrite(|it| titled(it, "neu")),
                "0@1d=neu 1@1d=einzeln 3@1d=neu 4@1d=neu",
            );
            Ok(())
        },
    ),
    (
        "two days each week, a day later, the second deleted",
        Made {
            rule: "FREQ=WEEKLY;COUNT=4",
            days: Some(2),
        },
        |p| {
            p.delete(7)?;
            p.look(
                "a day later",
                p.rewrite(|it| p.days_later(it, 1)),
                "1@2d 15@2d 22@2d",
            );
            Ok(())
        },
    ),
    (
        "ten weeks, the fifth deleted",
        Made {
            rule: "FREQ=WEEKLY;COUNT=10",
            days: None,
        },
        |p| {
            p.delete(28)?;
            p.look(
                "half an hour later",
                p.rewrite(|it| later(it, Duration::minutes(30))),
                "0@09:30 7@09:30 14@09:30 21@09:30 35@09:30 42@09:30 49@09:30 56@09:30 63@09:30",
            );
            Ok(())
        },
    ),
    ("all of it deleted, 2 changed, 3 deleted", DAILY, |p| {
        p.change(2, |it| titled(it, "einzeln"))?;
        p.delete(3)?;
        let left = p.either("2@09:00=einzeln", "");
        p.look_for("deleted", p.delete_all(), left, 0..=0);
        Ok(())
    }),
];

/// Titled by the self-test: its name, the number of a scenario, and a word of [`titled`].
fn is_ours(title: &str) -> bool {
    let rest = title
        .strip_prefix(TITLE)
        .and_then(|it| it.strip_prefix(' '));
    rest.and_then(|it| it.split_at_checked(2))
        .is_some_and(|(number, word)| {
            number.bytes().all(|it| it.is_ascii_digit())
                && ["", " einzeln", " nochmal", " neu"].contains(&word)
        })
}

/// Keeps the number of the scenario, which its title is told by.
fn titled(event: &mut Event, title: &str) {
    let number = event.title.chars().take(TITLE.len() + 3);
    event.title = format!("{} {title}", number.collect::<String>());
}

fn later(event: &mut Event, by: Duration) {
    event.start += by;
    event.end += by;
}

fn a_later_one(event: &mut Event) {
    titled(event, "einzeln");
    later(event, Duration::hours(1));
}

struct Probe<'a> {
    phone: DeviceAdapter,
    handle: &'a Handle,
    calendar: String,
    zone: Zone,
    /// The first day of every series.
    first: NaiveDate,
    /// What the titles of this scenario begin with.
    title: String,
    /// A date changed last is an event of its own: Android knows it as one of its series in a
    /// calendar alone that an account has taken in.
    apart: Cell<bool>,
    /// The series it made and did not delete: one without a date is in no list.
    made: RefCell<Vec<(String, String)>>,
    /// How many deleted dates the last write told to stand again.
    again: Cell<usize>,
    state: &'a Mutex<State>,
}

fn run(
    provider: Arc<dyn DeviceCalendarProvider>,
    calendar: &str,
    now: DateTime<Utc>,
    handle: &Handle,
    state: &Mutex<State>,
    between_looks: Pause,
) {
    // Android has no reminders of its own, and the iPhone knows no series by an account.
    let is_android = !provider.supports_reminders();
    locked(state).of = SCENARIOS.len() + if is_android { SCENARIOS.len() + 1 } else { 0 };
    let zone_name = provider.zone();
    let zone = device_zone(Some(&zone_name));
    // A Monday far enough ahead for nothing to ring.
    let day = zone.wall(now).date() + Duration::days(60);
    let first = day + Duration::days((7 - i64::from(day.weekday().num_days_from_monday())) % 7);
    let mut probe = Probe {
        phone: DeviceAdapter::new(Arc::clone(&provider)),
        handle,
        calendar: calendar.into(),
        zone,
        first,
        title: TITLE.into(),
        apart: Cell::new(false),
        made: RefCell::default(),
        again: Cell::new(0),
        state,
    };
    let system = if is_android { "Android" } else { "iOS" };
    probe.say(&format!("{system}, {zone_name}, day 0 is {first}"));
    if let Err(err) = probe.sweep(calendar) {
        return probe.say(&format!("not started: {err}"));
    }
    for number in 0..SCENARIOS.len() {
        probe.try_out(number, None);
    }
    if is_android {
        probe.try_out_synced(provider.as_ref(), between_looks);
    }
    probe.title = TITLE.into();
    let mut left = probe.clear().unwrap_or(usize::MAX);
    if is_android {
        // An account that was just taking one in gives it back with its next sync.
        std::thread::sleep(between_looks * 3);
        left = probe.clear().unwrap_or(usize::MAX);
    }
    locked(state).left = left;
    let steps = locked(state).clone();
    probe.say(&format!(
        "{} of {} steps as expected, {left} events left",
        steps.steps - steps.differs,
        steps.steps
    ));
}

impl Probe<'_> {
    fn wait<T>(&self, asked: impl Future<Output = T>) -> T {
        self.handle.block_on(asked)
    }

    fn say(&self, line: &str) {
        tracing::info!("self-test: {line}");
        let _ = writeln!(locked(self.state).report, "{line}");
    }

    /// Deletes what an earlier run left that was ended halfway, in whichever calendar that was.
    fn sweep(&mut self, chosen: &str) -> Result<()> {
        let calendars = self.wait(self.phone.list_calendars())?;
        let (here, others): (Vec<_>, Vec<_>) = calendars
            .into_iter()
            .filter(|it| !it.read_only)
            .partition(|it| it.id == chosen);
        for other in others {
            self.calendar = other.id;
            if let Err(err) = self.clear() {
                self.say(&format!("another calendar was not looked through: {err}"));
            }
        }
        self.calendar = chosen.into();
        if here.is_empty() {
            return Err(Error::NotFound("the calendar is gone".into()));
        }
        self.clear().map(|_| ())
    }

    fn named(&mut self, number: usize) {
        self.title = format!("{TITLE} {:02}", number + 1);
    }

    /// Does what a scenario does, to a new series or to one that is `there` already.
    fn try_out(&mut self, number: usize, there: Option<()>) {
        let (what, made, steps) = &SCENARIOS[number];
        self.named(number);
        self.apart.set(false);
        self.say(&format!("{}. {what}", number + 1));
        let made = match there {
            Some(()) => Ok(()),
            None => self.make(made),
        };
        if let Err(err) = made.and_then(|()| steps(self)) {
            self.count(false);
            self.say(&format!("   STOPPED: {err}"));
        }
        if let Err(err) = self.clear() {
            self.say(&format!("   not cleared: {err}"));
        }
        locked(self.state).done += 1;
    }

    /// The same once the calendar's account knows the series. Android has a changed date as one
    /// of its series only then, and keeps the row of a deleted one.
    fn try_out_synced(&mut self, provider: &dyn DeviceCalendarProvider, between: Pause) {
        self.say("The same with series the account has taken in:");
        for (number, (_, made, _)) in SCENARIOS.iter().enumerate() {
            self.named(number);
            if let Err(err) = self.make(made) {
                return self.say(&format!("not tried: {err}"));
            }
        }
        // One whose deletion is to be taken in as well before it moves.
        self.named(SCENARIOS.len());
        if let Err(err) = self.make(&DAILY) {
            return self.say(&format!("not tried: {err}"));
        }
        // The last one made, and asked only to find out.
        self.title = format!("{TITLE} 00");
        let asked = Made {
            rule: "FREQ=DAILY;COUNT=30",
            days: None,
        };
        if let Err(err) = self.make(&asked) {
            return self.say(&format!("not tried: {err}"));
        }
        let taken_in = (0..LOOKS).find(|look| {
            std::thread::sleep(between);
            self.is_taken_in(provider, *look as i64).unwrap_or(false)
        });
        let Some(looks) = taken_in else {
            return self.say("not tried: this calendar belongs to no account, or it took too long");
        };
        let waited = between.as_secs() * (looks as u64 + 1);
        self.say(&format!("taken in after {waited} seconds"));
        self.named(SCENARIOS.len());
        let deleted = self.delete(3);
        for number in 0..SCENARIOS.len() {
            self.try_out(number, Some(()));
        }
        std::thread::sleep(between * 9);
        self.named(SCENARIOS.len());
        self.say("16. the series a day later, 3 deleted and that taken in");
        self.look(
            "a day later",
            deleted.and_then(|()| self.rewrite(|it| later(it, Duration::days(1)))),
            "1@09:00 2@09:00 3@09:00 5@09:00 6@09:00",
        );
        locked(self.state).done += 1;
    }

    /// Deletes the date of `day`: only of a series the account knows it gets a row of its own.
    fn is_taken_in(&self, provider: &dyn DeviceCalendarProvider, day: i64) -> Result<bool> {
        self.delete(day)?;
        let series = self.series()?;
        let id = series.id.trim_start_matches("series:");
        let whole = provider.get_series(&self.calendar, id)?;
        let whole: serde_json::Value =
            serde_json::from_str(&whole).map_err(|err| Error::internal(err.to_string()))?;
        Ok(whole["deleted"].as_array().is_some_and(|it| !it.is_empty()))
    }

    // ── What is done ──

    fn at(&self, day: i64, hour: u32) -> DateTime<Utc> {
        let hour = NaiveTime::from_hms_opt(hour, 0, 0).expect("an hour");
        let wall = (self.first + Duration::days(day)).and_time(hour);
        let at = self.zone.to_utc(wall, WallPolicy::Rfc5545);
        at.expect("a time of the day")
    }

    fn make(&self, made: &Made) -> Result<()> {
        let (start, end) = match made.days {
            Some(days) => (self.at(0, 0), self.at(days, 0)),
            None => (self.at(0, 9), self.at(0, 9) + Duration::minutes(30)),
        };
        let zone = made.days.is_none().then(|| self.zone.name());
        let event: NewEvent = serde_json::from_value(serde_json::json!({
            "title": self.title,
            "description": null,
            "location": null,
            "start": start,
            "end": end,
            "all_day": made.days.is_some(),
            "tzid": zone,
            "end_tzid": zone,
            "recurrence": EventRecurrence::new(made.rule.into(), vec![]),
            "color_label": null,
            "reminders": [],
            "sound": null,
            "attendees": [],
        }))
        .map_err(|err| Error::internal(err.to_string()))?;
        let made = self.wait(self.phone.create_event(&self.calendar, event))?;
        self.made.borrow_mut().push((made.title, made.id));
        Ok(())
    }

    /// `days` later on the clock: a day is not always of 24 hours.
    fn days_later(&self, event: &mut Event, days: i64) {
        for edge in [&mut event.start, &mut event.end] {
            let wall = self.zone.wall(*edge) + Duration::days(days);
            *edge = self
                .zone
                .to_utc(wall, WallPolicy::Rfc5545)
                .expect("a time of the day");
        }
    }

    fn change(&self, day: i64, edit: impl FnOnce(&mut Event)) -> Result<()> {
        let mut date = self.date(day)?;
        edit(&mut date);
        let changed = self.wait(self.phone.update_event(date))?;
        self.apart.set(split_override_id(&changed.id)?.is_none());
        Ok(())
    }

    /// Changes all of the series, and agrees to what that loses.
    fn rewrite(&self, edit: impl FnOnce(&mut Event)) -> Result<()> {
        let mut series = self.series()?;
        edit(&mut series);
        series.accepts_exception_loss = true;
        let now = self.wait(self.phone.update_event(series))?;
        self.again.set(now.deletions_not_restored.len());
        Ok(())
    }

    /// Ends the series before the date of `day`, as "this and all following" does.
    fn cut(&self, day: i64) -> Result<()> {
        let end = rule_until_text(self.at(day, 9) - Duration::seconds(1));
        self.rewrite(|it| {
            it.truncate_tail_overrides = true;
            it.recurrence = Some(EventRecurrence::new(
                format!("FREQ=DAILY;UNTIL={end}"),
                vec![],
            ));
        })
    }

    fn delete(&self, day: i64) -> Result<()> {
        self.delete_row(&self.date(day)?.id)
    }

    fn delete_all(&self) -> Result<()> {
        self.delete_row(&self.series()?.id)
    }

    fn delete_row(&self, id: &str) -> Result<()> {
        let row = ItemRef::new(self.calendar.as_str(), id);
        self.wait(self.phone.delete_event(&row, false))
    }

    /// Whether the row `id` is deleted now; why not goes into the report.
    fn is_deleted(&self, id: &str) -> bool {
        let deleted = self.delete_row(id);
        if let Err(err) = &deleted {
            self.say(&format!("   not deleted: {err}"));
        }
        deleted.is_ok()
    }

    /// Deletes everything titled as this scenario's, or as the self-test's. How many are left.
    fn clear(&self) -> Result<usize> {
        let made = self.made.take();
        let (ours, others): (Vec<_>, Vec<_>) = made
            .into_iter()
            .partition(|it| it.0.starts_with(&self.title));
        let stuck: Vec<_> = ours
            .into_iter()
            .filter(|(_, id)| !self.is_deleted(id))
            .collect();
        let unseen = stuck.len();
        self.made.replace(others.into_iter().chain(stuck).collect());
        for _ in 0..3 {
            let rows = self.rows()?;
            if rows.is_empty() {
                break;
            }
            let all: BTreeSet<_> = rows
                .iter()
                .filter(|it| it.recurrence.is_some())
                .map(|it| it.id.as_str())
                .collect();
            // A series goes as a whole only where it is titled so itself.
            let own = rows.iter().map(|it| it.id.as_str());
            let own = own.filter(|id| !all.contains(series_master_id(id)));
            for id in all.iter().copied().chain(own) {
                self.is_deleted(id);
            }
        }
        Ok(self.rows()?.len().max(unseen))
    }

    // ── What is there ──

    /// What the calendar shows of this scenario, series among it.
    fn rows(&self) -> Result<Vec<Event>> {
        let range = DateRange::new(self.at(-45, 0), self.at(80, 0));
        let rows = self.wait(self.phone.get_events(&self.calendar, range))?;
        let is_asked = |it: &Event| is_ours(&it.title) && it.title.starts_with(&self.title);
        Ok(rows.into_iter().filter(is_asked).collect())
    }

    fn series(&self) -> Result<Event> {
        let series = self.rows()?.into_iter().find(|it| it.recurrence.is_some());
        series.ok_or_else(|| Error::NotFound("no series any more".into()))
    }

    fn day(&self, at: DateTime<Utc>) -> i64 {
        (self.zone.wall(at).date() - self.first).num_days()
    }

    /// The date the rule has on `day`, or what stands there by itself.
    fn date(&self, day: i64) -> Result<Event> {
        for row in self.rows()? {
            let slot = split_override_id(&row.id)?.map_or(row.start, |(_, slot)| slot);
            if row.recurrence.is_none() && self.day(slot) == day {
                return Ok(row);
            }
        }
        Err(Error::NotFound(format!("no date {day}")))
    }

    fn told(&self, date: &Event) -> String {
        let wall = self.zone.wall(date.start);
        let day = self.day(date.start);
        let long = date.end - date.start;
        let mut told = match date.all_day {
            true => format!("{day}@{}d", self.day(date.end) - day),
            false if long == Duration::minutes(30) => format!("{day}@{}", wall.format("%H:%M")),
            false => format!("{day}@{}/{}min", wall.format("%H:%M"), long.num_minutes()),
        };
        let label = date
            .title
            .strip_prefix(&self.title)
            .unwrap_or(&date.title)
            .trim();
        if !label.is_empty() {
            let _ = write!(told, "={label}");
        }
        told
    }

    /// How the phone holds what it shows, for the report.
    fn held(&self, rows: &[Event]) -> String {
        let all: Vec<_> = rows.iter().filter(|it| it.recurrence.is_some()).collect();
        let is_date = |it: &&Event| it.id.contains(cal_core::OVERRIDE_ID_MARKER);
        let own = rows
            .iter()
            .filter(|it| it.recurrence.is_none() && !is_date(it));
        let mut told = format!("{} series, {} on their own", all.len(), own.count());
        for series in all {
            let rule = series.recurrence.as_ref().map_or("", |it| &it.rrule);
            let _ = write!(told, "; from {} {rule}", self.told(series));
            let rows = match self.wait(self.phone.get_series_rows(series)) {
                Ok(rows) => rows,
                Err(err) => {
                    let _ = write!(told, ", not read: {err}");
                    continue;
                }
            };
            let skipped = rows.iter().filter_map(|it| it.recurrence.as_ref());
            let skipped: Vec<_> = skipped
                .flat_map(|it| &it.exceptions)
                .map(|slot| self.day(*slot).to_string())
                .collect();
            let changed: Vec<_> = rows
                .iter()
                .filter_map(|it| Some((split_override_id(&it.id).ok()??.1, it)))
                .map(|(slot, it)| format!("{}->{}", self.day(slot), self.told(it)))
                .collect();
            let _ = write!(
                told,
                ", deleted [{}], changed [{}]",
                skipped.join(" "),
                changed.join(" ")
            );
        }
        told
    }

    /// The one that holds: where a changed date is an event of its own, or a date of its series.
    fn either(&self, apart: &'static str, of_its_series: &'static str) -> &'static str {
        if self.apart.get() {
            apart
        } else {
            of_its_series
        }
    }

    fn count(&self, as_expected: bool) {
        let mut state = locked(self.state);
        state.steps += 1;
        state.differs += usize::from(!as_expected);
    }

    /// Holds what is there after `what` against what is `expected` there, one series among it.
    fn look(&self, what: &str, wrote: Result<()>, expected: &str) {
        self.look_for(what, wrote, expected, 1..=1);
    }

    fn look_for(
        &self,
        what: &str,
        wrote: Result<()>,
        expected: &str,
        of_series: RangeInclusive<usize>,
    ) {
        let again = self.again.take();
        let rows = match wrote.and_then(|()| self.rows()) {
            Ok(rows) => rows,
            Err(err) => {
                self.count(false);
                return self.say(&format!("   {what}: REFUSED: {err}"));
            }
        };
        let (series, mut dates): (Vec<_>, Vec<_>) =
            rows.iter().partition(|it| it.recurrence.is_some());
        dates.sort_by_key(|it| it.start);
        let found: Vec<_> = dates.into_iter().map(|it| self.told(it)).collect();
        let found = found.join(" ");
        let mut wrong = Vec::new();
        if found != expected {
            wrong.push("other dates".to_owned());
        }
        // Dates without their series are events of their own to Aperio.
        if !of_series.contains(&series.len()) {
            wrong.push(format!("{} series", series.len()));
        }
        if again > 0 {
            wrong.push(format!("{again} deleted dates told to stand again"));
        }
        self.count(wrong.is_empty());
        match wrong.is_empty() {
            true => self.say(&format!("   {what}: ok: {found}")),
            false => self.say(&format!(
                "   {what}: DIFFERENT ({}): {found}\n      expected: {expected}",
                wrong.join(", ")
            )),
        }
        self.say(&format!("      {}", self.held(&rows)));
    }
}

#[cfg(test)]
#[path = "self_test_tests.rs"]
mod tests;
