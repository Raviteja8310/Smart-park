import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertTriangle, Camera, CheckCircle2, CircleDashed, ExternalLink,
  LoaderCircle, Pencil, Plus, RefreshCw, ScanEye, ShieldCheck, SquareParking, Trash2, Upload, Video, WifiOff, X
} from 'lucide-react';
import '../vision.css';

const BROWSER_CAMERA_SOURCE = 'browser';

async function apiRequest(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin', ...options,
    headers: { ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...(options.headers ?? {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message ?? data?.detail ?? 'The request could not be completed.');
  return data;
}

function prettyDate(value) {
  if (!value) return 'No frame received yet';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'No frame received yet' : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function CameraStatus({ status }) {
  const labels = { online: 'Online', offline: 'Offline', configured: 'Setup needed', disabled: 'Disabled' };
  return <span className={`sp-camera-status ${status || 'configured'}`}><i />{labels[status] ?? status ?? 'Unknown'}</span>;
}

export default function VisionPage({ currentUser }) {
  const [lots, setLots] = useState([]);
  const [lotId, setLotId] = useState('');
  const [cameras, setCameras] = useState([]);
  const [slots, setSlots] = useState([]);
  const [selectedCameraId, setSelectedCameraId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [cameraForm, setCameraForm] = useState({ name: '', sourceType: 'vision-host', streamReference: '', confidenceThreshold: '0.25' });
  const [regionSlotId, setRegionSlotId] = useState('');
  const [regionPoints, setRegionPoints] = useState('[[0.1,0.1],[0.4,0.1],[0.4,0.5],[0.1,0.5]]');
  const [drawnPoints, setDrawnPoints] = useState([]);
  const [isDrawingRegion, setIsDrawingRegion] = useState(false);
  const [previewAspectRatio, setPreviewAspectRatio] = useState('16 / 9');
  const [trainingStatus, setTrainingStatus] = useState(null);
  const [trainingBusy, setTrainingBusy] = useState(false);
  const [streamUrl, setStreamUrl] = useState('');
  const [streamError, setStreamError] = useState('');
  const [browserDevices, setBrowserDevices] = useState([]);
  const [browserDeviceId, setBrowserDeviceId] = useState('');
  const [browserStream, setBrowserStream] = useState(null);
  const [browserCameraId, setBrowserCameraId] = useState('');
  const browserFormVideoRef = useRef(null);
  const browserMonitorVideoRef = useRef(null);
  const trainingAvailableInputRef = useRef(null);
  const trainingOccupiedInputRef = useRef(null);

  const selectedLot = useMemo(() => lots.find((lot) => lot.id === lotId) ?? null, [lots, lotId]);
  const selectedCamera = useMemo(() => cameras.find((camera) => camera.id === selectedCameraId) ?? null, [cameras, selectedCameraId]);
  const activeRegionRows = selectedCamera?.regions?.filter((region) => region.isActive) ?? [];
  const hasLivePreview = selectedCamera?.sourceType === 'browser'
    ? Boolean(browserStream && browserCameraId === selectedCamera.id)
    : Boolean(streamUrl && selectedCamera?.status === 'online');
  const selectedRegionExists = activeRegionRows.some((region) => region.slotId === regionSlotId);

  function slotHasFreshCameraFrame(slotId) {
    const now = Date.now();
    return cameras.some((camera) => camera.status === 'online'
      && camera.regions?.some((region) => region.isActive && region.slotId === slotId)
      && camera.lastFrameAt
      && now - new Date(camera.lastFrameAt).getTime() <= Math.max(15000, Number(camera.staleAfterSeconds ?? 90) * 1000));
  }

  function livePhysicalState(slot) {
    const hasCameraMapping = cameras.some((camera) => camera.regions?.some((region) => region.isActive && region.slotId === slot.id));
    if (hasCameraMapping && !slotHasFreshCameraFrame(slot.id)) return 'unknown';
    return slot.physicalState || 'unknown';
  }

  const loadLots = useCallback(async () => {
    const data = await apiRequest('/api/parking/managed-lots');
    const listed = data.lots ?? [];
    setLots(listed);
    setLotId((current) => current && listed.some((item) => item.id === current) ? current : (listed[0]?.id ?? ''));
    return listed;
  }, []);

  const loadLotData = useCallback(async (selectedId, showLoading = false) => {
    if (!selectedId) { setCameras([]); setSlots([]); setSelectedCameraId(''); setLoading(false); return; }
    if (showLoading) setLoading(true);
    try {
      const [cameraData, slotData] = await Promise.all([
        apiRequest(`/api/vision/cameras?parkingLotId=${encodeURIComponent(selectedId)}`),
        apiRequest(`/api/parking/lots/${selectedId}/slots`)
      ]);
      const list = cameraData.cameras ?? [];
      setCameras(list);
      setSlots(slotData.slots ?? []);
      setSelectedCameraId((current) => current && list.some((item) => item.id === current) ? current : (list[0]?.id ?? ''));
      setError('');
    } catch (requestError) {
      setError(requestError.message || 'Unable to load camera configuration.');
    } finally {
      if (showLoading) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    apiRequest('/api/parking/managed-lots')
      .then((data) => {
        if (!active) return;
        const listed = data.lots ?? [];
        setLots(listed);
        setLotId(listed[0]?.id ?? '');
        setError('');
      })
      .catch((requestError) => { if (active) setError(requestError.message || 'Unable to load your managed parking facilities.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (lotId) loadLotData(lotId, true);
  }, [lotId, loadLotData]);

  useEffect(() => {
    if (!lotId) return undefined;
    const id = window.setInterval(() => loadLotData(lotId, false), 10000);
    return () => window.clearInterval(id);
  }, [lotId, loadLotData]);

  useEffect(() => {
    if (!lotId) return undefined;
    const id = window.setInterval(() => {
      apiRequest(`/api/parking/lots/${lotId}/slots`)
        .then((data) => setSlots(data.slots ?? []))
        .catch((requestError) => setError(requestError.message || 'Unable to refresh parking-slot states.'));
    }, 1000);
    return () => window.clearInterval(id);
  }, [lotId]);

  useEffect(() => {
    setStreamUrl('');
    setStreamError('');
    setPreviewAspectRatio('16 / 9');
    if (!selectedCamera || selectedCamera.status !== 'online' || selectedCamera.sourceType === 'browser') return;
    let active = true;
    apiRequest(`/api/vision/cameras/${selectedCamera.id}/stream-ticket`)
      .then((data) => { if (active) setStreamUrl(`/vision-stream/${selectedCamera.id}?ticket=${encodeURIComponent(data.ticket)}`); })
      .catch((requestError) => { if (active) setStreamError(requestError.message || 'Live preview is not available.'); });
    return () => { active = false; };
  }, [selectedCameraId, selectedCamera?.status]);

  function fitPreviewToFrame(media) {
    const width = media.videoWidth || media.naturalWidth;
    const height = media.videoHeight || media.naturalHeight;
    if (width > 0 && height > 0) setPreviewAspectRatio(`${width} / ${height}`);
  }

  useEffect(() => {
    [browserFormVideoRef.current, browserMonitorVideoRef.current].forEach((video) => {
      if (!video || !browserStream) return;
      video.srcObject = browserStream;
      video.play().catch(() => {});
    });
  }, [browserStream, showCreate, selectedCameraId, selectedCamera?.sourceType]);

  useEffect(() => {
    if (!browserStream || !browserCameraId || browserCameraId !== selectedCameraId || selectedCamera?.status === 'disabled') return undefined;
    let active = true;
    let sending = false;
    let previewRequested = false;
    let ticket = '';
    let ticketExpiresAt = 0;
    const sendFrame = async () => {
      const video = browserMonitorVideoRef.current;
      if (!active || sending || !video || video.readyState < 2 || !video.videoWidth) return;
      sending = true;
      try {
        if (!ticket || Date.now() >= ticketExpiresAt) {
          const data = await apiRequest(`/api/vision/cameras/${browserCameraId}/browser-ticket`);
          ticket = data.ticket;
          ticketExpiresAt = Date.now() + Math.max(15, Number(data.expiresInSeconds ?? 120) - 15) * 1000;
        }
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 640 / video.videoWidth);
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        const frame = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.72));
        if (!frame || !active) return;
        const response = await fetch(`/vision-frame/${browserCameraId}`, {
          method: 'POST', credentials: 'same-origin',
          headers: { Authorization: `Bearer ${ticket}`, 'Content-Type': 'image/jpeg' }, body: frame
        });
        if (response.status === 404 || response.status === 409) return;
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.detail || data?.error?.message || 'Browser camera frame could not be processed.');
        }
        setStreamError('');
        if (!previewRequested) {
          previewRequested = true;
          apiRequest(`/api/vision/cameras/${browserCameraId}/stream-ticket`)
            .then((data) => setStreamUrl(`/vision-stream/${browserCameraId}?ticket=${encodeURIComponent(data.ticket)}`))
            .catch((requestError) => setStreamError(requestError.message || 'Detection preview is not available.'));
        }
      } catch (requestError) {
        if (active) setStreamError(requestError.message || 'Browser camera connection failed.');
      } finally { sending = false; }
    };
    const timer = window.setInterval(sendFrame, 700);
    sendFrame();
    return () => { active = false; window.clearInterval(timer); };
  }, [browserStream, browserCameraId, selectedCameraId, selectedCamera?.status]);

  useEffect(() => () => browserStream?.getTracks().forEach((track) => track.stop()), [browserStream]);

  useEffect(() => {
    if (!selectedCamera) { setRegionSlotId(''); return; }
    const mapped = new Set((selectedCamera.regions ?? []).filter((region) => region.isActive).map((region) => region.slotId));
    const firstUnmapped = slots.find((slot) => !mapped.has(slot.id));
    setRegionSlotId((current) => current && slots.some((slot) => slot.id === current) ? current : (firstUnmapped?.id ?? slots[0]?.id ?? ''));
  }, [selectedCameraId, slots.length, selectedCamera?.regionCount]);

  useEffect(() => {
    if (!selectedCamera || !regionSlotId || !selectedRegionExists) { setTrainingStatus(null); return undefined; }
    let active = true;
    const refresh = async () => {
      try {
        const data = await loadTrainingStatus(selectedCamera.id, regionSlotId);
        if (active) setTrainingStatus(data);
      } catch (requestError) {
        if (active) setStreamError(requestError.message || 'Unable to load camera training status.');
      }
    };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [selectedCameraId, regionSlotId, selectedRegionExists]);

  async function refresh() {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await loadLots();
      if (lotId) await loadLotData(lotId, false);
    } catch (requestError) {
      setError(requestError.message || 'Refresh failed.');
    } finally { setBusy(false); }
  }

  function updateCameraForm(event) {
    if (event.target.name === 'sourceType' && event.target.value !== 'browser' && !browserCameraId) stopBrowserCamera();
    setCameraForm((old) => ({ ...old, [event.target.name]: event.target.value }));
  }

  function startRegionDrawing(slotId = regionSlotId) {
    if (!slotId) return setError('Choose a parking slot before drawing its region.');
    if (!hasLivePreview) return setError('Start the selected camera and wait for its live preview before drawing a slot.');
    setRegionSlotId(slotId);
    setDrawnPoints([]);
    setRegionPoints('[]');
    setIsDrawingRegion(true);
    document.querySelector('.sp-vision-preview')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function addCalibrationPoint(event) {
    if (!isDrawingRegion || drawnPoints.length >= 16) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const point = [
      Math.round(Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)) * 1000) / 1000,
      Math.round(Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)) * 1000) / 1000
    ];
    const nextPoints = [...drawnPoints, point];
    setDrawnPoints(nextPoints);
    setRegionPoints(JSON.stringify(nextPoints));
  }

  async function finishRegionDrawing() {
    if (drawnPoints.length < 3) return setError('Mark at least three points around the parking slot.');
    setIsDrawingRegion(false);
    if (!selectedCamera || !regionSlotId) return setError('Select a camera and parking slot before saving the region.');
    setBusy(true); setError(''); setNotice('Saving slot mapping…');
    try {
      const data = await apiRequest(`/api/vision/cameras/${selectedCamera.id}/regions`, {
        method: 'POST', body: JSON.stringify({ slotId: regionSlotId, points: drawnPoints })
      });
      setNotice(data.message || 'Slot mapping saved. Detection will update when the vision worker processes the next frames.');
      await loadLotData(lotId, false);
    } catch (requestError) {
      setError(requestError.message || 'Unable to save the slot mapping.');
      setIsDrawingRegion(true);
    } finally { setBusy(false); }
  }

  async function startBrowserCamera(cameraId = '', deviceId = browserDeviceId) {
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('This browser cannot access a camera. Use HTTPS or open SmartPark on localhost.');
      return false;
    }
    try {
      setError(''); setStreamError('');
      const video = deviceId ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } } : { width: { ideal: 1280 }, height: { ideal: 720 } };
      const nextStream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
      setBrowserStream((current) => { current?.getTracks().forEach((track) => track.stop()); return nextStream; });
      setBrowserCameraId(cameraId);
      const trackDeviceId = nextStream.getVideoTracks()[0]?.getSettings().deviceId;
      setBrowserDeviceId(trackDeviceId || deviceId);
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter((item) => item.kind === 'videoinput');
      setBrowserDevices(devices);
      return true;
    } catch (requestError) {
      setError(requestError.name === 'NotAllowedError' ? 'Camera permission was denied. Allow camera access in your browser and try again.' : requestError.message || 'Unable to open the computer camera.');
      return false;
    }
  }

  function stopBrowserCamera() {
    browserStream?.getTracks().forEach((track) => track.stop());
    setBrowserStream(null);
    setBrowserCameraId('');
    [browserFormVideoRef.current, browserMonitorVideoRef.current].forEach((video) => { if (video) video.srcObject = null; });
  }

  function closeCreateForm() {
    setShowCreate(false);
    if (!browserCameraId) stopBrowserCamera();
  }

  async function createCamera(event) {
    event.preventDefault();
    if (!lotId) return setError('Choose a managed facility first.');
    if (cameraForm.sourceType === 'browser' && !browserStream) return setError('Start the computer camera before creating this source.');
    setBusy(true); setError(''); setNotice('');
    try {
      const data = await apiRequest('/api/vision/cameras', {
        method: 'POST', body: JSON.stringify({ parkingLotId: lotId, name: cameraForm.name, streamReference: cameraForm.sourceType === 'browser' ? BROWSER_CAMERA_SOURCE : cameraForm.streamReference, detectorMode: 'upj', confidenceThreshold: Number(cameraForm.confidenceThreshold), detectorConfig: { rows: [], minSpaceWidth: 150, spaceCoefficient: 0.8, rowStartX: 0, rowEndX: 1920 } })
      });
      setNotice(data.message || 'Camera created.');
      setCameraForm({ name: '', sourceType: 'vision-host', streamReference: '', confidenceThreshold: '0.25' });
      setShowCreate(false);
      if (cameraForm.sourceType === 'browser') setBrowserCameraId(data.cameraId);
      await loadLotData(lotId, false);
      if (data.cameraId) setSelectedCameraId(data.cameraId);
    } catch (requestError) { setError(requestError.message || 'Unable to create camera.'); }
    finally { setBusy(false); }
  }

  async function saveRegion(event) {
    event.preventDefault();
    if (!selectedCamera || !regionSlotId) return setError('Select a camera and parking slot.');
    setBusy(true); setError(''); setNotice('');
    try {
      let points;
      try { points = JSON.parse(regionPoints); } catch { throw new Error('Enter valid JSON coordinates, for example [[0.1,0.1],[0.4,0.1],[0.4,0.5],[0.1,0.5]].'); }
      const data = await apiRequest(`/api/vision/cameras/${selectedCamera.id}/regions`, { method: 'POST', body: JSON.stringify({ slotId: regionSlotId, points }) });
      setNotice(data.message || 'Parking region saved.');
      await loadLotData(lotId, false);
    } catch (requestError) { setError(requestError.message || 'Unable to save region.'); }
    finally { setBusy(false); }
  }

  async function loadTrainingStatus(cameraId, slotId) {
    const ticketData = await apiRequest(`/api/vision/cameras/${cameraId}/training-ticket?slotId=${encodeURIComponent(slotId)}`);
    const response = await fetch(`/vision-training/${cameraId}/status?slot_id=${encodeURIComponent(slotId)}`, {
      credentials: 'same-origin', headers: { Authorization: `Bearer ${ticketData.ticket}` }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.detail || data?.error?.message || 'Unable to load camera training status.');
    return data;
  }

  async function submitTrainingExample(state, image, sourceLabel) {
    if (!selectedCamera || !regionSlotId || !selectedRegionExists) return setError('Map the selected parking slot to this camera before collecting examples.');
    setTrainingBusy(true); setError(''); setNotice('');
    try {
      const { ticket } = await apiRequest(`/api/vision/cameras/${selectedCamera.id}/training-ticket?slotId=${encodeURIComponent(regionSlotId)}`);
      const response = await fetch(`/vision-training/${selectedCamera.id}/examples/${regionSlotId}/${state}`, {
        method: 'POST', credentials: 'same-origin',
        headers: { Authorization: `Bearer ${ticket}`, 'Content-Type': 'image/jpeg' }, body: image
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.detail || 'Unable to save this training example.');
      setTrainingStatus(data);
      setNotice(`${state === 'available' ? 'Available' : 'Occupied'} ${sourceLabel} saved for ${slots.find((slot) => slot.id === regionSlotId)?.code ?? 'slot'}.`);
    } catch (requestError) { setError(requestError.message || 'Unable to capture training example.'); }
    finally { setTrainingBusy(false); }
  }

  async function captureTrainingExample(state) {
    if (!selectedCamera || selectedCamera.sourceType !== 'browser' || browserCameraId !== selectedCamera.id || !browserStream) return setError('Start this camera from the current computer before capturing training examples.');
    const video = browserMonitorVideoRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth) return setError('Wait for the camera preview before capturing an example.');
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1280 / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (!image) return setError('Could not capture a camera frame.');
    await submitTrainingExample(state, image, 'camera example');
  }

  async function uploadTrainingExample(state, file) {
    if (!file || !selectedCamera) return;
    setError('');
    try {
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 1280 / bitmap.width);
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close?.();
      const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
      if (!image) throw new Error('Could not read the selected image.');
      await submitTrainingExample(state, image, 'uploaded image');
    } catch (requestError) { setError(requestError.message || 'Unable to use this training image.'); }
  }

  async function trainCameraModel() {
    if (!selectedCamera || !regionSlotId) return;
    setTrainingBusy(true); setError(''); setNotice('');
    try {
      const { ticket } = await apiRequest(`/api/vision/cameras/${selectedCamera.id}/training-ticket?slotId=${encodeURIComponent(regionSlotId)}`);
      const response = await fetch(`/vision-training/${selectedCamera.id}/train?slot_id=${encodeURIComponent(regionSlotId)}`, {
        method: 'POST', credentials: 'same-origin', headers: { Authorization: `Bearer ${ticket}` }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.detail || 'Unable to start camera training.');
      setTrainingStatus((current) => ({ ...current, job: data }));
      setNotice(data.status === 'completed' ? data.message : 'Camera-specific training started. Progress will update here.');
    } catch (requestError) { setError(requestError.message || 'Unable to start camera training.'); }
    finally { setTrainingBusy(false); }
  }

  async function removeRegion(camera, slotId) {
    if (!camera || !window.confirm(`Remove ${camera.name} from this parking slot?`)) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const data = await apiRequest(`/api/vision/cameras/${camera.id}/regions/${slotId}`, { method: 'DELETE' });
      setNotice(data.message || 'Region removed.');
      await loadLotData(lotId, false);
    } catch (requestError) { setError(requestError.message || 'Unable to remove region.'); }
    finally { setBusy(false); }
  }

  async function setCameraEnabled(camera, enabled) {
    setBusy(true); setError(''); setNotice('');
    try {
      const data = await apiRequest(`/api/vision/cameras/${camera.id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) });
      if (!enabled && browserCameraId === camera.id) stopBrowserCamera();
      setNotice(data.message || (enabled ? 'Camera enabled.' : 'Camera disabled.'));
      await loadLotData(lotId, false);
    } catch (requestError) { setError(requestError.message || 'Unable to update camera.'); }
    finally { setBusy(false); }
  }

  async function deleteCamera(camera) {
    if (!window.confirm(`Delete ${camera.name} from this facility? Historical occupancy and plate records will be kept.`)) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const data = await apiRequest(`/api/vision/cameras/${camera.id}`, { method: 'DELETE' });
      if (browserCameraId === camera.id) stopBrowserCamera();
      setStreamUrl(''); setStreamError(''); setIsDrawingRegion(false);
      setNotice(data.message || 'Camera deleted.');
      await loadLotData(lotId, false);
    } catch (requestError) { setError(requestError.message || 'Unable to delete camera.'); }
    finally { setBusy(false); }
  }

  const totalSpaces = slots.length;
  const occupied = slots.filter((slot) => livePhysicalState(slot) === 'occupied').length;
  const empty = slots.filter((slot) => livePhysicalState(slot) === 'empty').length;
  const unknown = slots.filter((slot) => livePhysicalState(slot) === 'unknown').length;
  const roles = currentUser?.roles ?? [];
  const canManageCameras = roles.some((role) => ['admin', 'host', 'operator'].includes(role));
  const userRoleLabel = roles.includes('admin') ? 'Administrator' : roles.includes('operator') ? 'Facility operator' : 'Parking host';

  return (
    <div className="sp-page sp-vision-page">
      <section className="sp-page-heading">
        <div className="sp-heading-title-row">
          <div><p className="sp-kicker">SMART OCCUPANCY · {userRoleLabel.toUpperCase()}</p><h1>Camera detection</h1><p>Add multiple cameras to a facility. Each camera can map and monitor multiple parking slots.</p></div>
          <div className="sp-heading-actions"><button className="sp-button ghost" onClick={refresh} disabled={busy}><RefreshCw size={14} /> Refresh</button><button className="sp-button primary" onClick={() => setShowCreate((value) => !value)} disabled={!lots.length}><Plus size={15} /> Add camera</button></div>
        </div>
        <div className="sp-vision-notice"><ShieldCheck size={17} /><span>Camera detections update the physical state only. Reservation holds, payments, and facility status still determine whether a space can be booked.</span></div>
      </section>

      {error && <div className="sp-vision-alert error"><AlertTriangle size={16} /><span>{error}</span><button onClick={() => setError('')} aria-label="Dismiss error"><X size={14} /></button></div>}
      {notice && <div className="sp-vision-alert success"><CheckCircle2 size={16} /><span>{notice}</span><button onClick={() => setNotice('')} aria-label="Dismiss notice"><X size={14} /></button></div>}

      {showCreate && <form className="sp-panel sp-vision-form" onSubmit={createCamera}>
        <div className="sp-panel-header"><div><p className="sp-kicker">NEW CAMERA</p><h2>Connect a video source</h2></div><button type="button" className="sp-icon-quiet" onClick={closeCreateForm} aria-label="Close form"><X size={17} /></button></div>
        <div className="sp-vision-form-grid">
          <label>Camera name<input name="name" required minLength="2" maxLength="120" value={cameraForm.name} onChange={updateCameraForm} placeholder="North entrance camera" /></label>
          <label>Camera source<select name="sourceType" value={cameraForm.sourceType} onChange={updateCameraForm}><option value="vision-host">Vision-service computer</option><option value="browser">This computer</option></select></label>
          {cameraForm.sourceType === 'browser' ? <div className="sp-vision-browser-setup">
            <label>Computer camera<select value={browserDeviceId} onChange={(event) => setBrowserDeviceId(event.target.value)}><option value="">Default camera</option>{browserDevices.map((device, index) => <option key={device.deviceId || index} value={device.deviceId}>{device.label || `Camera ${index + 1}`}</option>)}</select></label>
            <div className="sp-vision-browser-controls"><button type="button" className="sp-button secondary" onClick={() => startBrowserCamera('', browserDeviceId)} disabled={Boolean(browserStream)}><Camera size={15} /> {browserStream ? 'Camera ready' : 'Enable computer camera'}</button>{browserStream && <button type="button" className="sp-button ghost" onClick={stopBrowserCamera}>Stop</button>}</div>
            {browserStream && <video ref={browserFormVideoRef} className="sp-vision-browser-preview" autoPlay muted playsInline />}
            <small>Frames are sent securely for live detection only while this camera is active in this page. Use HTTPS or localhost.</small>
          </div> : <label className="sp-vision-source-reference">Vision-service video source<input name="streamReference" required maxLength="500" value={cameraForm.streamReference} onChange={updateCameraForm} placeholder="0 or parking-lot.mp4" /><small>Use a webcam index (0) attached to the vision-service computer, a sample video filename, or an approved RTSP URL.</small></label>}
          <label>Detection confidence<select name="confidenceThreshold" value={cameraForm.confidenceThreshold} onChange={updateCameraForm}><option value="0.2">0.20 · More sensitive</option><option value="0.25">0.25 · Recommended start</option><option value="0.35">0.35</option><option value="0.5">0.50 · More conservative</option></select></label>
        </div>
        <p className="sp-vision-muted">Only administrators, facility owners and assigned operators may configure sources. Browser cameras stop when this page closes; use a vision-service source for unattended detection.</p>
        <button type="submit" className="sp-button primary" disabled={busy}>{busy ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />} Create camera</button>
      </form>}

      {!loading && !lots.length && <div className="sp-panel sp-vision-empty"><Camera size={29} /><h2>No managed facilities</h2><p>Create a parking facility first, or ask an administrator to assign you as its operator.</p></div>}

      {lots.length > 0 && <>
        <section className="sp-panel sp-vision-lot-select">
          <div><p className="sp-kicker">FACILITY</p><h2>Choose parking location</h2><p>All cameras shown below belong to this facility; each can cover multiple slots.</p></div>
          <select aria-label="Parking facility" value={lotId} onChange={(event) => { if (browserCameraId) stopBrowserCamera(); setLotId(event.target.value); }}>{lots.map((lot) => <option key={lot.id} value={lot.id}>{lot.name} · {lot.city} · {lot.facilityStatus}</option>)}</select>
        </section>

        <section className="sp-vision-metrics">
          <article className="sp-vision-metric"><span className="sp-vision-metric-icon"><Camera size={17} /></span><div><small>Configured cameras</small><strong>{cameras.length}</strong></div></article>
          <article className="sp-vision-metric"><span className="sp-vision-metric-icon online"><Activity size={17} /></span><div><small>Online cameras</small><strong>{cameras.filter((camera) => camera.status === 'online').length}</strong></div></article>
          <article className="sp-vision-metric"><span className="sp-vision-metric-icon occupied"><CarFrontIcon /></span><div><small>Detected occupied</small><strong>{occupied}</strong></div></article>
          <article className="sp-vision-metric"><span className="sp-vision-metric-icon empty"><SquareParking size={17} /></span><div><small>Detected empty</small><strong>{empty}</strong><small>{unknown} unknown of {totalSpaces} total</small></div></article>
        </section>

        {selectedLot && selectedLot.facilityStatus !== 'active' && <div className="sp-vision-alert warning"><AlertTriangle size={16} /><span>This facility is {selectedLot.facilityStatus.replaceAll('_', ' ')}. Camera calibration can run now, but customers cannot discover or book this facility until an administrator activates it.</span></div>}

        <section className="sp-vision-layout">
          <div className="sp-panel sp-vision-camera-list">
            <div className="sp-panel-header"><div><p className="sp-kicker">FACILITY-WIDE SOURCES</p><h2>Cameras at this facility</h2></div><span className="sp-vision-count">{cameras.length}</span></div>
            {loading ? <div className="sp-vision-loading"><LoaderCircle className="spin" size={18} /> Loading camera configuration…</div> : !cameras.length ? <div className="sp-vision-empty small"><Camera size={23} /><p>No cameras configured for this facility.</p><button className="sp-button secondary" onClick={() => setShowCreate(true)}>Add your first camera</button></div> : <div className="sp-vision-camera-items">
              {cameras.map((camera) => <button key={camera.id} className={`sp-vision-camera-item ${camera.id === selectedCameraId ? 'selected' : ''}`} onClick={() => { if (browserCameraId && camera.id !== browserCameraId) stopBrowserCamera(); setSelectedCameraId(camera.id); }}>
                <span className="sp-vision-camera-icon"><Camera size={18} /></span><span className="sp-vision-camera-copy"><strong>{camera.name}</strong><small>{camera.sourceType === 'browser' ? 'This computer' : 'Vision-service computer'} · {camera.regionCount} mapped regions</small><CameraStatus status={camera.status} /></span>
              </button>)}
            </div>}
          </div>

          <div className="sp-panel sp-vision-monitor">
            {selectedCamera ? <>
              <div className="sp-panel-header"><div><p className="sp-kicker">LIVE MONITOR</p><h2>{selectedCamera.name}</h2><p>{selectedCamera.parkingLotName}</p></div><CameraStatus status={selectedCamera.status} /></div>
              {activeRegionRows.length === 0 && <div className="sp-vision-alert warning"><AlertTriangle size={16} /><span>No parking slots are mapped to this camera, so it has nothing to classify yet. Select a slot, draw its boundary on the live frame, then save the region.</span><button type="button" className="sp-button secondary" onClick={startRegionDrawing} disabled={!canManageCameras || !hasLivePreview}>Map a slot</button></div>}
              {activeRegionRows.length > 0 && activeRegionRows.length < slots.length && <div className="sp-vision-alert warning"><AlertTriangle size={16} /><span>This camera maps {activeRegionRows.length} of {slots.length} facility slots. Slots without a region on this camera cannot report occupied or empty.</span></div>}
              <div className={`sp-vision-preview ${isDrawingRegion ? 'calibrating' : ''}`} style={{ aspectRatio: previewAspectRatio }}>
                {selectedCamera.sourceType === 'browser' && browserStream && browserCameraId === selectedCamera.id ? <div className={`sp-vision-browser-feed ${streamUrl ? 'annotated' : ''}`}><video ref={browserMonitorVideoRef} className="sp-vision-browser-live" autoPlay muted playsInline onLoadedMetadata={(event) => fitPreviewToFrame(event.currentTarget)} />{streamUrl && <img className="sp-vision-browser-detection" src={streamUrl} alt={`YOLO parking-space detection result for ${selectedCamera.name}`} onLoad={(event) => fitPreviewToFrame(event.currentTarget)} onError={() => { setStreamUrl(''); setStreamError('The detection preview is not available yet.'); }} />}</div> : selectedCamera.sourceType === 'browser' ? <div className="sp-vision-preview-placeholder"><Camera size={35} /><strong>Computer camera is stopped</strong><small>{streamError || 'Start the camera to resume browser-based detection.'}</small></div> : streamUrl && selectedCamera.status === 'online' ? <img src={streamUrl} alt={`Live occupancy detection preview for ${selectedCamera.name}`} onLoad={(event) => fitPreviewToFrame(event.currentTarget)} onError={() => { setStreamUrl(''); setStreamError('The preview is not available. Check the vision service and camera stream.'); }} /> : <div className="sp-vision-preview-placeholder">{selectedCamera.status === 'online' ? <Video size={35} /> : <WifiOff size={35} />}<strong>{selectedCamera.status === 'online' ? 'Opening live detection preview…' : 'Camera preview unavailable'}</strong><small>{selectedCamera.lastError || streamError || (selectedCamera.status === 'configured' ? 'Map at least one slot region. Install the optional YOLO detector and start the vision service.' : 'Start the vision service and verify that the configured source is accessible.')}</small></div>}
                {isDrawingRegion && <><div className="sp-vision-calibration-hint">Click at least three points around the slot boundary</div><svg className="sp-vision-calibration-overlay" viewBox="0 0 1 1" preserveAspectRatio="none" onClick={addCalibrationPoint} role="presentation"><polygon points={drawnPoints.map((point) => point.join(',')).join(' ')} />{drawnPoints.map(([x, y], index) => <circle key={`${x}-${y}-${index}`} cx={x} cy={y} r="0.009" />)}</svg></>}
              </div>
              {isDrawingRegion && <div className="sp-vision-calibration-actions"><span>{drawnPoints.length} points marked</span><button type="button" className="sp-button ghost" onClick={() => { setDrawnPoints((points) => { const next = points.slice(0, -1); setRegionPoints(JSON.stringify(next)); return next; }); }}>Undo point</button><button type="button" className="sp-button ghost" onClick={() => { setDrawnPoints([]); setRegionPoints('[]'); }}>Clear</button><button type="button" className="sp-button secondary" onClick={finishRegionDrawing}>Finish outline</button></div>}
              <div className="sp-vision-camera-meta"><span><Activity size={14} /> Last frame: {prettyDate(selectedCamera.lastFrameAt)}</span><span><ScanEye size={14} /> {activeRegionRows.length} active slot mappings</span></div>
              {selectedCamera.lastError && <div className="sp-vision-inline-error"><AlertTriangle size={14} /><span>{selectedCamera.lastError}</span></div>}
              <div className="sp-vision-camera-actions"><button className="sp-button ghost" disabled={busy} onClick={() => setCameraEnabled(selectedCamera, selectedCamera.status === 'disabled')}>{selectedCamera.status === 'disabled' ? 'Enable camera' : 'Disable camera'}</button>{selectedCamera.sourceType === 'browser' ? browserCameraId === selectedCamera.id && browserStream ? <button className="sp-button secondary" onClick={stopBrowserCamera}>Stop computer camera</button> : <button className="sp-button secondary" disabled={!canManageCameras} onClick={() => startBrowserCamera(selectedCamera.id, browserDeviceId)}><Camera size={15} /> Start computer camera</button> : <button className="sp-button secondary" onClick={() => { setStreamError(''); apiRequest(`/api/vision/cameras/${selectedCamera.id}/stream-ticket`).then((data) => setStreamUrl(`/vision-stream/${selectedCamera.id}?ticket=${encodeURIComponent(data.ticket)}`)).catch((err) => setStreamError(err.message)); }}>Refresh preview</button>}<button className="sp-button danger" disabled={busy || !canManageCameras} onClick={() => deleteCamera(selectedCamera)}><Trash2 size={14} /> Delete camera</button></div>
            </> : <div className="sp-vision-empty"><Camera size={30} /><h2>Select a camera</h2><p>Create or select a camera to configure its detected parking spaces.</p></div>}
          </div>
        </section>

        {selectedCamera && <section className="sp-vision-layout config">
          <div className="sp-panel sp-vision-region-editor" id="sp-vision-region-editor">
            <div className="sp-panel-header"><div><p className="sp-kicker">CALIBRATION</p><h2>Map a parking-space region</h2><p>Each polygon identifies where one slot appears in the camera frame.</p></div><ScanEye size={20} /></div>
            <form onSubmit={saveRegion} className="sp-vision-region-form">
              <label>Parking slot<select required value={regionSlotId} onChange={(event) => setRegionSlotId(event.target.value)}><option value="">Select a slot</option>{slots.map((slot) => <option key={slot.id} value={slot.id}>{slot.code}</option>)}</select></label>
              <button type="button" className="sp-button secondary" disabled={!canManageCameras || !hasLivePreview} onClick={startRegionDrawing}><ScanEye size={15} /> Draw slot boundary on camera preview</button>
              <label>Normalized polygon points (JSON)<textarea required rows="5" spellCheck="false" value={regionPoints} onChange={(event) => setRegionPoints(event.target.value)} /></label>
              <small>Use points in clockwise or counter-clockwise order, from 0 to 1. (0,0) is the top-left of the frame and (1,1) is bottom-right. Example: [[0.1,0.1],[0.4,0.1],[0.4,0.5],[0.1,0.5]].</small>
              <button type="submit" className="sp-button primary" disabled={busy || !regionSlotId}>{busy ? <LoaderCircle size={14} className="spin" /> : <Plus size={14} />} {selectedRegionExists ? 'Update camera mapping' : 'Add camera to slot'}</button>
            </form>
          </div>

          <div className="sp-panel sp-vision-region-list">
            <div className="sp-panel-header"><div><p className="sp-kicker">MAPPED SPACE INVENTORY</p><h2>Active regions</h2></div><span className="sp-vision-count">{activeRegionRows.length}</span></div>
            {!activeRegionRows.length ? <div className="sp-vision-empty small"><CircleDashed size={23} /><p>No slot regions have been configured for this camera.</p></div> : <div className="sp-vision-region-items">{activeRegionRows.map((region) => {
              const slot = slots.find((item) => item.id === region.slotId);
              const state = slot ? livePhysicalState(slot) : 'unknown';
              return <div className="sp-vision-region-item" key={region.slotId}><span className={`sp-vision-state-dot ${state}`} /><span className="sp-vision-region-label"><strong>{region.slotCode}</strong><small>{region.points.length} polygon points · {state === 'unknown' ? 'No detection yet' : state}</small></span><button className="sp-icon-quiet" title={`Remap ${region.slotCode} using the camera preview`} aria-label={`Remap ${region.slotCode}`} disabled={busy || !hasLivePreview} onClick={() => startRegionDrawing(region.slotId)}><Pencil size={14} /></button><button className="sp-icon-quiet danger" title={`Remove mapping for ${region.slotCode}`} disabled={busy} onClick={() => removeRegion(selectedCamera, region.slotId)}><Trash2 size={14} /></button></div>;
            })}</div>}
          </div>

          <div className="sp-panel sp-vision-training-panel">
            <div className="sp-panel-header"><div><p className="sp-kicker">CAMERA-SPECIFIC MODEL</p><h2>Teach slot availability</h2><p>Capture examples from this camera and the selected mapped slot.</p></div><Activity size={19} /></div>
            {selectedCamera.sourceType !== 'browser' ? <div className="sp-vision-empty small"><Camera size={23} /><p>Use a This computer camera to capture or upload labeled training examples.</p></div> : !selectedRegionExists ? <div className="sp-vision-empty small"><ScanEye size={23} /><p>Map a parking slot to this camera before collecting examples.</p></div> : <>
              <div className="sp-vision-training-counts"><span>Available<strong>{trainingStatus?.counts?.available ?? 0}</strong></span><span>Occupied<strong>{trainingStatus?.counts?.occupied ?? 0}</strong></span></div>
              <small>Capture at least {trainingStatus?.minimumPerState ?? 10} real camera examples in each state. You can also upload a matching camera image for this mapped slot; one illustration alone will not train a reliable detector.</small>
              {!browserStream && <button type="button" className="sp-button ghost" disabled={!canManageCameras} onClick={() => startBrowserCamera(selectedCamera.id, browserDeviceId)}><Camera size={14} /> Start computer camera</button>}
              <div className="sp-vision-training-actions"><button type="button" className="sp-button secondary" disabled={trainingBusy || !browserStream || browserCameraId !== selectedCamera.id} onClick={() => captureTrainingExample('available')}><Camera size={14} /> Capture available</button><button type="button" className="sp-button secondary" disabled={trainingBusy || !browserStream || browserCameraId !== selectedCamera.id} onClick={() => captureTrainingExample('occupied')}><Camera size={14} /> Capture occupied</button><button type="button" className="sp-button ghost" disabled={trainingBusy} onClick={() => trainingAvailableInputRef.current?.click()}><Upload size={14} /> Upload available</button><button type="button" className="sp-button ghost" disabled={trainingBusy} onClick={() => trainingOccupiedInputRef.current?.click()}><Upload size={14} /> Upload occupied</button></div>
              <input ref={trainingAvailableInputRef} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) uploadTrainingExample('available', file); }} />
              <input ref={trainingOccupiedInputRef} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) uploadTrainingExample('occupied', file); }} />
              <button type="button" className="sp-button primary" disabled={trainingBusy || !trainingStatus?.canTrain || trainingStatus?.job?.status === 'running' || trainingStatus?.job?.status === 'queued'} onClick={trainCameraModel}>{trainingBusy ? <LoaderCircle size={14} className="spin" /> : <Activity size={14} />} {trainingStatus?.trained ? 'Retrain camera model' : 'Train camera model'}</button>
              {trainingStatus?.job && <div className={`sp-vision-training-job ${trainingStatus.job.status}`}><strong>{trainingStatus.job.status === 'running' || trainingStatus.job.status === 'queued' ? `${trainingStatus.job.progress ?? 0}% · ` : ''}{trainingStatus.job.status}</strong><span>{trainingStatus.job.message}</span></div>}
              {trainingStatus?.trained && trainingStatus?.job?.status !== 'running' && <small>Trained weights are active for this camera. New captures won’t affect detection until retraining completes.</small>}
            </>}
          </div>
        </section>}

        <section className="sp-panel sp-vision-slot-panel">
          <div className="sp-panel-header"><div><p className="sp-kicker">PHYSICAL INVENTORY</p><h2>Current slot states</h2><p>Automatically refreshed every second from SmartPark's inventory API.</p></div><ExternalLink size={18} /></div>
          {!slots.length ? <div className="sp-vision-empty small"><SquareParking size={23} /><p>This facility has no parking spaces yet. Add spaces under Parking spaces.</p></div> : <div className="sp-vision-slot-grid">{slots.map((slot) => { const state = livePhysicalState(slot); return <div key={slot.id} className={`sp-vision-slot ${state}`}><strong>{slot.code}</strong><span>{state === 'unknown' ? 'NO DETECTION' : state.toUpperCase()}</span><small>{state === 'unknown' ? 'Waiting for a recent camera frame' : slot.availabilityState === 'available' ? 'Bookable now' : slot.availabilityState === 'reserved' ? 'Reserved' : slot.availabilityState === 'disabled' ? 'Disabled' : slot.availabilityState === 'maintenance' ? 'Maintenance' : 'Not bookable'}</small></div>; })}</div>}
        </section>

        <section className="sp-vision-footnote"><ShieldCheck size={16} /><p>YOLO classifies vehicles in mapped polygons; consecutive frame stabilization avoids brief status flicker. An “empty” detection is only physical evidence. SmartPark's booking conflict, operational status and facility rules remain authoritative.</p></section>
      </>}
    </div>
  );
}

function CarFrontIcon() {
  return <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 11 1.5-4.5A2 2 0 0 1 8.4 5h7.2a2 2 0 0 1 1.9 1.5L19 11"/><path d="M3 14v-1a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v1"/><path d="M5 14h14v4H5z"/><path d="M7 18v1m10-1v1M7 14h.01M17 14h.01"/></svg>;
}
