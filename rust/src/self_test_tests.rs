//! The self-test against a calendar that does what Aperio expects of one: every step has to come
//! out as it says, and nothing may be left.

use chrono::TimeZone;
use serde_json::{json, Value};

use cal_core::{occurrences_between, Series};

use super::*;

const BERLIN: &str = "Europe/Berlin";

/// Android's calendar as `AndroidDeviceCalendar.kt` has it: a changed date of a series an
/// account has taken in is a row `of` it, any other an event of its own beside an `exdate`.
struct Android {
    rows: Mutex<Vec<Value>>,
    /// How many looks at the series made for that an account needs to take in what is new, where
    /// there is one.
    taken_in_after: Option<usize>,
    looks: Mutex<usize>,
}

fn instant(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn when(value: &Value) -> DateTime<Utc> {
    value.as_str().expect("an instant").parse().expect("one")
}

fn is(value: &Value, other: &Value) -> bool {
    !value.is_null() && value == other
}

impl Android {
    fn new(taken_in_after: Option<usize>) -> Arc<Self> {
        Arc::new(Self {
            rows: Mutex::new(vec![json!({
                "id": "1", "calendar_id": "3", "title": "Somebody's own", "all_day": false,
                "start": "2027-03-09T08:00:00Z", "end": "2027-03-09T09:00:00Z",
            })]),
            taken_in_after,
            looks: Mutex::new(0),
        })
    }

    fn is_synced(&self) -> bool {
        self.taken_in_after
            .is_some_and(|after| *locked(&self.looks) >= after)
    }

    fn times(row: &mut Value, write: &Value) {
        for key in ["title", "start", "end", "all_day"] {
            if !write[key].is_null() {
                row[key] = write[key].clone();
            }
        }
        match write["repeat"]["change"].as_str() {
            Some("clear") => row["rrule"] = Value::Null,
            Some(_) => {
                let repeat = &write["repeat"];
                let end = repeat["until"]
                    .as_str()
                    .map(|until| format!(";UNTIL={}", until.replace(['-', ':'], "")));
                let rule = repeat["rrule"].as_str().expect("a rule");
                row["rrule"] = json!(format!("{rule}{}", end.unwrap_or_default()));
            }
            None => {}
        }
    }

    /// The dates the rule of `row` has, without those it skips or has as rows.
    fn dates(rows: &[Value], row: &Value, from: DateTime<Utc>, to: DateTime<Utc>) -> Vec<Value> {
        let skipped: Vec<_> = row["exdate"].as_array().into_iter().flatten().collect();
        let series = Series {
            start: when(&row["start"]),
            rrule: row["rrule"].as_str().expect("a rule"),
            exceptions: &[],
            all_day: row["all_day"] == true,
            tzid: Some(BERLIN),
        };
        let long = when(&row["end"]) - when(&row["start"]);
        let starts = occurrences_between(&series, device_zone(Some(BERLIN)), from, to);
        let starts = starts.expect("a rule that reads").into_iter().map(|start| {
            let end = match series.all_day {
                // To the midnight of a later day.
                true => {
                    let wall = device_zone(Some(BERLIN)).wall(start + long + Duration::hours(2));
                    let midnight = wall.date().and_time(NaiveTime::MIN);
                    let zone = device_zone(Some(BERLIN));
                    zone.to_utc(midnight, WallPolicy::Rfc5545).expect("one")
                }
                false => start + long,
            };
            (instant(start), instant(end))
        });
        let id = row["id"].as_str().expect("an id");
        starts
            .filter(|(start, _)| !skipped.iter().any(|it| *it == start))
            .filter(|(start, _)| !rows.iter().any(|it| it["of"] == id && it["slot"] == *start))
            .map(|(start, end)| {
                json!({
                    "id": format!("{id}#{start}"), "series": id, "slot": start,
                    "calendar_id": "3", "title": row["title"], "all_day": row["all_day"],
                    "start": start, "end": end, "tzid": BERLIN,
                })
            })
            .collect()
    }

    fn told(row: &Value) -> Value {
        let mut told = json!({
            "id": row["id"], "calendar_id": "3", "title": row["title"], "tzid": BERLIN,
            "start": row["start"], "end": row["end"], "all_day": row["all_day"],
        });
        if !row["rrule"].is_null() {
            told["repeats"] = json!({ "rrule": row["rrule"] });
        } else if !row["of"].is_null() {
            told["series"] = row["of"].clone();
            told["slot"] = row["slot"].clone();
        }
        told
    }

    fn add(rows: &mut Vec<Value>, mut row: Value) -> Value {
        row["id"] = json!((rows.len() + 1).to_string());
        rows.push(row);
        Self::told(rows.last().expect("it"))
    }

    /// Where the row is that `reference` names, and the slot of a date that has none.
    fn find(rows: &[Value], reference: &Value) -> (Option<usize>, Option<Value>) {
        let at = |id: &Value| rows.iter().position(|it| is(&it["id"], id));
        if reference["series"].is_null() {
            return (at(&reference["id"]), None);
        }
        let (series, slot) = (&reference["series"], &reference["slot"]);
        let own = rows
            .iter()
            .position(|it| is(&it["of"], series) && it["slot"] == *slot);
        match own {
            Some(own) => (Some(own), None),
            None => (at(series), (!slot.is_null()).then(|| slot.clone())),
        }
    }
}

impl DeviceCalendarProvider for Android {
    fn request_access(&self, _: bool, _: bool) -> Result<bool> {
        Ok(true)
    }
    fn supports_reminders(&self) -> bool {
        false
    }
    fn access_status(&self) -> String {
        r#"{"events":"granted","reminders":null}"#.into()
    }
    fn zone(&self) -> String {
        BERLIN.into()
    }
    fn list_calendars(&self) -> Result<String> {
        Ok(json!([
            { "id": "3", "name": "Mine", "read_only": false },
            { "id": "4", "name": "Holidays", "read_only": true },
        ])
        .to_string())
    }

    fn get_events(&self, _: &str, start: &str, end: &str) -> Result<String> {
        let (from, to) = (start.parse().expect("one"), end.parse().expect("one"));
        let rows = locked(&self.rows);
        let there = rows.iter().filter(|it| !is(&it["cancelled"], &json!(true)));
        let told = there.flat_map(|row| {
            let mut told = vec![Self::told(row)];
            if !row["rrule"].is_null() {
                told.extend(Self::dates(&rows, row, from, to));
                // A series without a date is in no list.
                let is_shown = told.len() > 1 || rows.iter().any(|it| is(&it["of"], &row["id"]));
                told.truncate(if is_shown { told.len() } else { 0 });
            }
            told
        });
        Ok(Value::from_iter(told).to_string())
    }

    fn get_series(&self, _: &str, series: &str) -> Result<String> {
        let rows = locked(&self.rows);
        let row = rows.iter().find(|it| it["id"] == series);
        let row = row.ok_or_else(|| Error::NotFound("the series".into()))?;
        let of: Vec<_> = rows.iter().filter(|it| it["of"] == series).collect();
        let (gone, changed): (Vec<_>, Vec<_>) =
            of.into_iter().partition(|it| it["cancelled"] == true);
        let exdate: Vec<_> = row["exdate"].as_array().into_iter().flatten().collect();
        // A day is skipped by its midnight in UTC.
        let zone = device_zone(Some(BERLIN));
        let stamp = |slot: &&Value| match row["all_day"] == true {
            true => zone.wall(when(slot)).format("%Y%m%dT000000Z").to_string(),
            false => rule_until_text(when(slot)),
        };
        let exdate: Vec<_> = exdate.iter().map(stamp).collect();
        let dates = changed.into_iter().map(|it| {
            let mut date = Self::told(it);
            date["detached"] = json!(true);
            date
        });
        Ok(json!({
            "series": Self::told(row),
            "dates": Value::from_iter(dates),
            "deleted": Value::from_iter(gone.iter().map(|it| it["slot"].clone())),
            "exdate": exdate.join("\n"),
        })
        .to_string())
    }

    fn create_event(&self, _: &str, event_json: &str) -> Result<String> {
        let write: Value = serde_json::from_str(event_json).expect("JSON");
        let mut row = json!({});
        Self::times(&mut row, &write);
        Ok(Self::add(&mut locked(&self.rows), row).to_string())
    }

    fn update_event(&self, event_json: &str) -> Result<String> {
        let write: Value = serde_json::from_str(event_json).expect("JSON");
        let mut rows = locked(&self.rows);
        let (at, slot) = Self::find(&rows, &write);
        let at = at.ok_or_else(|| Error::Conflict("it is gone".into()))?;
        if let Some(slot) = slot {
            let mut date = json!({});
            Self::times(&mut date, &write);
            if self.is_synced() {
                date["of"] = rows[at]["id"].clone();
                date["slot"] = slot;
            } else {
                skip(&mut rows[at], slot);
            }
            return Ok(Self::add(&mut rows, date).to_string());
        }
        if !write["start"].is_null() && !rows[at]["rrule"].is_null() {
            rows[at]["exdate"] = Value::Null;
        }
        Self::times(&mut rows[at], &write);
        let id = rows[at]["id"].clone();
        for slot in write["dropped"].as_array().into_iter().flatten() {
            for row in rows.iter_mut() {
                if is(&row["of"], &id) && row["slot"] == *slot {
                    *row = json!({ "cancelled": true });
                }
            }
        }
        Ok(Self::told(&rows[at]).to_string())
    }

    fn delete_event(&self, reference: &str) -> Result<()> {
        let reference: Value = serde_json::from_str(reference).expect("JSON");
        let mut rows = locked(&self.rows);
        let (Some(at), slot) = Self::find(&rows, &reference) else {
            return Ok(());
        };
        *locked(&self.looks) += usize::from(rows[at]["title"] == format!("{TITLE} 00"));
        if let Some(slot) = slot {
            if self.is_synced() {
                let (of, all_day) = (rows[at]["id"].clone(), rows[at]["all_day"].clone());
                Self::add(
                    &mut rows,
                    json!({ "of": of, "slot": slot, "all_day": all_day, "cancelled": true }),
                );
            } else {
                skip(&mut rows[at], slot);
            }
            return Ok(());
        }
        if !rows[at]["of"].is_null() {
            rows[at]["cancelled"] = json!(true);
            return Ok(());
        }
        let id = rows[at]["id"].clone();
        for row in rows.iter_mut() {
            if row["id"] == id || is(&row["of"], &id) {
                *row = json!({ "cancelled": true });
            }
        }
        Ok(())
    }

    fn list_reminder_lists(&self) -> Result<String> {
        unreachable!()
    }
    fn get_reminders(&self, _: &str) -> Result<String> {
        unreachable!()
    }
    fn create_reminder(&self, _: &str, _: &str) -> Result<String> {
        unreachable!()
    }
    fn update_reminder(&self, _: &str) -> Result<String> {
        unreachable!()
    }
    fn delete_reminder(&self, _: &str) -> Result<()> {
        unreachable!()
    }
}

fn skip(row: &mut Value, slot: Value) {
    match row["exdate"].as_array_mut() {
        Some(skipped) => skipped.push(slot),
        None => row["exdate"] = json!([slot]),
    }
}

fn tried(phone: &Arc<Android>) -> State {
    let runtime = tokio::runtime::Runtime::new().expect("a runtime");
    let state = Mutex::new(State::default());
    let now = Utc.with_ymd_and_hms(2027, 1, 2, 12, 0, 0).unwrap();
    run(
        Arc::clone(phone) as _,
        "3",
        now,
        runtime.handle(),
        &state,
        Pause::ZERO,
    );
    state.into_inner().unwrap()
}

/// What is left of what was there, and nothing of the self-test.
fn is_as_before(phone: &Android) -> bool {
    let rows = locked(&phone.rows);
    let titles: Vec<_> = rows.iter().filter_map(|it| it["title"].as_str()).collect();
    titles == ["Somebody's own"]
}

#[test]
fn every_step_comes_out_as_it_says_where_no_account_takes_it_in() {
    let phone = Android::new(None);
    let state = tried(&phone);
    assert_eq!((state.differs, state.left), (0, 0), "{}", state.report);
    assert!(state.steps > 15, "{}", state.report);
    assert!(
        state.report.contains("belongs to no account"),
        "{}",
        state.report
    );
    assert!(is_as_before(&phone));
}

#[test]
fn every_step_comes_out_as_it_says_where_an_account_has_taken_it_in() {
    for looks in [0, 3] {
        let phone = Android::new(Some(looks));
        let state = tried(&phone);
        assert_eq!((state.differs, state.left), (0, 0), "{}", state.report);
        assert_eq!(state.done, state.of, "{}", state.report);
        assert!(is_as_before(&phone));
    }
}

/// Nobody's event goes that only begins alike.
#[test]
fn only_its_own_titles_are_deleted() {
    let titles = [
        "",
        " 04",
        " 04 neu",
        " 4",
        " 04 Eis",
        " wiederholen",
        " 044",
        " ä",
    ];
    let ours = titles.map(|it| is_ours(&format!("{TITLE}{it}")));
    assert_eq!(ours, [false, true, true, false, false, false, false, false]);
    assert!(!is_ours("Termin"));
}

#[test]
fn what_an_ended_run_left_goes_first() {
    let phone = Android::new(None);
    locked(&phone.rows).push(json!({
        "id": "2", "calendar_id": "3", "title": format!("{TITLE} 04"), "all_day": false,
        "start": "2027-03-09T08:00:00Z", "end": "2027-03-09T08:30:00Z",
        "rrule": "FREQ=DAILY;COUNT=6",
    }));
    let state = tried(&phone);
    assert_eq!((state.differs, state.left), (0, 0), "{}", state.report);
    assert!(is_as_before(&phone));
}

/// A phone that takes a deletion back with the next change of the series is told of.
#[test]
fn a_step_that_comes_out_otherwise_is_told() {
    let phone = Android::new(None);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let probe = Probe {
        phone: DeviceAdapter::new(Arc::clone(&phone) as _),
        handle: runtime.handle(),
        calendar: "3".into(),
        zone: device_zone(Some(BERLIN)),
        first: NaiveDate::from_ymd_opt(2027, 3, 8).unwrap(),
        title: format!("{TITLE} 01"),
        apart: Cell::new(false),
        made: RefCell::default(),
        again: Cell::new(0),
        state: &Mutex::new(State::default()),
    };
    probe.make(&DAILY).unwrap();
    probe.look("as made", Ok(()), "0@09:00");
    let state = locked(probe.state).clone();
    assert_eq!((state.steps, state.differs), (1, 1));
    assert!(
        state
            .report
            .contains("DIFFERENT (other dates): 0@09:00 1@09:00"),
        "{}",
        state.report
    );
    // Dates without their series would be told apart by nothing else.
    probe.clear().unwrap();
    probe.look("gone", Ok(()), "");
    let state = locked(probe.state).clone();
    assert_eq!((state.steps, state.differs), (2, 2));
    assert!(
        state.report.contains("DIFFERENT (0 series)"),
        "{}",
        state.report
    );
}

#[test]
fn only_a_calendar_that_can_be_written_to_is_offered() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let test = SelfTest::default();
    assert!(test.calendars(runtime.handle()).is_err());
    test.on(Android::new(None));
    let offered = test.calendars(runtime.handle()).unwrap();
    assert_eq!(offered, r#"[{"id":"3","name":"Mine"}]"#);
}
