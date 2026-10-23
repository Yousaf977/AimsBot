// tardyService.js - The DB-backed layer for the Tardy Points Policy module.
// tardyCalculator.js does the pure math; this file is what actually reads/
// writes tardy_daily_records, applies office-scoping (reusing the same
// pattern every other office-scoped feature in this app already uses), and
// aggregates daily records into the monthly summaries the dashboard/Excel
// export show.

const { db } = require('../db');
const { officeScopeClause } = require('./conversationsAdmin');
const tardyCalculator = require('./tardyCalculator');
const tardyPolicy = require('./tardyPolicy');

// Minutes-since-midnight -> "H:MM AM/PM", for displaying a late day's actual
// arrival time (and scheduled start) in the dashboard/export - null-safe
// since scheduled_start_minutes/actual_punch_minutes can be null (e.g. a
// no-punch day, which never reaches this function since it's only called
// for days with points > 0, but kept defensive regardless).
function minutesToClockTime(totalMinutes) {
  if (totalMinutes == null) return null;
  const h24 = Math.floor(totalMinutes / 60) % 24;
  const m = totalMinutes % 60;
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

// Called by routes/tardySync.js for each raw daily attendance row a local
// office's sync agent pushes. Runs the actual policy calculation here (not
// on the agent side) so the full audit trail - and the ability to correct a
// past bug in the policy math by recomputing from these stored raw inputs -
// lives in exactly one place. INSERT ... ON CONFLICT DO UPDATE keyed on
// (office, employee_id, work_date) is what makes re-syncing the same day
// safe (see the table's UNIQUE constraint in db/index.js) - a retried or
// manually re-triggered sync always overwrites that one row, never adds a
// duplicate that would double-count into the monthly total.
function upsertDailyRecord(office, { employeeId, employeeName, departmentName, workDate, scheduledStartMinutes, actualPunchMinutes, noPunchReason }) {
  const result = tardyCalculator.calculateDayRecord({ scheduledStartMinutes, actualPunchMinutes });
  const now = Date.now();

  db.prepare(
    `INSERT INTO tardy_daily_records
       (office, employee_id, employee_name, department, work_date, scheduled_start_minutes, actual_punch_minutes, no_punch, no_punch_reason, minutes_late, points, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(office, employee_id, work_date) DO UPDATE SET
       employee_name = excluded.employee_name,
       department = excluded.department,
       scheduled_start_minutes = excluded.scheduled_start_minutes,
       actual_punch_minutes = excluded.actual_punch_minutes,
       no_punch = excluded.no_punch,
       no_punch_reason = excluded.no_punch_reason,
       minutes_late = excluded.minutes_late,
       points = excluded.points,
       synced_at = excluded.synced_at`
  ).run(
    office,
    employeeId,
    employeeName || null,
    departmentName || null,
    workDate,
    scheduledStartMinutes ?? null,
    actualPunchMinutes ?? null,
    result.noPunch ? 1 : 0,
    result.reason || noPunchReason || null,
    result.minutesLate,
    result.points,
    now
  );

  return result;
}

// Shared by routes/tardySync.js's POST /ingest (machine-to-machine, sync-key
// auth) and routes/admin.js's POST /tardy/sync-from-file (browser-extracted
// records, HR-session auth - see frontend/src/localZkbioSync.js) - same
// validate-each-record/reject-individually/record-a-sync-run behavior either
// way, so a batch pushed through either path is handled identically.
function ingestRecords(office, records, extraErrors) {
  let synced = 0;
  const rejected = [];
  for (const record of records || []) {
    const { employeeId, employeeName, departmentName, workDate, scheduledStartMinutes, actualPunchMinutes } = record || {};
    if (!employeeId || !workDate) {
      rejected.push({ record, reason: 'employeeId and workDate are required.' });
      continue;
    }
    try {
      upsertDailyRecord(office, {
        employeeId,
        employeeName,
        departmentName,
        workDate,
        scheduledStartMinutes: scheduledStartMinutes ?? null,
        actualPunchMinutes: actualPunchMinutes ?? null,
      });
      synced += 1;
    } catch (err) {
      rejected.push({ record, reason: err.message });
    }
  }

  recordSyncRun(office, {
    recordsSynced: synced,
    errors: [...(extraErrors || []), ...rejected.map((r) => ({ date: r.record?.workDate, employeeId: r.record?.employeeId, message: r.reason }))],
  });

  return { synced, rejected };
}

// Logged once per sync run by routes/tardySync.js - powers the "Sync
// Health" section of the dashboard/export (see getRecentSyncRuns below).
function recordSyncRun(office, { recordsSynced, errors }) {
  db.prepare(
    'INSERT INTO tardy_sync_runs (office, ran_at, records_synced, errors) VALUES (?, ?, ?, ?)'
  ).run(office, Date.now(), recordsSynced || 0, errors && errors.length ? JSON.stringify(errors) : null);
}

// "Sync Now" button (see db/index.js's comment on
// offices.tardy_sync_trigger_requested_at) - just stamps the request time;
// the paired office PC's agent is expected to poll GET
// /api/tardy-sync/should-sync-now on a short interval and act on it.
function requestSyncNow(office) {
  db.prepare('UPDATE offices SET tardy_sync_trigger_requested_at = ? WHERE city = ?').run(Date.now(), office);
}

// True while a sync has been requested more recently than the last one that
// actually completed for this office - self-resolving the moment a fresh
// tardy_sync_runs row lands (see recordSyncRun above), no separate "clear"
// call needed. An office that's never had a sync run at all (brand new,
// mid-setup) still returns true once triggered, same as any other case.
function shouldSyncNow(office) {
  const row = db.prepare('SELECT tardy_sync_trigger_requested_at FROM offices WHERE city = ?').get(office);
  if (!row?.tardy_sync_trigger_requested_at) return false;
  const lastRun = db
    .prepare('SELECT ran_at FROM tardy_sync_runs WHERE office = ? ORDER BY ran_at DESC LIMIT 1')
    .get(office);
  return !lastRun || lastRun.ran_at < row.tardy_sync_trigger_requested_at;
}

// Last few sync runs for the given office scope, most recent first - lets
// HR see at a glance whether a recent sync had unresolved gaps (a locked
// TimeNet.db file, etc.) rather than silently trusting an incomplete report.
function getRecentSyncRuns(officeScope, limit = 10) {
  const { clause, params } = officeScopeClause(officeScope, 'office');
  const rows = db
    .prepare(`SELECT office, ran_at, records_synced, errors FROM tardy_sync_runs WHERE ${clause} ORDER BY ran_at DESC LIMIT ?`)
    .all(...params, limit);
  return rows.map((r) => ({
    office: r.office,
    ranAt: r.ran_at,
    recordsSynced: r.records_synced,
    errors: r.errors ? JSON.parse(r.errors) : [],
  }));
}

function monthBounds(month) {
  // month is 'YYYY-MM' - work_date is stored as 'YYYY-MM-DD' text, so a
  // simple LIKE prefix match is both correct and sargable (no date parsing
  // needed at query time).
  return `${month}-%`;
}

// HR can view/export/delete more than one month at once (e.g. comparing
// July+August side by side) - every caller that used to take a single
// 'YYYY-MM' string now accepts that OR an array of them, going through this
// one shared normalizer so "one month" and "several months" are never two
// separate code paths that could drift apart. Matches officeScopeClause's
// own string-or-array convention elsewhere in this file.
//
// A custom date range ({ from, to }, both 'YYYY-MM-DD', inclusive) is also
// accepted in the same slot (e.g. 12 Aug to 12 Sep) - see isDateRange.
function isDateRange(months) {
  return !!months && !Array.isArray(months) && typeof months === 'object' && !!months.from && !!months.to;
}

function monthsClause(months) {
  if (isDateRange(months)) {
    return { clause: `(work_date >= ? AND work_date <= ?)`, params: [months.from, months.to] };
  }
  const list = Array.isArray(months) ? months : [months];
  return { clause: `substr(work_date, 1, 7) IN (${list.map(() => '?').join(',')})`, params: list };
}

// Flags/point-overrides are stored per calendar month, so a date range
// matches every month it touches.
function monthsFlagClause(months) {
  if (isDateRange(months)) {
    return { clause: `(month >= ? AND month <= ?)`, params: [months.from.slice(0, 7), months.to.slice(0, 7)] };
  }
  const list = Array.isArray(months) ? months : [months];
  return { clause: `month IN (${list.map(() => '?').join(',')})`, params: list };
}

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// [start, end] date pairs covered by the selection (one per month, or the
// single custom range).
function selectionPeriods(months) {
  if (isDateRange(months)) return [[months.from, months.to]];
  const list = Array.isArray(months) ? months : [months];
  return list.map((m) => {
    const [y, mo] = m.split('-').map(Number);
    return [`${m}-01`, `${m}-${String(new Date(y, mo, 0).getDate()).padStart(2, '0')}`];
  });
}

// Per explicit instruction: an employee with no attendance record on a
// working day (no thumb impression at all) is automatically Absent. Fills
// only weekdays that aren't Sunday or a declared holiday, only BETWEEN the
// employee's own first record in each period and yesterday (today's thumb
// may simply not have synced yet, and days before their first record can't
// be told apart from "not hired yet"). Mutates `entry` in place.
function fillAbsentDaysForEntry(entry, key, periods, holidays, classificationByDayKey, lateDaysByKey) {
  const have = new Set(entry.days.map((d) => d.workDate));
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const lastAllowed = ymd(yesterday);

  for (const [start, end] of periods) {
    const inPeriod = entry.days.filter((d) => d.workDate >= start && d.workDate <= end).map((d) => d.workDate).sort();
    if (inPeriod.length === 0) continue;
    const upper = end < lastAllowed ? end : lastAllowed;
    for (let d = new Date(`${inPeriod[0]}T00:00:00`); ; d.setDate(d.getDate() + 1)) {
      const dateStr = ymd(d);
      if (dateStr > upper) break;
      if (have.has(dateStr) || d.getDay() === 0 || holidays.has(dateStr)) continue;
      have.add(dateStr);
      const classification = classificationByDayKey.get(`${entry.office}::${entry.employeeId}::${dateStr}`) || null;
      entry.days.push({
        workDate: dateStr, noPunch: true, noPunchReason: 'no_attendance', minutesLate: null, points: 0,
        scheduledStartTime: null, actualPunchTime: null, managementOverride: false, waived: false, waivedReason: '',
        dailyOverridden: false, dailyOverrideReason: '', classification, synthesizedAbsent: true,
      });
      entry.summaryDays.push({ noPunch: true, minutesLate: null, points: 0, month: dateStr.slice(0, 7) });
      if (!lateDaysByKey.has(key)) lateDaysByKey.set(key, []);
      lateDaysByKey.get(key).push({
        workDate: dateStr, noPunch: true, minutesLate: null, points: 0, scheduledStartTime: null, actualPunchTime: null,
        dailyOverridden: false, dailyOverrideReason: '', classification, synthesizedAbsent: true,
      });
    }
  }
}

// One row per employee for the given office scope + month(s) ('YYYY-MM', or
// an array of them - selecting several combines that employee's data across
// all of them into one row, not one row per month), combining
// tardy_daily_records (via tardyCalculator.summarizeMonth) with this
// employee's manual flaggedForReview state for those months, the HR-editable
// Management Personnel list, and any HR-set day-wide overrides (e.g. a rain
// day) - the latter two are applied here, at read time, as overlays on top
// of the raw synced rows (never mutating tardy_daily_records itself), so
// adding/removing either takes effect immediately and retroactively across
// every already-synced day, with zero risk to the underlying audit data.
function getMonthlySummary(officeScope, months) {
  const { clause, params } = officeScopeClause(officeScope, 'office');
  const { clause: monthClause, params: monthParams } = monthsClause(months);
  const rows = db
    .prepare(
      `SELECT office, employee_id, employee_name, department, work_date, scheduled_start_minutes, actual_punch_minutes, no_punch, no_punch_reason, minutes_late, points
       FROM tardy_daily_records
       WHERE ${clause} AND ${monthClause}
       ORDER BY employee_id, work_date`
    )
    .all(...params, ...monthParams);

  // Management Personnel overlay: employees on this list use
  // MANAGEMENT_SHIFT_START_MINUTES instead of whatever the sync agent itself
  // computed - added/removed by HR from the dashboard (see
  // add/removeManagementPersonnel below), independent of the agent's own
  // department-based classification.
  const managementRows = db.prepare(`SELECT office, employee_id FROM tardy_management_personnel WHERE ${clause}`).all(...params);
  const managementSet = new Set(managementRows.map((r) => `${r.office}::${r.employee_id}`));

  // Day-override ("rain day") overlay, scoped to these months. `reason` is
  // carried alongside the grace cutoff so a waived day's row can show WHY
  // it was waived (e.g. "Heavy rain") in the Excel export, not just that it
  // was - see tardyExcelExport.js.
  const overrideRows = db
    .prepare(`SELECT office, work_date, grace_until_minutes, reason FROM tardy_day_overrides WHERE ${clause} AND ${monthClause}`)
    .all(...params, ...monthParams);
  const graceUntilByDay = new Map(overrideRows.map((r) => [`${r.office}::${r.work_date}`, r.grace_until_minutes]));
  const overrideReasonByDay = new Map(overrideRows.map((r) => [`${r.office}::${r.work_date}`, r.reason || '']));

  // Single-day manual override (see db/index.js's comment on
  // tardy_daily_point_overrides) - HR directly correcting ONE employee's
  // points for ONE specific late day (e.g. that particular late arrival was
  // individually approved), as distinct from the office-wide day override
  // above (waives everyone) and the whole-month total override further
  // down (replaces the entire combined total). Keyed by exact date, so it
  // always wins over whatever the raw calculation/management-shift/day-wide
  // waiver produced for that one day.
  const dailyOverrideRows = db
    .prepare(`SELECT office, employee_id, work_date, override_points, reason FROM tardy_daily_point_overrides WHERE ${clause} AND ${monthClause}`)
    .all(...params, ...monthParams);
  const dailyOverrideByDayKey = new Map(
    dailyOverrideRows.map((r) => [`${r.office}::${r.employee_id}::${r.work_date}`, { overridePoints: r.override_points, reason: r.reason || '' }])
  );

  // HR's classification of WHY a specific late/absent day happened (see
  // db/index.js's comment on tardy_day_classifications) - purely
  // descriptive, never changes points/minutesLate itself, just carried
  // alongside them the same read-time-overlay way as dailyOverride above.
  const classificationRows = db
    .prepare(`SELECT office, employee_id, work_date, classification FROM tardy_day_classifications WHERE ${clause} AND ${monthClause}`)
    .all(...params, ...monthParams);
  const classificationByDayKey = new Map(
    classificationRows.map((r) => [`${r.office}::${r.employee_id}::${r.work_date}`, r.classification])
  );

  // Every late-or-absent day's actual date + arrival time, kept alongside
  // the aggregate totals - per explicit request, so HR can see WHEN someone
  // was late/absent, not just how many times, and classify each one.
  const lateDaysByKey = new Map();

  // Company-wide holidays (see db/index.js's comment on tardy_holidays) -
  // fetched here, BEFORE the main row loop below, so a holiday added AFTER
  // an employee's attendance already synced for that date still retroactively
  // neutralizes it (zero points, not counted as absent either) the same
  // read-time-overlay way the Management/day-override/classification maps
  // above do - adding/removing a holiday takes effect immediately across
  // every already-synced day, with zero risk to the underlying audit data in
  // tardy_daily_records itself (never mutated).
  const holidays = listHolidayDateSet();
  const holidayReasonByDate = new Map(
    db.prepare('SELECT work_date, reason FROM tardy_holidays').all().map((r) => [r.work_date, r.reason || ''])
  );

  // Group by (office, employee_id) - the same employee_id could theoretically
  // repeat across offices (ZKBio Time.Net's emp_pin is only unique WITHIN one
  // office's own TimeNet.db, there is no company-wide employee id space),
  // so office must be part of the grouping key, not just employee_id alone.
  const byEmployee = new Map();
  for (const row of rows) {
    const key = `${row.office}::${row.employee_id}`;
    if (!byEmployee.has(key)) {
      byEmployee.set(key, { office: row.office, employeeId: row.employee_id, employeeName: row.employee_name, department: row.department, days: [], summaryDays: [] });
    }
    const entry = byEmployee.get(key);
    entry.employeeName = row.employee_name || entry.employeeName; // keep the latest non-null name seen
    entry.department = row.department || entry.department;

    const noPunch = !!row.no_punch;
    const isManagement = managementSet.has(key);

    // A day override ("rain day" etc. - see setDayOverride) REPLACES the
    // effective shift-start time for EVERYONE at this office on this date,
    // even Management Personnel - per explicit instruction, that day then
    // works exactly like a fresh day that started at the override time:
    // lateness is computed with the EXACT SAME formula as any ordinary day,
    // just against this new baseline instead of the original schedule.
    // Arriving at/before it is fully on-time (0 points, minutesLate <= 0);
    // arriving after it scores normally relative to the override time, not
    // the original scheduled start.
    const graceUntilMinutes = graceUntilByDay.get(`${row.office}::${row.work_date}`);
    const hasDayOverride = graceUntilMinutes != null;
    const effectiveScheduledStartMinutes = hasDayOverride
      ? graceUntilMinutes
      : isManagement
        ? tardyPolicy.MANAGEMENT_SHIFT_START_MINUTES
        : row.scheduled_start_minutes;

    // Only recompute when some overlay actually changes the schedule used -
    // otherwise trust the already-stored value exactly as the sync agent/
    // calculator produced it (zero behavior change for an ordinary day with
    // no override active at all).
    let minutesLate = row.minutes_late;
    let points = row.points;
    const scheduleOverridden = !noPunch && effectiveScheduledStartMinutes !== row.scheduled_start_minutes;
    if (scheduleOverridden) {
      minutesLate = tardyCalculator.computeMinutesLate(effectiveScheduledStartMinutes, row.actual_punch_minutes);
      points = tardyCalculator.minutesLateToPoints(minutesLate);
    }
    // Kept only for display/debugging ("was this day affected by Management
    // Personnel's earlier start, or by a day override instead?") - a day
    // override always wins when both would apply on the same date.
    const managementOverride = !noPunch && isManagement && !hasDayOverride && scheduleOverridden;

    // A day override "waiver" badge now means exactly "fully on-time
    // because of the override" - minutesLate is already computed against
    // the override time above, so this is just minutesLate <= 0 on an
    // overridden day, the same way any ordinary on-time day works out to
    // 0 points. A day override that someone STILL arrived late against
    // (after recomputing from the new baseline) is a real, normal tardy -
    // not waived - and scores/displays exactly like one.
    const waived = hasDayOverride && !noPunch && minutesLate <= 0;

    // A date declared a company holiday AFTER attendance for it already
    // synced (e.g. an unplanned day off announced the same day) fully
    // neutralizes that day for EVERY employee - zero points, and not counted
    // as absent either, exactly as if it never happened - same retroactive
    // read-time-overlay treatment as the other maps above.
    const isHoliday = holidays.has(row.work_date);
    let displayPoints = (waived || isHoliday) ? 0 : points;

    // Single-day manual override always wins last - HR correcting one
    // specific day's points directly (e.g. that late arrival was
    // individually approved) overrides even a day-wide waiver's math, since
    // it's a more specific, more deliberate HR action for that exact day.
    const dailyOverride = dailyOverrideByDayKey.get(`${row.office}::${row.employee_id}::${row.work_date}`);
    if (dailyOverride) displayPoints = dailyOverride.overridePoints;

    entry.days.push({
      workDate: row.work_date,
      noPunch,
      noPunchReason: row.no_punch_reason,
      minutesLate,
      points: displayPoints,
      // Every day's clock times (not just late ones) - the Excel export
      // renders one row per punch, matching HR's existing manual report,
      // so it needs a time for on-time days too, not only late days.
      scheduledStartTime: minutesToClockTime(effectiveScheduledStartMinutes),
      actualPunchTime: minutesToClockTime(row.actual_punch_minutes),
      managementOverride,
      waived,
      waivedReason: waived ? overrideReasonByDay.get(`${row.office}::${row.work_date}`) || '' : '',
      dailyOverridden: !!dailyOverride,
      dailyOverrideReason: dailyOverride ? dailyOverride.reason : '',
      classification: classificationByDayKey.get(`${row.office}::${row.employee_id}::${row.work_date}`) || null,
      holiday: isHoliday,
      holidayReason: isHoliday ? holidayReasonByDate.get(row.work_date) || '' : '',
    });
    // Separate array fed to tardyCalculator.summarizeMonth below - a waived
    // OR holiday day must not count toward totalPoints/lateInstances/
    // noPunchDays at all (fully treated as if it never happened for
    // scoring), while the display array above still shows the true
    // noPunch/minutesLate for transparency. `month` tags which calendar
    // month this day belongs to, used below to swap in a manual points
    // override for just that month even when several months are combined
    // into one row.
    entry.summaryDays.push({
      noPunch: isHoliday ? false : noPunch,
      minutesLate: (waived || isHoliday) ? 0 : minutesLate,
      points: displayPoints,
      month: row.work_date.slice(0, 7),
    });

    // A waived (office-wide override) day is excluded here entirely (not
    // just zeroed out) - per explicit instruction, once a day override
    // waives it, that row should not appear in this list at all anymore,
    // matching lateInstances above (which already excludes it from the
    // count). A day that HR individually edited via dailyOverride, though,
    // STAYS visible even at 0 points - unlike the office-wide waiver, this
    // is HR directly editing this exact row in place, so hiding it out from
    // under them the moment they set it to 0 would be confusing; it also
    // carries dailyOverridden/dailyOverrideReason so the row can show its
    // edited state and offer a reset back to the computed value.
    // Absent (noPunch) days are included here too now, not just late ones -
    // the classification dropdown (informed/uninformed late, informed/
    // uninformed absent, approved/unapproved leave) needs somewhere to
    // attach to every flagged day, not only ones with minutesLate > 0.
    if ((noPunch || minutesLate > 0) && !waived && !isHoliday) {
      if (!lateDaysByKey.has(key)) lateDaysByKey.set(key, []);
      lateDaysByKey.get(key).push({
        workDate: row.work_date,
        noPunch,
        minutesLate,
        points: displayPoints,
        scheduledStartTime: minutesToClockTime(effectiveScheduledStartMinutes),
        actualPunchTime: minutesToClockTime(row.actual_punch_minutes),
        dailyOverridden: !!dailyOverride,
        dailyOverrideReason: dailyOverride ? dailyOverride.reason : '',
        classification: classificationByDayKey.get(`${row.office}::${row.employee_id}::${row.work_date}`) || null,
      });
    }
  }

  // With more than one month selected, an employee can have a SEPARATE
  // flag/notes row per month (flags are stored per-month, see
  // setMonthlyFlag) - combined here so one selected range still shows one
  // row per employee: flagged if ANY selected month was flagged, notes
  // joined together (prefixed with which month each came from once there's
  // more than one, so a combined note is never ambiguous about when it was
  // written).
  const { clause: flagMonthClause, params: flagMonthParams } = monthsFlagClause(months);
  const flagRows = db
    .prepare(`SELECT office, employee_id, month, flagged, notes FROM tardy_monthly_flags WHERE ${clause} AND ${flagMonthClause}`)
    .all(...params, ...flagMonthParams);
  const flagsByKey = new Map();
  for (const f of flagRows) {
    const key = `${f.office}::${f.employee_id}`;
    if (!flagsByKey.has(key)) flagsByKey.set(key, []);
    flagsByKey.get(key).push(f);
  }
  const multipleMonths = isDateRange(months) || (Array.isArray(months) && months.length > 1);

  // HR-editable manual points override (see db/index.js's comment on
  // tardy_points_overrides) - keyed the same per-month way as flags above,
  // combined the same way: when several months are selected, only the
  // specific overridden month's slice of the combined total is swapped out,
  // the rest still sum normally.
  const pointsOverrideRows = db
    .prepare(`SELECT office, employee_id, month, override_points FROM tardy_points_overrides WHERE ${clause} AND ${flagMonthClause}`)
    .all(...params, ...flagMonthParams);
  const overridesByKey = new Map();
  for (const o of pointsOverrideRows) {
    const key = `${o.office}::${o.employee_id}`;
    if (!overridesByKey.has(key)) overridesByKey.set(key, []);
    overridesByKey.get(key).push(o);
  }

  const periods = selectionPeriods(months);
  for (const [key, entry] of byEmployee) {
    fillAbsentDaysForEntry(entry, key, periods, holidays, classificationByDayKey, lateDaysByKey);
  }

  const summaries = [];
  for (const [key, entry] of byEmployee) {
    const monthSummary = tardyCalculator.summarizeMonth(entry.summaryDays);
    const flagsForEmployee = flagsByKey.get(key) || [];
    const notes = flagsForEmployee
      .filter((f) => f.notes)
      .map((f) => (multipleMonths ? `[${f.month}] ${f.notes}` : f.notes))
      .join(' | ');

    const overridesForEmployee = overridesByKey.get(key) || [];
    let totalPoints = monthSummary.totalPoints;
    for (const o of overridesForEmployee) {
      const originalMonthPoints = entry.summaryDays.filter((d) => d.month === o.month).reduce((sum, d) => sum + d.points, 0);
      totalPoints = totalPoints - originalMonthPoints + o.override_points;
    }
    const pointsOverridden = overridesForEmployee.length > 0;
    const deduction = pointsOverridden ? tardyCalculator.pointsToDeduction(totalPoints) : null;

    summaries.push({
      office: entry.office,
      employeeId: entry.employeeId,
      employeeName: entry.employeeName,
      department: entry.department || '',
      // Exposed at the employee level (not just used internally for the
      // shift-start overlay above) so tardyExcelExport.js can list
      // Management Personnel first in the report, per explicit instruction.
      isManagement: managementSet.has(key),
      ...monthSummary,
      ...(pointsOverridden
        ? {
            totalPoints,
            deductionDays: deduction ? deduction.days : 0,
            deductionLabel: deduction ? deduction.label : 'None',
            incentiveEligible: tardyCalculator.isIncentiveEligible(totalPoints),
          }
        : {}),
      pointsOverridden,
      lateDays: (lateDaysByKey.get(key) || []).sort((a, b) => a.workDate.localeCompare(b.workDate)),
      days: entry.days.slice().sort((a, b) => a.workDate.localeCompare(b.workDate)),
      flaggedForReview: flagsForEmployee.some((f) => f.flagged),
      notes,
    });
  }
  return summaries;
}

// HR-editable manual flag - deliberately separate from anything
// tardyCalculator.js computes (see db/index.js's comment on
// tardy_monthly_flags).
function setMonthlyFlag(office, employeeId, month, flagged, notes) {
  db.prepare(
    `INSERT INTO tardy_monthly_flags (office, employee_id, month, flagged, notes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(office, employee_id, month) DO UPDATE SET
       flagged = excluded.flagged, notes = excluded.notes, updated_at = excluded.updated_at`
  ).run(office, employeeId, month, flagged ? 1 : 0, notes || null, Date.now());
}

// Permanently deletes one employee's daily records for one office +
// month(s) - 'YYYY-MM', or an array of them when HR has several months
// selected on screen (e.g. removing a bad test sync spanning more than one
// month). Also clears their flaggedForReview/notes for those same months,
// since there's nothing left for a stale flag to describe once the
// underlying days are gone. Does NOT touch tardy_management_personnel or
// tardy_day_overrides - those are HR-configured settings, not synced data,
// and removing records shouldn't silently undo a management-status
// decision or a rain-day override someone set deliberately. Returns how
// many day-rows were actually deleted, so the caller can tell "deleted 12
// records" from "there was nothing to delete" without a separate lookup.
function deleteMonthlyRecords(office, employeeId, months) {
  const { clause: monthClause, params: monthParams } = monthsClause(months);
  const { clause: flagMonthClause, params: flagMonthParams } = monthsFlagClause(months);
  const result = db
    .prepare(`DELETE FROM tardy_daily_records WHERE office = ? AND employee_id = ? AND ${monthClause}`)
    .run(office, employeeId, ...monthParams);
  db.prepare(`DELETE FROM tardy_monthly_flags WHERE office = ? AND employee_id = ? AND ${flagMonthClause}`).run(office, employeeId, ...flagMonthParams);
  return result.changes;
}

// "Delete All" - every employee's daily records for the given office scope
// (string/array/null, same semantics as getMonthlySummary/resolveOfficeScopeFor
// elsewhere) + month(s), in one action. Never reaches wider than whatever
// months/offices were actually passed in (never "delete this office's
// entire history" implicitly) and to whatever office scope the caller was
// actually resolved to server-side (an office-role HR account can only
// ever reach their own office here, same as every other tardy route).
// Same as deleteMonthlyRecords, leaves Management Personnel and day
// overrides untouched - those are settings, not synced data.
function deleteAllRecordsForScope(officeScope, months) {
  const { clause, params } = officeScopeClause(officeScope, 'office');
  const { clause: monthClause, params: monthParams } = monthsClause(months);
  const { clause: flagMonthClause, params: flagMonthParams } = monthsFlagClause(months);
  const result = db
    .prepare(`DELETE FROM tardy_daily_records WHERE ${clause} AND ${monthClause}`)
    .run(...params, ...monthParams);
  db.prepare(`DELETE FROM tardy_monthly_flags WHERE ${clause} AND ${flagMonthClause}`).run(...params, ...flagMonthParams);
  return result.changes;
}

// Management Personnel list (see db/index.js's comment on
// tardy_management_personnel) - HR adds/removes an employee ID here and
// getMonthlySummary applies the earlier shift-start time to them from that
// point on, retroactively across every already-synced day.
// The employee's real name as already known from their actual synced
// attendance data (the most recent non-null employee_name seen for this
// office+id in tardy_daily_records) - so HR only ever has to type an
// Employee ID, never spell a name by hand or risk it drifting from what
// ZKBio itself reports. Returns null if this employee has never been synced
// yet (nothing to fetch it from).
function resolveSyncedEmployeeName(office, employeeId) {
  const row = db
    .prepare(
      `SELECT employee_name FROM tardy_daily_records
       WHERE office = ? AND employee_id = ? AND employee_name IS NOT NULL
       ORDER BY synced_at DESC LIMIT 1`
    )
    .get(office, employeeId);
  return row?.employee_name || null;
}

function listManagementPersonnel(officeScope) {
  const { clause, params } = officeScopeClause(officeScope, 'office');
  return db
    .prepare(`SELECT office, employee_id, employee_name, added_at FROM tardy_management_personnel WHERE ${clause} ORDER BY office, employee_id`)
    .all(...params)
    .map((r) => ({
      office: r.office,
      employeeId: r.employee_id,
      // Always prefer the live-synced name over whatever was stored at
      // add-time, so a later ZKBio name correction is reflected here too,
      // not frozen at whatever it was when this employee was first added.
      employeeName: resolveSyncedEmployeeName(r.office, r.employee_id) || r.employee_name,
      addedAt: r.added_at,
    }));
}

// HR only ever has to type the Employee ID - if no name is explicitly
// passed, it's auto-resolved from that employee's own already-synced
// attendance data (see resolveSyncedEmployeeName above). COALESCE on
// conflict means re-adding an already-listed employee with no resolved name
// (e.g. re-added before they've ever been synced) never wipes a name that
// was already known.
function addManagementPersonnel(office, employeeId, employeeName) {
  const resolvedName = employeeName || resolveSyncedEmployeeName(office, employeeId);
  db.prepare(
    `INSERT INTO tardy_management_personnel (office, employee_id, employee_name, added_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(office, employee_id) DO UPDATE SET
       employee_name = COALESCE(excluded.employee_name, tardy_management_personnel.employee_name)`
  ).run(office, employeeId, resolvedName, Date.now());
  return { employeeName: resolvedName };
}

function removeManagementPersonnel(office, employeeId) {
  db.prepare('DELETE FROM tardy_management_personnel WHERE office = ? AND employee_id = ?').run(office, employeeId);
}

// Admin Staff attendance (see db/index.js's comment on
// tardy_admin_staff_records) - office staff never captured by the ZKBio
// sync agent at all, so HR enters their day-by-day check-in/check-out here
// instead. Works the same way across every office (Faisalabad, Lahore,
// Islamabad) - not specific to any one of them.
function listAdminStaffRecords(officeScope, month) {
  const { clause, params } = officeScopeClause(officeScope, 'office');
  const monthClause = month ? ' AND work_date LIKE ?' : '';
  const args = month ? [...params, monthBounds(month)] : params;
  return db
    .prepare(
      `SELECT office, employee_id, employee_name, work_date, scheduled_start_minutes, check_in_minutes, check_out_minutes, added_at
       FROM tardy_admin_staff_records WHERE ${clause}${monthClause} ORDER BY work_date DESC, employee_id`
    )
    .all(...args)
    .map((r) => ({
      office: r.office,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      workDate: r.work_date,
      scheduledStartMinutes: r.scheduled_start_minutes,
      checkInMinutes: r.check_in_minutes,
      checkOutMinutes: r.check_out_minutes,
      addedAt: r.added_at,
    }));
}

// Only the Employee ID is ever required from HR - the name is resolved
// automatically (same "type it once, never again" convention as
// addManagementPersonnel above): first from this employee's own most
// recent Admin Staff entry in ANY office (so switching which day/office
// you're logging for never asks for it twice), then falling back to
// resolveSyncedEmployeeName in case this same ID also has real ZKBio-synced
// history for some reason. COALESCE on conflict below means leaving the
// name blank on a later entry never wipes out a name already on file.
function resolveAdminStaffName(employeeId) {
  const row = db
    .prepare(
      `SELECT employee_name FROM tardy_admin_staff_records
       WHERE employee_id = ? AND employee_name IS NOT NULL
       ORDER BY added_at DESC LIMIT 1`
    )
    .get(employeeId);
  return row?.employee_name || null;
}

// Per explicit instruction: there is no separate "Scheduled Start" FIELD
// HR fills in, and it's never one fixed clock time for everyone (a real
// example given: Ali's shift is 1 PM-1 AM one week, 3 PM-3 AM the next,
// and that must never require a code change). Each employee's required
// time is established from their own FIRST-EVER Check In (so that first
// day is on-time by definition, no arbitrary default needed), then stays
// fixed for every day after that - UNLESS HR is logging a shift change,
// in which case (see the isNewShift flag on addAdminStaffRecord below)
// that submission's Check In becomes the new required time going forward,
// through the exact same Check In/Check Out form - never a separate
// mechanism, and never touching code.
function resolveAdminStaffRequiredTime(employeeId) {
  const row = db
    .prepare(
      `SELECT scheduled_start_minutes FROM tardy_admin_staff_records
       WHERE employee_id = ?
       ORDER BY added_at DESC LIMIT 1`
    )
    .get(employeeId);
  return row ? row.scheduled_start_minutes : null; // null = no prior entry at all - this will be their first
}

// Writes to tardy_admin_staff_records (HR's own editable log, with
// check-out kept for reference) AND, via upsertDailyRecord, to the exact
// same tardy_daily_records row every ZKBio-synced employee gets - that's
// what makes their points actually show up in the monthly summary/export,
// computed by the same tardyCalculator math as everyone else, with no
// separate calculation path to keep in sync.
// isNewShift: HR is logging that this employee's shift has changed (e.g.
// Ali moving from 1 PM-1 AM to 3 PM-3 AM) - this submission's Check In
// becomes the new required time from here on, through this same form,
// nothing else needed. Without it (the normal case, every ordinary day),
// Check In is just compared against whatever required time is already on
// file for this employee - bootstrapped from their first-ever entry if
// this is it, otherwise left completely untouched.
function addAdminStaffRecord(office, { employeeId, employeeName, workDate, checkInMinutes, checkOutMinutes, isNewShift }) {
  const resolvedName = employeeName || resolveAdminStaffName(employeeId) || resolveSyncedEmployeeName(office, employeeId);
  const existingRequiredTime = resolveAdminStaffRequiredTime(employeeId);
  // Bootstrapped from THIS Check In when there's nothing on file yet, or
  // when HR is explicitly declaring a shift change - otherwise the
  // established required time is left exactly as it was. The final `?? 0`
  // only matters for the degenerate case of a brand-new employee's very
  // first entry having no Check In at all (nothing to bootstrap from yet) -
  // not a business-hours assumption, just satisfying the DB's NOT NULL
  // column until a real Check In actually establishes their baseline.
  const requiredTime =
    isNewShift || existingRequiredTime == null
      ? checkInMinutes ?? existingRequiredTime ?? 0
      : existingRequiredTime;

  db.prepare(
    `INSERT INTO tardy_admin_staff_records
       (office, employee_id, employee_name, work_date, scheduled_start_minutes, check_in_minutes, check_out_minutes, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(office, employee_id, work_date) DO UPDATE SET
       employee_name = COALESCE(excluded.employee_name, tardy_admin_staff_records.employee_name),
       check_in_minutes = excluded.check_in_minutes,
       check_out_minutes = excluded.check_out_minutes,
       added_at = excluded.added_at`
  ).run(office, employeeId, resolvedName, workDate, requiredTime, checkInMinutes ?? null, checkOutMinutes ?? null, Date.now());

  const result = upsertDailyRecord(office, {
    employeeId,
    employeeName: resolvedName,
    workDate,
    scheduledStartMinutes: requiredTime,
    actualPunchMinutes: checkInMinutes ?? null,
    noPunchReason: checkInMinutes == null ? 'Admin Staff - no check-in entered' : null,
  });

  return { ...result, employeeName: resolvedName, scheduledStartMinutes: requiredTime };
}

// Removes both the HR-facing log row and its corresponding
// tardy_daily_records row - otherwise a deleted Admin Staff entry would
// vanish from this section's own list but keep contributing points to the
// monthly summary forever, since that row lives independently once written.
function removeAdminStaffRecord(office, employeeId, workDate) {
  db.prepare('DELETE FROM tardy_admin_staff_records WHERE office = ? AND employee_id = ? AND work_date = ?').run(office, employeeId, workDate);
  db.prepare('DELETE FROM tardy_daily_records WHERE office = ? AND employee_id = ? AND work_date = ?').run(office, employeeId, workDate);
}

// Day overrides ("rain day", see db/index.js's comment on
// tardy_day_overrides). `month` optional - omit to list every override in
// scope regardless of month.
function listDayOverrides(officeScope, month) {
  const { clause, params } = officeScopeClause(officeScope, 'office');
  const monthClause = month ? ' AND work_date LIKE ?' : '';
  const args = month ? [...params, monthBounds(month)] : params;
  return db
    .prepare(`SELECT office, work_date, grace_until_minutes, reason, updated_at FROM tardy_day_overrides WHERE ${clause}${monthClause} ORDER BY work_date DESC`)
    .all(...args)
    .map((r) => ({ office: r.office, workDate: r.work_date, graceUntilMinutes: r.grace_until_minutes, reason: r.reason || '', updatedAt: r.updated_at }));
}

function setDayOverride(office, workDate, graceUntilMinutes, reason) {
  db.prepare(
    `INSERT INTO tardy_day_overrides (office, work_date, grace_until_minutes, reason, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(office, work_date) DO UPDATE SET
       grace_until_minutes = excluded.grace_until_minutes, reason = excluded.reason, updated_at = excluded.updated_at`
  ).run(office, workDate, graceUntilMinutes, reason || null, Date.now());
}

function removeDayOverride(office, workDate) {
  db.prepare('DELETE FROM tardy_day_overrides WHERE office = ? AND work_date = ?').run(office, workDate);
}

// Company-wide holidays (see db/index.js's comment on tardy_holidays) - no
// office parameter anywhere here, on purpose: these always apply to every
// office at once. `month` optional - omit to list every holiday on file
// regardless of month.
function listHolidays(month) {
  const monthClause = month ? 'WHERE work_date LIKE ?' : '';
  const args = month ? [monthBounds(month)] : [];
  return db
    .prepare(`SELECT work_date, reason, added_at FROM tardy_holidays ${monthClause} ORDER BY work_date DESC`)
    .all(...args)
    .map((r) => ({ workDate: r.work_date, reason: r.reason || '', addedAt: r.added_at }));
}

function addHoliday(workDate, reason) {
  db.prepare(
    `INSERT INTO tardy_holidays (work_date, reason, added_at)
     VALUES (?, ?, ?)
     ON CONFLICT(work_date) DO UPDATE SET reason = excluded.reason, added_at = excluded.added_at`
  ).run(workDate, reason || null, Date.now());
}

function removeHoliday(workDate) {
  db.prepare('DELETE FROM tardy_holidays WHERE work_date = ?').run(workDate);
}

// HR's classification of one employee's one late/absent day (see
// db/index.js's comment on tardy_day_classifications). `classification`
// null clears it back to unclassified - validated against
// tardyPolicy.DAY_CLASSIFICATION_KEYS by the route, not re-checked here.
function setDayClassification(office, employeeId, workDate, classification) {
  if (classification == null) {
    db.prepare('DELETE FROM tardy_day_classifications WHERE office = ? AND employee_id = ? AND work_date = ?').run(office, employeeId, workDate);
    return;
  }
  db.prepare(
    `INSERT INTO tardy_day_classifications (office, employee_id, work_date, classification, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(office, employee_id, work_date) DO UPDATE SET classification = excluded.classification, updated_at = excluded.updated_at`
  ).run(office, employeeId, workDate, classification, Date.now());
}

// Every holiday date on file as a plain Set of 'YYYY-MM-DD' strings, for
// tardyExcelExport.js's day-by-day gap scan - a plain Set lookup there is
// simpler and faster than re-querying per date.
function listHolidayDateSet() {
  return new Set(db.prepare('SELECT work_date FROM tardy_holidays').all().map((r) => r.work_date));
}

// Manual points override (see db/index.js's comment on
// tardy_points_overrides, and getMonthlySummary above for how it's applied
// as a read-time overlay). `month` optional - omit to list every override
// in scope regardless of month.
function listPointsOverrides(officeScope, month) {
  const { clause, params } = officeScopeClause(officeScope, 'office');
  const monthClause = month ? ' AND month = ?' : '';
  const args = month ? [...params, month] : params;
  return db
    .prepare(`SELECT office, employee_id, month, override_points, reason, updated_at FROM tardy_points_overrides WHERE ${clause}${monthClause} ORDER BY month DESC, employee_id`)
    .all(...args)
    .map((r) => ({ office: r.office, employeeId: r.employee_id, month: r.month, overridePoints: r.override_points, reason: r.reason || '', updatedAt: r.updated_at }));
}

function setPointsOverride(office, employeeId, month, overridePoints, reason) {
  db.prepare(
    `INSERT INTO tardy_points_overrides (office, employee_id, month, override_points, reason, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(office, employee_id, month) DO UPDATE SET
       override_points = excluded.override_points, reason = excluded.reason, updated_at = excluded.updated_at`
  ).run(office, employeeId, month, overridePoints, reason || null, Date.now());
}

function removePointsOverride(office, employeeId, month) {
  db.prepare('DELETE FROM tardy_points_overrides WHERE office = ? AND employee_id = ? AND month = ?').run(office, employeeId, month);
}

// Single-day manual override (see db/index.js's comment on
// tardy_daily_point_overrides, and getMonthlySummary above for how it's
// applied) - HR editing one specific late day's points directly in the
// expanded late-days list, e.g. because that particular late arrival was
// individually approved.
function setDailyPointsOverride(office, employeeId, workDate, overridePoints, reason) {
  db.prepare(
    `INSERT INTO tardy_daily_point_overrides (office, employee_id, work_date, override_points, reason, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(office, employee_id, work_date) DO UPDATE SET
       override_points = excluded.override_points, reason = excluded.reason, updated_at = excluded.updated_at`
  ).run(office, employeeId, workDate, overridePoints, reason || null, Date.now());
}

function removeDailyPointsOverride(office, employeeId, workDate) {
  db.prepare('DELETE FROM tardy_daily_point_overrides WHERE office = ? AND employee_id = ? AND work_date = ?').run(office, employeeId, workDate);
}

// Every known employeeId/name pair for one office, from BOTH ZKBio-synced
// history and the manual Admin Staff list - used by services/teamsSync.js as
// the closed set of names the AI is allowed to match a Teams message
// against (see llm.js parseAttendanceMessage), so it can only ever resolve
// to a real person in that specific office, never invent one. Most-recent
// name wins per id (an employee's name in ZKBio rarely changes, but this
// stays correct if it ever does).
function listRosterForOffice(office) {
  const rows = db
    .prepare(
      `SELECT employee_id, employee_name, MAX(work_date) as last_seen FROM (
         SELECT employee_id, employee_name, work_date FROM tardy_daily_records WHERE office = ? AND employee_name IS NOT NULL
         UNION ALL
         SELECT employee_id, employee_name, work_date FROM tardy_admin_staff_records WHERE office = ? AND employee_name IS NOT NULL
       ) GROUP BY employee_id`
    )
    .all(office, office);
  return rows.map((r) => ({ employeeId: r.employee_id, name: r.employee_name }));
}

// Used ONLY when a Teams message reports someone absent/on-leave and there is
// NO existing tardy_daily_records row for that office+employee+day yet -
// creates a plain no-punch placeholder so the day shows up as Absent right
// away (see teamsExcelExport's Absent handling) instead of waiting for the
// next day's synthesized-absent fill-in. Deliberately INSERT-only (does
// nothing if a row already exists) - a day ZKBio already has real punch data
// for is NEVER touched or overwritten by a Teams report, however the report
// reads; that mismatch is left for a human to notice and resolve by hand
// rather than silently trusting a group-chat message over the actual
// biometric record.
function ensureAbsentPlaceholder(office, employeeId, employeeName, workDate) {
  db.prepare(
    `INSERT INTO tardy_daily_records (office, employee_id, employee_name, department, work_date, scheduled_start_minutes, actual_punch_minutes, no_punch, no_punch_reason, minutes_late, points, synced_at)
     VALUES (?, ?, ?, NULL, ?, NULL, NULL, 1, 'teams_reported', NULL, 0, ?)
     ON CONFLICT(office, employee_id, work_date) DO NOTHING`
  ).run(office, employeeId, employeeName || null, workDate, Date.now());
}

module.exports = {
  upsertDailyRecord,
  ingestRecords,
  recordSyncRun,
  requestSyncNow,
  shouldSyncNow,
  getRecentSyncRuns,
  getMonthlySummary,
  setMonthlyFlag,
  deleteMonthlyRecords,
  deleteAllRecordsForScope,
  listManagementPersonnel,
  addManagementPersonnel,
  removeManagementPersonnel,
  listAdminStaffRecords,
  addAdminStaffRecord,
  removeAdminStaffRecord,
  listDayOverrides,
  setDayOverride,
  removeDayOverride,
  listHolidays,
  addHoliday,
  removeHoliday,
  listHolidayDateSet,
  setDayClassification,
  listPointsOverrides,
  setPointsOverride,
  removePointsOverride,
  setDailyPointsOverride,
  removeDailyPointsOverride,
  listRosterForOffice,
  ensureAbsentPlaceholder,
};
