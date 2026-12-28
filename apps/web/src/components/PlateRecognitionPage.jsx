import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, Camera, CheckCircle2, LoaderCircle, RefreshCw, ScanEye, ShieldCheck, Square, XCircle } from 'lucide-react';
import '../vision.css';

async function request(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers ?? {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message ?? 'Request failed.');
  return data;
}
const matchLabel = { matched_booking: 'Booking candidate', matched_vehicle: 'Vehicle match', unmatched: 'No match', review_required: 'Low confidence — review' };
const reviewLabel = { pending: 'Pending review', confirmed: 'Confirmed', false_positive: 'False positive' };
export default function PlateRecognitionPage() {
  const [lots, setLots] = useState([]); const [lotId, setLotId] = useState(''); const [events, setEvents] = useState([]);
  const [cameras, setCameras] = useState([]); const [cameraId, setCameraId] = useState(''); const [cameraStream, setCameraStream] = useState(null);
  const [scanActive, setScanActive] = useState(false); const [scanMessage, setScanMessage] = useState(''); const [liveCandidates, setLiveCandidates] = useState([]); const [enhancedFrame, setEnhancedFrame] = useState(false);
  const [loading, setLoading] = useState(true); const [busyId, setBusyId] = useState(''); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const videoRef = useRef(null);
  const load = useCallback(async (selectedId = lotId) => {
    if (!selectedId) { setEvents([]); setLoading(false); return; }
    setLoading(true); setError('');
    try { const data = await request(`/api/vision/plate-events?parkingLotId=${encodeURIComponent(selectedId)}`); setEvents(data.events ?? []); }
    catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }, [lotId]);
  useEffect(() => { request('/api/parking/managed-lots').then(data => { const list=data.lots??[]; setLots(list); setLotId(list[0]?.id??''); if(list[0]?.id) load(list[0].id); else setLoading(false); }).catch(e=>{setError(e.message);setLoading(false)}); }, []);
  useEffect(() => { if (lotId) load(lotId); }, [lotId]);
  useEffect(() => {
    let active = true;
    if (!lotId) { setCameras([]); setCameraId(''); return undefined; }
    request(`/api/vision/cameras?parkingLotId=${encodeURIComponent(lotId)}`)
      .then(data => {
        if (!active) return;
        const browserCameras = (data.cameras ?? []).filter(camera => camera.sourceType === 'browser' && camera.status !== 'disabled');
        setCameras(browserCameras);
        setCameraId(current => browserCameras.some(camera => camera.id === current) ? current : browserCameras[0]?.id ?? '');
      })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [lotId]);
  useEffect(() => {
    if (!videoRef.current || !cameraStream) return;
    videoRef.current.srcObject = cameraStream;
    videoRef.current.play().catch(() => {});
  }, [cameraStream]);
  useEffect(() => () => cameraStream?.getTracks().forEach(track => track.stop()), [cameraStream]);

  useEffect(() => {
    if (!scanActive || !cameraStream || !cameraId) return undefined;
    let active = true; let sending = false; let ticket = ''; let ticketExpiresAt = 0;
    const scanFrame = async () => {
      const video = videoRef.current;
      if (!active || sending || !video || video.readyState < 2 || !video.videoWidth) return;
      sending = true;
      try {
        if (!ticket || Date.now() >= ticketExpiresAt) {
          const data = await request(`/api/vision/cameras/${cameraId}/plate-ticket`);
          ticket = data.ticket;
          ticketExpiresAt = Date.now() + Math.max(15, Number(data.expiresInSeconds ?? 120) - 10) * 1000;
        }
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 1280 / video.videoWidth);
        canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale);
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        const image = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
        if (!image || !active) return;
        const response = await fetch(`/vision-plate-frame/${cameraId}`, {
          method: 'POST', credentials: 'same-origin', headers: { Authorization: `Bearer ${ticket}`, 'Content-Type': 'image/jpeg' }, body: image
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          const message = data.detail || data?.error?.message || 'Plate scan failed.';
          if (response.status === 503) setScanActive(false);
          throw new Error(message);
        }
        if (!active) return;
        setLiveCandidates(data.candidates ?? []);
        setEnhancedFrame(Boolean(data.enhancedFrame));
        const recorded = (data.candidates ?? []).some(candidate => candidate.eventRecorded);
        setScanMessage(recorded ? 'Plate candidate sent for review.' : (data.candidates?.length ? 'Plate detected; repeat read suppressed.' : 'Scanning live frames…'));
        if (recorded) load(lotId);
      } catch (e) { if (active) setError(e.message); }
      finally { sending = false; }
    };
    scanFrame();
    const timer = window.setInterval(scanFrame, 1200);
    return () => { active = false; window.clearInterval(timer); };
  }, [scanActive, cameraStream, cameraId, lotId, load]);

  async function startCamera() {
    if (!cameraId) return setError('Configure a This computer camera in Camera detection first.');
    if (!navigator.mediaDevices?.getUserMedia) return setError('This browser cannot access a camera. Use HTTPS or localhost.');
    try {
      setError(''); setScanMessage(''); setLiveCandidates([]);
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      setCameraStream(stream); setScanActive(true);
    } catch (e) { setError(e.name === 'NotAllowedError' ? 'Camera permission was denied. Allow access in your browser and try again.' : e.message || 'Unable to open the computer camera.'); }
  }
  function stopCamera() {
    cameraStream?.getTracks().forEach(track => track.stop());
    setCameraStream(null); setScanActive(false); setLiveCandidates([]); setScanMessage('Camera scan stopped.');
    if (videoRef.current) videoRef.current.srcObject = null;
  }
  async function review(event, reviewStatus) { setBusyId(event.id); setError(''); setNotice(''); try { const data=await request(`/api/vision/plate-events/${event.id}/review`,{method:'PATCH',body:JSON.stringify({reviewStatus})}); setNotice(data.message); await load(); } catch(e) { setError(e.message); } finally { setBusyId(''); } }
  return <section className="sp-account-page sp-anpr-page"><header><p className="section-kicker">CAMERA INTELLIGENCE</p><h1>Number-plate recognition</h1><p className="muted-copy">Scan with a facility camera and review plate candidates. Unclear reads stay flagged for human review; plate matches never unlock gates automatically.</p></header>
    <div className="panel sp-account-card"><div className="sp-anpr-toolbar"><label>Managed parking facility<select value={lotId} onChange={e=>{stopCamera();setLotId(e.target.value);}}><option value="">Select facility</option>{lots.map(l=><option key={l.id} value={l.id}>{l.name} · {l.city}</option>)}</select></label><button className="sp-button secondary" onClick={()=>load()} disabled={loading||!lotId}><RefreshCw size={15}/> Refresh</button></div>
      {error&&<div className="sp-ops-message error" role="alert"><AlertTriangle size={16}/>{error}</div>}{notice&&<div className="sp-ops-message success" role="status"><CheckCircle2 size={16}/>{notice}</div>}
      <section className="sp-plate-scan-panel" aria-label="Live plate scanner">
        <div className="sp-plate-scan-toolbar"><label>Facility camera<select value={cameraId} onChange={event=>{stopCamera();setCameraId(event.target.value);}} disabled={!cameras.length}><option value="">{cameras.length?'Select a camera':'No computer cameras configured'}</option>{cameras.map(camera=><option key={camera.id} value={camera.id}>{camera.name}</option>)}</select></label>{cameraStream?<button type="button" className="sp-button danger" onClick={stopCamera}><Square size={14}/> Stop scan</button>:<button type="button" className="sp-button primary" onClick={startCamera} disabled={!cameraId}><Camera size={15}/> Start camera</button>}</div>
        {!cameras.length&&lotId&&<p className="muted-copy">Add a “This computer” camera under Camera detection before starting plate scans.</p>}
        {cameraStream&&<video ref={videoRef} className="sp-plate-scan-video" autoPlay muted playsInline/>}
        {scanMessage&&<div className="sp-plate-scan-status"><Activity size={15}/><span>{scanActive?'Scanning · ':''}{scanMessage}{enhancedFrame?' · Blur enhancement applied':''}</span>{scanActive&&<LoaderCircle className="spin" size={15}/>}</div>}
        {!!liveCandidates.length&&<div className="sp-plate-live-results">{liveCandidates.map(candidate=><div className="sp-plate-live-result" key={`${candidate.plateText}-${candidate.eventRecorded}`}><strong>{candidate.plateText}</strong><span>{(candidate.confidence*100).toFixed(1)}% confidence · {candidate.matchStatus==='review_required'?'Review required':candidate.eventRecorded?'Sent to review':'Repeated read suppressed'}</span></div>)}</div>}
      </section>
      <div className="sp-anpr-list">{events.map(event=><article className="sp-anpr-event" key={event.id}><div className="sp-anpr-icon"><ScanEye size={20}/></div><div className="sp-anpr-main"><div className="sp-anpr-title"><strong>{event.plate}</strong><span className={`sp-referral-status ${event.reviewStatus}`}>{reviewLabel[event.reviewStatus]??event.reviewStatus}</span></div><p>{event.cameraName} · {event.direction} · {new Date(event.observedAt).toLocaleString()}</p><small>Confidence {(event.confidence*100).toFixed(1)}% · {matchLabel[event.matchStatus]??event.matchStatus}{event.bookingCode?` · Booking ${event.bookingCode}`:''}{event.matchedRegistration?` · Vehicle ${event.matchedRegistration}`:''}</small>{event.reviewNote&&<small>Review note: {event.reviewNote}</small>}</div>{event.reviewStatus==='pending'&&<div className="sp-anpr-actions"><button className="sp-button secondary" disabled={busyId===event.id} onClick={()=>review(event,'confirmed')} title="Confirm this plate candidate"><CheckCircle2 size={14}/> Confirm</button><button className="sp-button danger" disabled={busyId===event.id} onClick={()=>review(event,'false_positive')} title="Mark as a false positive"><XCircle size={14}/> False positive</button></div>}</article>)}{!loading&&!events.length&&<div className="sp-referral-empty"><ScanEye size={24}/><strong>No plate events recorded</strong><p>Start a camera scan to detect plate candidates. SmartPark stores recognized text and confidence, not raw images.</p></div>}{loading&&<p className="muted-copy">Loading plate events…</p>}</div>
      <div className="sp-enterprise-note"><ShieldCheck size={17}/><p>Blurred frames are retried with contrast, sharpening, and upscaling. Low-confidence reads remain review-required. Keep camera notices and retention rules aligned with local law.</p></div>
    </div></section>;
}
