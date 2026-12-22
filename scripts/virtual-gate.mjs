#!/usr/bin/env node
// SmartPark virtual gate: a software stand-in for a physical boom barrier.
//
// It connects to the SmartPark API exactly like a real gate controller would (the token-protected
// /api/gate-hardware/service endpoints), carries out the commands it receives, reports each result
// back, and shows an animated barrier on a web page you can open on a phone or a second screen.
//
//   npm run gate:virtual -- <device-id>
//
// The device ID is shown on the Gate hardware page after you register a device there.
// The service token stays inside this process; the display page never receives it.

import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadEnvFile(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match || process.env[match[1]] !== undefined) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}
loadEnvFile(resolve(projectRoot, '.env'));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const deviceId = (process.argv[2] || process.env.VIRTUAL_GATE_DEVICE_ID || '').trim();
const token = (process.env.GATE_DEVICE_SERVICE_TOKEN || '').trim();
const apiBase = (process.env.VIRTUAL_GATE_API_URL || `http://127.0.0.1:${process.env.API_PORT || 4000}`).replace(/\/$/, '');
const port = Number(process.env.VIRTUAL_GATE_PORT || 4100);
const POLL_MS = 1000;
const OPEN_HOLD_MS = Number(process.env.VIRTUAL_GATE_OPEN_SECONDS || 6) * 1000;
const MOVE_MS = 1400;

if (!token) {
  console.error('GATE_DEVICE_SERVICE_TOKEN is empty in .env. Set it (and restart the API) before starting the virtual gate.');
  process.exit(1);
}
if (!UUID.test(deviceId)) {
  console.error('Usage: npm run gate:virtual -- <device-id>');
  console.error('Register a gate device on the Gate hardware page first; its Device ID is shown on the device card.');
  process.exit(1);
}

// ---------- gate state shown on the display ----------
const state = {
  barrier: 'closed',            // closed | opening | open | closing
  headline: 'Barrier closed',
  detail: 'Waiting for a valid SmartPark ticket',
  direction: null,              // entry | exit | manual
  plate: '', bookingCode: '', space: '',
  connected: false,
  connectionMessage: 'Connecting to SmartPark…',
  lastPollAt: null,
  history: []
};
const clients = new Set();
function publish() {
  const payload = `data: ${JSON.stringify(state)}\n\n`;
  for (const res of clients) res.write(payload);
}
function setState(patch) { Object.assign(state, patch); publish(); }
function remember(entry) {
  state.history.unshift({ at: new Date().toISOString(), ...entry });
  state.history = state.history.slice(0, 8);
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Reason text from the API looks like "Entry | SP-ABC123 | KA01AB1234 | Space A-03".
function parseReason(reason = '') {
  const parts = reason.split('|').map((part) => part.trim());
  if (parts.length >= 4 && /^(Entry|Exit)$/.test(parts[0])) {
    return { direction: parts[0].toLowerCase(), bookingCode: parts[1], plate: parts[2] === 'Vehicle' ? '' : parts[2], space: parts[3].replace(/^Space\s+/i, '') };
  }
  return { direction: 'manual', bookingCode: '', plate: '', space: '' };
}

// ---------- talking to the SmartPark API ----------
async function api(path, options = {}) {
  const response = await fetch(`${apiBase}/api/gate-hardware/service${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(8000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error?.message || `HTTP ${response.status}`);
    error.code = data?.error?.code;
    throw error;
  }
  return data;
}
async function report(command, status, message, result = {}) {
  try {
    await api(`/commands/${command.id}/result`, { method: 'POST', body: JSON.stringify({ status, externalReference: `virtual-gate:${command.id.slice(0, 8)}`, message, result }) });
  } catch (error) {
    console.warn(`Could not report the result of command ${command.id}: ${error.message}`);
  }
}

let closeTimer = null;
async function closeBarrier() {
  setState({ barrier: 'closing', headline: 'Barrier closing', detail: 'Please wait' });
  await sleep(MOVE_MS);
  setState({ barrier: 'closed', headline: 'Barrier closed', detail: 'Waiting for a valid SmartPark ticket', direction: null, plate: '', bookingCode: '', space: '' });
}

async function runCommand(command) {
  console.log(`[${new Date().toLocaleTimeString()}] ${command.type.toUpperCase()}  ${command.reason}`);
  if (command.type === 'status_check') {
    await report(command, 'succeeded', 'Virtual gate is online.', { barrier: state.barrier, adapter: 'smartpark-virtual-gate' });
    remember({ type: 'status_check', text: 'Status check answered' });
    publish();
    return;
  }
  if (command.type === 'close') {
    clearTimeout(closeTimer);
    if (state.barrier !== 'closed') await closeBarrier();
    await report(command, 'succeeded', 'Virtual barrier closed.', { barrier: 'closed' });
    remember({ type: 'close', text: 'Closed by operator' });
    publish();
    return;
  }
  // open
  const info = parseReason(command.reason);
  const headline = info.direction === 'entry' ? 'Welcome to SmartPark' : info.direction === 'exit' ? 'Thank you. Drive safely!' : 'Gate opened by operator';
  const detail = info.space ? (info.direction === 'entry' ? `Please park in space ${info.space}` : `Leaving space ${info.space}`) : command.reason;
  clearTimeout(closeTimer);
  if (state.barrier !== 'open') {
    setState({ barrier: 'opening', headline, detail, ...info });
    await sleep(MOVE_MS);
  }
  setState({ barrier: 'open', headline, detail, ...info });
  await report(command, 'succeeded', 'Virtual barrier opened.', { barrier: 'open', holdSeconds: OPEN_HOLD_MS / 1000 });
  remember({ type: info.direction, text: [info.direction === 'entry' ? 'Entry' : info.direction === 'exit' ? 'Exit' : 'Manual open', info.plate, info.space && `space ${info.space}`].filter(Boolean).join(' · ') });
  publish();
  closeTimer = setTimeout(() => { closeBarrier().catch(() => {}); }, OPEN_HOLD_MS);
}

let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const data = await api(`/commands?deviceId=${encodeURIComponent(deviceId)}`);
    if (!state.connected) console.log('Connected. The gate shows as online in SmartPark.');
    state.connected = true;
    state.connectionMessage = 'Online';
    state.lastPollAt = new Date().toISOString();
    for (const command of data.commands ?? []) await runCommand(command);
    publish();
  } catch (error) {
    const message = error.code === 'GATE_SERVICE_UNAUTHORIZED' ? 'The gate token does not match the API. Restart the API after changing .env.'
      : error.code === 'DEVICE_UNAVAILABLE' ? 'This device ID is not registered, or the device is disabled.'
      : error.code === 'GATE_SERVICE_NOT_CONFIGURED' ? 'The API has no GATE_DEVICE_SERVICE_TOKEN. Restart the API after setting it.'
      : `SmartPark API unreachable (${error.message}).`;
    if (state.connected || state.connectionMessage !== message) console.warn(message);
    state.connected = false;
    state.connectionMessage = message;
    publish();
  } finally {
    polling = false;
  }
}

// ---------- display web page ----------
const logoPath = resolve(projectRoot, 'apps/web/public/assets/branding/smartpark-logo-transparent.webp');
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const security = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
  if (url.pathname === '/events') {
    res.writeHead(200, { ...security, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(state)}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/logo.webp' && existsSync(logoPath)) {
    res.writeHead(200, { ...security, 'Content-Type': 'image/webp' });
    res.end(readFileSync(logoPath));
    return;
  }
  if (url.pathname === '/') {
    res.writeHead(200, { ...security, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self'" });
    res.end(PAGE);
    return;
  }
  res.writeHead(404, security).end('Not found');
});
// Keep SSE connections alive through idle proxies.
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 15000).unref();

server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use. Set VIRTUAL_GATE_PORT in .env to another port.` : error.message);
  process.exit(1);
});
server.listen(port, '0.0.0.0', () => {
  console.log('SmartPark virtual gate');
  console.log(`  Device:  ${deviceId}`);
  console.log(`  API:     ${apiBase}`);
  console.log(`  Screen:  http://localhost:${port}/`);
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) if (item.family === 'IPv4' && !item.internal) console.log(`  Phone:   http://${item.address}:${port}/  (same Wi-Fi)`);
  }
  poll();
  setInterval(poll, POLL_MS);
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { console.log('Virtual gate stopped.'); process.exit(0); });

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SmartPark Gate</title>
<style>
  :root { --bg:#0b1220; --panel:#111a2e; --line:#22304d; --text:#e8eefc; --muted:#8fa0c2; --green:#22c55e; --red:#ef4444; --amber:#f59e0b; --brand:#38bdf8; }
  * { box-sizing:border-box; }
  body { margin:0; min-height:100vh; background:radial-gradient(1200px 600px at 50% -10%, #16233f 0%, var(--bg) 60%); color:var(--text); font:16px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; display:flex; flex-direction:column; }
  header { display:flex; align-items:center; gap:12px; padding:16px 22px; border-bottom:1px solid var(--line); }
  header img { width:40px; height:40px; object-fit:contain; }
  header strong { font-size:18px; letter-spacing:.02em; }
  header small { display:block; color:var(--muted); font-size:12px; }
  .conn { margin-left:auto; display:flex; align-items:center; gap:8px; font-size:13px; color:var(--muted); text-align:right; }
  .dot { width:10px; height:10px; border-radius:50%; background:var(--red); box-shadow:0 0 0 4px rgba(239,68,68,.15); flex:none; }
  .online .dot { background:var(--green); box-shadow:0 0 0 4px rgba(34,197,94,.15); }
  main { flex:1; display:grid; grid-template-columns:minmax(0,1.4fr) minmax(260px,1fr); gap:22px; padding:22px; max-width:1200px; width:100%; margin:0 auto; }
  @media (max-width:820px) { main { grid-template-columns:1fr; } }
  .stage { background:var(--panel); border:1px solid var(--line); border-radius:18px; padding:18px; display:flex; flex-direction:column; gap:14px; }
  svg { width:100%; height:auto; display:block; }
  #arm { transform-origin:118px 186px; transform:rotate(0deg); transition:transform ${MOVE_MS}ms cubic-bezier(.45,.05,.25,1); }
  .is-opening #arm, .is-open #arm { transform:rotate(-78deg); }
  .lamp { transition:fill .25s, filter .25s; }
  .status { border-radius:14px; padding:16px 18px; background:rgba(239,68,68,.12); border:1px solid rgba(239,68,68,.35); }
  .is-opening .status, .is-open .status { background:rgba(34,197,94,.12); border-color:rgba(34,197,94,.4); }
  .is-closing .status { background:rgba(245,158,11,.12); border-color:rgba(245,158,11,.4); }
  .status h1 { margin:0 0 4px; font-size:clamp(22px,4vw,34px); }
  .status p { margin:0; color:var(--muted); font-size:clamp(15px,2.4vw,19px); }
  .plate { display:none; margin-top:12px; font:700 clamp(22px,4.5vw,34px)/1 ui-monospace,Consolas,monospace; letter-spacing:.08em; background:#f8fafc; color:#0f172a; border:3px solid #0f172a; border-radius:8px; padding:8px 14px; width:max-content; }
  .plate.show { display:block; }
  aside { background:var(--panel); border:1px solid var(--line); border-radius:18px; padding:18px; }
  aside h2 { margin:0 0 10px; font-size:14px; letter-spacing:.08em; color:var(--muted); text-transform:uppercase; }
  ul { list-style:none; margin:0; padding:0; display:grid; gap:8px; }
  li { padding:10px 12px; border:1px solid var(--line); border-radius:10px; font-size:14px; display:flex; justify-content:space-between; gap:10px; }
  li time { color:var(--muted); font-size:12px; white-space:nowrap; }
  .empty { color:var(--muted); font-size:14px; }
  .note { margin-top:14px; color:var(--muted); font-size:12px; }
  @media (prefers-reduced-motion:reduce) { #arm { transition:none; } }
</style></head>
<body>
<header><img src="/logo.webp" alt=""><div><strong>SmartPark</strong><small>Virtual gate</small></div>
  <div class="conn" id="conn"><span id="connText">Connecting…</span><span class="dot"></span></div></header>
<main id="root" class="is-closed">
  <section class="stage">
    <svg viewBox="0 -160 640 460" role="img" aria-label="Boom barrier">
      <rect x="0" y="252" width="640" height="48" fill="#1b263f"/>
      <g fill="#f8fafc" opacity=".55">${Array.from({ length: 9 }, (_, i) => `<rect x="${150 + i * 54}" y="272" width="30" height="5" rx="2"/>`).join('')}</g>
      <rect x="96" y="150" width="44" height="104" rx="6" fill="#334155"/>
      <rect x="88" y="244" width="60" height="12" rx="3" fill="#1e293b"/>
      <circle cx="118" cy="186" r="11" fill="#0f172a"/>
      <g id="arm">
        <rect x="118" y="178" width="340" height="16" rx="8" fill="#f8fafc"/>
        <g fill="#ef4444">${Array.from({ length: 6 }, (_, i) => `<rect x="${146 + i * 50}" y="178" width="24" height="16"/>`).join('')}</g>
        <circle cx="450" cy="186" r="6" fill="#f59e0b"/>
      </g>
      <rect x="30" y="70" width="40" height="96" rx="10" fill="#0f172a" stroke="#334155" stroke-width="3"/>
      <rect x="47" y="166" width="6" height="88" fill="#334155"/>
      <circle class="lamp" id="red" cx="50" cy="96" r="14" fill="#ef4444"/>
      <circle class="lamp" id="green" cx="50" cy="140" r="14" fill="#14532d"/>
    </svg>
    <div class="status"><h1 id="headline">Barrier closed</h1><p id="detail">Waiting for a valid SmartPark ticket</p><div class="plate" id="plate"></div></div>
  </section>
  <aside><h2>Recent activity</h2><ul id="history"></ul><p class="empty" id="empty">No vehicles yet.</p>
    <p class="note">Scan a booking QR code on the Gate page in SmartPark. A valid ticket opens this barrier; an invalid one keeps it closed.</p></aside>
</main>
<script>
  const root = document.getElementById('root');
  const red = document.getElementById('red'), green = document.getElementById('green');
  function render(s) {
    root.className = 'is-' + s.barrier;
    const go = s.barrier === 'opening' || s.barrier === 'open';
    red.setAttribute('fill', go ? '#450a0a' : '#ef4444');
    green.setAttribute('fill', go ? '#22c55e' : '#14532d');
    red.style.filter = go ? 'none' : 'drop-shadow(0 0 10px #ef4444)';
    green.style.filter = go ? 'drop-shadow(0 0 12px #22c55e)' : 'none';
    document.getElementById('headline').textContent = s.headline;
    document.getElementById('detail').textContent = s.detail;
    const plate = document.getElementById('plate');
    plate.textContent = s.plate || '';
    plate.classList.toggle('show', Boolean(s.plate) && s.barrier !== 'closed');
    const conn = document.getElementById('conn');
    conn.classList.toggle('online', s.connected);
    document.getElementById('connText').textContent = s.connected ? 'Online' : s.connectionMessage;
    const list = document.getElementById('history');
    list.replaceChildren(...s.history.map((h) => {
      const li = document.createElement('li');
      const text = document.createElement('span'); text.textContent = h.text;
      const time = document.createElement('time'); time.textContent = new Date(h.at).toLocaleTimeString();
      li.append(text, time); return li;
    }));
    document.getElementById('empty').hidden = s.history.length > 0;
  }
  function connect() {
    const events = new EventSource('/events');
    events.onmessage = (event) => render(JSON.parse(event.data));
    events.onerror = () => {
      document.getElementById('conn').classList.remove('online');
      document.getElementById('connText').textContent = 'Gate program not running';
    };
  }
  connect();
</script>
</body></html>`;
