import { useState } from 'react';
import { api, useLoad, useSocket, timeAgo } from './api.ts';
import { useMe } from './App.tsx';
import { ProposalReview } from './Project.tsx';

export function ProposalsPage({ focus }: { focus: string | null }) {
  const { reloadMe } = useMe();
  const [status, setStatus] = useState(focus ? '' : 'pending');
  const { data, reload } = useLoad<any[]>(() => api(`/proposals${status ? `?status=${status}` : ''}`), [status]);
  const [open, setOpen] = useState<string | null>(focus);
  useSocket(null, (m) => m.type === 'changed' && m.entity === 'proposal' && reload());
  return (
    <div className="page">
      <div className="page-head">
        <div><div className="k">Approval boundary</div><h2>Approvals</h2>
          <p className="muted">Agents never change data directly. They propose typed operations; a person (or an explicit workspace policy for high-confidence, low-risk changes) approves them.</p></div>
        <div className="tabs">{['pending', 'applied', 'rejected', ''].map((s) => <button key={s} className={status === s ? 'on' : ''} onClick={() => setStatus(s)}>{s || 'all'}</button>)}</div>
      </div>
      <div className="list">
        {(data || []).map((p) => (
          <div key={p.id} className={'card' + (open === p.id ? ' open' : '')}>
            <button className="card-head" onClick={() => setOpen(open === p.id ? null : p.id)}>
              <span className={'pill p-' + p.status}>{p.status}</span>
              <b>{p.title}</b>
              <small>{p.agent} · {p.model} · {timeAgo(p.created_at)}</small>
            </button>
            {open === p.id && <ProposalReview id={p.id} onDone={() => { reload(); reloadMe(); }} />}
          </div>
        ))}
        {data && !data.length && <div className="empty">Nothing here.</div>}
      </div>
    </div>
  );
}

export function AuditPage() {
  const [actor, setActor] = useState('');
  const { data, reload } = useLoad<any>(() => api(`/audit${actor ? `?actor=${actor}` : ''}`), [actor]);
  useSocket(null, (m) => m.type === 'changed' && reload());
  return (
    <div className="page">
      <div className="page-head">
        <div><div className="k">Append-only event log</div><h2>Audit log</h2>
          {data && <p className="muted">{data.agentEvents} agent events · <b>{data.agentEventsTraceable === data.agentEvents ? '100%' : Math.round((100 * data.agentEventsTraceable) / Math.max(1, data.agentEvents)) + '%'}</b> traceable to a proposal, message or approval.</p>}
        </div>
        <div className="tabs">{[['', 'all'], ['user', 'people'], ['agent', 'agents'], ['integration', 'integrations'], ['system', 'system']].map(([v, l]) => <button key={v} className={actor === v ? 'on' : ''} onClick={() => setActor(v)}>{l}</button>)}</div>
      </div>
      <table className="audit">
        <thead><tr><th>When</th><th>Actor</th><th>What</th><th>On behalf of</th><th>Approved by</th><th>Proposal</th></tr></thead>
        <tbody>
          {(data?.events || []).map((e: any) => (
            <tr key={e.seq}>
              <td className="nowrap">{timeAgo(e.at)}</td>
              <td><span className={'who who-' + e.actor_type}>{e.actor_type}</span> {e.actor}</td>
              <td>{e.summary}</td>
              <td>{e.on_behalf_of || '—'}</td>
              <td>{e.decided_by ? (String(e.decided_by).startsWith('policy:') ? `policy (${e.decided_by.slice(7)})` : e.decided_by) : '—'}</td>
              <td>{e.proposal_id ? <a href={`#/proposals?id=${e.proposal_id}`}>view</a> : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MeetingsPage({ projectId }: { projectId: string }) {
  const { me, reloadMe } = useMe();
  const { data, reload } = useLoad<any[]>(() => api(`/projects/${projectId}/meetings`), [projectId]);
  const [title, setTitle] = useState('Launch v2 sync');
  const [transcript, setTranscript] = useState(me.demo.transcript);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [review, setReview] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true); setErr('');
    try { const r = await api(`/projects/${projectId}/meetings`, { body: { title, transcript } }); setReview(r.proposalId); reload(); reloadMe(); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <div className="page">
      <div className="page-head"><div><div className="k">Meeting → decisions & actions</div><h2>Meetings</h2>
        <p className="muted">Paste a transcript (from any recorder or speech-to-text). Decisions are recorded; action items become task proposals for you to approve.</p></div></div>
      {me.role !== 'guest' && (
        <div className="card pad">
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Meeting title" />
          <textarea rows={7} value={transcript} onChange={(e) => setTranscript(e.target.value)} placeholder="Name: what they said" />
          <div className="row"><button className="btn" disabled={busy} onClick={submit}>{busy ? 'Extracting…' : 'Extract decisions & actions'}</button>{err && <span className="error">{err}</span>}</div>
        </div>
      )}
      {review && <div className="card pad"><ProposalReview id={review} onDone={() => { setReview(null); reload(); reloadMe(); }} /></div>}
      {(data || []).map((m) => (
        <div key={m.id} className="card pad">
          <div className="k">{timeAgo(m.created_at)}</div>
          <h3>{m.title}</h3>
          <div className="two">
            <div><h4>Decisions</h4>{m.items.filter((i: any) => i.kind === 'decision').map((i: any) => <div key={i.id} className="item">✓ {i.text} <small>— {i.speaker}</small></div>)}</div>
            <div><h4>Action items</h4>{m.items.filter((i: any) => i.kind === 'action').map((i: any) => <div key={i.id} className="item">→ {i.text} <small>— {i.owner_name || 'unassigned'}</small></div>)}</div>
          </div>
          {m.proposal_id && <a href={`#/proposals?id=${m.proposal_id}`}>Task proposal</a>}
        </div>
      ))}
    </div>
  );
}

export function DocsPage({ projectId, docParam }: { projectId: string; docParam: string | null }) {
  const { me } = useMe();
  const { data, reload } = useLoad<any[]>(() => api(`/projects/${projectId}/docs`), [projectId]);
  const [edit, setEdit] = useState<any | null>(null);
  const current = edit || data?.find((d) => d.id === docParam) || data?.[0];
  const save = async () => { await api(`/projects/${projectId}/docs`, { body: edit }); setEdit(null); reload(); };
  return (
    <div className="page docs">
      <div className="doc-list">
        <div className="k">Docs</div>
        {(data || []).map((d) => <a key={d.id} href={`#/p/${projectId}/docs?doc=${d.id}`} className={current?.id === d.id ? 'on' : ''} onClick={() => setEdit(null)}>{d.title}<small>{d.updated_by_name} · {timeAgo(d.updated_at)}</small></a>)}
        {me.role !== 'guest' && <button className="add" onClick={() => setEdit({ title: 'Untitled', body: '' })}>+ New doc</button>}
      </div>
      <div className="doc-body card pad">
        {edit ? (
          <>
            <input value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} />
            <textarea rows={20} value={edit.body} onChange={(e) => setEdit({ ...edit, body: e.target.value })} />
            <div className="row"><button className="btn" onClick={save}>Save</button><button className="btn ghost" onClick={() => setEdit(null)}>Cancel</button></div>
          </>
        ) : current ? (
          <>
            <div className="row"><h2>{current.title}</h2><span className="spacer" />{me.role !== 'guest' && <button className="btn small ghost" onClick={() => setEdit({ ...current })}>Edit</button>}</div>
            <pre className="doc-text">{current.body}</pre>
          </>
        ) : <div className="empty">No docs yet.</div>}
      </div>
    </div>
  );
}
