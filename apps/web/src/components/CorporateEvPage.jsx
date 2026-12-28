import { useEffect, useMemo, useState } from 'react';
import { Building2, CarFront, Check, Clock3, PlugZap, Plus, RefreshCw, ShieldCheck, Users, Zap } from 'lucide-react';
import { EvChargingAnimation } from './animations/ParkingAnimations.jsx';
import CompanyBilling from './CompanyBilling.jsx';
import EvBilling from './EvBilling.jsx';

async function readJson(response) { const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data?.error?.message ?? 'Could not complete this request.'); return data; }
const money = (value) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(Number(value ?? 0));
const label = (value) => String(value ?? '').replaceAll('_', ' ');

export default function CorporateEvPage({ currentUser, workspaceMode = 'driver' }) {
  const roles = currentUser?.roles ?? [];
  const isAdmin = roles.includes('admin');
  const canManageChargers = isAdmin || (roles.includes('host') && workspaceMode === 'facility_owner');
  const [companies, setCompanies] = useState([]); const [companyId, setCompanyId] = useState(''); const [members, setMembers] = useState([]); const [fleet, setFleet] = useState([]);
  const [chargers, setChargers] = useState([]); const [availableChargers, setAvailableChargers] = useState([]); const [sessions, setSessions] = useState([]); const [listings, setListings] = useState([]); const [spaces, setSpaces] = useState([]);
  const [companyForm, setCompanyForm] = useState({ name: '', billingEmail: currentUser?.email ?? '', registrationNumber: '', billingPhone: '', billingAddress: '' });
  const [memberForm, setMemberForm] = useState({ email: '', role: 'employee' }); const [fleetForm, setFleetForm] = useState({ registrationNumber: '', make: '', model: '', vehicleType: 'car', assignedEmail: '' });
  const [chargerForm, setChargerForm] = useState({ parkingLotId: '', slotId: '', chargerName: '', connectorType: 'type2', powerKw: '7.4', pricePerKwh: '18', quantity: '1', notes: '', hardwareProvider: '' });
  const [busy, setBusy] = useState(true); const [saving, setSaving] = useState(false); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  async function load() {
    setBusy(true); setError('');
    try {
      const [companyData, chargerData, availableData, sessionData] = await Promise.all([
        fetch('/api/enterprise/mine', { credentials: 'same-origin' }).then(readJson),
        canManageChargers ? fetch('/api/charging/mine', { credentials: 'same-origin' }).then(readJson) : Promise.resolve({ chargers: [] }),
        fetch('/api/charging/available', { credentials: 'same-origin' }).then(readJson),
        fetch('/api/charging/sessions/mine', { credentials: 'same-origin' }).then(readJson)
      ]);
      setCompanies(companyData.companies ?? []); setCompanyId((old) => old || companyData.companies?.[0]?.id || ''); setChargers(chargerData.chargers ?? []); setAvailableChargers(availableData.chargers ?? []); setSessions(sessionData.sessions ?? []);
      if (canManageChargers) { const listingData = await fetch('/api/parking/managed-lots', { credentials: 'same-origin' }).then(readJson); setListings(listingData.lots ?? []); setChargerForm((old) => ({ ...old, parkingLotId: old.parkingLotId || listingData.lots?.[0]?.id || '' })); }
    } catch (reason) { setError(reason.message); }
    finally { setBusy(false); }
  }
  async function loadCompanyDetails(id) {
    if (!id) { setMembers([]); setFleet([]); return; }
    try { const [memberData, fleetData] = await Promise.all([fetch(`/api/enterprise/${id}/members`, { credentials: 'same-origin' }).then(readJson), fetch(`/api/enterprise/${id}/fleet`, { credentials: 'same-origin' }).then(readJson)]); setMembers(memberData.members ?? []); setFleet(fleetData.vehicles ?? []); }
    catch (reason) { setError(reason.message); setMembers([]); setFleet([]); }
  }
  useEffect(() => { load(); }, [currentUser?.id, canManageChargers]);
  useEffect(() => { loadCompanyDetails(companyId); }, [companyId]);
  useEffect(() => {
    setSpaces([]);
    if (!chargerForm.parkingLotId) return;
    let current = true;
    fetch(`/api/parking/lots/${chargerForm.parkingLotId}/slots`, { credentials: 'same-origin' }).then(readJson)
      .then((data) => { if (current) setSpaces(data.slots ?? []); }, (reason) => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [chargerForm.parkingLotId]);
  const selectedCompany = useMemo(() => companies.find((company) => company.id === companyId), [companies, companyId]);
  async function submit(event, path, body, success) { event.preventDefault(); setSaving(true); setError(''); setNotice(''); try { await readJson(await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })); setNotice(success); await load(); if (companyId) await loadCompanyDetails(companyId); } catch (reason) { setError(reason.message); } finally { setSaving(false); } }
  async function stopSession(session) { const energy = (canManageChargers ? window.prompt('Enter energy delivered in kWh (leave blank if unknown):', '') : ''); if (energy === null) return; const parsed = energy.trim() === '' ? null : Number(energy); if (parsed !== null && (!Number.isFinite(parsed) || parsed < 0)) { setError('Energy must be a non-negative number.'); return; } setSaving(true); setError(''); try { const response = await fetch(`/api/charging/sessions/${session.id}/stop`, { method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ energyKwh: parsed }) }); const data = await readJson(response); setNotice(data.message); await load(); } catch (reason) { setError(reason.message); } finally { setSaving(false); } }
  async function setFleetStatus(vehicle, status) { setSaving(true); try { await readJson(await fetch(`/api/enterprise/${companyId}/fleet/${vehicle.id}/status`, { method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) })); await loadCompanyDetails(companyId); setNotice('Fleet vehicle status updated.'); } catch (reason) { setError(reason.message); } finally { setSaving(false); } }

  return <section className="sp-account-page sp-enterprise-page">
    <header className="sp-page-heading"><p className="sp-kicker">BUSINESS MOBILITY & ELECTRIC VEHICLES</p><div className="sp-heading-title-row"><div><h1>Corporate & EV</h1><p>Manage company parking, fleet vehicles, and EV charger inventory in one workspace.</p></div><button className="sp-button ghost" onClick={load}><RefreshCw size={14}/> Refresh</button></div></header>
    {error && <div className="auth-message error" role="alert">{error}</div>}{notice && <div className="auth-message success" role="status">{notice}</div>}
    <div className="sp-enterprise-banner"><span><Building2 size={22}/></span><div><strong>Corporate parking workspace</strong><p>Company membership and fleet records support operational planning. Invoices reimburse employees for fleet parking. Automated space allocation is not available.</p></div></div>
    <div className="sp-enterprise-grid">
      <section className="panel sp-account-card"><div className="sp-help-title"><Building2 size={21}/><div><h2>Corporate accounts</h2><p className="muted-copy">Create a company account or manage one you belong to.</p></div></div>
        <form className="sp-enterprise-form" onSubmit={(event) => submit(event, '/api/enterprise', companyForm, 'Corporate account created.')}>
          <label>Company name<input required minLength="2" maxLength="160" value={companyForm.name} onChange={(e)=>setCompanyForm({...companyForm,name:e.target.value})} placeholder="Example: Northstar Logistics"/></label>
          <label>Billing email<input type="email" required value={companyForm.billingEmail} onChange={(e)=>setCompanyForm({...companyForm,billingEmail:e.target.value})}/></label>
          <label>Registration / GST reference (optional)<input value={companyForm.registrationNumber} onChange={(e)=>setCompanyForm({...companyForm,registrationNumber:e.target.value})} maxLength="80"/></label>
          <label>Billing phone<input value={companyForm.billingPhone} onChange={(e)=>setCompanyForm({...companyForm,billingPhone:e.target.value})} maxLength="30"/></label>
          <label className="wide">Billing address<textarea rows="2" value={companyForm.billingAddress} onChange={(e)=>setCompanyForm({...companyForm,billingAddress:e.target.value})} maxLength="500"/></label>
          <button className="sp-button primary" type="submit" disabled={saving}><Plus size={14}/> Create corporate account</button>
        </form>
        <div className="sp-enterprise-company-list">{companies.map((company)=><button key={company.id} className={`sp-enterprise-company ${companyId===company.id?'selected':''}`} onClick={()=>setCompanyId(company.id)}><span className="sp-enterprise-company-icon"><Building2 size={17}/></span><span><strong>{company.name}</strong><small>{company.myRole} · {company.memberCount} members · {company.fleetCount} fleet vehicles</small></span><span className={`sp-referral-status ${company.status}`}>{label(company.status)}</span></button>)}{!busy&&!companies.length&&<p className="muted-copy">No corporate accounts yet. Create one above to start managing a fleet.</p>}</div>
      </section>
      <section className="panel sp-account-card"><div className="sp-help-title"><Users size={21}/><div><h2>Members & fleet</h2><p className="muted-copy">{selectedCompany ? `Manage ${selectedCompany.name}` : 'Select or create a corporate account first.'}</p></div></div>
        {selectedCompany && <><form className="sp-enterprise-inline-form" onSubmit={(event)=>submit(event,`/api/enterprise/${companyId}/members`,memberForm,'Company member added.')}><label>Existing SmartPark user email<input type="email" required value={memberForm.email} onChange={(e)=>setMemberForm({...memberForm,email:e.target.value})} placeholder="employee@company.com"/></label><label>Role<select value={memberForm.role} onChange={(e)=>setMemberForm({...memberForm,role:e.target.value})}><option value="employee">Employee</option><option value="driver">Driver</option><option value="manager">Manager</option></select></label><button className="sp-button secondary" type="submit" disabled={saving}>Add member</button></form>
          <div className="sp-enterprise-list">{members.map((member)=><div className="sp-enterprise-list-row" key={member.id}><span className="sp-enterprise-avatar">{(member.fullName||member.email||'U').slice(0,1).toUpperCase()}</span><span><strong>{member.fullName||member.email}</strong><small>{member.email}</small></span><span className="sp-enterprise-pill">{label(member.role)}</span></div>)}{!members.length&&<p className="muted-copy">No members found.</p>}</div>
          <form className="sp-enterprise-form compact" onSubmit={(event)=>submit(event,`/api/enterprise/${companyId}/fleet`,fleetForm,'Fleet vehicle added.')}><label>Registration number<input required value={fleetForm.registrationNumber} onChange={(e)=>setFleetForm({...fleetForm,registrationNumber:e.target.value})} placeholder="KA01AB1234" maxLength="24"/></label><label>Vehicle type<select value={fleetForm.vehicleType} onChange={(e)=>setFleetForm({...fleetForm,vehicleType:e.target.value})}><option value="car">Car</option><option value="motorcycle">Motorcycle</option><option value="suv">SUV</option><option value="van">Van</option><option value="truck">Truck</option><option value="other">Other</option></select></label><label>Make<input value={fleetForm.make} onChange={(e)=>setFleetForm({...fleetForm,make:e.target.value})} maxLength="80"/></label><label>Model<input value={fleetForm.model} onChange={(e)=>setFleetForm({...fleetForm,model:e.target.value})} maxLength="80"/></label><label className="wide">Assign to member email (optional)<input type="email" value={fleetForm.assignedEmail} onChange={(e)=>setFleetForm({...fleetForm,assignedEmail:e.target.value})} placeholder="Must already be a company member"/></label><button className="sp-button primary" type="submit" disabled={saving}><Plus size={14}/> Add fleet vehicle</button></form>
          <div className="sp-enterprise-list">{fleet.map((vehicle)=><div className="sp-enterprise-list-row" key={vehicle.id}><span className="sp-enterprise-avatar"><CarFront size={17}/></span><span><strong>{vehicle.registrationNumber}</strong><small>{[vehicle.make,vehicle.model,vehicle.assignedName].filter(Boolean).join(' · ')||label(vehicle.vehicleType)}</small></span><select aria-label={`Status for ${vehicle.registrationNumber}`} value={vehicle.status} disabled={saving} onChange={(e)=>setFleetStatus(vehicle,e.target.value)}><option value="active">Active</option><option value="maintenance">Maintenance</option><option value="retired">Retired</option></select></div>)}{!fleet.length&&<p className="muted-copy">No fleet vehicles added yet.</p>}</div>
        </>}
      </section>
    </div>
    {selectedCompany && ['owner', 'manager'].includes(selectedCompany.myRole) && <CompanyBilling companyId={companyId} />}
    {canManageChargers && <EvBilling />}
    <div className="sp-scene-banner"><EvChargingAnimation width={210} /><div><strong>EV charging sessions</strong><p>Start, monitor and stop charger sessions for your vehicles. Energy and status shown below come from the charger records, not this illustration.</p></div></div>
    <section className="panel sp-account-card"><div className="sp-help-title"><PlugZap size={22}/><div><h2>EV charging inventory</h2><p className="muted-copy">Owners can register charger details at their existing parking facilities.</p></div></div>
      {canManageChargers && <form className="sp-enterprise-form" onSubmit={(event)=>submit(event,'/api/charging', { ...chargerForm, powerKw:Number(chargerForm.powerKw), pricePerKwh:Number(chargerForm.pricePerKwh), quantity:Number(chargerForm.quantity) },'EV charger inventory added.')}>
        <label>Parking facility<select required value={chargerForm.parkingLotId} onChange={(e)=>setChargerForm({...chargerForm,parkingLotId:e.target.value,slotId:''})}><option value="">{listings.length ? 'Select a facility' : 'You have no facilities yet'}</option>{listings.map((listing)=><option key={listing.id} value={listing.id}>{listing.name} · {listing.city}</option>)}</select></label>
        <label>Parking space (optional)<select value={chargerForm.slotId} disabled={!spaces.length} onChange={(e)=>setChargerForm({...chargerForm,slotId:e.target.value})}><option value="">{spaces.length ? 'Any space in this facility' : 'No spaces in this facility'}</option>{spaces.map((space)=><option key={space.id} value={space.id}>{space.code}{space.zoneName ? ` · ${space.zoneName}` : ''}</option>)}</select></label>
        <label>Charger label<input required value={chargerForm.chargerName} onChange={(e)=>setChargerForm({...chargerForm,chargerName:e.target.value})} placeholder="AC Charger 1" maxLength="120"/></label>
        <label>Connector<select value={chargerForm.connectorType} onChange={(e)=>setChargerForm({...chargerForm,connectorType:e.target.value})}><option value="type2">Type 2 AC</option><option value="ccs2">CCS2 DC</option><option value="bharat_ac001">Bharat AC-001</option><option value="bharat_dc001">Bharat DC-001</option><option value="chademo">CHAdeMO</option><option value="other">Other</option></select></label>
        <label>Power (kW)<input type="number" required min="0.1" max="1000" step="0.1" value={chargerForm.powerKw} onChange={(e)=>setChargerForm({...chargerForm,powerKw:e.target.value})}/></label>
        <label>Price per kWh (₹)<input type="number" required min="0" max="100000" step="0.01" value={chargerForm.pricePerKwh} onChange={(e)=>setChargerForm({...chargerForm,pricePerKwh:e.target.value})}/></label>
        <label>Number of connectors<input type="number" required min="1" max="500" value={chargerForm.quantity} onChange={(e)=>setChargerForm({...chargerForm,quantity:e.target.value})}/></label>
        <label>Hardware provider (optional)<input value={chargerForm.hardwareProvider} onChange={(e)=>setChargerForm({...chargerForm,hardwareProvider:e.target.value})} maxLength="120"/></label>
        <label>Notes (optional)<input value={chargerForm.notes} onChange={(e)=>setChargerForm({...chargerForm,notes:e.target.value})} maxLength="500"/></label>
        <button className="sp-button primary" type="submit" disabled={saving||!chargerForm.parkingLotId}><Plus size={14}/> Add charger</button>
      </form>}
      <div className="sp-enterprise-charger-grid">{(canManageChargers ? chargers : availableChargers).map((charger)=><article className="sp-enterprise-charger" key={charger.id}><div className="sp-enterprise-charger-icon"><Zap size={21}/></div><div className="sp-enterprise-charger-head"><div><strong>{charger.chargerName}</strong><small>{charger.parkingName} · {charger.city}{charger.slotCode ? ` · Space ${charger.slotCode}` : ''}</small></div><span className={`sp-referral-status ${charger.availabilityStatus}`}>{label(charger.availabilityStatus)}</span></div><div className="sp-enterprise-charger-stats"><span><b>{charger.powerKw} kW</b>Power</span><span><b>{label(charger.connectorType)}</b>Connector</span><span><b>{money(charger.pricePerKwh)}</b>per kWh</span><span><b>{charger.activeSessions}/{charger.quantity}</b>Active connectors</span></div>{charger.notes&&<p>{charger.notes}</p>}{!canManageChargers&&charger.availabilityStatus==='available'&&<button className="sp-button primary" disabled={saving} onClick={async()=>{setSaving(true);setError('');try{const data=await readJson(await fetch(`/api/charging/${charger.id}/sessions`,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({})}));setNotice(data.message);await load()}catch(reason){setError(reason.message)}finally{setSaving(false)}}}><PlugZap size={14}/> Start session record</button>}</article>)}{!(canManageChargers?chargers:availableChargers).length&&<div className="sp-referral-empty"><PlugZap size={24}/><strong>No EV chargers to show</strong><p>{canManageChargers?'Add charger inventory above for one of your parking facilities.':'No approved parking facility currently has available EV charger inventory.'}</p></div>}</div>
      <div className="sp-enterprise-note"><ShieldCheck size={17}/><p>Availability and charging sessions are SmartPark records, not live hardware control. The owner enters the energy delivered and it is charged to the driver’s wallet. Charger activation, metering and telemetry require a compatible charging-network integration.</p></div>
    </section>
    <section className="panel sp-account-card"><div className="sp-help-title"><Clock3 size={21}/><div><h2>My charging sessions</h2><p className="muted-copy">Session records and estimated energy costs.</p></div></div>
      <div className="sp-enterprise-list">{sessions.map((session)=><div className="sp-enterprise-list-row" key={session.id}><span className="sp-enterprise-avatar"><PlugZap size={17}/></span><span><strong>{session.chargerName} · {session.parkingName}</strong><small>{new Date(session.startedAt).toLocaleString()} · {session.energyKwh===null?'Energy not recorded':`${session.energyKwh} kWh`} · {session.estimatedCost===null?'Cost unavailable':money(session.estimatedCost)}</small></span><span className={`sp-referral-status ${session.status}`}>{label(session.status)}</span>{session.status==='active'&&<button className="sp-button secondary" disabled={saving} onClick={()=>stopSession(session)}>End session</button>}</div>)}{!sessions.length&&<p className="muted-copy">No charging session records yet.</p>}</div>
      <p className="muted-copy">Cost estimates use the unit price saved when the session started. Your wallet is charged when the owner confirms the energy.</p>
    </section>
  </section>;
}
