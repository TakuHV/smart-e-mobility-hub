import { useEffect, useState } from 'react';
import { api, isoToLocalInput, localInputToIso } from '../api';
import SectionHeader from '../components/SectionHeader';
import StatusBadge from '../components/StatusBadge';
import { EmptyState, Feedback } from '../components/Feedback';
import RefreshButton from '../components/RefreshButton';
import { scrollTopOnPhone } from '../hooks';
import { virtualNow, useClockState, useAutoRefresh } from '../clock';
import { Countdown } from '../components/Timers';
import BatteryIcon from '../components/BatteryIcon.jsx';

const fmtTime = value => (value ? new Date(value).toLocaleTimeString() : '—');
const fmtDateTime = value => (value ? new Date(value).toLocaleString() : 'Not set');
const ACTIVE_STATUSES = ['Queued', 'Assigned', 'Charging'];

// Short explanation of how a finished request ended.
function historyNote(r, charged) {
  if (r.status === 'Completed') return charged && r.end_battery >= 100 ? 'Charged to full' : 'Stopped before full (charger needed, vehicle booked or ended by hand)';
  if (r.status === 'Cancelled') return charged ? 'Charger failed during charging' : 'Cancelled before charging';
  if (r.status === 'Expired') return 'Not connected in time';
  return '';
}

export default function Charging({ user }) {
  const [hubs, setHubs] = useState([]);
  const [showHistory, setShowHistory] = useState(false);   // finished requests are folded away under the live queue
  const [historyAll, setHistoryAll] = useState(false);
  const [showCriteriaDetails, setShowCriteriaDetails] = useState(false);   // "Details" under Scheduler criteria
  const [vehicles, setVehicles] = useState([]);
  const [hubId, setHubId] = useState('');
  const [vehicleId, setVehicleId] = useState('');
  const [battery, setBattery] = useState(35);
  const [nextUse, setNextUse] = useState(isoToLocalInput(new Date(virtualNow() + 90 * 60000)));
  const [rawData, setData] = useState({ requests: [], chargers: [], moveRequests: [], holding: [], holdingVehicles: [] });
  const [viewHubId, setViewHubId] = useState('');
  const [allVehicles, setAllVehicles] = useState([]);   // every vehicle (Operator view of battery levels)
  const [batteriesOpen, setBatteriesOpen] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const isOperator = ['Operator', 'Admin'].includes(user.role);
  const isStudent = user.role === 'Student';
  // An operator manages one Hub at a time; students keep seeing their own requests.
  const activeHub = hubs.find(h => h.id === viewHubId) || hubs[0];
  const data = !isOperator || !activeHub ? rawData : {
    requests: rawData.requests.filter(r => r.hub_id === activeHub.id),
    chargers: rawData.chargers.filter(c => c.hub_id === activeHub.id),
    moveRequests: rawData.moveRequests.filter(m => m.hub_name === activeHub.name),
    holding: rawData.holding.filter(h => h.hubId === activeHub.id),
    holdingVehicles: rawData.holdingVehicles.filter(v => v.hub_id === activeHub.id)
  };
  // The live queue holds only requests that still need something; finished ones go to History, newest first.
  const activeRequests = data.requests.filter(r => ACTIVE_STATUSES.includes(r.status));
  const historyRequests = data.requests.filter(r => !ACTIVE_STATUSES.includes(r.status))
    .sort((a, b) => String(b.charging_completed_at || b.registered_at).localeCompare(String(a.charging_completed_at || a.registered_at)));
  // The owner of a personal vehicle moves it themselves, so they may start and confirm its Move Vehicle Requests.
  const myVehicleIds = new Set(isStudent ? vehicles.map(v => v.id) : []);

  const { limits } = useClockState();
  async function load(silent) {
    if (silent !== true) setError('');
    try {
      const [h, v, q, all] = await Promise.all([api('/hubs'), api('/vehicles?kind=personal'), api('/charging/queue'), isOperator ? api('/vehicles') : Promise.resolve({ vehicles: [] })]);
      setHubs(h.hubs); setVehicles(v.vehicles); setData(q); setAllVehicles(all.vehicles);
      setVehicleId(prev => prev || v.vehicles[0]?.id || '');
      setHubId(prev => prev || v.vehicles[0]?.hub_id || h.hubs[0]?.id || '');
    } catch (err) { if (silent !== true) setError(err.message); }
  }
  useEffect(() => { load(); }, []);
  useAutoRefresh(load, 5);

  async function register(event) {
    event.preventDefault(); setError(''); setSuccess('');
    const nextRequiredUsageAt = localInputToIso(nextUse);
    if (!nextRequiredUsageAt) { setError('Enter a valid Next Required Usage Time.'); return; }
    try {
      await api('/charging/requests', { method: 'POST', body: { hubId, vehicleId, batteryLevel: Number(battery), nextRequiredUsageAt } });
      setSuccess('Charging request registered in the common queue. The Charging Scheduler evaluated the request.');
      await load(); scrollTopOnPhone();
    } catch (err) { setError(err.message); }
  }
  async function action(path, message, body = {}) {
    setError(''); setSuccess('');
    try { await api(path, { method: 'POST', body }); setSuccess(message); await load(); scrollTopOnPhone(); }
    catch (err) { setError(err.message); }
  }
  const runScheduler = () => action('/charging/run-scheduler', `Scheduler cycle completed${isOperator && activeHub ? ` for ${activeHub.name}` : ''}. Power limit and connector compatibility were checked.`, isOperator && activeHub ? { hubId: activeHub.id } : {});
  async function updateUsage(req) {
    const suggestion = req.next_required_usage_at ? isoToLocalInput(req.next_required_usage_at) : isoToLocalInput(new Date(virtualNow() + 60 * 60000));
    const value = prompt('Enter the new Next Required Usage Time (local format YYYY-MM-DDTHH:mm)', suggestion);
    if (!value) return;
    const iso = localInputToIso(value);
    setError(''); setSuccess('');
    if (!iso) { setError('That is not a valid date and time.'); return; }
    try {
      await api(`/charging/requests/${req.id}/next-use`, { method: 'PATCH', body: { nextRequiredUsageAt: iso } });
      setSuccess('Next Required Usage Time updated. The Scheduler re-evaluated the queue.'); await load();
    } catch (err) { setError(err.message); }
  }

  return <>
    <SectionHeader eyebrow="UC-009 · UC-021 · UC-022" title="Smart Charging" description="One common charging area for shared and personal EVs. The backend manages queue order, charger assignments and Move Vehicle Requests." action={<RefreshButton onClick={load}/>}/>
    <Feedback error={error} success={success}/>
    {isOperator && hubs.length > 0 && <div className="hub-tabs" role="tablist" aria-label="Choose a Hub to manage">
      {hubs.map(h => <button key={h.id} type="button" role="tab" aria-selected={activeHub?.id === h.id} className={`button small ${activeHub?.id === h.id ? 'primary' : 'secondary'}`} onClick={() => setViewHubId(h.id)}>{h.name}</button>)}
      <span className="muted-text">Managing one Hub at a time</span>
    </div>}
    <div className="charging-layout">
      <section className="card-surface padded request-panel">
        <div className="section-mini-head"><div><span className="eyebrow">UC-009</span><h3>{isStudent ? 'Register personal charging demand' : 'Charging controls'}</h3></div><span className="mini-icon" aria-hidden="true">⚡</span></div>
        {isStudent ? <form className="form-stack" onSubmit={register}>
          <label>Personal vehicle<select value={vehicleId} onChange={e => { setVehicleId(e.target.value); const next = vehicles.find(v => v.id === e.target.value); if (next?.hub_id) setHubId(next.hub_id); }} required><option value="">Choose vehicle</option>{vehicles.map(v => <option value={v.id} key={v.id}>{v.plate} · {v.connector_type} · {v.status}</option>)}</select></label>
          <label>Mobility Hub<select value={hubId} onChange={e => setHubId(e.target.value)}>{hubs.map(h => <option value={h.id} key={h.id}>{h.name}</option>)}</select></label>
          <label>Current battery (%)<input type="number" min="0" max="100" value={battery} onChange={e => setBattery(e.target.value)}/></label>
          <label>Next Required Usage Time<input type="datetime-local" value={nextUse} onChange={e => setNextUse(e.target.value)} required/></label>
          <button className="button primary full sticky-cta" disabled={!vehicleId}>Join charging queue <span>→</span></button>
          <p className="hint">The vehicle must be at the selected Hub, and the period must be inside its operating hours on the same day.</p>
        </form> : <div className="form-stack">
          <p className="muted-text">Run the Charging Scheduler on demand, move vehicles and adjust the Next Required Usage Time of shared vehicles. Personal charging requests are registered by students.</p>
          {isOperator && <button className="button primary full" onClick={runScheduler}>▶ Run scheduler now</button>}
        </div>}
        <div className="rule-callout"><strong>Scheduler criteria</strong><span>Battery need · Slack before the Next Required Usage Time · Waiting time</span><small>Class H (battery below 10% or no slack left) is served first, then class L by score. Class X (cannot be ready in time any more) goes last. The weights are the values approved by the group. The Hub Power Limit is not a ranking criterion: it only caps how many chargers run at the same time.</small>
          <button type="button" className="button small secondary rule-details-button" aria-expanded={showCriteriaDetails} aria-controls="scheduler-details" onClick={() => setShowCriteriaDetails(open => !open)}>Details {showCriteriaDetails ? '▴' : '▾'}</button>
        </div>
        {showCriteriaDetails && <div className="rule-details" id="scheduler-details">
          <h4>How the Scheduler ranks a charging request</h4>
          <p className="rule-details-intro">Every request is processed in three steps: first the slack, then the class, then the priority score. Assumptions of the demo: battery capacity 3.5 kWh, charger power 1 kW, charging target 100%.</p>

          <div className="rule-step">
            <b><span className="rule-step-no">1</span> Calculate the slack (in minutes)</b>
            <ul>
              <li><em>Time until use</em> (min) = Next Required Usage Time − current time.</li>
              <li><em>Charging time needed</em> (min) = (100% − battery level in %) ÷ 100 × 3.5 kWh ÷ 1 kW × 60 min/h = (100 − battery %) × 2.1 min.</li>
              <li><em>Slack</em> (min) = time until use (min) − charging time needed (min). It is the spare time left before the owner needs the vehicle; a negative value means the vehicle cannot be fully charged in time.</li>
              <li>No Next Required Usage Time: the slack is unknown and the urgency is 0 points.</li>
            </ul>
          </div>

          <div className="rule-step">
            <b><span className="rule-step-no">2</span> Assign the class</b>
            <ul>
              <li><strong>Class X</strong> (cannot be ready any more): usage time known, battery below 100% and battery at or above 10%, and slack below −30 min.</li>
              <li><strong>Class H</strong> (high priority, can still be saved): battery below 10%, or usage time known with battery below 100% and slack of 0 min or less (and not class X).</li>
              <li><strong>Class L</strong> (low priority): every other request.</li>
              <li>Queue order: all class H first, then class L, then class X last. Inside one class the higher score goes first.</li>
            </ul>
          </div>

          <div className="rule-step">
            <b><span className="rule-step-no">3</span> Calculate the priority score (0 to 100 points)</b>
            <ul>
              <li><em>Need</em> (points) = 100 − battery level (%). The lower the battery, the more points.</li>
              <li><em>Urgency</em> (points) = 100 × (1 − max(0, slack in min) ÷ 240 min), limited to 0–100. Slack of 0 min or less gives 100 points; slack of 240 min or more gives 0 points.</li>
              <li><em>Waiting</em> (points) = minutes waited in the queue ÷ 3 min per point, limited to 100 points (reached after 300 min).</li>
              <li><em>Score</em> (points) = 0.5 × need + 0.3 × urgency + 0.2 × waiting. The weights 0.5 / 0.3 / 0.2 add up to 1.</li>
            </ul>
          </div>

          <div className="rule-example">
            <b>Example</b>
            <span>Battery 40%, needed in 180 min, waiting for 30 min. Charging time needed = (100 − 40) × 2.1 = 126 min, so slack = 180 − 126 = 54 min (above 0, so class L). Need = 60 points; urgency = 100 × (1 − 54 ÷ 240) = 77.5 points; waiting = 30 ÷ 3 = 10 points. Score = 0.5 × 60 + 0.3 × 77.5 + 0.2 × 10 = 30 + 23.25 + 2 = <strong>55.25 points</strong>.</span>
          </div>
          <small className="rule-details-note">When no charger is free, a waiting personal request takes the charger of a charging shared vehicle only if it is class H against class L, or its score is at least 10 points higher. A booked shared vehicle, or one at 90% battery or more, is never displaced. Values come from data/configuration.json.</small>
        </div>}
      </section>
      <section className="card-surface padded queue-panel">
        <div className="section-mini-head"><div><span className="eyebrow">UC-021 / UC-022</span><h3>Charging queue & assignments</h3></div>{isOperator && <button className="button small secondary" onClick={runScheduler}>▶ Run scheduler</button>}</div>
        <div className="queue-summary"><div><b>{data.requests.filter(r => r.status === 'Queued').length}</b><span>Queued</span></div><div><b>{data.requests.filter(r => r.status === 'Assigned').length}</b><span>Assigned</span></div><div><b>{data.requests.filter(r => r.status === 'Charging').length}</b><span>Charging</span></div><div><b>{data.chargers.filter(c => c.status === 'Available').length}</b><span>Free chargers</span></div></div>
        {activeRequests.length === 0 ? <EmptyState title="No active charging requests" description="A personal request or a low-battery shared vehicle will appear here. Finished requests are under History."/> : <div className="table-wrap"><table className="responsive-table">
          <thead><tr><th>Vehicle</th><th>Battery now</th><th>Next use</th><th>Status</th><th>Action</th></tr></thead>
          <tbody>{activeRequests.map(r => <tr key={r.id}>
            <td className="primary"><strong>{r.plate}</strong><small>{r.request_type === 'shared_automatic' ? 'Shared · automatic' : 'Personal'}{r.priority_class ? ` · class ${r.priority_class}` : ''} · score {Number(r.priority_score || 0).toFixed(1)}</small></td>
            <td data-label="Battery"><BatteryIcon level={r.vehicle_battery ?? r.battery_level} charging={r.status === 'Charging'} size="sm"/></td><td data-label="Next use">{fmtDateTime(r.next_required_usage_at)}</td>
            <td data-label="Status"><StatusBadge value={r.status}/><small>{r.charger_code || (r.estimated_start_at ? `Est. start ${fmtTime(r.estimated_start_at)}` : 'Estimate pending')}</small>
              {r.status === 'Assigned' && r.connect_deadline && r.request_type === 'personal' && <small><Countdown until={r.connect_deadline} label="Connect within" overLabel="expired"/></small>}
              {r.status === 'Queued' && r.estimated_start_at && <small><Countdown until={r.estimated_start_at} label="Est. start in" overLabel="due" warnSeconds={0} showOverTime={false}/></small>}
              {r.overstay_flagged_at && data.chargers.some(c => c.id === r.charger_id && c.current_vehicle_id === r.vehicle_id) && <small className="countdown is-over">Still at charger — move it away</small>}</td>
            <td className="actions"><div className="button-row">
              {r.status === 'Assigned' && r.request_type === 'personal' && r.user_id === user.id && <button className="button small primary" onClick={() => action(`/charging/requests/${r.id}/connect`, 'Vehicle connected. Charging session started.')}>Connect vehicle</button>}
              {r.status === 'Charging' && (isOperator || r.user_id === user.id) && <button className="button small secondary" onClick={() => action(`/charging/requests/${r.id}/complete`, 'Charging completed. A Move Vehicle Request was created; the charger stays occupied until the removal is Done.')}>Complete</button>}
              {isOperator && r.kind === 'shared' && ['Queued', 'Assigned'].includes(r.status) && <button className="button small ghost" onClick={() => updateUsage(r)}>Next use</button>}
            </div></td></tr>)}</tbody>
        </table></div>}

        {/* History: finished requests, newest first, with the battery at the start and at the end of the session. */}
        <div className="charge-history">
          <button type="button" className="charge-history-toggle" aria-expanded={showHistory} aria-controls="charge-history-list" onClick={() => setShowHistory(open => !open)}>
            <span>History</span><b>{historyRequests.length}</b><small>Completed · Cancelled · Expired</small><i>{showHistory ? '▴' : '▾'}</i>
          </button>
          {showHistory && (historyRequests.length === 0 ? <p className="helper-text" id="charge-history-list">No finished charging request yet.</p> : <div id="charge-history-list">
            <div className="table-wrap"><table className="responsive-table charge-history-table">
              <thead><tr><th>Vehicle</th><th>Battery start → end</th><th>Ended</th><th>Result</th></tr></thead>
              <tbody>{(historyAll ? historyRequests : historyRequests.slice(0, 10)).map(r => {
                const start = r.start_battery ?? r.battery_level;
                const charged = r.end_battery !== null && r.end_battery !== undefined;
                return <tr key={r.id}>
                  <td className="primary"><strong>{r.plate}</strong><small>{r.request_type === 'shared_automatic' ? 'Shared · automatic' : 'Personal'}{r.charger_code ? ` · ${r.charger_code}` : ''}{r.priority_score ? ` · score at assignment ${Number(r.priority_score).toFixed(1)}` : ''}</small></td>
                  <td data-label="Battery start → end">{charged
                    ? <span className="battery-change"><b>{start}%</b><em>→</em><b>{r.end_battery}%</b><small className={r.end_battery - start > 0 ? 'gain' : ''}>{r.end_battery - start > 0 ? `+${r.end_battery - start}%` : '±0%'}</small></span>
                    : <span className="battery-change"><b>{r.battery_level}%</b><small>{r.status === 'Completed' ? 'end level not recorded' : 'at request · not charged'}</small></span>}</td>
                  <td data-label="Ended">{r.charging_completed_at ? fmtDateTime(r.charging_completed_at) : '—'}</td>
                  <td data-label="Result"><StatusBadge value={r.status}/><small>{historyNote(r, charged)}</small></td>
                </tr>;
              })}</tbody>
            </table></div>
            {historyRequests.length > 10 && <button type="button" className="button small ghost" onClick={() => setHistoryAll(all => !all)}>{historyAll ? 'Show the latest 10' : `Show all ${historyRequests.length}`}</button>}
          </div>)}
        </div>
      </section>
    </div>
    {isOperator && <section className="card-surface padded section-gap"><div className="subsection-title"><strong>Holding area</strong><span>At least {data.holding[0]?.freeReservePercent ?? 40}% of the slots stay free</span></div>
      <div className="charger-list large">{data.holding.map(h => <div className="charger-row" key={h.hubId}><div><strong>{h.hubName}</strong><small>{h.occupied} in Holding · {h.waiting} waiting for a charger</small></div><span>{h.occupied + h.waiting} of {h.usable} usable places taken ({h.total} slots)</span><StatusBadge value={h.occupied + h.waiting >= h.usable ? 'Full' : 'Open'}/></div>)}</div>
      {data.holdingVehicles.map(v => <div className="attention-item" key={v.slot_id}><div><strong>{v.plate} · {v.slot_code}</strong><span>{v.hub_name} · {Math.round(v.battery_level)}% · not collected after charging</span></div>
        <button className="button small primary" onClick={() => action(`/charging/holding/${v.slot_id}/release`, 'Vehicle handed back.')}>Hand back</button></div>)}
    </section>}
    <div className="content-grid two-col section-gap">
      {isOperator && activeHub && (() => {
      // Vehicles that are in this Hub right now (a vehicle out on a trip is not in the Hub), lowest battery first.
      const chargingIds = new Set(data.chargers.filter(c => c.status === 'Charging' && c.current_vehicle_id).map(c => c.current_vehicle_id));
      const inHub = allVehicles.filter(v => v.hub_id === activeHub.id && v.status !== 'In Use').sort((a, b) => a.battery_level - b.battery_level);
      const low = inHub.filter(v => v.battery_level < 30 && !chargingIds.has(v.id)).length;
      return <section className="card-surface padded">
        <button type="button" className="collapse-head" aria-expanded={batteriesOpen} onClick={() => setBatteriesOpen(open => !open)}>
          <span><strong>Vehicle batteries · {activeHub.name}</strong><small>{inHub.length} vehicles in the Hub · {chargingIds.size} charging{low > 0 ? ` · ${low} below 30%` : ''}</small></span>
          <span className="collapse-arrow" aria-hidden="true">{batteriesOpen ? '▾' : '▸'}</span>
        </button>
        {batteriesOpen && (inHub.length === 0 ? <EmptyState title="No vehicles" description="There is no vehicle in this Hub right now."/> : <div className="table-wrap"><table className="responsive-table">
          <thead><tr><th>Vehicle</th><th>Type</th><th>Battery</th><th>Status</th></tr></thead>
          <tbody>{inHub.map(v => <tr key={v.id}>
            <td className="primary"><strong>{v.plate}</strong></td>
            <td data-label="Type">{v.kind === 'shared' ? 'Shared' : 'Personal'}</td>
            <td data-label="Battery"><BatteryIcon level={v.battery_level} charging={chargingIds.has(v.id)} size="sm"/></td>
            <td data-label="Status"><StatusBadge value={chargingIds.has(v.id) ? 'Charging' : v.status}/></td>
          </tr>)}</tbody>
        </table></div>)}
      </section>;
      })()}
      <section className="card-surface padded"><div className="subsection-title"><strong>Move Vehicle Requests</strong><span>A charger is released only when the removal is Done</span></div>
        {data.moveRequests.length === 0 ? <EmptyState title="No movement requests" description="Shared vehicle charger assignments and completed charging sessions create movement requests."/> : <div className="move-list">{data.moveRequests.map(m => {
          const canAct = isOperator || myVehicleIds.has(m.vehicle_id);
          return <div className="move-card" key={m.id}>
            <div className="move-card-head"><div><strong>{m.plate}</strong><small>{m.direction === 'TO_CHARGER' ? 'Move to charger' : m.destination === 'Holding' ? 'Move to Holding area' : 'Move away from charger'} · {m.charger_code}</small>
              {m.status === 'Requested' && !m.auto_send_at && !m.sent_at && <small className="countdown plain-label"><b>Paused</b></small>}
              {m.status === 'In Progress' && m.assigned_to === 'system' && <small className="countdown plain-label">Sent automatically · the system is moving the vehicle…</small>}
              {m.status === 'Requested' && m.auto_send_at && !m.sent_at && <small><Countdown until={m.auto_send_at} label="Sending automatically in" overLabel="sending…" warnSeconds={5} showOverTime={false} compact className="plain-label"/></small>}</div><StatusBadge value={m.status}/></div>
            <div className="move-card-foot"><span>{m.hub_name}</span>{canAct && <div className="button-row">
              {isOperator && m.status === 'Requested' && m.auto_send_at && !m.sent_at && <button className="button small danger" onClick={() => action(`/charging/move-requests/${m.id}/pause`, 'Countdown paused. Press Resume to continue.')}>Pause</button>}
              {isOperator && m.status === 'Requested' && !m.auto_send_at && !m.sent_at && <button className="button small primary" onClick={() => action(`/charging/move-requests/${m.id}/resume`, 'Countdown resumed.')}>Resume</button>}
              {isOperator && m.status === 'Requested' && m.direction === 'TO_CHARGER' && <button className="button small ghost" onClick={() => action(`/charging/move-requests/${m.id}/cancel`, 'Move request cancelled. The charging request returned to the queue.')}>Cancel</button>}
            </div>}</div>
          </div>;
        })}</div>}
      </section>
    </div>
  </>;
}
