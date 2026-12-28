import { useCallback, useEffect, useState } from 'react';
import { money, request } from '../services/request.js';

const lastMonth = () => { const date = new Date(); date.setUTCDate(0); return date.toISOString().slice(0, 7); };

export default function CompanyBilling({ companyId }) {
  const [month, setMonth] = useState(lastMonth);
  const [data, setData] = useState({ lines: [], invoices: [] });
  const [message, setMessage] = useState('');
  const load = useCallback(() => request(`/api/enterprise/${companyId}/billing?month=${month}`).then(setData, (error) => setMessage(error.message)), [companyId, month]);
  useEffect(() => { setMessage(''); load(); }, [load]);
  async function run(path) {
    try { const result = await request(path, { method: 'POST', body: { month } }); setMessage(result.message); await load(); }
    catch (error) { setMessage(error.message); }
  }
  return <section className="panel sp-account-card">
    <h2>Company billing</h2>
    <p className="muted-copy">Parking by members in fleet vehicles. Paying an invoice reimburses each employee from your wallet.</p>
    <label>Month <input type="month" value={month} onChange={(event) => setMonth(event.target.value)} /></label>
    {message && <p role="status">{message}</p>}
    <div className="sp-enterprise-list">{data.lines.map((line) => <div className="sp-enterprise-list-row" key={line.bookingId}><span><strong>{line.fullName} · {line.registrationNumber}</strong><small>{line.bookingCode} · {line.parkingName} · {new Date(line.startAt).toLocaleDateString()}</small></span><strong>{money(line.amount, line.currency)}</strong></div>)}{!data.lines.length && <p className="muted-copy">No fleet parking in this month.</p>}</div>
    <button className="sp-button primary" disabled={!data.lines.length} onClick={() => run(`/api/enterprise/${companyId}/invoices`)}>Create invoice</button>
    <div className="sp-enterprise-list">{data.invoices.map((invoice) => <div className="sp-enterprise-list-row" key={invoice.id}><span><strong>Invoice {invoice.month}</strong><small>{invoice.lines.length} bookings · {invoice.status}</small></span><strong>{money(invoice.totalAmount, invoice.currency)}</strong>{invoice.status === 'issued' && <button className="sp-button secondary" onClick={() => window.confirm(`Pay ${money(invoice.totalAmount, invoice.currency)} from your wallet?`) && run(`/api/enterprise/${companyId}/invoices/${invoice.id}/settle`)}>Pay</button>}</div>)}</div>
  </section>;
}
