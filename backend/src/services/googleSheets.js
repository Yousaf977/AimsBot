const { google } = require('googleapis');
const { getAuthClient } = require('./googleAuth');
const { getConfig } = require('../db');
const { officeNames } = require('../knowledge/companyKnowledge');
const { formatInterviewDateForSheet } = require('../utils/dates');

const HEADERS = [
  'Date & Time',
  'Candidate Name',
  'Phone Number',
  'Email Address',
  'CV Link/Reference',
  'Living City',
  'Job Applied For',
  'Source Office',
  'Channel',
  'Notes',
  // Added at the END, not inserted in the middle - appending a column only
  // ever writes into previously-empty column K and never shifts/rewrites
  // any existing column's data, so every row already in the sheet is
  // completely untouched. Distinct from "Date & Time" (column A - WHEN the
  // application/query was received): this is WHICH DAY the candidate's
  // actual walk-in interview is scheduled for, day name + date, no time.
  'Interview Date',
];
const PHONE_COL_INDEX = 2; // zero-based, column C
const LAST_COL_LETTER = 'K'; // keep in sync with HEADERS.length (A=1 ... K=11)

function getSheets() {
  const auth = getAuthClient();
  if (!auth) return null;
  return google.sheets({ version: 'v4', auth });
}

function getSpreadsheetId() {
  return getConfig('spreadsheet_id', '') || process.env.GOOGLE_SPREADSHEET_ID;
}

async function getSpreadsheetMeta(sheets, spreadsheetId) {
  const res = await sheets.spreadsheets.get({ spreadsheetId });
  return res.data;
}

// Creates the Faisalabad/Lahore/Islamabad tabs with the header row + a
// plain-text number format on the Phone Number column if they don't already
// exist. Safe to call on every startup/write - it's a no-op once tabs exist.
async function ensureSheetStructure() {
  const sheets = getSheets();
  const spreadsheetId = getSpreadsheetId();
  if (!sheets || !spreadsheetId) return;

  const meta = await getSpreadsheetMeta(sheets, spreadsheetId);
  const existingTitles = meta.sheets.map((s) => s.properties.title);

  const requests = [];
  for (const city of officeNames()) {
    if (!existingTitles.includes(city)) {
      requests.push({ addSheet: { properties: { title: city } } });
    }
  }

  if (requests.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
  }

  // Re-fetch to get sheetIds (including any we just created) for formatting.
  const refreshed = await getSpreadsheetMeta(sheets, spreadsheetId);
  const formatRequests = [];

  for (const sheet of refreshed.sheets) {
    const city = sheet.properties.title;
    if (!officeNames().includes(city)) continue;

    const sheetId = sheet.properties.sheetId;
    const hasData = (sheet.properties.gridProperties?.rowCount || 0) > 0;

    // Header row
    formatRequests.push({
      updateCells: {
        rows: [
          {
            values: HEADERS.map((h) => ({ userEnteredValue: { stringValue: h }, userEnteredFormat: { textFormat: { bold: true } } })),
          },
        ],
        fields: 'userEnteredValue,userEnteredFormat.textFormat.bold',
        start: { sheetId, rowIndex: 0, columnIndex: 0 },
      },
    });

    // Force Phone Number column to plain text, per spec (prevents
    // scientific-notation corruption of long numeric-looking strings).
    formatRequests.push({
      repeatCell: {
        range: { sheetId, startColumnIndex: PHONE_COL_INDEX, endColumnIndex: PHONE_COL_INDEX + 1 },
        cell: { userEnteredFormat: { numberFormat: { type: 'TEXT' } } },
        fields: 'userEnteredFormat.numberFormat',
      },
    });

    void hasData;
  }

  if (formatRequests.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: formatRequests } });
  }
}

async function findRowByPhone(sheets, spreadsheetId, city, phone) {
  const range = `${city}!A2:${LAST_COL_LETTER}`;
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range });
  const rows = res.data.values || [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i][PHONE_COL_INDEX] === phone) {
      return { rowNumber: i + 2, row: rows[i] }; // +2: 1-indexed + header row
    }
  }
  return null;
}

// Every row mutation on a city tab (upsert/delete) runs one at a time, in
// call order, through this per-city promise chain. Row numbers are looked up
// and used inside the same turn of the chain, so a delete (which shifts every
// row below it up) can never land between another write's lookup and its
// update - which used to overwrite the NEXT candidate's row - and two
// concurrent upserts of a new lead can't both append a duplicate. FIFO order
// also means the Sheet ends up with whichever write the DB saw last.
const cityLocks = new Map(); // city -> tail promise

function withCityLock(city, fn) {
  const prev = cityLocks.get(city) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  cityLocks.set(city, tail);
  tail.then(() => {
    if (cityLocks.get(city) === tail) cityLocks.delete(city);
  });
  return run;
}

// Inserts a new lead row, or updates the existing one for that phone number
// within the given city's tab - never creates a duplicate row for the same
// candidate/city pair, per spec Section 5. Not `async` on purpose: the lock
// must be queued synchronously, in the caller's order.
function upsertLeadRow(city, lead) {
  return withCityLock(city, () => upsertLeadRowUnlocked(city, lead));
}

async function upsertLeadRowUnlocked(city, lead) {
  const sheets = getSheets();
  const spreadsheetId = getSpreadsheetId();
  if (!sheets || !spreadsheetId) {
    throw new Error('Google Sheets is not configured (missing spreadsheet ID or credentials).');
  }

  await ensureSheetStructure();

  const rowValuesForAppend = [
    lead.dateTime,
    lead.name,
    `'${lead.phone}`, // leading apostrophe backup, in addition to the TEXT column format
    lead.email,
    lead.cvLink ? `=HYPERLINK("${lead.cvLink}", "View CV")` : 'CV Not Available - Retry Needed',
    lead.livingCity,
    lead.jobAppliedFor,
    lead.sourceOffice,
    lead.channel === 'instagram' ? 'Instagram' : lead.channel === 'messenger' ? 'Facebook' : 'WhatsApp',
    lead.notes || '',
    formatInterviewDateForSheet(lead.interviewDate),
  ];

  const existing = await findRowByPhone(sheets, spreadsheetId, city, lead.phone);

  if (existing) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${city}!A${existing.rowNumber}:${LAST_COL_LETTER}${existing.rowNumber}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [rowValuesForAppend] },
    });
    return { rowNumber: existing.rowNumber, updated: true };
  }

  const appendRes = await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `${city}!A2`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [rowValuesForAppend] },
  });

  const updatedRange = appendRes.data.updates?.updatedRange || '';
  const match = updatedRange.match(/(\d+)(?::|$)/);
  const rowNumber = match ? Number(match[1]) : null;

  return { rowNumber, updated: false };
}

async function testConnection() {
  const sheets = getSheets();
  const spreadsheetId = getSpreadsheetId();
  if (!sheets) return { ok: false, error: 'Service account not configured.' };
  if (!spreadsheetId) return { ok: false, error: 'No Spreadsheet ID configured.' };

  try {
    const meta = await getSpreadsheetMeta(sheets, spreadsheetId);
    return { ok: true, title: meta.properties.title, tabs: meta.sheets.map((s) => s.properties.title) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function listLeadsForCity(city) {
  const sheets = getSheets();
  const spreadsheetId = getSpreadsheetId();
  if (!sheets || !spreadsheetId) return [];

  try {
    const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${city}!A2:${LAST_COL_LETTER}` });
    return (res.data.values || []).map((row) => ({
      dateTime: row[0] || '',
      name: row[1] || '',
      phone: row[2] || '',
      email: row[3] || '',
      cvLink: row[4] || '',
      livingCity: row[5] || '',
      jobAppliedFor: row[6] || '',
      sourceOffice: row[7] || '',
      channel: row[8] || '',
      notes: row[9] || '',
      interviewDateLabel: row[10] || '',
    }));
  } catch (err) {
    console.error(`[sheets] listLeadsForCity(${city}) failed:`, err.message);
    return [];
  }
}

// Removes a candidate's row from their city's tab entirely (not just cleared
// cells) - called when their conversation/chat is deleted from the CRM (see
// services/leads.js deleteLeadsByPhone), per explicit instruction that a
// deleted chat's Sheet row should disappear too, not just the local record.
// A silent no-op if the row/tab/candidate can't be found - deleting
// something that isn't there isn't an error.
function deleteLeadRow(city, phone) {
  return withCityLock(city, () => deleteLeadRowUnlocked(city, phone));
}

async function deleteLeadRowUnlocked(city, phone) {
  const sheets = getSheets();
  const spreadsheetId = getSpreadsheetId();
  if (!sheets || !spreadsheetId) return;

  const found = await findRowByPhone(sheets, spreadsheetId, city, phone);
  if (!found) return;

  const sheetId = await getTabGid(city);
  if (sheetId === null) return;

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [
        {
          deleteDimension: {
            range: {
              sheetId,
              dimension: 'ROWS',
              startIndex: found.rowNumber - 1, // 0-indexed
              endIndex: found.rowNumber,
            },
          },
        },
      ],
    },
  });
}

// Looks up a tab's gid so the Leads tab's "Open Google Sheet" link can deep
// link an HR account straight to their own office's tab (see routes/admin.js
// /spreadsheet-link) instead of landing on whichever tab the sheet last had
// open. Returns null if the sheet/tab isn't found (e.g. not configured yet,
// or the city hasn't been created via ensureSheetStructure).
async function getTabGid(city) {
  const sheets = getSheets();
  const spreadsheetId = getSpreadsheetId();
  if (!sheets || !spreadsheetId) return null;
  try {
    const meta = await getSpreadsheetMeta(sheets, spreadsheetId);
    const tab = meta.sheets.find((s) => s.properties.title === city);
    return tab ? tab.properties.sheetId : null;
  } catch (err) {
    console.error(`[sheets] getTabGid(${city}) failed:`, err.message);
    return null;
  }
}

module.exports = { ensureSheetStructure, upsertLeadRow, deleteLeadRow, testConnection, listLeadsForCity, getTabGid, HEADERS };
