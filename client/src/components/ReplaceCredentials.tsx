import { useRef, useState } from 'react';
import { KeyRound } from 'lucide-react';

const labels = { api_key: 'API key', api_secret: 'API secret', access_token: 'Access token' };

export default function ReplaceCredentials({ token, account }: {
  token: string;
  account: { id: number; account_name: string; account_number: string; broker: string };
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const requestId = useRef('');
  const sending = useRef(false);
  return <section className="credential-editor">
    {!open ? <button className="settings-link" onClick={() => {
      setMessage(''); requestId.current = ''; setOpen(true);
    }}><KeyRound />Replace credentials</button> :
    <form autoComplete="off" onInput={() => { requestId.current = ''; setMessage(''); }}
      onSubmit={async event => {
        event.preventDefault();
        if (sending.current) return;
        const form = event.currentTarget;
        const body = Object.fromEntries(Array.from(new FormData(form).entries()).filter(([,v]) => v !== ''));
        if (!Object.keys(body).length) { setMessage('Enter at least one replacement.'); return; }
        if (Object.entries(body).some(([name,value]) => typeof value !== 'string' ||
          new TextEncoder().encode(value).length > (name === 'access_token' ? 716 : 341))) {
          setMessage('Value too long. Nothing saved. Check the full value with your broker.');
          return;
        }
        sending.current = true;
        setPending(true);
        setMessage('Saving…');
        try {
          requestId.current ||= crypto.randomUUID();
          const response = await fetch('/api/accounts/' + account.id + '/credentials', {
            method: 'PATCH', cache: 'no-store', redirect: 'error',
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
              'Idempotency-Key': requestId.current },
            body: JSON.stringify(body)
          });
          if (response.status === 409 || (response.ok && (await response.json()).success === true)) {
            form.reset();
            setOpen(false);
            setMessage(response.status === 409 ? 'This request was already applied. No further changes.' :
              'Credentials replaced. Account and trades kept.');
          } else if (response.status === 400) {
            setMessage('Check length and remove leading or trailing spaces.');
          } else if ([401,403,404].includes(response.status)) {
            form.reset();
            setMessage('Account unavailable. Sign in again and check the account.');
          } else throw new Error();
        } catch {
          setMessage('Could not confirm the save. Retry without editing to check the same request.');
        } finally { sending.current = false; setPending(false); }
      }}>
      <h3>Replace credentials</h3>
      <strong>{account.account_name || account.account_number} · {account.broker}</strong>
      <p>Only fill in values you want to replace. Blank fields stay unchanged. This does not contact your broker.</p>
      {Object.entries(labels).map(([name,label]) => <label key={name}>{label}
        <input name={name} type="password" autoComplete="new-password" autoCapitalize="none"
          spellCheck={false} disabled={pending} />
      </label>)}
      <div className="credential-actions">
        <button type="button" disabled={pending} onClick={() => { setOpen(false); setMessage(''); }}>Cancel</button>
        <button type="submit" disabled={pending}>Save replacements</button>
      </div>
    </form>}
    <p role="status">{message}</p>
  </section>;
}
