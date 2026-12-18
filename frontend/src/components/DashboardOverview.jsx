import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../api.js';
import { formatShortDateTime } from '../timeFormat.js';
import { parseOutcomes } from '../outcomeOptions.js';
import '../dashboard.css';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];
const REFRESH_MS = 5000;

// --- Calendar days, always Pakistan time ------------------------------------
// Days are plain integers (days since 1970 on Pakistan's calendar), so ranges
// are simple arithmetic and never depend on the viewer's own timezone.
// Pakistan is UTC+5 all year (no daylight saving).
const DAY_MS = 86400000;
const PKT_MS = 5 * 3600000;
// new Date() first: a few old leads have an ISO text date instead of a number.
const dayOf = (ts) => Math.floor((new Date(ts).getTime() + PKT_MS) / DAY_MS);
const dayFromInput = (value) => (value ? Math.round(Date.parse(`${value}T00:00:00Z`) / DAY_MS) : null);
const fmtDay = (day, opts = { month: 'short', day: 'numeric' }) =>
  new Date(day * DAY_MS).toLocaleDateString('en-US', { timeZone: 'UTC', ...opts });
const WEEKDAY = { weekday: 'short', month: 'short', day: 'numeric' };

const PERIODS = [
  { key: '7', label: '7 days' },
  { key: '30', label: '30 days' },
  { key: '90', label: '90 days' },
  { key: 'all', label: 'All time' },
  { key: 'custom', label: 'Custom' },
];

// --- Hiring pipeline --------------------------------------------------------
// A candidate counts in every stage up to the furthest one HR has recorded
// (interview_outcome is multi-select). "Rejected" is left out on purpose: it
// doesn't say whether the candidate ever came to the office.
const STAGES = ['Applied', 'Interview booked', 'Showed up', 'Shortlisted', 'In training', 'Graduated'];
const OUTCOME_STAGE = {
  scheduled: 1,
  rescheduled: 1,
  showed_up: 2,
  conducted: 2,
  shortlisted: 3,
  training_acknowledged: 4,
  showed_up_first_day: 4,
  showed_up_graduation_day: 4,
  failed: 4,
  graduated: 5,
};

function stageOf(lead) {
  return Math.max(lead.interview_date ? 1 : 0, ...parseOutcomes(lead.interview_outcome).map((o) => OUTCOME_STAGE[o] || 0));
}

const pct = (part, whole) => (whole ? Math.round((part / whole) * 100) : 0);
const num = (n) => n.toLocaleString('en-US');
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;

// Days for short ranges, weeks for medium ones, calendar months for long ones.
const unitFor = (span) => (span <= 31 ? 'day' : span <= 182 ? 'week' : 'month');

function buildBuckets(leads, from, to) {
  const unit = unitFor(to - from + 1);
  const buckets = [];
  if (unit === 'day') {
    for (let d = from; d <= to; d++) buckets.push({ from: d, to: d, label: fmtDay(d), full: fmtDay(d, WEEKDAY) });
  } else if (unit === 'week') {
    for (let end = to; end >= from; end -= 7) {
      const start = Math.max(from, end - 6);
      buckets.unshift({ from: start, to: end, label: fmtDay(start), full: `${fmtDay(start)} to ${fmtDay(end)}` });
    }
  } else {
    let start = from;
    while (start <= to) {
      const d = new Date(start * DAY_MS);
      const next = Math.round(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / DAY_MS);
      buckets.push({
        from: start,
        to: Math.min(next - 1, to),
        label: fmtDay(start, { month: 'short', year: 'numeric' }),
        full: fmtDay(start, { month: 'long', year: 'numeric' }),
      });
      start = next;
    }
  }
  for (const b of buckets) {
    b.booked = 0;
    b.open = 0;
  }
  for (const lead of leads) {
    const day = dayOf(lead.created_at);
    const b = buckets.find((x) => day >= x.from && day <= x.to);
    if (b) b[lead.interview_date ? 'booked' : 'open'] += 1;
  }
  return buckets;
}

// Round whole-number axis steps, at most 5 of them.
function axisTicks(max) {
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000].find((s) => max / s <= 4) || Math.ceil(max / 4);
  const steps = Math.max(1, Math.ceil(max / step));
  return Array.from({ length: steps + 1 }, (_, i) => i * step);
}

function Swatch({ color }) {
  return <i className="swatch" style={{ background: `var(${color})` }} />;
}

function ApplicationsChart({ buckets, unit }) {
  const [asTable, setAsTable] = useState(false);
  const total = buckets.reduce((sum, b) => sum + b.booked + b.open, 0);
  const ticks = axisTicks(Math.max(0, ...buckets.map((b) => b.booked + b.open)));
  const top = ticks[ticks.length - 1];
  const labelEvery = Math.ceil(buckets.length / 8);

  return (
    <section className="card">
      <div className="dash-head">
        <h2>Applications per {unit}</h2>
        <div className="legend">
          <span><Swatch color="--series-booked" /> Interview booked</span>
          <span><Swatch color="--series-open" /> No interview yet</span>
          <button className="text-button" onClick={() => setAsTable((v) => !v)}>{asTable ? 'Show chart' : 'Show table'}</button>
        </div>
      </div>

      {total === 0 && <p className="dash-empty">No applications in this period. Pick a longer period to see more.</p>}

      {total > 0 && asTable && (
        <div className="chart-table">
          <table>
            <thead>
              <tr>
                <th>Period</th>
                <th className="num">Booked</th>
                <th className="num">Not booked</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {[...buckets].reverse().map((b) => (
                <tr key={b.from}>
                  <td>{b.full}</td>
                  <td className="num">{num(b.booked)}</td>
                  <td className="num">{num(b.open)}</td>
                  <td className="num">{num(b.booked + b.open)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {total > 0 && !asTable && (
        <div className="columns">
          <div className="columns-plot">
            {ticks.map((t) => (
              <div key={t} className="columns-grid" style={{ bottom: `${(t / top) * 100}%` }}><span>{num(t)}</span></div>
            ))}
            {buckets.map((b, i) => {
              const side = i < buckets.length * 0.2 ? 'tip-left' : i >= buckets.length * 0.8 ? 'tip-right' : '';
              return (
                <div
                  key={b.from}
                  className={`column ${side}`}
                  tabIndex={0}
                  role="img"
                  aria-label={`${b.full}: ${plural(b.booked + b.open, 'application')}, ${b.booked} with an interview booked`}
                >
                  <div className="column-stack">
                    {b.open > 0 && <i style={{ height: `${(b.open / top) * 100}%`, background: 'var(--series-open)' }} />}
                    {b.booked > 0 && <i style={{ height: `${(b.booked / top) * 100}%`, background: 'var(--series-booked)' }} />}
                  </div>
                  {(buckets.length - 1 - i) % labelEvery === 0 && (
                    <span className={`column-label ${(buckets.length - 1 - i) % (labelEvery * 2) ? 'minor' : ''}`}>{b.label}</span>
                  )}
                  <div className="chart-tip">
                    <strong>{b.full}</strong>
                    <div>Applications <b>{num(b.booked + b.open)}</b></div>
                    <div><Swatch color="--series-booked" /> Booked <b>{num(b.booked)}</b></div>
                    <div><Swatch color="--series-open" /> Not booked <b>{num(b.open)}</b></div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

// Always about now, whatever period is selected above.
function InterviewsPanel({ leads, today, showCity, can, onNavigate }) {
  const booked = leads.filter((l) => l.interview_date);
  const countOn = (day) => booked.filter((l) => dayOf(l.interview_date) === day).length;
  const upcoming = booked.filter((l) => dayOf(l.interview_date) >= today).sort((a, b) => a.interview_date - b.interview_date);
  const unrecorded = booked.filter((l) => dayOf(l.interview_date) < today && parseOutcomes(l.interview_outcome).length === 0).length;
  const dayName = (day) => (day === today ? 'Today' : day === today + 1 ? 'Tomorrow' : fmtDay(day, WEEKDAY));

  return (
    <section className="card">
      <div className="dash-head">
        <h2>Interviews</h2>
        {can('interviews') && <button className="text-button" onClick={() => onNavigate('interviews')}>Open schedule</button>}
      </div>
      <div className="day-counts">
        <div><b>{num(countOn(today))}</b>today</div>
        <div><b>{num(countOn(today + 1))}</b>tomorrow</div>
      </div>
      {upcoming.length === 0 ? (
        <p className="dash-empty">No upcoming interviews.</p>
      ) : (
        <ul className="people">
          {upcoming.slice(0, unrecorded > 0 ? 3 : 4).map((l) => (
            <li key={l.id}>
              <div className="who">
                <strong>{l.name || l.phone}</strong>
                <small>{[l.job_applied_for, showCity && l.living_city].filter(Boolean).join(', ')}</small>
              </div>
              <span className="badge neutral">{dayName(dayOf(l.interview_date))}</span>
            </li>
          ))}
        </ul>
      )}
      {unrecorded > 0 && (
        <div className="todo">
          <span>{plural(unrecorded, 'past interview')} {unrecorded === 1 ? 'has' : 'have'} no outcome recorded.</span>
          {can('outcomeTracker') && <button onClick={() => onNavigate('outcomeTracker')}>Record</button>}
        </div>
      )}
    </section>
  );
}

function PipelinePanel({ leads }) {
  const reached = leads.map(stageOf);
  const counts = STAGES.map((_, i) => reached.filter((s) => s >= i).length);
  return (
    <section className="card">
      <div className="dash-head">
        <div>
          <h2>Hiring pipeline</h2>
          <p className="dash-note">How far this period's applicants have got, from the outcomes HR records.</p>
        </div>
      </div>
      {leads.length === 0 ? (
        <p className="dash-empty">No applicants in this period yet.</p>
      ) : (
        <ol className="funnel">
          {STAGES.map((stage, i) => (
            <li key={stage}>
              <span className="stage">{stage}</span>
              <span className="bar">
                <i style={{ width: `calc((100% - 48px) * ${counts[i] / counts[0]})` }} />
                <b>{num(counts[i])}</b>
              </span>
              <span className="rate">{i > 0 && counts[i - 1] > 0 ? `${pct(counts[i], counts[i - 1])}% of previous step` : ''}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function OfficesPanel({ cities, offices, leads, canViewLeads, can, onNavigate }) {
  const byCity = Object.fromEntries(offices.map((o) => [o.city, o]));
  const rows = cities.map((city) => {
    const mine = leads.filter((l) => l.living_city === city);
    return { city, count: mine.length, booked: mine.filter((l) => l.interview_date).length, verified: !!byCity[city]?.verified };
  });
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <section className="card">
      <div className="dash-head">
        <div>
          <h2>Offices</h2>
          {canViewLeads && <p className="dash-note">Applications in this period.</p>}
        </div>
        {can('meta') && <button className="text-button" onClick={() => onNavigate('meta')}>Set up WhatsApp numbers</button>}
      </div>
      {rows.length === 0 && <p className="dash-empty">No offices are assigned to this account.</p>}
      <div className="offices">
        {rows.map((r) => (
          <div key={r.city} className="office-line">
            <strong>{r.city}</strong>
            {canViewLeads ? <b>{num(r.count)}</b> : <span />}
            <WhatsAppStatus verified={r.verified} />
            {canViewLeads && <small className="num">{r.count ? `${pct(r.booked, r.count)}% booked` : ''}</small>}
            {canViewLeads && (
              <div className="progress-track"><div className="progress-fill" style={{ width: `${(r.count / max) * 100}%` }} /></div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

// Takes the Offices panel's place for accounts with a single office, where a
// one-row office comparison would say nothing.
function PositionsPanel({ leads }) {
  const counts = {};
  for (const l of leads) {
    const title = l.job_applied_for || 'Not given';
    counts[title] = (counts[title] || 0) + 1;
  }
  const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  return (
    <section className="card">
      <div className="dash-head">
        <div>
          <h2>Positions</h2>
          <p className="dash-note">What this period's applicants applied for.</p>
        </div>
      </div>
      {rows.length === 0 && <p className="dash-empty">No applicants in this period yet.</p>}
      <div className="offices">
        {rows.map(([title, count]) => (
          <div key={title} className="office-line">
            <strong>{title}</strong>
            <b>{num(count)}</b>
            <div className="progress-track"><div className="progress-fill" style={{ width: `${(count / rows[0][1]) * 100}%` }} /></div>
          </div>
        ))}
      </div>
    </section>
  );
}

function WhatsAppStatus({ verified }) {
  return <small className={`wa ${verified ? '' : 'off'}`}><i /> WhatsApp {verified ? 'connected' : 'not connected'}</small>;
}

function RecentApplicants({ leads, showCity, can, onNavigate }) {
  return (
    <section className="card">
      <div className="dash-head">
        <h2>Latest applicants</h2>
        {can('leads') && <button className="text-button" onClick={() => onNavigate('leads')}>View all leads</button>}
      </div>
      {leads.length === 0 ? (
        <p className="dash-empty">No applicants yet. They appear here as soon as they apply through the bot.</p>
      ) : (
        <div className="table-scroll">
          <table className="people-table">
            <thead>
              <tr>
                <th>Name</th>
                <th className="wide-only">Position</th>
                <th>CV</th>
                {showCity && <th className="wide-only">Office</th>}
                <th>Interview</th>
                <th className="wide-only">Last update</th>
              </tr>
            </thead>
            <tbody>
              {leads.slice(0, 6).map((l) => (
                <tr key={l.id}>
                  <td><strong>{l.name || l.phone}</strong></td>
                  <td className="wide-only">{l.job_applied_for}</td>
                  <td>{l.cv_link ? <span className="badge success">Received</span> : <span className="badge error">Missing</span>}</td>
                  {showCity && <td className="wide-only">{l.living_city}</td>}
                  <td>{l.interview_date ? fmtDay(dayOf(l.interview_date), WEEKDAY) : <span className="muted">Not booked</span>}</td>
                  <td className="wide-only">{formatShortDateTime(l.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Delta({ now, before, periodName }) {
  const change = Math.round(((now - before) / before) * 100);
  if (change === 0) return <>Same as the previous {periodName}</>;
  return (
    <>
      <span className={`delta ${change > 0 ? 'up' : 'down'}`}>{change > 0 ? '↑' : '↓'} {Math.abs(change)}%</span> vs previous {periodName}
    </>
  );
}

// Every number below is counted from the same leads list the page polls, so
// the filters apply instantly and all panels always agree with each other.
function Overview({ cities, offices, leads: allLeads, canViewLeads, can, onNavigate, loadError }) {
  // Opens on the last 30 days, or on everything if nobody applied in them.
  const [period, setPeriod] = useState(() => (allLeads.some((l) => dayOf(l.created_at) > dayOf(Date.now()) - 30) ? '30' : 'all'));
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [city, setCity] = useState('');
  const today = dayOf(Date.now());

  const { scoped, current, everyCity, previous, buckets, span } = useMemo(() => {
    const scoped = city ? allLeads.filter((l) => l.living_city === city) : allLeads;
    const firstDay = allLeads.reduce((min, l) => Math.min(min, dayOf(l.created_at)), today);
    let from = firstDay;
    let to = today;
    if (period === 'custom') {
      from = dayFromInput(customFrom) ?? firstDay;
      to = dayFromInput(customTo) ?? today;
      if (from > to) [from, to] = [to, from];
      // Dates outside our records would only add empty columns.
      from = Math.min(Math.max(from, firstDay), today);
      to = Math.min(Math.max(to, from), today);
    } else if (period !== 'all') {
      from = today - Number(period) + 1;
    }
    const within = (list, a, b) => list.filter((l) => dayOf(l.created_at) >= a && dayOf(l.created_at) <= b);
    const current = within(scoped, from, to);
    const span = to - from + 1;
    // A comparison is only fair if the previous period is fully on record.
    const comparable = period !== 'all' && from - span >= firstDay;
    return {
      scoped,
      current,
      everyCity: within(allLeads, from, to),
      previous: comparable ? within(scoped, from - span, from - 1).length : 0,
      buckets: buildBuckets(current, from, to),
      span,
    };
  }, [allLeads, city, period, customFrom, customTo, today]);

  const booked = current.filter((l) => l.interview_date);
  // Today's interviews count once HR has marked the candidate as here.
  const past = booked.filter((l) => dayOf(l.interview_date) < today || (dayOf(l.interview_date) === today && stageOf(l) >= 2));
  const showedUp = past.filter((l) => stageOf(l) >= 2).length;
  const cvs = current.filter((l) => l.cv_link).length;
  const showCity = cities.length > 1 && !city;

  if (!canViewLeads) {
    return (
      <div className="dash">
        <p className="notice">This account can't see leads, so applicant numbers are hidden. An admin can allow it in Assign Roles.</p>
        <OfficesPanel cities={cities} offices={offices} leads={[]} canViewLeads={false} can={can} onNavigate={onNavigate} />
      </div>
    );
  }

  return (
    <div className="dash">
      <div className="dash-filters">
        <div className="segmented" role="group" aria-label="Period">
          {PERIODS.map((p) => (
            <button key={p.key} aria-pressed={period === p.key} onClick={() => setPeriod(p.key)}>{p.label}</button>
          ))}
        </div>
        {period === 'custom' && (
          <>
            <label>From <input type="date" value={customFrom} max={customTo || undefined} onChange={(e) => setCustomFrom(e.target.value)} /></label>
            <label>To <input type="date" value={customTo} min={customFrom || undefined} onChange={(e) => setCustomTo(e.target.value)} /></label>
          </>
        )}
        {cities.length > 1 && (
          <select aria-label="Office" value={city} onChange={(e) => setCity(e.target.value)}>
            <option value="">All offices</option>
            {cities.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        )}
        {cities.length === 1 && <WhatsAppStatus verified={!!offices[0]?.verified} />}
        <span className={`dash-updated ${loadError ? 'error' : ''}`} role="status">
          {loadError ? "Couldn't refresh. Showing the last numbers loaded." : 'Updates automatically'}
        </span>
      </div>

      <dl className="card summary">
        <div>
          <dt>Applications</dt>
          <dd className="figure">{num(current.length)}</dd>
          <dd className="hint">
            {previous > 0 ? <Delta now={current.length} before={previous} periodName={plural(span, 'day')} /> : `${num(scoped.length)} in total so far`}
          </dd>
        </div>
        <div>
          <dt>Interviews booked</dt>
          <dd className="figure">{num(booked.length)}</dd>
          <dd className="hint">{pct(booked.length, current.length)}% of applicants</dd>
        </div>
        <div>
          <dt>Showed up</dt>
          <dd className="figure">{past.length ? `${pct(showedUp, past.length)}%` : '–'}</dd>
          <dd className="hint">{past.length ? `${num(showedUp)} of ${num(past.length)} past interviews` : 'No past interviews yet'}</dd>
        </div>
        <div>
          <dt>CVs received</dt>
          <dd className="figure">{num(cvs)}</dd>
          <dd className="hint">{current.length - cvs ? `${num(current.length - cvs)} still missing` : 'None missing'}</dd>
        </div>
      </dl>

      <div className="dash-row chart-row">
        <ApplicationsChart buckets={buckets} unit={unitFor(span)} />
        <InterviewsPanel leads={scoped} today={today} showCity={showCity} can={can} onNavigate={onNavigate} />
      </div>

      <div className="dash-row pipeline-row">
        <PipelinePanel leads={current} />
        {cities.length === 1 ? (
          <PositionsPanel leads={current} />
        ) : (
          <OfficesPanel cities={cities} offices={offices} leads={everyCity} canViewLeads can={can} onNavigate={onNavigate} />
        )}
      </div>

      <RecentApplicants leads={scoped} showCity={showCity} can={can} onNavigate={onNavigate} />
    </div>
  );
}

// Loads the data each kind of account is allowed to see, then hands it to the
// same Overview: root admin = every office, restricted_admin = its granted
// offices, HR = its own office. The server enforces all of this regardless.
export default function DashboardOverview({ session, onNavigate }) {
  const isRootAdmin = !session || session.role === 'admin'; // no session prop = treat as admin (backward compatible)
  const isHr = session?.role === 'office';
  const cities = isRootAdmin ? CITIES : isHr ? [session.office] : session.offices || [];
  // null/undefined permissions = unrestricted, for HR accounts only (see App.jsx hrCanAccess).
  const can = (section) => {
    if (!onNavigate) return false;
    if (isRootAdmin) return true;
    if (isHr && section === 'meta') return false;
    if (isHr && session.permissions == null) return true;
    return !!session.permissions?.includes(section);
  };
  // "leads" is its own grantable permission, and /admin/leads would 403
  // without it - so it's skipped entirely rather than failing the page. For
  // HR accounts the endpoint also accepts 'outcomeTracker'.
  const canViewLeads =
    isRootAdmin ||
    (isHr
      ? session.permissions == null || session.permissions.includes('leads') || session.permissions.includes('outcomeTracker')
      : !!session.permissions?.includes('leads'));

  const [offices, setOffices] = useState([]);
  const [leads, setLeads] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  // Polled so leads added or deleted elsewhere show up on their own.
  useEffect(() => {
    let cancelled = false;
    async function load() {
      // /admin/offices exposes phone_number_id/masked tokens, so everyone but
      // the root admin uses the credential-free per-office summary instead.
      const officesReq = isRootAdmin
        ? apiFetch('/admin/offices').then((r) => r.offices)
        : Promise.all(cities.map((c) => apiFetch(`/admin/my-office?city=${encodeURIComponent(c)}`)));
      const leadsReq = canViewLeads ? apiFetch('/admin/leads').then((r) => r.leads || []) : Promise.resolve([]);
      const [o, l] = await Promise.allSettled([officesReq, leadsReq]);
      if (cancelled) return;
      // Keep the last good value of whichever call failed.
      if (o.status === 'fulfilled') setOffices(o.value.filter(Boolean));
      if (l.status === 'fulfilled') setLeads(l.value);
      setLoadError(o.status === 'rejected' || l.status === 'rejected');
      setLoading(false);
    }
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  if (loading) {
    return (
      <div className="dash dash-loading" role="status" aria-label="Loading dashboard">
        <div className="card" />
        <div className="card" />
      </div>
    );
  }

  return (
    <Overview cities={cities} offices={offices} leads={leads} canViewLeads={canViewLeads} can={can} onNavigate={onNavigate} loadError={loadError} />
  );
}
