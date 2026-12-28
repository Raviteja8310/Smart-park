import { useEffect, useState } from 'react';
import { request } from '../services/request.js';

const toBytes = (value) => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));

export default function PushToggle() {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window;
  const [publicKey, setPublicKey] = useState(null);
  const [subscription, setSubscription] = useState(null);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!supported) return;
    request('/api/notifications/push/key').then((data) => setPublicKey(data.publicKey), () => {});
    navigator.serviceWorker.getRegistration().then((registration) => registration?.pushManager.getSubscription()).then((current) => setSubscription(current ?? null)).catch(() => {});
  }, [supported]);
  if (!supported || !publicKey) return null;
  async function toggle() {
    setMessage('');
    try {
      if (subscription) {
        await request('/api/notifications/push/unsubscribe', { method: 'POST', body: { endpoint: subscription.endpoint } });
        await subscription.unsubscribe();
        setSubscription(null);
        return;
      }
      if (await Notification.requestPermission() !== 'granted') { setMessage('Notifications are blocked in your browser settings.'); return; }
      const registration = await navigator.serviceWorker.ready;
      const created = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(publicKey) });
      await request('/api/notifications/push/subscribe', { method: 'POST', body: { endpoint: created.endpoint } });
      setSubscription(created);
    } catch (error) { setMessage(error.message); }
  }
  return <div><button className="sp-button secondary" onClick={toggle}>{subscription ? 'Turn off push notifications' : 'Turn on push notifications'}</button>{message && <p role="status">{message}</p>}</div>;
}
