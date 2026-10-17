'use client';
import { useState } from 'react';

export default function AdminDiagnosticsPanel({ adminSecret, licenses }) {
  const [license, setLicense] = useState('');
  const [company, setCompany] = useState('');
  const [reports, setReports] = useState([]);
  const [message, setMessage] = useState('Berichte bei Bedarf laden.');
  const [busy, setBusy] = useState(false);
  const [deletion, setDeletion] = useState('');
  async function load() {
    setBusy(true);
    try {
      const params = new URLSearchParams({ license_id: license, company });
      const res = await fetch(`/api/admin/diagnostics?${params}`, { headers: { Authorization: `Bearer ${adminSecret}` }, cache: 'no-store' });
      if (!res.ok) throw new Error();
      const data = await res.json();
      setReports(data.reports); setMessage(`${data.reports.length} Fehlergruppen (max. 100) · Aufbewahrung 30 Tage`);
    } catch { setMessage('Diagnoseberichte nicht erreichbar. Server/Migration prüfen.'); }
    finally { setBusy(false); }
  }
  async function change(id, state) {
    setBusy(true);
    try {
      const res = await fetch('/api/admin/diagnostics', { method: state ? 'PATCH' : 'DELETE',
        headers: { Authorization: `Bearer ${adminSecret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(state ? { id, state } : { id }) });
      if (!res.ok) throw new Error();
      setDeletion(''); await load();
    } catch { setMessage('Änderung nicht gespeichert. Bitte erneut versuchen.'); }
    finally { setBusy(false); }
  }
  return <section className="panel">
    <h2>Fehlerdiagnose</h2>
    <p>Unternehmen ist die vom Client gemeldete Zuordnung, nicht der Lizenzinhaber. Keine Mitarbeiterdaten oder Dokumente.</p>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
      <label>Lizenz <select value={license} onChange={e => setLicense(e.target.value)}>
        <option value="">Alle Lizenzen</option>
        {licenses.map(l => <option key={l.id} value={l.id}>{l.company_name || 'Ohne Firmenname'} · {l.license_key?.slice(0, 8)}…{l.license_key?.slice(-4)}</option>)}
      </select></label>
      <label>Betroffenes Unternehmen <input value={company} maxLength={200} onChange={e => setCompany(e.target.value)} /></label>
      <button disabled={busy} onClick={load}>Berichte laden</button>
    </div>
    <p role="status">{message}</p>
    {reports.map(r => <article key={r.id} style={{ borderTop: '1px solid #dde5ed', padding: '16px 0' }}>
      <h3>{r.company_name || 'Programmweit'} · {r.payload.code} · {r.occurrences} Bericht(e)</h3>
      <p>Lizenzinhaber: {r.license_company || 'Nicht hinterlegt'} · {r.payload.platform} · {r.payload.version} / {r.payload.build} · {r.payload.stage}</p>
      <p>Zuletzt: {new Date(r.received_at).toLocaleString('de-DE')} · Bericht: {r.id}</p>
      <label>Status der Gruppe <select value={r.state} disabled={busy} onChange={e => change(r.id, e.target.value)}>
        <option value="new">Neu</option><option value="investigating">In Bearbeitung</option><option value="resolved">Erledigt</option>
      </select></label>
      <details><summary>Bereinigte technische Details</summary>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 400, overflow: 'auto' }}>{JSON.stringify(r.payload, null, 2)}</pre>
      </details>
      {deletion === r.id ? <div>Alle Berichte dieser Fehlergruppe endgültig löschen? <button disabled={busy} onClick={() => change(r.id, null)}>Löschen bestätigen</button> <button onClick={() => setDeletion('')}>Abbrechen</button></div>
        : <button disabled={busy} onClick={() => setDeletion(r.id)}>Fehlergruppe löschen…</button>}
    </article>)}
  </section>;
}
