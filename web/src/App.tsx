import { useEffect, useState, createContext, useContext, useRef } from 'react';
import { api, useLoad, useSocket, initials, timeAgo } from './api.ts';
import { ProjectPage } from './Project.tsx';
import { ProposalsPage, AuditPage, MeetingsPage, DocsPage } from './Pages.tsx';

export type Me = {
  user: { id: string; name: string; email: string; color: string };
  role: string;
  org: { id: string; slug: string; name: string; settings: any; inbound_token?: string };
  projects: { id: string; key: string; name: string; target_date: string }[];
  members: { id: string; name: string; email: string; color: string; role: string; team_id: string | null; title: string }[];
  teams: { id: string; name: string }[];
  pendingProposals: number;
  unread: number;
  ai: { provider: string; model: string };
  demo: { brief: string; transcript: string; chat: string };
};

export const MeCtx = createContext<{ me: Me; reloadMe: () => void }>(null as any);
export const useMe = () => useContext(MeCtx);

/** Hash routes: #/p/:id[/docs|/meetings][?task=..], #/proposals, #/audit */
function useRoute() {
  const [hash, setHash] = useState(location.hash || '#/');
  useEffect(() => { const f = () => setHash(location.hash || '#/'); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  const [path, qs] = hash.slice(1).split('?');
  return { parts: path.split('/').filter(Boolean), query: new URLSearchParams(qs || '') };
}
export const go = (h: string) => { location.hash = h; };

export function Avatar({ name, color, size = 26 }: { name: string; color?: string; size?: number }) {
  return <span className="avatar" title={name} style={{ background: color || '#555', width: size, height: size, fontSize: size * 0.4 }}>{initials(name)}</span>;
}

function Login() {
  const { data: users } = useLoad(() => api('/dev-users'), []);
  const { data: cfg } = useLoad(() => api('/config'), []);
  const [err, setErr] = useState('');
  const login = async (email: string) => {
    try { await api('/login', { body: { email } }); location.hash = '#/'; location.reload(); } catch (e: any) { setErr(e.message); }
  };
  const byOrg: Record<string, any[]> = {};
  for (const u of users || []) (byOrg[u.org] ||= []).push(u);
  return (
    <div className="login">
      <div className="login-card">
        <div className="brand big"><span className="logo">W</span> AI Work OS</div>
        <p className="muted">An AI operating system for teams. Sign in as a demo teammate.</p>
        {cfg?.github && <a className="btn block" href="/auth/github">Continue with GitHub</a>}
        {Object.entries(byOrg).map(([org, list]) => (
          <div key={org} className="login-org">
            <div className="label">{org}</div>
            {list.map((u) => (
              <button key={u.id} className="login-user" onClick={() => login(u.email)}>
                <Avatar name={u.name} color={u.color} size={34} />
                <span><b>{u.name}</b><small>{u.title} · {u.role}</small></span>
                <span className="arrow">→</span>
              </button>
            ))}
          </div>
        ))}
        {err && <p className="error">{err}</p>}
        <p className="tiny muted">Tip: open a second browser window as Rahul to watch the board update live.</p>
      </div>
    </div>
  );
}

function SearchModal({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<{ hits: any[]; ms: number } | null>(null);
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (!q.trim()) { setRes(null); return; }
    const t = setTimeout(() => api(`/search?q=${encodeURIComponent(q)}`).then((r) => { setRes(r); setSel(0); }), 120);
    return () => clearTimeout(t);
  }, [q]);
  const open = (h: any) => { go(h.link); onClose(); };
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal search" onClick={(e) => e.stopPropagation()}>
        <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tasks, chat, docs, meetings…"
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, (res?.hits.length || 1) - 1)); }
            if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
            if (e.key === 'Enter' && res?.hits[sel]) open(res.hits[sel]);
          }} />
        <div className="hits">
          {res?.hits.map((h, i) => (
            <button key={h.id} className={'hit' + (i === sel ? ' sel' : '')} onMouseEnter={() => setSel(i)} onClick={() => open(h)}>
              <span className={'type t-' + h.source_type}>{h.source_type}</span>
              <span><b>{h.title}</b><small>{h.snippet}</small></span>
            </button>
          ))}
          {res && !res.hits.length && <div className="empty">No results.</div>}
          {!res && <div className="empty">Hybrid search (keyword + vector) across the workspace. Try “who is blocked”, “pricing FAQ”, “sessions”.</div>}
        </div>
        {res && <div className="foot">{res.hits.length} results · {res.ms} ms</div>}
      </div>
    </div>
  );
}

function Notifications({ onRead }: { onRead: () => void }) {
  const { data } = useLoad(() => api('/notifications'), []);
  useEffect(() => { api('/notifications/read', { method: 'POST' }).then(onRead); }, []);
  return (
    <div className="dropdown notif">
      <div className="label">Notifications</div>
      {(data || []).map((n: any) => (
        <a key={n.id} href={n.link} className={'notif-item' + (n.read_at ? '' : ' unread')}>
          <span className={'kind k-' + n.kind}>{n.kind}</span>
          <span>{n.text}<small>{timeAgo(n.created_at)}</small></span>
        </a>
      ))}
      {data && !data.length && <div className="empty">You're all caught up.</div>}
    </div>
  );
}

function Shell({ me, reloadMe }: { me: Me; reloadMe: () => void }) {
  const { parts, query } = useRoute();
  const [searching, setSearching] = useState(false);
  const [menu, setMenu] = useState<'' | 'notif' | 'user'>('');
  useSocket(null, (m) => { if (m.type === 'notification' || m.type === 'changed') reloadMe(); });
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setSearching(true); } };
    addEventListener('keydown', f); return () => removeEventListener('keydown', f);
  }, []);
  useEffect(() => { if (!parts.length && me.projects[0]) go(`#/p/${me.projects[0].id}`); }, [parts.length]);
  const projectId = parts[0] === 'p' ? parts[1] : null;
  const sub = parts[0] === 'p' ? parts[2] || 'board' : parts[0];

  const reset = async () => {
    if (!window.confirm('Reset the demo workspace? This wipes all changes and reseeds the demo data.')) return;
    await api('/demo/reset', { method: 'POST' });
    location.hash = '#/'; location.reload();
  };

  return (
    <MeCtx.Provider value={{ me, reloadMe }}>
      <div className="shell">
        <aside className="side">
          <div className="brand"><span className="logo">W</span> Work OS</div>
          <div className="org">{me.org.name}</div>
          <div className="label">Projects</div>
          {me.projects.map((p) => (
            <div key={p.id}>
              <a className={'nav' + (projectId === p.id && sub === 'board' ? ' on' : '')} href={`#/p/${p.id}`}><span className="pkey">{p.key}</span> {p.name}</a>
              {projectId === p.id && (
                <div className="subnav">
                  <a className={sub === 'docs' ? 'on' : ''} href={`#/p/${p.id}/docs`}>Docs</a>
                  <a className={sub === 'meetings' ? 'on' : ''} href={`#/p/${p.id}/meetings`}>Meetings</a>
                </div>
              )}
            </div>
          ))}
          <div className="label">Workspace</div>
          <a className={'nav' + (sub === 'proposals' ? ' on' : '')} href="#/proposals">Approvals {me.pendingProposals > 0 && <span className="badge">{me.pendingProposals}</span>}</a>
          <a className={'nav' + (sub === 'audit' ? ' on' : '')} href="#/audit">Audit log</a>
          <button className="nav search-btn" onClick={() => setSearching(true)}>Search <kbd>Ctrl K</kbd></button>
          <div className="side-foot">
            <div className="ai-pill" title="AI engine">AI · {me.ai.provider === 'openai' ? me.ai.model : 'local engine'}</div>
          </div>
        </aside>
        <main className="main">
          <header className="top">
            <div className="spacer" />
            <div className="rel">
              <button className="icon" onClick={() => setMenu(menu === 'notif' ? '' : 'notif')} aria-label="Notifications">
                🔔{me.unread > 0 && <span className="dot-badge">{me.unread}</span>}
              </button>
              {menu === 'notif' && <Notifications onRead={reloadMe} />}
            </div>
            <div className="rel">
              <button className="me" onClick={() => setMenu(menu === 'user' ? '' : 'user')}>
                <Avatar name={me.user.name} color={me.user.color} /> <span>{me.user.name}</span> <small className="role">{me.role}</small>
              </button>
              {menu === 'user' && (
                <div className="dropdown">
                  <div className="label">{me.user.email}</div>
                  {(me.role === 'owner' || me.role === 'admin') && <button onClick={reset}>Reset demo data</button>}
                  <button onClick={async () => { await api('/logout', { method: 'POST' }); location.hash = '#/'; location.reload(); }}>Switch user / sign out</button>
                </div>
              )}
            </div>
          </header>
          <div className="content" onClick={() => menu && setMenu('')}>
            {projectId && sub === 'board' && <ProjectPage key={projectId} projectId={projectId} taskParam={query.get('task')} />}
            {projectId && sub === 'docs' && <DocsPage projectId={projectId} docParam={query.get('doc')} />}
            {projectId && sub === 'meetings' && <MeetingsPage projectId={projectId} />}
            {sub === 'proposals' && <ProposalsPage focus={query.get('id')} />}
            {sub === 'audit' && <AuditPage />}
          </div>
        </main>
        {searching && <SearchModal onClose={() => setSearching(false)} />}
      </div>
    </MeCtx.Provider>
  );
}

export function App() {
  const { data: me, error, reload } = useLoad<Me>(() => api('/me'), []);
  if (error) return <Login />;
  if (!me) return <div className="loading">Loading…</div>;
  return <Shell me={me} reloadMe={reload} />;
}
