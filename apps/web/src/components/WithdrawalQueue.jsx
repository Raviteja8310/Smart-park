import { useCallback, useEffect, useState } from 'react';
import { money, request } from '../services/request.js';

export default function WithdrawalQueue() {
  const [rows, setRows] = useState([]);
  const [message, setMessage] = useState('');
  const load = useCallback(() => request('/api/wallet/withdrawals/queue').then((data) => setRows(data.withdrawals), (error) => setMessage(error.message)), []);
  useEffect(() => { load(); }, [load]);
  async function review(row, status) {
    const reference = status === 'paid' ? window.prompt('Transfer reference for the money you sent:', '') : '';
    if (reference === null || (status === 'rejected' && !window.confirm('Reject and return the money to the wallet?'))) return;
    try { const data = await request(`/api/wallet/withdrawals/${row.id}`, { method: 'PATCH', body: { status, reference } }); setMessage(data.message); await load(); }
    catch (error) { setMessage(error.message); }
  }
  return <section className="panel sp-account-card">
    <h2>Wallet withdrawals</h2>
    <p className="muted-copy">Send the money outside SmartPark, then mark it paid.</p>
    {message && <p role="status">{message}</p>}
    <div className="sp-enterprise-list">{rows.map((row) => <div className="sp-enterprise-list-row" key={row.id}><span><strong>{row.userName} · {money(row.amount, row.currency)}</strong><small>{row.userEmail} · {row.destination}</small></span><button className="sp-button primary" onClick={() => review(row, 'paid')}>Mark paid</button><button className="sp-button ghost" onClick={() => review(row, 'rejected')}>Reject</button></div>)}{!rows.length && <p className="muted-copy">No withdrawals waiting.</p>}</div>
  </section>;
}
