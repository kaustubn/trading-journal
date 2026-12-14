// Phone alerts through your own Telegram bot: high-impact releases a few minutes before, a morning brief,
// rule breaks and prop-limit warnings. The deployment owns the only permitted destination.
import { useEffect, useState } from 'react';
import axios from 'axios';
import { BellRing } from 'lucide-react';
import '../styles/Habits.css';

interface Acc { id: number; account_name: string }

export default function AlertSettings({ token, accounts, defaultAccount }: { token: string; accounts: Acc[]; defaultAccount: number | null }) {
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const [s, setS] = useState<any>(null);
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  useEffect(() => { axios.get('/api/alerts/settings', auth).then(r => setS({ ...r.data.settings, account_id: r.data.settings.account_id ?? defaultAccount })).catch(() => setS(null)); }, [token]);
  if (!s) return null;
  const save = async (extra: any = {}) => {
    setMsg(null);
    try {
      const r = await axios.put('/api/alerts/settings', { ...s, ...extra }, auth);
      setS({...r.data.settings,unconfirmedDeliveries:s.unconfirmedDeliveries});
      setMsg({ ok: true, t: r.data.settings.enabled ? 'Saved. Delivery requires scheduler and recipient approval.' : 'Saved. Scheduled Telegram alerts off.' });
    } catch (e: any) { setMsg({ ok: false, t: e?.response?.data?.error || 'Could not save.' }); }
  };
  const tog = (k: string, label: string) => (
    <label className="hb-field" style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      <input type="checkbox" checked={!!s[k]} onChange={e => setS({ ...s, [k]: e.target.checked })} /> {label}
    </label>
  );
  return (
    <div className="hb-card">
      <h3><BellRing size={16} /> Phone alerts (Telegram) <span className={s.enabled ? 'hb-up' : 'hb-dim'}>{s.enabled ? 'on' : 'off'}</span></h3>
      {s.unconfirmedDeliveries>0 && <p role="status">{s.unconfirmedDeliveries} notification event(s) awaiting delivery confirmation. Pending or interrupted sends are held. Contact the owner for review before any retry.</p>}
      <div className="hb-dim">
        {s.telegramReady ? 'Private chat configured. Saving preferences does not start the scheduler.' : 'Private Telegram delivery is not configured for this user.'}
      </div>
      <div className="hb-row" style={{ marginTop: 8, alignItems: 'flex-end' }}>
        <label className="hb-field">Account for rule / prop alerts
          <select value={s.account_id ?? ''} onChange={e => setS({ ...s, account_id: e.target.value ? Number(e.target.value) : null })}>
            <option value="">None</option>{accounts.map(a => <option key={a.id} value={a.id}>{a.account_name}</option>)}
          </select>
        </label>
        <label className="hb-field">Minutes before a release<input className="hb-input num" type="number" min={5} max={120} value={s.lead_min} onChange={e => setS({ ...s, lead_min: Number(e.target.value) })} /></label>
      </div>
      <div className="hb-row" style={{ marginTop: 8 }}>
        {tog('news', 'High-impact releases')}{tog('brief', 'Morning brief (7:30–9:25 NY)')}{tog('earnings', 'Earnings in the brief')}{tog('rules', 'Rule breaks')}{tog('prop', 'Prop limit near')}
      </div>
      <div className="hb-row" style={{ marginTop: 10 }}>
        <button className="hb-btn primary" disabled={!s.telegramReady} onClick={() => save({ enabled: true })}>Allow Telegram alerts</button>
        <button className="hb-btn" onClick={() => save({ enabled: false })}>Save, keep off</button>
      </div>
      {msg && <div className={`hb-msg ${msg.ok ? 'ok' : 'err'}`}>{msg.t}</div>}
      <div className="hb-dim" style={{ marginTop: 8 }}>
        Checked every 10 minutes on US weekdays (6:00–18:00 New York) by a scheduled job, so a release alert arrives roughly {s.lead_min}–{s.lead_min - 10 > 0 ? s.lead_min - 10 : 0} minutes before. Each alert is sent once.
      </div>
    </div>
  );
}
