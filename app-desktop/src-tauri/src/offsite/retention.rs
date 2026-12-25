// Which older backups of this device are no longer needed. Fixed on purpose:
// the 7 newest, plus the newest of each of 7 days, 4 weeks and 3 months.
// Periods without a backup do not count, so a device that was off for a while
// keeps its history. Days follow UTC, like the timestamps in the names.

use super::name;
use std::collections::HashSet;

const LAST: usize = 7;
const DAYS: usize = 7;
const WEEKS: usize = 4;
const MONTHS: usize = 3;

fn date_of(stamp: &str) -> Option<time::Date> {
    let month = time::Month::try_from(stamp.get(5..7)?.parse::<u8>().ok()?).ok()?;
    time::Date::from_calendar_date(stamp.get(0..4)?.parse().ok()?, month, stamp.get(8..10)?.parse().ok()?).ok()
}

/// Finished backups with this device id that can go. `current` always stays,
/// also when the clock of the device was wrong before.
pub fn expired(names: &[String], id: &str, current: &str) -> Vec<String> {
    let mut own: Vec<(String, time::Date, &String)> = names
        .iter()
        .filter_map(|n| {
            let parsed = name::parse(n).filter(|p| p.id == id && !p.partial)?;
            Some((parsed.stamp.clone(), date_of(&parsed.stamp)?, n))
        })
        .collect();
    own.sort_by(|a, b| b.0.cmp(&a.0));
    own.dedup_by(|a, b| a.2 == b.2);

    let mut keep: HashSet<&str> = own.iter().take(LAST).map(|b| b.2.as_str()).collect();
    keep.insert(current);
    let mut newest_per = |count: usize, key: &dyn Fn(time::Date) -> (i32, u8)| {
        let mut seen = HashSet::new();
        for (_, date, n) in &own {
            if seen.len() >= count {
                break;
            }
            if seen.insert(key(*date)) {
                keep.insert(n);
            }
        }
    };
    newest_per(DAYS, &|d| (d.to_julian_day(), 0));
    newest_per(WEEKS, &|d| {
        let (year, week, _) = d.to_iso_week_date();
        (year, week)
    });
    newest_per(MONTHS, &|d| (d.year(), d.month() as u8));
    own.iter().filter(|b| !keep.contains(b.2.as_str())).map(|b| b.2.clone()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn backup(id: &str, day: &str, hour: u8) -> String {
        format!("livault-app-PC-{id}-{day}T{hour:02}-00-00-000Z.db")
    }

    #[test]
    fn keeps_newest_days_weeks_and_months() {
        // One backup a day from 1 August to 23 December 2026.
        let mut names = Vec::new();
        let mut date = time::Date::from_calendar_date(2026, time::Month::August, 1).expect("date");
        while date <= time::Date::from_calendar_date(2026, time::Month::December, 23).expect("date") {
            names.push(backup("0a1b2c3d", &format!("{}-{:02}-{:02}", date.year(), date.month() as u8, date.day()), 9));
            date = date.next_day().expect("next");
        }
        let current = names.last().expect("current").clone();
        let gone = expired(&names, "0a1b2c3d", &current);
        let left: Vec<&str> = names.iter().filter(|n| !gone.contains(n)).map(|n| &n[24..34]).collect();
        // Months: 31 Oct, 30 Nov; weeks end on Sunday: 6, 13, 20 Dec; then the 7 newest days.
        assert_eq!(
            left,
            ["2026-10-31", "2026-11-30", "2026-12-06", "2026-12-13", "2026-12-17", "2026-12-18", "2026-12-19",
             "2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23"]
        );
    }

    #[test]
    fn touches_only_finished_files_of_this_device() {
        let mut names: Vec<String> = (0..20).map(|h| backup("ffffffff", "2026-12-23", h)).collect();
        names.extend((0..20).map(|h| backup("0a1b2c3d", "2026-12-23", h)));
        names.push(format!("{}.partial", backup("0a1b2c3d", "2020-01-01", 1)));
        names.push("urlaub.db".into());
        let gone = expired(&names, "0a1b2c3d", &backup("0a1b2c3d", "2026-12-23", 19));
        assert_eq!(gone.len(), 13);
        assert!(gone.iter().all(|n| n.contains("0a1b2c3d") && n.ends_with(".db")));
    }

    #[test]
    fn a_wrong_clock_does_not_cost_the_new_backup() {
        let mut names: Vec<String> = (1..15).map(|d| backup("0a1b2c3d", &format!("2031-01-{d:02}"), 1)).collect();
        let current = backup("0a1b2c3d", "2026-12-23", 9);
        names.push(current.clone());
        assert!(!expired(&names, "0a1b2c3d", &current).contains(&current));
    }
}
