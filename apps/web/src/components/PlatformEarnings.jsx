import { useCallback, useEffect, useState } from 'react';
import { money, request } from '../services/request.js';

const LABELS = {
  cancellation_fee: 'Cancellation fees', pass_cancellation_fee: 'Pass cancellation fees', service_fee: 'Booking service fees',
  overstay_commission: 'Overstay share', charging_commission: 'EV charging share'
};

export default function PlatformEarnings() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    setError('');
    return request('/api/wallet/platform-earnings').then(setData, (reason) => setError(reason.message));
  }, []);
  useEffect(() => { load(); }, [load]);
  const sum = (field) => (data?.totals ?? []).filter((row) => row.currency === 'INR').reduce((total, row) => total + row[field], 0);

  return <section className="panel sp-account-card">
    <h2>Platform earnings</h2>
    <p className="muted-copy">Fees SmartPark keeps. Tax and facility owners’ shares are not included; overstay and charging include amounts drivers still owe.</p>
    {error && <p role="alert">{error}</p>}
    {!data && !error && <p className="muted-copy">Loading…</p>}
    {data && <>
      <div className="sp-booking-summary-grid">
        <article><span>This month</span><strong>{money(sum('thisMonth'))}</strong></article>
        <article><span>All time</span><strong>{money(sum('total'))}</strong></article>
      </div>
      <div className="sp-enterprise-list">
        {data.totals.map((row) => <div className="sp-enterprise-list-row" key={`${row.source}-${row.currency}`}><span><strong>{LABELS[row.source]}</strong><small>{row.entries} recorded</small></span><strong>{money(row.total, row.currency)}</strong></div>)}
        {!data.totals.length && <p className="muted-copy">No fees earned yet.</p>}
      </div>
      {data.recent.length > 0 && <><h3>Latest</h3><div className="sp-enterprise-list">{data.recent.map((row, index) => <div className="sp-enterprise-list-row" key={index}><span><strong>{row.description}</strong><small>{LABELS[row.source]} · {new Date(row.earnedAt).toLocaleString()}</small></span><strong>{money(row.amount, row.currency)}</strong></div>)}</div></>}
      <button className="sp-button ghost" onClick={load}>Refresh</button>
    </>}
  </section>;
}
