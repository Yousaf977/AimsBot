// localZkbioSync.js - Reads a ZKBio Time.Net TimeNet.db file DIRECTLY IN THE
// BROWSER (via the File System Access API + sql.js, a WASM build of SQLite)
// and pushes the extracted attendance to the backend, with NO separate
// background program required. HR grants file access once via a native
// Windows picker; the browser remembers that file handle (IndexedDB) for
// next time, only re-prompting if the browser itself revokes permission.
//
// Real schema confirmed against an actual TimeNet.db export (see
// aimsbot/scratch-tardy-inspect/pushRealData.js, which pushed real Islamabad
// data this same way, just as a one-off Node script instead of in-browser):
//   hr_employee(id, emp_pin, emp_firstname, emp_lastname, department_id, emp_active)
//   hr_department(id, dept_name)
//   att_punches(employee_id, punch_time)   -- punch_time: "YYYY-MM-DD HH:MM:SS"
//
// Arrival-window fix (see backend db/index.js's comment on the same bug,
// found and fixed 2026-08-17): a naive MIN(punch_time) per calendar day
// wrongly picks a just-after-midnight CHECKOUT (from the previous day's
// cross-midnight shift) as if it were that day's own arrival. Restricting
// candidate arrival punches to an 11:00-20:00 time-of-day window before
// taking the minimum closes that - the same fix, just applied here instead
// of in the (inaccessible) separate sync-agent project.
const ARRIVAL_WINDOW_START_MINUTES = 11 * 60; // 11:00 AM
const ARRIVAL_WINDOW_END_MINUTES = 20 * 60; // 8:00 PM
const AGENT_START_MINUTES = 15 * 60; // 3:00 PM - the default baseline. Who
// actually gets the earlier Management time is decided by the Management
// Personnel list on the server (see tardyService.js), not here - this
// module only ever extracts raw punches, never classifies anyone.

let sqlJsPromise = null;
function loadSqlJs() {
  if (!sqlJsPromise) {
    sqlJsPromise = import('sql.js').then((mod) =>
      mod.default({ locateFile: (file) => `/${file}` })
    );
  }
  return sqlJsPromise;
}

function timeOfDayMinutes(punchTime) {
  // "YYYY-MM-DD HH:MM:SS" -> minutes since midnight of the HH:MM:SS part.
  const [h, m] = punchTime.slice(11, 16).split(':').map(Number);
  return h * 60 + m;
}

// Pure function, no DOM/File System Access dependency, and no wasm-loading
// dependency either (SQL is passed in, already initialized) - deliberately
// testable in isolation (Node + sql.js works outside a browser too, just
// with a different locateFile), which is exactly how this was verified
// before ever wiring it into the UI. See extractTardyRecordsFromFile below
// for the browser-wired version that actually calls loadSqlJs().
// No month filter - pulls in EVERY valid month the connected file actually
// has, not just the current one (found via real testing: a file's real
// data can legitimately stop months before "today", e.g. an export that
// hasn't been refreshed in a while - restricting to "this month only" made
// perfectly good real data in the file invisible to the sync). The only
// exclusion is a future-date sanity check: ZKBio Time.Net devices are
// occasionally seen writing garbage/clock-error punches years in the
// future (confirmed live: entries dated 2027, 2029, 2035, even 2119 sitting
// alongside otherwise-real data) - a punch can never legitimately be from
// the future, so anything after "now" (+1 day of slack for timezone/clock
// differences between this browser and the office PC) is dropped rather
// than silently corrupting real tardy calculations with impossible dates.
export async function extractTardyRecords(dbBytes, SQL) {
  const db = new SQL.Database(new Uint8Array(dbBytes));
  const futureCutoff = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');

  let employees;
  let punches;
  try {
    employees = db.exec(`
      SELECT e.id, e.emp_pin, e.emp_firstname, e.emp_lastname, d.dept_name
      FROM hr_employee e LEFT JOIN hr_department d ON d.id = e.department_id
      WHERE e.emp_active = 1 AND (d.dept_name IS NULL OR d.dept_name != 'Left')
    `);
    punches = db.exec('SELECT employee_id, punch_time FROM att_punches WHERE punch_time < ?', [futureCutoff]);
  } finally {
    db.close();
  }

  const empById = new Map();
  if (employees[0]) {
    for (const row of employees[0].values) {
      const [id, empPin, firstName, lastName, deptName] = row;
      empById.set(id, {
        empPin: String(empPin),
        name: `${firstName || ''} ${lastName || ''}`.trim(),
        deptName: deptName || null,
      });
    }
  }

  // Group punches by (employee, calendar day of the punch itself), then keep
  // only punches inside the arrival window before picking the earliest.
  const byEmployeeDay = new Map();
  if (punches[0]) {
    for (const [employeeId, punchTime] of punches[0].values) {
      const emp = empById.get(employeeId);
      if (!emp) continue; // punch belongs to an inactive/unknown employee - skip
      const workDate = punchTime.slice(0, 10);
      const key = `${employeeId}::${workDate}`;
      const minutesOfDay = timeOfDayMinutes(punchTime);
      if (minutesOfDay < ARRIVAL_WINDOW_START_MINUTES || minutesOfDay > ARRIVAL_WINDOW_END_MINUTES) continue;
      const existing = byEmployeeDay.get(key);
      if (!existing || minutesOfDay < existing.minutesOfDay) {
        byEmployeeDay.set(key, { employeeId, workDate, minutesOfDay });
      }
    }
  }

  const records = [];
  for (const { employeeId, workDate, minutesOfDay } of byEmployeeDay.values()) {
    const emp = empById.get(employeeId);
    records.push({
      employeeId: emp.empPin,
      employeeName: emp.name,
      departmentName: emp.deptName,
      workDate,
      scheduledStartMinutes: AGENT_START_MINUTES,
      actualPunchMinutes: minutesOfDay,
    });
  }
  return records;
}

// Browser-wired convenience wrapper - loads sql.js (via Vite/public/
// sql-wasm.wasm) and runs extractTardyRecords against it.
async function extractTardyRecordsFromFile(dbBytes) {
  const SQL = await loadSqlJs();
  return extractTardyRecords(dbBytes, SQL);
}

// --- File System Access API + IndexedDB handle persistence -----------------
// Connects to a FOLDER, not a single file - HR re-exports a fresh TimeNet.db
// (with a new/incrementing filename, e.g. "TimeNet 1.db" -> "TimeNet 2.db")
// on their own schedule (weekly, per how this office actually works), so
// remembering one specific file would silently go stale the moment a new
// export lands. HOWEVER - confirmed directly (2026-08-29): the real export
// always lands at the SAME filename/path every time (ZKBio updates it in
// place rather than producing a new numbered file), so a single-FILE
// connection is both simpler and less confusing to grant (a file picker
// shows individual file names to click - a folder picker, by design, never
// lists files while browsing, which was a real point of confusion) AND
// still auto-refreshes correctly: what's remembered is a pointer to that
// exact file's location, and every sync re-reads whatever bytes are
// CURRENTLY there, not a frozen snapshot from when it was first connected.

const DB_NAME = 'aimsbot-local-sync';
const STORE_NAME = 'dir-handles';
// Bumped from 1 -> 2 during this feature's development, when the object
// store was renamed from 'file-handles' to 'dir-handles' - a browser that
// already created version 1 of this database would otherwise never get
// onupgradeneeded called again, leaving it with ONLY the old store name
// ("One of the specified object stores was not found" - a real bug hit and
// fixed during testing). Checking objectStoreNames.contains instead of
// assuming a fresh DB makes this safe to bump again in the future without
// needing to reason about every prior version by hand. The store itself is
// schema-less (IndexedDB doesn't type-check stored values), so it's fine to
// keep using it for file handles even though it was named for directory
// handles at the time - no further version bump needed for this change.
const DB_VERSION = 2;
const OBSOLETE_STORE_NAMES = ['file-handles'];

function openHandleStore() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
      for (const oldName of OBSOLETE_STORE_NAMES) {
        if (db.objectStoreNames.contains(oldName)) {
          db.deleteObjectStore(oldName);
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function storeHandle(office, handle) {
  const db = await openHandleStore();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(handle, office);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getStoredHandle(office) {
  const db = await openHandleStore();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(office);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export function supportsFileSystemAccess() {
  return typeof window !== 'undefined' && 'showOpenFilePicker' in window;
}

// Prompts the native Windows file picker ONCE (must be called directly from
// a user click - browsers block this API without a real user gesture) and
// remembers the chosen file for this office, so future syncs don't need to
// ask again unless the browser itself revokes the permission.
export async function connectLocalFile(office) {
  const [handle] = await window.showOpenFilePicker({
    types: [{ description: 'ZKBio TimeNet Database', accept: { 'application/octet-stream': ['.db'] } }],
  });
  await storeHandle(office, handle);
  return handle;
}

export async function hasConnectedFile(office) {
  return !!(await getStoredHandle(office));
}

// Clears the remembered file for this office entirely - used when
// stopping auto-sync (see stopAutoSync below), so restarting it afterward
// is a genuine fresh connection (prompts the picker again) rather than
// silently resuming whatever file happened to be connected before.
async function forgetHandle(office) {
  const db = await openHandleStore();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(office);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Reads the currently-connected file's CURRENT bytes for this office - not
// a cached snapshot, an actual fresh read every call, which is what makes
// this auto-refresh correctly as HR keeps updating the same file. Re-
// requests permission if the browser has let it lapse (a small native
// confirm, not the full picker again) - throws NEEDS_RECONNECT if there's
// no remembered file at all, which the caller uses to fall back to
// connectLocalFile (re-showing the full picker).
export async function readConnectedFile(office) {
  const handle = await getStoredHandle(office);
  // handle.kind is 'file' or 'directory' on any FileSystemHandle - this
  // stored value could be a leftover FileSystemDirectoryHandle from an
  // earlier version of this feature (before it was switched back to single
  // files) that never had a chance to be re-saved yet. A directory handle
  // has no .getFile() at all, which would otherwise fail with a confusing
  // "handle.getFile is not a function" instead of a clear reconnect prompt.
  if (!handle || handle.kind !== 'file') {
    const err = new Error('No local file connected for this office yet.');
    err.code = 'NEEDS_RECONNECT';
    throw err;
  }
  const permission = await handle.queryPermission({ mode: 'read' });
  if (permission !== 'granted') {
    const requested = await handle.requestPermission({ mode: 'read' });
    if (requested !== 'granted') {
      const err = new Error('File access was not granted.');
      err.code = 'PERMISSION_DENIED';
      throw err;
    }
  }
  const file = await handle.getFile();
  return file.arrayBuffer();
}

// ZKBio keeps writing to this same file continuously as people punch in/out
// - reading it can occasionally land mid-write and get a truncated/
// inconsistent copy of the bytes, which sql.js reports as one of these
// (SQLite's own "this isn't a valid/complete database" errors), NOT as a
// real corruption - a re-read a couple seconds later almost always
// succeeds once the write in progress has finished. Retrying automatically
// here means a real mid-write race resolves itself silently instead of
// surfacing as a scary error HR would otherwise have to click through.
const TRANSIENT_READ_ERROR_RE = /file is not a database|database disk image is malformed|not a valid database|unable to open database/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Read + extract, retrying a couple of times (short delay between attempts)
// ONLY for the specific transient class of error a mid-write race produces
// - any other error (permission, no file, a genuine corrupt file) fails
// immediately rather than uselessly retrying something that will never
// succeed on its own.
async function readAndExtractWithRetry(office, { retries = 2, retryDelayMs = 1500 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(retryDelayMs);
    try {
      const bytes = await readConnectedFile(office);
      return await extractTardyRecordsFromFile(bytes);
    } catch (err) {
      lastErr = err;
      if (err.code === 'NEEDS_RECONNECT' || !TRANSIENT_READ_ERROR_RE.test(err.message || '')) {
        throw err; // not the kind of error a retry can fix - fail fast
      }
      // otherwise: transient mid-write race - loop around and try again
    }
  }
  throw lastErr;
}

// Turns a raw error (a browser DOMException, a sql.js parse error, a fetch
// failure) into something HR can actually understand, instead of a raw
// technical message. Falls back to the original message for anything not
// specifically recognized here, rather than hiding unrecognized errors.
export function friendlyErrorMessage(err) {
  if (err.code === 'NEEDS_RECONNECT') return err.message;
  if (err.code === 'PERMISSION_DENIED') return 'File access was declined - click "Sync Now" again and allow access to continue syncing.';
  if (err.name === 'NotFoundError') return "The connected file couldn't be found anymore - it may have been moved, renamed, or deleted. Click \"Sync Now\" again to reconnect.";
  if (TRANSIENT_READ_ERROR_RE.test(err.message || '')) {
    return "The file was being updated at the exact moment of reading (this happens occasionally) - retried automatically but still couldn't get a clean read. It'll try again on the next cycle.";
  }
  // Only the network-failure message itself, NOT bare "err.name ===
  // 'TypeError'" - that used to also catch an unrelated bug throwing a
  // TypeError somewhere in extraction and mislabel it as a server
  // connectivity issue, hiding the real cause. "Failed to fetch" is
  // specifically what a browser's fetch() throws for an actual network-
  // level failure (DNS, connection refused, CORS block, etc.).
  if (err.message?.includes('Failed to fetch')) {
    return "Couldn't reach the server to upload the synced data - will retry automatically on the next cycle.";
  }
  return err.message || String(err);
}

// Full flow: connect (if needed) -> read (retrying through any transient
// mid-write glitch) -> extract -> push to the backend. `apiFetch` is passed
// in rather than imported, so this module has zero dependency on the rest
// of the app's auth/fetch wiring - keeps it testable in isolation.
//
// `allowPrompt` MUST be false for any automatic/background call (the 5-
// minute timer, or resuming auto-sync on page load) - browsers only allow
// showOpenFilePicker() to be called as the direct result of a real user
// click, and silently throw a SecurityError otherwise. Only a direct
// button-click handler may leave this true.
export async function syncFromLocalFile(office, apiFetch, { allowPrompt = true } = {}) {
  let records;
  try {
    records = await readAndExtractWithRetry(office);
  } catch (err) {
    if (err.code === 'NEEDS_RECONNECT' && allowPrompt) {
      await connectLocalFile(office);
      records = await readAndExtractWithRetry(office);
    } else if (err.code === 'NEEDS_RECONNECT') {
      const reconnectErr = new Error('File access needs to be reconnected - click "Sync Now" again to re-grant it.');
      reconnectErr.code = 'NEEDS_RECONNECT';
      throw reconnectErr;
    } else {
      throw err;
    }
  }
  const payload = JSON.stringify({ office, records });
  // Kept permanently (not a one-off debug line) - a real export can vary
  // hugely in size depending on the office and how much history it holds,
  // so knowing the actual record count/payload size at a glance is
  // genuinely useful for diagnosing "why didn't this sync" reports going
  // forward, not just for this one investigation.
  console.log(`[localZkbioSync] ${office}: extracted ${records.length} record(s), payload ${(payload.length / 1024).toFixed(1)} KB`);
  return apiFetch('/admin/tardy/sync-from-file', {
    method: 'POST',
    body: payload,
  });
}

// --- Auto-sync: keeps re-reading the file on a timer, no further clicks ---
// needed - but ONLY for as long as this browser tab stays open on this
// computer. This is NOT a true OS-level background service (it can't
// survive the tab being closed, the browser quitting, or the PC
// restarting) - that requires an actual installed program. This is the
// honest, real thing a website CAN do: once permission is granted once, it
// re-syncs itself on its own from then on, as long as the dashboard is left
// open somewhere (e.g. on a monitor at the front desk).

const AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const AUTO_SYNC_STORAGE_KEY = 'aimsbot-auto-sync-offices';
const timers = new Map(); // office -> setInterval id, in-memory only (per tab)

function getAutoSyncOffices() {
  try {
    return new Set(JSON.parse(localStorage.getItem(AUTO_SYNC_STORAGE_KEY) || '[]'));
  } catch {
    return new Set();
  }
}

function saveAutoSyncOffices(set) {
  try {
    localStorage.setItem(AUTO_SYNC_STORAGE_KEY, JSON.stringify([...set]));
  } catch {
    /* best effort - a lost preference just means auto-sync doesn't resume on reload */
  }
}

// `onResult` is called after every attempt (success or failure) so the UI
// can show a live "last synced Xm ago" / error state without polling.
// `allowPromptOnFirstRun` must be false when this is called automatically
// (resumeAutoSyncOnLoad) rather than as the direct result of a real click -
// showDirectoryPicker() throws if called without a genuine user gesture, so
// an automatic resume can only ever use an ALREADY-connected folder, never
// prompt for a new one. Every timer-triggered run after the first is
// likewise never a user gesture, so it never prompts either, regardless of
// how this was started.
export function startAutoSync(office, apiFetch, onResult, allowPromptOnFirstRun = true) {
  if (timers.has(office)) return; // already running for this office in this tab
  const offices = getAutoSyncOffices();
  offices.add(office);
  saveAutoSyncOffices(offices);

  let firstRun = true;
  let inFlight = false; // guards against a slow attempt (retries add delay)
  // overlapping with the next scheduled tick - skips that tick entirely
  // rather than queuing it, since the NEXT tick after that will just pick
  // up whatever's current anyway.
  const run = () => {
    if (inFlight) return;
    inFlight = true;
    syncFromLocalFile(office, apiFetch, { allowPrompt: firstRun && allowPromptOnFirstRun })
      .then((result) => onResult?.({ ok: true, result }))
      .catch((err) => {
        // The friendly message shown in the UI is deliberately simplified -
        // always log the real error/stack too, so a genuine bug never hides
        // behind a reassuring "will retry automatically" message with no
        // way to actually diagnose it.
        console.error(`[localZkbioSync] ${office} sync failed:`, err);
        onResult?.({ ok: false, error: err, message: friendlyErrorMessage(err) });
      })
      .finally(() => {
        firstRun = false;
        inFlight = false;
      });
  };
  run(); // don't wait 5 minutes for the first one
  const id = setInterval(run, AUTO_SYNC_INTERVAL_MS);
  timers.set(office, id);
}

// Async so it can also forget the connected file - per explicit
// instruction, clicking Stop and then Sync Now again should prompt fresh
// (a genuine new connection), not silently resume the old one. Callers
// don't need to await this; it's fire-and-forget cleanup.
export async function stopAutoSync(office) {
  const id = timers.get(office);
  if (id) clearInterval(id);
  timers.delete(office);
  const offices = getAutoSyncOffices();
  offices.delete(office);
  saveAutoSyncOffices(offices);
  await forgetHandle(office);
}

// Called once on app load - resumes auto-sync for any office it was left
// running for, without needing the file picker again (the file handle is
// already remembered - see connectLocalFile/storeHandle). If permission has
// lapsed, the first run's queryPermission/requestPermission inside
// readConnectedFile will surface that as a normal error via onResult,
// rather than silently failing.
export function resumeAutoSyncOnLoad(apiFetch, onResult) {
  if (!supportsFileSystemAccess()) return;
  for (const office of getAutoSyncOffices()) {
    // false: page load is never a real user gesture, so this must only ever
    // use an already-connected folder, never prompt for a new one.
    startAutoSync(office, apiFetch, (r) => onResult?.(office, r), false);
  }
}
