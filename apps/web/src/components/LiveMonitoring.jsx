import { useCallback, useEffect, useRef, useState } from 'react';
import { Clock3, Video, WifiOff } from 'lucide-react';
import './live-monitoring.css';

const REFRESH_MS = 5000;

async function getJson(path) {
  const response = await fetch(path, { credentials: 'same-origin' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message ?? 'Live monitoring is unavailable.');
  return data;
}

const money = (value, currency) => new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(value);
const overdueText = (minutes) => minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;

function CameraFeed({ camera }) {
  const [src, setSrc] = useState('');
  const retry = useRef(0);
  const online = camera.status === 'online';

  const connect = useCallback(() => {
    getJson(`/api/vision/cameras/${camera.id}/stream-ticket`)
      .then(({ ticket }) => setSrc(`/vision-stream/${camera.id}?ticket=${encodeURIComponent(ticket)}`))
      .catch(() => setSrc(''));
  }, [camera.id]);

  useEffect(() => {
    if (online) connect(); else setSrc('');
    return () => window.clearTimeout(retry.current);
  }, [online, connect]);

  function retryLater() {
    setSrc('');
    window.clearTimeout(retry.current);
    retry.current = window.setTimeout(connect, REFRESH_MS);
  }

  return (
    <figure className="sp-live-camera">
      {src
        ? <img src={src} alt={`Live detection view from ${camera.name}`} onError={retryLater} />
        : <div className="sp-live-placeholder">{online ? <Video size={26} /> : <WifiOff size={26} />}<span>{online ? 'Opening preview…' : `Camera ${camera.status}`}</span></div>}
      <figcaption>
        <strong>{camera.name}</strong>
        <span>{camera.parkingLotName}</span>
        <span>{camera.occupiedSpaces} of {camera.mappedSpaces} mapped spaces occupied{camera.unknownSpaces ? `, ${camera.unknownSpaces} unknown` : ''}</span>
      </figcaption>
    </figure>
  );
}

export default function LiveMonitoring() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    let timer = 0;
    async function poll() {
      try {
        const next = await getJson('/api/operations/live');
        if (active) { setData(next); setError(''); }
      } catch (requestError) {
        if (active) setError(requestError.message);
      }
      if (active) timer = window.setTimeout(poll, REFRESH_MS);
    }
    poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, []);

  return (
    <article className="sp-panel sp-live">
      <div className="sp-panel-header"><div><p className="sp-kicker">LIVE MONITORING</p><h2>Cameras and overstays</h2><p>Refreshes every few seconds. An overstay fee is charged to the driver&apos;s wallet when the vehicle leaves.</p></div><Video size={20} /></div>
      {error && <p className="sp-live-note" role="alert">{error}</p>}
      {!data ? !error && <p className="sp-live-note">Loading cameras…</p> : <>
        {data.cameras.length
          ? <div className="sp-live-grid">{data.cameras.map((camera) => <CameraFeed key={camera.id} camera={camera} />)}</div>
          : <p className="sp-live-note">No cameras yet. Add one under Camera detection.</p>}
        <h3><Clock3 size={15} /> Overstaying now ({data.overstays.length})</h3>
        {data.overstays.length ? <ul className="sp-live-overstays">{data.overstays.map((item) => (
          <li key={item.id}>
            <div><strong>{item.parkingLotName} · {item.slotCode}</strong><span>{item.bookingCode}{item.vehicleRegistration ? ` · ${item.vehicleRegistration}` : ''}</span></div>
            <div><strong>{overdueText(item.minutesOverdue)} over</strong><span>{item.detectedBy === 'camera' ? 'Seen by camera' : 'From gate record'}</span></div>
            <div><strong>{money(item.estimatedCharge, item.currency)}</strong><span>fee so far</span></div>
          </li>
        ))}</ul> : <p className="sp-live-note">No vehicle is past its booked time.</p>}
      </>}
    </article>
  );
}
