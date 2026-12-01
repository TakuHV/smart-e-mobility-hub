import { useEffect, useState } from 'react';
import { api } from '../api';
import SectionHeader from '../components/SectionHeader';
import { EmptyState, Feedback } from '../components/Feedback';
import QrCode from '../components/QrCode.jsx';

// Operators and Admins print these codes and stick them on the chargers, parking slots and shared vehicles of a Hub.
// In the demo the page can also be shown on a second screen and scanned with a phone.
const GROUPS = [
  { key: 'chargers', title: 'Chargers', hint: 'Students scan it when they connect, and when they collect the vehicle' },
  { key: 'shared', title: 'Shared slots', hint: 'Scanned when a shared vehicle is returned' },
  { key: 'personal', title: 'Personal slots', hint: 'Scanned when a student arrives for a parking reservation' },
  { key: 'vehicles', title: 'Shared vehicles', hint: 'Scanned when a student picks up a booked vehicle' }
];

export default function QrCodes() {
  const [hubs, setHubs] = useState([]);
  const [hubId, setHubId] = useState('');
  const [codes, setCodes] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/hubs').then(r => { setHubs(r.hubs); setHubId(prev => prev || r.hubs[0]?.id || ''); }).catch(e => setError(e.message));
  }, []);
  useEffect(() => {
    if (!hubId) return;
    setCodes(null);
    api(`/qr/codes?hubId=${encodeURIComponent(hubId)}`).then(setCodes).catch(e => setError(e.message));
  }, [hubId]);

  const lists = codes && {
    chargers: codes.chargers,
    shared: codes.slots.filter(s => s.group === 'Shared'),
    personal: codes.slots.filter(s => s.group === 'Personal'),
    vehicles: codes.vehicles
  };

  return <>
    <SectionHeader eyebrow="ON-SITE CHECK-IN" title="QR Codes" description="Print these codes and place them on the chargers, slots and shared vehicles. Students scan them to confirm pickup, return, arrival, connection and collection."
      action={<button className="button secondary" onClick={() => window.print()}>🖨 Print</button>}/>
    <Feedback error={error}/>
    <div className="hub-tabs no-print" role="tablist" aria-label="Choose a Hub">
      {hubs.map(h => <button key={h.id} type="button" role="tab" aria-selected={hubId === h.id} className={`button small ${hubId === h.id ? 'primary' : 'secondary'}`} onClick={() => setHubId(h.id)}>{h.name}</button>)}
    </div>
    {!lists ? <div className="loading-block">Loading QR codes…</div> : GROUPS.map(g => <section key={g.key} className="card-surface padded section-gap qr-section">
      <div className="subsection-title"><strong>{g.title} · {codes.hub.name}</strong><span>{g.hint}</span></div>
      {lists[g.key].length === 0 ? <EmptyState title="Nothing here" description="This Hub has none."/> : <div className="qr-grid">
        {lists[g.key].map(c => <figure key={c.id} className="qr-card">
          <QrCode text={c.qr} size={120} title={`${c.detail} ${c.label}`}/>
          <figcaption><b>{c.label}</b><small>{c.detail} · {codes.hub.name}</small></figcaption>
        </figure>)}
      </div>}
    </section>)}
  </>;
}
