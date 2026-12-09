import { useEffect, useRef, useState } from 'react';
import { api, useLoad, useSocket, timeAgo, fmtDate } from './api.ts';
import { useMe, Avatar, go } from './App.tsx';

const STATUS_LABEL: Record<string, string> = { todo: 'To do', in_progress: 'In progress', blocked: 'Blocked', done: 'Done' };

export function ProjectPage({ projectId, taskParam }: { projectId: string; taskParam: string | null }) {
  const { me, reloadMe } = useMe();
  const proj = useLoad<any>(() => api(`/projects/${projectId}`), [projectId]);
  const msgs = useLoad<any[]>(() => api(`/projects/${projectId}/messages`), [projectId]);
  const [presence, setPresence] = useState<any[]>([]);
  const [live, setLive] = useState(false);
  const [review, setReview] = useState<string | null>(null);
  const [flash, setFlash] = useState(0);
  const timer = useRef<any>(null);

  useSocket(projectId, (m) => {
    if (m.type === 'presence') setPresence(m.users);
    if (m.type === 'connected') setLive(true);
    if (m.type === 'disconnected') setLive(false);
    if (m.type === 'changed' || m.type === 'health') {
      if (m.type === 'health') setFlash((f) => f + 1);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => { proj.reload(); msgs.reload(); }, 120);
    }
  });

  const d = proj.data;
  if (proj.error) return <div className="page"><p className="error">{proj.error}</p></div>;
  if (!d) return <div className="page loading">Loading…</div>;
  const h = d.health;
  const member = (id: string) => me.members.find((m) => m.id === id);
  const hasTasks = d.tasks.length > 0;

  return (
    <div className="project">
      <section className="board-area">
        <div className="device">
          <div className="device-top">
            <i className="traffic" /><i className="traffic" /><i className="traffic" />
            <span className="device-title">{d.project.name} · Project intelligence</span>
            <span className="spacer" />
            <span className={'live' + (live ? ' on' : '')} title={live ? 'Live' : 'Reconnecting'}>{live ? 'Live' : 'Offline'}</span>
            <span className="presence">{presence.map((u) => <Avatar key={u.id} name={u.name} color={u.color} size={22} />)}</span>
          </div>
          <div className="device-body">
            <div className="mini-grid">
              <div className={'mini-card' + (flash ? ' pulse' : '')} key={'h' + flash}>
                <div className="k">Launch health <span className={'status-dot s-' + h.status.replace(/\s/g, '').toLowerCase()} /></div>
                <div className="v" data-testid="health-status">{h.status}</div>
                <div className="sub" data-testid="health-headline">{h.headline}</div>
              </div>
              <div className={'mini-card accent' + (flash ? ' pulse' : '')} key={'b' + flash}>
                <div className="k">AI brief · on track</div>
                <div className="v" data-testid="on-track">{h.onTrackPct}%</div>
                <div className="sub" data-testid="brief">“{d.brief}”</div>
              </div>
            </div>

            {d.proposals.map((p: any) => (
              <div key={p.id} className="pending-bar">
                <span><b>Waiting for approval:</b> {p.title} <small>· approver {member(p.approver_id)?.name ?? 'admin'}</small></span>
                <button className="btn small" onClick={() => setReview(p.id)}>Review</button>
              </div>
            ))}

            {hasTasks ? (
              <Board d={d} />
            ) : d.proposals.length ? null : (
              <PlanFromBrief projectId={projectId} onProposal={(id) => { setReview(id); proj.reload(); reloadMe(); }} />
            )}
          </div>
        </div>
        {hasTasks && (
          <div className="meta-row">
            <span>Target {fmtDate(d.project.target_date)} · projected finish {fmtDate(h.projectFinish)}{h.projectSlack !== null && ` (${h.projectSlack >= 0 ? '+' : ''}${h.projectSlack}d slack)`}</span>
            <span>Critical path: {h.criticalPath.map((id: string) => d.tasks.find((t: any) => t.id === id)?.key).join(' → ')}</span>
            <span className="tiny muted">Brief by {d.briefSource === 'template' ? 'template (numbers from health engine)' : d.briefSource}</span>
            <span className="spacer" />
            <WeeklyButton projectId={projectId} />
            {me.org.inbound_token && <CopyButton label="Calendar feed" text={`${location.origin}/api/projects/${projectId}/calendar.ics?token=${me.org.inbound_token}`} />}
          </div>
        )}
      </section>

      <Chat projectId={projectId} messages={msgs.data || []} signals={d.signals} reload={() => { msgs.reload(); proj.reload(); }} />

      {review && (
        <div className="modal-back" onClick={() => setReview(null)}>
          <div className="modal wide" onClick={(e) => e.stopPropagation()}>
            <ProposalReview id={review} onDone={() => { setReview(null); proj.reload(); reloadMe(); }} />
          </div>
        </div>
      )}
      {taskParam && <TaskDrawer taskId={taskParam} health={h} tasks={d.tasks} deps={d.deps} onClose={() => go(`#/p/${projectId}`)} onChanged={proj.reload} />}
    </div>
  );
}

function Board({ d }: { d: any }) {
  const { me } = useMe();
  const [adding, setAdding] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [err, setErr] = useState('');
  const signal = (taskId: string) => d.signals.find((s: any) => s.task_id === taskId);
  const add = async (teamId: string) => {
    if (!title.trim()) return setAdding(null);
    try { await api(`/projects/${d.project.id}/tasks`, { body: { title, team_id: teamId, estimate_days: 1 } }); setTitle(''); setAdding(null); setErr(''); }
    catch (e: any) { setErr(e.message); }
  };
  return (
    <div className="board">
      {me.teams.map((team) => (
        <div className="col" key={team.id}>
          <div className="col-title">{team.name}</div>
          {d.tasks.filter((t: any) => t.team_id === team.id).map((t: any) => {
            const ht = d.health.tasks[t.id];
            const s = signal(t.id);
            const who = me.members.find((m) => m.id === t.assignee_id);
            return (
              <a key={t.id} href={`#/p/${d.project.id}?task=${t.id}`} className={'task' + (t.status === 'blocked' ? ' blocked' : '') + (t.status === 'done' ? ' done' : '')} data-testid={'task-' + t.key}>
                <i className="tag" />
                <span className="ttl">{t.title}</span>
                {t.status === 'blocked' && <span className="flag">BLOCKED · {s?.delay_days ?? ht?.delay ?? 1} {(s?.delay_days ?? 1) === 1 ? 'day' : 'days'}</span>}
                <span className="tmeta">
                  <span>{t.key}</span>
                  {t.status !== 'blocked' && t.status !== 'todo' && <span className={'st st-' + t.status}>{STATUS_LABEL[t.status]}</span>}
                  {ht?.atRisk && t.status !== 'blocked' && <span className="risk">at risk</span>}
                  <span className="spacer" />
                  <span className="due">{fmtDate(t.due_date)}</span>
                  {who && <Avatar name={who.name} color={who.color} size={18} />}
                </span>
              </a>
            );
          })}
          {adding === team.id ? (
            <input autoFocus className="add-input" value={title} placeholder="Task title, Enter to add" onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') add(team.id); if (e.key === 'Escape') setAdding(null); }} onBlur={() => add(team.id)} />
          ) : (
            me.role !== 'guest' && <button className="add" onClick={() => { setAdding(team.id); setTitle(''); }}>+ Add task</button>
          )}
        </div>
      ))}
      {err && <p className="error">{err}</p>}
    </div>
  );
}

function PlanFromBrief({ projectId, onProposal }: { projectId: string; onProposal: (id: string) => void }) {
  const { me } = useMe();
  const [brief, setBrief] = useState(me.demo.brief);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const run = async () => {
    setBusy(true); setErr('');
    try { const r = await api(`/projects/${projectId}/plan`, { body: { brief } }); onProposal(r.proposalId); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <div className="plan-empty">
      <div className="k">No plan yet</div>
      <h3>Paste a messy launch brief. The workspace builds the plan.</h3>
      <p className="muted">Tasks per team, owners, estimates and dependencies. Nothing is created until a human approves.</p>
      <textarea value={brief} onChange={(e) => setBrief(e.target.value)} rows={14} />
      <div className="row">
        <button className="btn" disabled={busy || me.role === 'guest'} onClick={run}>{busy ? 'Planning…' : 'Generate plan →'}</button>
        {err && <span className="error">{err}</span>}
      </div>
    </div>
  );
}

export function ProposalReview({ id, onDone }: { id: string; onDone: () => void }) {
  const { me } = useMe();
  const { data: p, error } = useLoad<any>(() => api(`/proposals/${id}`), [id]);
  const [sel, setSel] = useState<Set<number> | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (p) setSel(new Set(p.ops.map((_: any, i: number) => i))); }, [p]);
  if (error) return <p className="error">{error}</p>;
  if (!p || !sel) return <div className="loading">Loading…</div>;
  const refTitle = (r: string) => p.ops.find((o: any) => o.ref === r)?.title ?? r;
  const name = (uid: string) => me.members.find((m) => m.id === uid)?.name ?? '—';
  const act = async (what: 'approve' | 'reject') => {
    setBusy(true); setErr('');
    try { await api(`/proposals/${id}/${what}`, { body: what === 'approve' ? { selected: [...sel] } : {} }); onDone(); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  const describe = (o: any) => {
    switch (o.op) {
      case 'create_task': return <><b>Create</b> “{o.title}” <span className="chip">{o.team}</span> <span className="chip">{o.estimate_days}d</span> {o.assignee_id && <span className="chip">{name(o.assignee_id)}</span>} {o.depends_on?.length > 0 && <small>after {o.depends_on.map(refTitle).join(', ')}</small>}</>;
      case 'set_status': return <><b>Set status</b> → {STATUS_LABEL[o.status]} {o.reason && <small>“{o.reason}”</small>}</>;
      case 'open_signal': return <><b>Open {o.kind} signal</b> +{o.delay_days}d, confidence {Math.round(o.confidence * 100)}% <small>“{o.quote}”</small></>;
      case 'add_dependency': return <><b>Add dependency</b></>;
      default: return <><b>{o.op.replace(/_/g, ' ')}</b></>;
    }
  };
  return (
    <div className="proposal">
      <div className="k">Proposal · {p.kind} · by {p.agent} ({p.model}) · {p.status}</div>
      <h3>{p.title}</h3>
      {p.rationale && <p className="muted">{p.rationale}</p>}
      {p.warnings.map((w: string, i: number) => <div key={i} className="warn">⚠ {w}</div>)}
      <div className="ops">
        {p.ops.map((o: any, i: number) => (
          <label key={i} className="op">
            <input type="checkbox" disabled={p.status !== 'pending'} checked={sel.has(i)} onChange={() => { const s = new Set(sel); s.has(i) ? s.delete(i) : s.add(i); setSel(s); }} />
            <span>{describe(o)}</span>
          </label>
        ))}
      </div>
      {p.status === 'pending' ? (
        <div className="row">
          <button className="btn" disabled={busy || !p.canApprove || !sel.size} onClick={() => act('approve')}>Approve {sel.size}/{p.ops.length}</button>
          <button className="btn ghost" disabled={busy || !p.canApprove} onClick={() => act('reject')}>Reject</button>
          {!p.canApprove && <span className="muted tiny">Only {name(p.approver_id)} or an admin can approve this.</span>}
          {err && <span className="error">{err}</span>}
        </div>
      ) : (
        <p className="muted tiny">Decided by {String(p.decided_by).startsWith('policy:') ? `workspace policy (${p.decided_by.slice(7)})` : name(p.decided_by)} · {p.decided_at && timeAgo(p.decided_at)}</p>
      )}
    </div>
  );
}

function Chat({ projectId, messages, signals, reload }: { projectId: string; messages: any[]; signals: any[]; reload: () => void }) {
  const { me } = useMe();
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.scrollTo({ top: 1e9, behavior: 'smooth' }); }, [messages.length]);
  const send = async () => {
    if (!text.trim()) return;
    try { await api(`/projects/${projectId}/messages`, { body: { body: text } }); setText(''); setErr(''); reload(); }
    catch (e: any) { setErr(e.message); }
  };
  const undo = async (sid: string) => { await api(`/signals/${sid}/dismiss`, { method: 'POST' }); reload(); };
  return (
    <aside className="chat">
      <div className="chat-head"># launch-team <small>{messages.length} messages</small></div>
      <div className="msgs" ref={list}>
        {messages.map((m) => {
          const sig = m.meta?.proposal_id && signals.find((s) => s.proposal_id === m.meta.proposal_id);
          const bot = m.author_type === 'agent';
          return (
            <div key={m.id} className={'msg' + (bot ? ' bot' : '')} id={'msg-' + m.id}>
              {bot ? <span className="avatar botav">W</span> : <Avatar name={m.author_name} color={m.color} size={28} />}
              <div>
                <div className="mwho">{m.author_name}{m.source === 'email' && <span className="chip">email</span>} <small>{timeAgo(m.created_at)}</small></div>
                <div className="body">{m.body}</div>
                {bot && m.meta?.proposal_id && (
                  <div className="msg-actions">
                    <a href={`#/proposals?id=${m.meta.proposal_id}`}>{m.meta.kind === 'needs-approval' ? 'Review proposal' : 'Why? (proposal)'}</a>
                    {sig && me.role !== 'guest' && <button onClick={() => undo(sig.id)}>Not a blocker · undo</button>}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {me.role !== 'guest' && (
        <div className="composer">
          <button className="suggest" onClick={() => setText(me.demo.chat)}>Try: “{me.demo.chat}”</button>
          <div className="row">
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Message #launch-team" onKeyDown={(e) => e.key === 'Enter' && send()} />
            <button className="btn small" onClick={send}>Send</button>
          </div>
          {err && <p className="error">{err}</p>}
        </div>
      )}
    </aside>
  );
}

function TaskDrawer({ taskId, health, tasks, deps, onClose, onChanged }: { taskId: string; health: any; tasks: any[]; deps: any[]; onClose: () => void; onChanged: () => void }) {
  const { me } = useMe();
  const { data, reload, error } = useLoad<any>(() => api(`/tasks/${taskId}`), [taskId, tasks]);
  const [comment, setComment] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => { const f = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', f); return () => removeEventListener('keydown', f); }, []);
  if (error) return <div className="drawer"><button className="x" onClick={onClose}>×</button><p className="error">{error}</p></div>;
  if (!data) return <div className="drawer"><div className="loading">Loading…</div></div>;
  const t = data.task;
  const ht = health.tasks[t.id];
  const ro = me.role === 'guest';
  const patch = async (body: any) => {
    try { await api(`/tasks/${t.id}`, { method: 'PATCH', body: { ...body, version: t.version } }); setErr(''); reload(); onChanged(); }
    catch (e: any) { setErr(e.message); reload(); }
  };
  const myDeps = deps.filter((x) => x.task_id === t.id).map((x) => tasks.find((y) => y.id === x.depends_on)).filter(Boolean);
  const blocks = deps.filter((x) => x.depends_on === t.id).map((x) => tasks.find((y) => y.id === x.task_id)).filter(Boolean);
  const openSig = data.signals.find((s: any) => s.status === 'open');
  const addDep = async (id: string) => { try { await api(`/tasks/${t.id}/dependencies`, { body: { depends_on: id } }); onChanged(); setErr(''); } catch (e: any) { setErr(e.message); } };
  const rmDep = async (id: string) => { await api(`/tasks/${t.id}/dependencies/${id}`, { method: 'DELETE' }); onChanged(); };
  return (
    <>
      <div className="drawer-back" onClick={onClose} />
      <aside className="drawer">
        <button className="x" onClick={onClose} aria-label="Close">×</button>
        <div className="k">{t.key} · {me.teams.find((x) => x.id === t.team_id)?.name}</div>
        <input className="title-input" defaultValue={t.title} key={t.version} disabled={ro} onBlur={(e) => e.target.value !== t.title && patch({ title: e.target.value })} />
        {err && <p className="error">{err}</p>}

        {openSig && (
          <div className="signal">
            <div><b>Blocked · +{openSig.delay_days} days expected</b> <small>confidence {Math.round(openSig.confidence * 100)}%</small></div>
            <div className="quote">“{openSig.quote}”</div>
            <div className="row">
              {openSig.source_type === 'message' && <a href={`#/p/${t.project_id}?msg=${openSig.source_id}`} onClick={onClose}>Source message</a>}
              {openSig.proposal_id && <a href={`#/proposals?id=${openSig.proposal_id}`}>Proposal</a>}
              {!ro && <button className="btn small ghost" onClick={async () => { await api(`/signals/${openSig.id}/dismiss`, { method: 'POST' }); reload(); onChanged(); }}>Not a blocker</button>}
            </div>
          </div>
        )}

        <div className="fields">
          <label>Status<select value={t.status} disabled={ro} onChange={(e) => patch({ status: e.target.value })}>{Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label>Assignee<select value={t.assignee_id || ''} disabled={ro} onChange={(e) => patch({ assignee_id: e.target.value || null })}><option value="">Unassigned</option>{me.members.filter((m) => m.role !== 'guest').map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
          <label>Estimate (days)<input type="number" min={0.5} step={0.5} defaultValue={t.estimate_days} key={'e' + t.version} disabled={ro} onBlur={(e) => +e.target.value !== t.estimate_days && patch({ estimate_days: +e.target.value })} /></label>
          <label>Due<input type="date" defaultValue={t.due_date || ''} key={'d' + t.version} disabled={ro} onBlur={(e) => e.target.value !== (t.due_date || '') && patch({ due_date: e.target.value || null })} /></label>
        </div>
        {ht && (
          <div className={'sched' + (ht.atRisk ? ' bad' : '')}>
            Expected finish <b>{fmtDate(ht.finish)}</b> · due {fmtDate(t.due_date)} · {ht.slack === null ? 'no due date' : ht.slack >= 0 ? `${ht.slack}d slack` : `${-ht.slack}d late`}
            {ht.atRisk && ' · at risk'}
          </div>
        )}
        <textarea className="desc" defaultValue={t.description} key={'x' + t.version} placeholder="Description" disabled={ro} onBlur={(e) => e.target.value !== t.description && patch({ description: e.target.value })} />

        <h4>Depends on</h4>
        {myDeps.map((x: any) => <div key={x.id} className="dep">{x.key} {x.title} {!ro && <button onClick={() => rmDep(x.id)}>remove</button>}</div>)}
        {!myDeps.length && <div className="muted tiny">Nothing</div>}
        {!ro && (
          <select value="" onChange={(e) => e.target.value && addDep(e.target.value)}>
            <option value="">+ Add dependency…</option>
            {tasks.filter((x) => x.id !== t.id && !myDeps.includes(x)).map((x) => <option key={x.id} value={x.id}>{x.key} {x.title}</option>)}
          </select>
        )}
        {blocks.length > 0 && <><h4>Blocks</h4>{blocks.map((x: any) => <div key={x.id} className="dep">{x.key} {x.title}</div>)}</>}

        {data.links.length > 0 && <><h4>Linked</h4>{data.links.map((l: any) => <a key={l.id} className="dep" href={l.url} target="_blank" rel="noreferrer">{l.provider} · {l.title} · <b>{l.state}</b></a>)}</>}

        <h4>Comments</h4>
        {data.comments.map((c: any) => (
          <div key={c.id} className={'comment' + (c.author_type === 'agent' ? ' bot' : '')}>
            <b>{c.author_type === 'agent' ? 'Work OS' : c.author_name}</b> <small>{timeAgo(c.created_at)}</small>
            <div>{c.body}</div>
          </div>
        ))}
        {!ro && (
          <div className="row">
            <input value={comment} placeholder="Add a comment" onChange={(e) => setComment(e.target.value)} onKeyDown={async (e) => {
              if (e.key === 'Enter' && comment.trim()) { await api(`/tasks/${t.id}/comments`, { body: { body: comment } }); setComment(''); reload(); }
            }} />
          </div>
        )}

        <h4>History</h4>
        <div className="history">
          {data.history.map((e: any) => (
            <div key={e.seq}><span className={'who-' + e.actor_type}>{e.actor_type === 'user' ? me.members.find((m) => m.id === e.actor_id)?.name ?? 'user' : e.actor_name || e.actor_id}</span> {e.summary} <small>{timeAgo(e.created_at)}</small></div>
          ))}
        </div>
      </aside>
    </>
  );
}

function WeeklyButton({ projectId }: { projectId: string }) {
  const [busy, setBusy] = useState(false);
  return <button className="btn small ghost" disabled={busy} onClick={async () => { setBusy(true); try { await api(`/projects/${projectId}/weekly-summary`, { method: 'POST' }); } finally { setBusy(false); } }}>{busy ? 'Writing…' : 'Weekly summary'}</button>;
}

function CopyButton({ label, text }: { label: string; text: string }) {
  const [done, setDone] = useState(false);
  return <button className="btn small ghost" title={text} onClick={async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { window.prompt('Copy this URL', text); } }}>{done ? 'Copied' : label}</button>;
}
