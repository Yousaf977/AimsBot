import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';
import Icon from './Icon.jsx';
import { formatShortDateTime } from '../timeFormat.js';

const CITIES = ['Faisalabad', 'Lahore', 'Islamabad'];

function formatDate(ts) {
  return ts ? formatShortDateTime(ts) : '—';
}

// Date-range query count - "query" here means a candidate's application
// (a `leads` row), same scheduled/unscheduled distinction already used by
// Interview Outcomes (interview_date set = scheduled, null = not yet).
// Filters entirely client-side against the leads array the dashboard
// already has loaded - no extra API call needed. From/To are plain
// <input type="date"> values; leaving either blank means "no lower/upper
// bound" so the default (both blank) shows the all-time total.
function QueryDateRangeCard({ leads }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const fromMs = from ? new Date(`${from}T00:00:00`).getTime() : null;
  const toMs = to ? new Date(`${to}T23:59:59.999`).getTime() : null;

  const inRange = leads.filter((l) => {
    if (fromMs != null && l.created_at < fromMs) return false;
    if (toMs != null && l.created_at > toMs) return false;
    return true;
  });
  const scheduledCount = inRange.filter((l) => l.interview_date).length;
  const unscheduledCount = inRange.length - scheduledCount;

  return (
    <div className="card">
      <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
          <Icon name="chat" size={18} /> Queries by Date Range
        </h2>
      </div>
      <div className="button-row" style={{ marginTop: 8, alignItems: 'flex-end' }}>
        <div>
          <label style={{ margin: 0 }}>From</label>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div>
          <label style={{ margin: 0 }}>To</label>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        {(from || to) && (
          <button className="secondary" onClick={() => { setFrom(''); setTo(''); }}>Clear</button>
        )}
      </div>
      <div className="stat-grid" style={{ marginTop: 12 }}>
        <StatTile icon="users" label="Total Queries" value={inRange.length} sub={from || to ? 'In selected range' : 'All time'} />
        <StatTile icon="pin" label="Scheduled" value={scheduledCount} />
        <StatTile icon="grid" label="Unscheduled" value={unscheduledCount} />
      </div>
    </div>
  );
}

function StatTile({ icon, label, value, sub }) {
  return (
    <div className="stat-tile">
      <div>
        <div className="stat-label">{label}</div>
        <div className="stat-value">{value}</div>
        {sub && <div className="stat-sub">{sub}</div>}
      </div>
      <div className="stat-icon">
        <Icon name={icon} size={18} />
      </div>
    </div>
  );
}

// HR (office) accounts get a much simpler, single-office version of the
// same stat tiles - no phone_number_id/tokens, no other offices' numbers,
// since /admin/offices is admin-only and this uses the safe /my-office
// summary instead (server-enforced regardless of what this component asks
// for - see routes/admin.js resolveOfficeFor / requireAdmin).
function OfficeDashboard({ office, permissions }) {
  // Same rule as App.jsx hrCanAccess: null/undefined = unrestricted HR account.
  // /admin/leads requires the 'leads' or 'outcomeTracker' section.
  const canViewLeads = permissions == null || permissions.includes('leads') || permissions.includes('outcomeTracker');
  const [summary, setSummary] = useState(null);
  const [leads, setLeads] = useState([]);
  const [loading, setLoading] = useState(true);

  // Polled (not just loaded once) so a lead deleted elsewhere - e.g. its
  // conversation was deleted, which now cascades to remove the matching
  // lead too (see services/leads.js deleteLeadsByPhone) - disappears from
  // these stats/Recent Leads on its own, without a manual tab switch/refresh.
  useEffect(() => {
    let cancelled = false;
    function load(isFirstLoad) {
      Promise.all([
        apiFetch('/admin/my-office').catch(() => null),
        canViewLeads ? apiFetch('/admin/leads').catch(() => null) : Promise.resolve({ leads: [] }),
      ])
        .then(([summaryRes, leadsRes]) => {
          if (cancelled) return;
          // Keep the last good value if one of the two calls failed.
          if (summaryRes) setSummary(summaryRes);
          if (leadsRes) setLeads(leadsRes.leads || []);
        })
        .finally(() => !cancelled && isFirstLoad && setLoading(false));
    }
    load(true);
    const id = setInterval(() => load(false), 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [office]);

  if (loading) return <div className="card">Loading dashboard…</div>;

  const totalLeads = leads.length;
  const cvsOnFile = leads.filter((l) => l.cv_link).length;
  const latest = leads[0];
  const recent = leads.slice(0, 6);

  return (
    <>
      <div className="stat-grid">
        <StatTile icon="users" label="Total Leads Collected" value={totalLeads} sub={`${office} office`} />
        <StatTile
          icon="chat"
          label="WhatsApp Number"
          value={summary?.verified ? 'Verified' : 'Not verified'}
          sub={summary?.displayName}
        />
        <StatTile icon="link" label="CVs On File" value={cvsOnFile} sub={`${totalLeads - cvsOnFile} missing/retry`} />
        <StatTile icon="grid" label="Last Application" value={latest ? latest.name : '—'} sub={latest ? formatDate(latest.updated_at) : 'No leads yet'} />
      </div>

      <QueryDateRangeCard leads={leads} />

      <div className="card">
        <h2 style={{ margin: '0 0 12px' }}>Recent Leads</h2>
        {recent.length === 0 && <p className="muted">No leads yet — they'll show up here as candidates apply.</p>}
        {recent.map((lead) => (
          <div key={lead.id} style={{ padding: '10px 0', borderBottom: '1px solid var(--border)' }}>
            <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
              <strong style={{ fontSize: '0.88rem' }}>{lead.name}</strong>
              {lead.cv_link ? (
                <span className="badge success">Complete</span>
              ) : (
                <span className="badge error">CV Missing</span>
              )}
            </div>
            <div className="muted">{lead.job_applied_for} · {lead.living_city}</div>
            <div className="muted">{formatDate(lead.updated_at)}</div>
          </div>
        ))}
      </div>
    </>
  );
}

export default function DashboardOverview({ session, onNavigate }) {
  const [offices, setOffices] = useState([]);
  const [leads, setLeads] = useState([]);
  const [loading, setLoading] = useState(true);

  const isRootAdmin = !session || session.role === 'admin'; // no session prop = treat as admin (backward compatible)
  const isRestrictedAdmin = session?.role === 'restricted_admin';
  // Both the root admin and a restricted_admin account get the multi-office
  // shaped dashboard (just scoped to fewer cities/less-privileged office data
  // for the latter) - only true HR (office role) gets the single-office one.
  const isMultiOffice = isRootAdmin || isRestrictedAdmin;
  const citiesForView = isRootAdmin ? CITIES : session?.offices || [];
  // "leads" is its own grantable permission - a restricted_admin without it
  // must never see lead-derived stats/names here either, and the /admin/leads
  // call itself would 403 for them, so it's skipped entirely rather than
  // risking the whole dashboard hanging on a rejected Promise.all.
  const canViewLeads = isRootAdmin || session?.permissions?.includes('leads');

  // Polled (not just loaded once) so a lead deleted elsewhere - e.g. its
  // conversation/social chat was deleted, which now cascades to remove the
  // matching lead too (see services/leads.js deleteLeadsByPhone) - disappears
  // from these stats/Recent Leads on its own, without a manual refresh.
  useEffect(() => {
    if (!isMultiOffice) return undefined;
    let cancelled = false;

    function load(isFirstLoad) {
      if (isRootAdmin) {
        Promise.all([apiFetch('/admin/offices'), apiFetch('/admin/leads')])
          .then(([officesRes, leadsRes]) => {
            if (cancelled) return;
            setOffices(officesRes.offices);
            setLeads(leadsRes.leads);
          })
          .finally(() => !cancelled && isFirstLoad && setLoading(false));
      } else {
        // A restricted_admin might not have the "meta" permission /admin/offices
        // requires (it exposes phone_number_id/masked tokens) - dashboard must
        // still work regardless, so this uses the same safe, credential-free
        // per-office summary HR accounts already rely on (/admin/my-office),
        // once per permitted office instead of one shared office list.
        Promise.all([
          Promise.all(
            citiesForView.map((city) => apiFetch(`/admin/my-office?city=${encodeURIComponent(city)}`).catch(() => null))
          ),
          canViewLeads ? apiFetch('/admin/leads').catch(() => ({ leads: [] })) : Promise.resolve({ leads: [] }),
        ])
          .then(([officeSummaries, leadsRes]) => {
            if (cancelled) return;
            setOffices(officeSummaries.filter(Boolean));
            setLeads(leadsRes.leads);
          })
          .finally(() => !cancelled && isFirstLoad && setLoading(false));
      }
    }
    load(true);
    const id = setInterval(() => load(false), 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!isMultiOffice) return <OfficeDashboard office={session.office} permissions={session.permissions} />;

  if (loading) return <div className="card">Loading dashboard…</div>;

  const totalLeads = leads.length;
  const verifiedOffices = offices.filter((o) => o.verified).length;
  const cvsOnFile = leads.filter((l) => l.cv_link).length;
  const latest = leads[0];

  const leadsByCity = citiesForView.map((city) => ({
    city,
    count: leads.filter((l) => l.living_city === city).length,
  }));
  const maxCount = Math.max(1, ...leadsByCity.map((c) => c.count));

  const officeByCity = Object.fromEntries(offices.map((o) => [o.city, o]));
  const recent = leads.slice(0, 6);
  const canConfigureMeta = isRootAdmin || session?.permissions?.includes('meta');

  return (
    <>
      <div className="stat-grid">
        {canViewLeads && (
          <StatTile
            icon="users"
            label="Total Leads Collected"
            value={totalLeads}
            sub={isRootAdmin ? 'Across all 3 offices' : `Across ${citiesForView.length} office${citiesForView.length === 1 ? '' : 's'}`}
          />
        )}
        <StatTile
          icon="chat"
          label="Verified WA Numbers"
          value={`${verifiedOffices}/${citiesForView.length}`}
          sub={verifiedOffices === citiesForView.length ? 'All offices connected' : 'Some offices need setup'}
        />
        {canViewLeads && (
          <>
            <StatTile icon="link" label="CVs On File" value={cvsOnFile} sub={`${totalLeads - cvsOnFile} missing/retry`} />
            <StatTile icon="grid" label="Last Application" value={latest ? latest.name : '—'} sub={latest ? formatDate(latest.updated_at) : 'No leads yet'} />
          </>
        )}
      </div>

      {canViewLeads && <QueryDateRangeCard leads={leads} />}

      <div className="grid-cards" style={{ gridTemplateColumns: '2fr 1fr' }}>
        <div className="card">
          <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
            <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon name="pin" size={18} /> Office Routing Breakdown
            </h2>
            <span className="badge neutral">{verifiedOffices} Active WA Number{verifiedOffices === 1 ? '' : 's'}</span>
          </div>

          <div className="grid-cards" style={{ marginTop: 12 }}>
            {leadsByCity.map(({ city, count }) => {
              const office = officeByCity[city];
              return (
                <div key={city} className="office-mini-card">
                  <h4>{city} Office</h4>
                  <div className="office-phone">
                    {office?.verified ? office.displayName : 'Not configured yet'}
                  </div>
                  {canViewLeads && (
                    <>
                      <div className="office-mini-stat-row">
                        <span>Leads Collected</span>
                        <strong>{count}</strong>
                      </div>
                      <div className="progress-track">
                        <div className="progress-fill" style={{ width: `${(count / maxCount) * 100}%` }} />
                      </div>
                    </>
                  )}
                  <div className="office-mini-stat-row">
                    <span>Connection</span>
                    {office?.verified ? (
                      <span className="badge success">✅ Verified</span>
                    ) : (
                      <span className="badge neutral">Not verified</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {onNavigate && (canConfigureMeta || canViewLeads) && (
            <div className="button-row">
              {canConfigureMeta && (
                <button className="secondary" onClick={() => onNavigate('meta')}>Configure WhatsApp Numbers</button>
              )}
              {canViewLeads && <button className="secondary" onClick={() => onNavigate('leads')}>View All Leads</button>}
            </div>
          )}
        </div>

        <div className="card">
          <h2 style={{ margin: '0 0 12px' }}>Recent Leads</h2>
          {!canViewLeads && <p className="muted">This account doesn't have access to Leads.</p>}
          {canViewLeads && recent.length === 0 && <p className="muted">No leads yet — they'll show up here as candidates apply.</p>}
          {canViewLeads &&
            recent.map((lead) => (
              <div key={lead.id} style={{ padding: '10px 0', borderBottom: '1px solid var(--border)' }}>
                <div className="button-row" style={{ marginTop: 0, justifyContent: 'space-between' }}>
                  <strong style={{ fontSize: '0.88rem' }}>{lead.name}</strong>
                  {lead.cv_link ? (
                    <span className="badge success">Complete</span>
                  ) : (
                    <span className="badge error">CV Missing</span>
                  )}
                </div>
                <div className="muted">{lead.job_applied_for} · {lead.living_city}</div>
                <div className="muted">{formatDate(lead.updated_at)}</div>
              </div>
            ))}
        </div>
      </div>
    </>
  );
}
