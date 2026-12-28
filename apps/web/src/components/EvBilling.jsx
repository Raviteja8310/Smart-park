import { useCallback, useEffect, useState } from 'react';
import { request } from '../services/request.js';

export default function EvBilling() {
  const [sessions, setSessions] = useState([]);
  const [message, setMessage] = useState('');
  const load = useCallback(() => request('/api/charging/sessions/unbilled').then((data) => setSessions(data.sessions), (error) => setMessage(error.message)), []);
  useEffect(() => { load(); }, [load]);
  async function bill(session) {
    const value = window.prompt(`Energy delivered to ${session.driverName} in kWh:`, '');
    if (value === null || value.trim() === '') return;
    try { const data = await request(`/api/charging/sessions/${session.id}/bill`, { method: 'POST', body: { energyKwh: Number(value) } }); setMessage(data.message); await load(); }
    catch (error) { setMessage(error.message); }
  }
  if (!sessions.length && !message) return null;
  return <section className="panel sp-account-card">
    <h2>Charging sessions to bill</h2>
    {message && <p role="status">{message}</p>}
    <div className="sp-enterprise-list">{sessions.map((session) => <div className="sp-enterprise-list-row" key={session.id}><span><strong>{session.chargerName} · {session.driverName}</strong><small>{new Date(session.startedAt).toLocaleString()} to {new Date(session.endedAt).toLocaleTimeString()}</small></span><button className="sp-button primary" onClick={() => bill(session)}>Enter energy and bill</button></div>)}</div>
  </section>;
}
