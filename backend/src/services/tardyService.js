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
function monthsClause(months) {
  const list = Array.isArray(months) ? months : [months];
  return { clause: `substr(work_date, 1, 7) IN (${list.map(() => '?').join(',')})`, params: list };
}

function monthsFlagClause(months) {
  const list = Array.isArray(months) ? months : [months];
  return { clause: `month IN (${list.map(() => '?').join(',')})`, params: list };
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

  // Every late day's actual date + arrival time, kept alongside the
  // aggregate totals - per explicit request, so HR can see WHEN someone was
  // late, not just how many times.
  const lateDaysByKey = new Map();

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
    const effectiveScheduledStartMinutes = isManagement ? tardyPolicy.MANAGEMENT_SHIFT_START_MINUTES : row.scheduled_start_minutes;

    // Only recompute when the Management overlay actually changes the
    // schedule used - otherwise trust the already-stored value exactly as
    // the sync agent/calculator produced it (zero behavior change for any
    // employee not on the Management Personnel list).
    let minutesLate = row.minutes_late;
    let points = row.points;
    const managementOverride = !noPunch && isManagement && effectiveScheduledStartMinutes !== row.scheduled_start_minutes;
    if (managementOverride) {
      minutesLate = tardyCalculator.computeMinutesLate(effectiveScheduledStartMinutes, row.actual_punch_minutes);
      points = tardyCalculator.minutesLateToPoints(minutesLate);
    }

    // Rain-day (or any other day-wide) waiver: only for a punch at or before
    // the grace cutoff on a day with an active override - an arrival AFTER
    // the cutoff still scores normally even on an overridden day, per
    // explicit instruction. minutesLate is kept as the true value for
    // display/audit ("was late by X, but waived") - only points is zeroed.
    const graceUntilMinutes = graceUntilByDay.get(`${row.office}::${row.work_date}`);
    const waived = !noPunch && graceUntilMinutes != null && row.actual_punch_minutes != null && row.actual_punch_minutes <= graceUntilMinutes;
    let displayPoints = waived ? 0 : points;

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
    });
    // Separate array fed to tardyCalculator.summarizeMonth below - a waived
    // day must not count toward totalPoints/lateInstances at all (fully
    // treated as on-time for scoring), while the display array above still
    // shows the true minutesLate for transparency. `month` tags which
    // calendar month this day belongs to, used below to swap in a manual
    // points override for just that month even when several months are
    // combined into one row.
    entry.summaryDays.push({ noPunch, minutesLate: waived ? 0 : minutesLate, points: displayPoints, month: row.work_date.slice(0, 7) });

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
    if (!noPunch && minutesLate > 0 && !waived) {
      if (!lateDaysByKey.has(key)) lateDaysByKey.set(key, []);
      lateDaysByKey.get(key).push({
        workDate: row.work_date,
        minutesLate,
        points: displayPoints,
        scheduledStartTime: minutesToClockTime(effectiveScheduledStartMinutes),
        actualPunchTime: minutesToClockTime(row.actual_punch_minutes),
        dailyOverridden: !!dailyOverride,
        dailyOverrideReason: dailyOverride ? dailyOverride.reason : '',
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
  const multipleMonths = Array.isArray(months) && months.length > 1;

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
  listDayOverrides,
  setDayOverride,
  removeDayOverride,
  listPointsOverrides,
  setPointsOverride,
  removePointsOverride,
  setDailyPointsOverride,
  removeDailyPointsOverride,
};
