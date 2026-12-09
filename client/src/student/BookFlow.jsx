import { useState } from 'react';
import { api } from '../api';
import ScanScreen, { ScanIcon } from './QrScan';
import { qrText } from '../qr';
import { useClockState, useNow, virtualNow } from '../clock';
import { Countdown, ElapsedBar } from '../components/Timers';
import { BackHeader, Battery, Choice, HubBadge, ClockWheel, fiveMinuteTimes, pickTime, minutesUntil, useLoad, useAction, hubHint } from './ui';

// The pickup time is chosen on a time wheel: now, or a clock time at most 30 minutes ahead (BR-11).
const MAX_AHEAD_MINUTES = 30;
const hhmm = value => new Date(value).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/*
 * Book a vehicle, one question per screen:
 *   1 pick-up Hub -> 2 vehicle -> 3 destination Hub -> 4 confirm
 * then the server state drives the screen: Confirmed = go and pick up, In Progress = big "I have arrived" screen, done.
 */
export default function BookFlow({ onClose }) {
  const { limits } = useClockState();
  const now = useNow();
  const [pickupAt, setPickupAt] = useState(0);   // 0 = now, otherwise the chosen clock time (ms)
  const [data, setData] = useState(null);
  const [step, setStep] = useState(1);
  const [fromHub, setFromHub] = useState('');
  const [vehicleId, setVehicleId] = useState('');
  const [toHub, setToHub] = useState('');
  const [arriveHub, setArriveHub] = useState('');
  const [done, setDone] = useState(null);
  const [redirects, setRedirects] = useState([]);
  const { busy, error, setError, run } = useAction();
  const [scan, setScan] = useState(null);   // QR scan in progress (pickup or return)

  const load = useLoad(async () => {
    try {
      const [h, v, b, s, rd] = await Promise.all([api('/hubs'), api('/vehicles?kind=shared'), api('/vehicles/bookings'), api('/parking/slots?slotType=Shared'), api('/hubs/redirects')]);
      setRedirects(rd.redirects);
      setData({ hubs: h.hubs, vehicles: v.vehicles, bookings: b.bookings, slots: s.slots });
    } catch (e) { setError(e.message); }
  }, 10);

  if (!data) return <><BackHeader title="Book a vehicle" onBack={onClose}/>{error ? <div className="stu-error">{error}</div> : <p>Loading…</p>}</>;
  if (scan) return <ScanScreen scan={scan} onClose={() => setScan(null)} run={run} busy={busy} error={error} setError={setError}/>;

  const active = data.bookings.find(b => ['Confirmed', 'In Progress', 'Overdue'].includes(b.status));
  // A vehicle booked ahead may be collected earlier when the student is already at the Hub (the 15-minute hold still ends at pickup_deadline).
  const beforePlannedTime = Boolean(active?.status === 'Confirmed' && active.pickup_from && now < Date.parse(active.pickup_from));
  const minBattery = limits?.minimumBatteryToBookPercent ?? 30;
  const hubName = id => data.hubs.find(h => h.id === id)?.name || '';
  const freeSlotsAt = id => data.slots.filter(s => s.hub_id === id && s.status === 'Available').length;
  // Highest battery first, so the best vehicle is at the top; equal batteries keep a stable order by plate.
  const vehiclesAt = id => data.vehicles.filter(v => v.hub_id === id && v.status === 'Available' && v.battery_level >= minBattery)
    .sort((a, b) => b.battery_level - a.battery_level || String(a.plate).localeCompare(String(b.plate), undefined, { numeric: true }));

  /* ---- Finished ---- */
  if (done) return <>
    <div className="trip-big"><div className="emoji">🎉</div><h1>Trip finished</h1><p>Thank you! The vehicle is parked at <b>{done.hubName}</b>.</p></div>
    {done.chargingQueued && <div className="stu-note">The battery is low, so the vehicle was sent to charge automatically.</div>}
    <button className="stu-btn" onClick={onClose}>Back to home</button>
  </>;

  /* ---- Booked: go and pick up ---- */
  if (active?.status === 'Confirmed') return <>
    <BackHeader title="Pick up your vehicle" onBack={onClose}/>
    <div className="stu-card highlight">
      <div className="trip-big"><div className="emoji">🛵</div><h2>{active.plate}</h2><p>Waiting for you at <b>{active.hub_name}</b></p>
        {active.pickup_slot_code && <div className="slot-pick"><small>Parking slot</small><b>{active.pickup_slot_code}</b></div>}</div>
      {beforePlannedTime
        ? <div style={{ textAlign: 'center' }}><Countdown until={active.pickup_from} label={`Planned pickup at ${hhmm(active.pickup_from)}, in`} warnSeconds={0}/></div>
        : <div style={{ textAlign: 'center' }}><Countdown until={active.pickup_deadline} label="Pick up within" overLabel="expired" warnSeconds={180}/></div>}
      {beforePlannedTime && <div className="stu-note">You booked this vehicle for <b>{hhmm(active.pickup_from)}</b>. If you are already at the Hub, you can take it now. It is held for you until <b>{hhmm(active.pickup_deadline)}</b>.</div>}
      <Battery level={active.battery_level}/>
      {active.destination_hub_name && <p>Going to: <b>{active.destination_hub_name}</b></p>}
    </div>
    {error && <div className="stu-error">{error}</div>}
    <button className="stu-btn" disabled={busy} onClick={() => setScan({
      title: 'Pick up your vehicle',
      where: `The QR code is on vehicle ${active.plate}${active.pickup_slot_code ? ` in slot ${active.pickup_slot_code}` : ''} at ${active.hub_name}.`,
      simulate: () => qrText('vehicle', active.vehicle_id),
      submit: async (qr, scanSource) => { await api(`/vehicles/bookings/${active.id}/pickup`, { method: 'POST', body: { qr, scanSource } }); await load(); }
    })}><ScanIcon/> Scan the vehicle to start the trip</button>
    <button className="stu-btn danger" disabled={busy} onClick={() => run(async () => { await api(`/vehicles/bookings/${active.id}/cancel`, { method: 'POST', body: {} }); await load(); })}>Cancel booking</button>
  </>;

  /* ---- On the trip: one big screen ---- */
  if (active) {
    const dest = arriveHub || active.destination_hub_id || '';
    const openHubs = data.hubs.filter(h => h.open_now);
    return <div className="trip-screen"><div className="stu-col">
      <div className="trip-big">
        <div className="emoji">🛣️</div>
        <h1>{active.destination_hub_name ? `On the way to ${active.destination_hub_name}` : 'You are on a trip'}</h1>
        <p>Vehicle {active.plate}</p>
        {active.status === 'Overdue' && <div className="stu-error">You are over the time limit. Please return the vehicle now.</div>}
      </div>
      <div className="stu-card">
        <ElapsedBar since={active.started_at} limitMinutes={(limits?.maxTripHours ?? 3) * 60} warnAtMinutes={limits?.tripReminderMinutes ?? 150} label="Trip time"/>
        <Battery level={active.battery_level}/>
        {active.battery_level < (limits?.lowBatteryWarningPercent ?? 15) && <div className="stu-error">Battery is low. Please return the vehicle soon.</div>}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {error && <div className="stu-error">{error}</div>}
        {!active.destination_hub_id && <label>Where are you arriving?<select value={dest} onChange={e => setArriveHub(e.target.value)}><option value="">Choose a Hub</option>{openHubs.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}</select></label>}
        <button className="stu-btn huge" disabled={busy || !dest} onClick={() => setScan({
          title: 'Return the vehicle',
          where: `Leave the vehicle in a free Shared slot at ${hubName(dest)} and scan the QR code on that slot.`,
          // Demo: the first free Shared slot of the Hub stands for the slot the student parked in.
          simulate: async () => {
            const free = (await api(`/parking/slots?hubId=${encodeURIComponent(dest)}&slotType=Shared`)).slots.find(s => s.status === 'Available');
            if (!free) throw new Error(`${hubName(dest)} has no free Shared slot right now.`);
            return qrText('slot', free.id);
          },
          submit: async (qr, scanSource) => {
            const r = await api(`/vehicles/bookings/${active.id}/return`, { method: 'POST', body: { hubId: dest, qr, scanSource } });
            setDone({ hubName: hubName(dest), chargingQueued: r.chargingQueued });
          }
        })}>✔ I have arrived{dest ? ` at ${hubName(dest)}` : ''}</button>
        <button className="stu-btn ghost" onClick={onClose}>Back to home</button>
      </div>
    </div></div>;
  }

  /* ---- Choose: Hub -> vehicle -> destination -> confirm ---- */
  const back = () => (step === 1 ? onClose() : setStep(step - 1));
  const chosen = data.vehicles.find(v => v.id === vehicleId);
  const pickupTimes = fiveMinuteTimes(now, now + MAX_AHEAD_MINUTES * 60000);
  const pickup = pickTime(pickupTimes, pickupAt);
  const confirm = async () => {
    // A time that has passed while the student was choosing counts as now.
    const pickupInMinutes = Math.min(MAX_AHEAD_MINUTES, minutesUntil(pickTime(fiveMinuteTimes(virtualNow(), virtualNow() + MAX_AHEAD_MINUTES * 60000), pickupAt), virtualNow()));
    const r = await run(() => api('/vehicles/bookings', { method: 'POST', body: { vehicleId, destinationHubId: toHub, pickupInMinutes } }));
    if (r) { setPickupAt(0); setStep(1); setFromHub(''); setVehicleId(''); setToHub(''); await load(); window.scrollTo({ top: 0 }); }
  };

  return <>
    <BackHeader title={['', 'Where do you pick up?', 'Choose a vehicle', 'Where are you going?', 'Check and confirm'][step]} onBack={back} step={step} steps={4}/>
    {error && <div className="stu-error" onClick={() => setError('')}>{error}</div>}
    {step === 1 && <div className="choice-list">
      {data.hubs.map(h => <Choice key={h.id} icon={<HubBadge/>} title={h.name} hint={redirects.find(r => r.from_hub_id === h.id) ? `Busy. Please use ${redirects.find(r => r.from_hub_id === h.id).to_hub_name}` : hubHint(h)} disabled={!h.open_now} onClick={() => { setFromHub(h.id); setVehicleId(''); setStep(2); }}/>)}
    </div>}
    {step === 2 && <div className="choice-list">
      {vehiclesAt(fromHub).length === 0 ? <div className="stu-card"><p>No vehicle is ready at {hubName(fromHub)} right now. Please try another Hub.</p></div>
        : vehiclesAt(fromHub).map(v => <Choice key={v.id} icon={'🛵'} title={v.plate} hint={v.vehicle_type} right={`${v.battery_level}%`} chosen={vehicleId === v.id} onClick={() => { setVehicleId(v.id); setStep(3); }}/>)}
    </div>}
    {step === 3 && <div className="choice-list">
      {data.hubs.map(h => { const same = h.id === fromHub; const free = same || freeSlotsAt(h.id) > 0; return <Choice key={h.id} icon={<HubBadge/>} title={h.name} hint={!h.open_now ? 'Closed now' : same ? 'Round trip: bring it back here' : free ? hubHint(h) : 'No free spot right now'} disabled={!h.open_now || !free} chosen={toHub === h.id} onClick={() => { setToHub(h.id); setStep(4); }}/>; })}
    </div>}
    {step === 4 && chosen && <>
      <div className="stu-card">
        <div><small>From</small><h2>{hubName(fromHub)}</h2></div>
        <div><small>Vehicle</small><h2>{chosen.plate}</h2></div>
        <Battery level={chosen.battery_level}/>
        <div><small>To</small><h2>{hubName(toHub)}{toHub === fromHub ? ' (round trip)' : ''}</h2></div>
      </div>
      <div className="stu-card"><b>What time will you pick it up?</b> <small>(now or up to {MAX_AHEAD_MINUTES} minutes ahead)</small>
        <ClockWheel times={pickupTimes} value={pickup} onChange={setPickupAt} label="Pickup time"/>
        <div className="stu-note">{pickup ? <>Pick up at <b>{hhmm(pickup)}</b>.</> : 'Pick up now.'}</div></div>
      <div className="stu-note">After booking you have {limits?.pickupHoldMinutes ?? 15} minutes to pick up the vehicle.</div>
      <button className="stu-btn" disabled={busy} onClick={confirm}>Confirm booking</button>
    </>}
  </>;
}
