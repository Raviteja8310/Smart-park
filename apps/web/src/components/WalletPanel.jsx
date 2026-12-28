import { useState } from 'react';
import { loadRazorpay, money, request } from '../services/request.js';

export default function WalletPanel({ wallet, onChange, onError, onNotice }) {
  const [amount, setAmount] = useState('500');
  const [destination, setDestination] = useState('');
  const [busy, setBusy] = useState(false);
  const account = wallet.balances.find((item) => item.currency === 'INR') ?? { balance: 0, withdrawable: 0 };
  const due = account.balance < 0 ? -account.balance : 0;

  async function run(action) {
    setBusy(true); onError(''); onNotice('');
    try {
      const result = await action();
      if (result?.message) onNotice(result.message);
      await onChange();
    } catch (error) { onError(error.message); }
    finally { setBusy(false); }
  }

  async function addMoney(value) {
    const order = await request('/api/wallet/topups', { method: 'POST', body: { amount: value } });
    if (order.provider === 'mock') {
      if (!window.confirm(`TEST MODE: simulate a payment of ${money(order.amount)}? No real money moves.`)) return null;
      return request(`/api/wallet/topups/${order.topupId}/mock-complete`, { method: 'POST', body: {} });
    }
    await loadRazorpay();
    return new Promise((resolve, reject) => {
      new window.Razorpay({
        key: order.keyId, order_id: order.orderId, amount: Math.round(order.amount * 100), currency: order.currency, name: 'SmartPark', description: 'Wallet top-up',
        handler: (response) => request(`/api/wallet/topups/${order.topupId}/verify`, { method: 'POST', body: response }).then(resolve, reject),
        modal: { ondismiss: () => resolve(null) }
      }).open();
    });
  }

  return <article className="sp-panel">
    <div className="sp-panel-header"><div><p className="sp-kicker">YOUR WALLET</p>
      <h2>{due ? `${money(due)} due` : `${money(account.balance)} available`}</h2>
      <p>{due ? 'New bookings are paused until this is paid.' : 'Pays for bookings, extra time, passes and charging. Refunds arrive here.'}</p></div></div>
    <div className="sp-booking-filter-row">
      <label>Amount (₹)<input type="number" min="1" max="100000" value={amount} onChange={(event) => setAmount(event.target.value)} /></label>
      <button className="sp-button primary" disabled={busy || !(Number(amount) >= 1)} onClick={() => run(() => addMoney(Number(amount)))}>Add money</button>
      {due > 0 && <button className="sp-button secondary" disabled={busy} onClick={() => run(() => addMoney(Math.max(1, due)))}>Pay {money(due)} due</button>}
    </div>
    {account.withdrawable > 0 && <div className="sp-booking-filter-row">
      <label>UPI ID or bank reference<input value={destination} onChange={(event) => setDestination(event.target.value)} maxLength="200" /></label>
      <button className="sp-button ghost" disabled={busy || destination.trim().length < 5 || !(Number(amount) >= 1) || Number(amount) > account.withdrawable}
        onClick={() => run(() => request('/api/wallet/withdrawals', { method: 'POST', body: { amount: Number(amount), destination } }))}>Withdraw (up to {money(account.withdrawable)})</button>
    </div>}
    {(wallet.withdrawals ?? []).filter((item) => item.status === 'requested').map((item) => <div className="sp-booking-row-meta" key={item.id}><span>Withdrawal waiting for review</span><strong>{money(item.amount, item.currency)}</strong></div>)}
    {wallet.transactions.slice(0, 5).map((entry) => <div className="sp-booking-row-meta" key={entry.id}><span>{new Date(entry.createdAt).toLocaleString()}</span><span>{entry.description}</span><strong>{entry.amount > 0 ? '+' : ''}{money(entry.amount, entry.currency)}</strong></div>)}
  </article>;
}
