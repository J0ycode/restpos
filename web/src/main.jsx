import '@fontsource-variable/anek-latin/wdth.css';
import './style.css';
import { Component, useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PrintAlerts } from './PrintAlerts.jsx';
import { Armchair, BookOpen, CalendarCheck, CalendarHeart, ChartColumn, ChevronsUpDown, ChefHat, CirclePlus, Clock3, CloudOff, Download, KeyRound, LayoutGrid, LogOut, Megaphone, Package, QrCode, ReceiptText, Settings2, Sun, UserRound, UsersRound, Wallet } from 'lucide-react';
import { BrowserRouter, Navigate, NavLink, Outlet as Slot, Route, Routes, useLocation } from 'react-router-dom';
import { dropSale, forgetPlanSales, get, getOutlet, listen, outbox, ping, post, sendSales, setOutlet, useData } from './api.js';
import { App, Ask, chime, clock, Dialog, rupees, useApp, useToasts } from './ui.jsx';
import { PrintArea } from './print.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Floor from './pages/Floor.jsx';
import { Store, Track } from './pages/Guest.jsx';
import Kitchen from './pages/Kitchen.jsx';
import Login, { NewPassword } from './pages/Login.jsx';
import Menu from './pages/Menu.jsx';
import Money from './pages/Money.jsx';
import Orders from './pages/Orders.jsx';
import People from './pages/People.jsx';
import Reports from './pages/Reports.jsx';
import Sell from './pages/Sell.jsx';
import Settings from './pages/Settings.jsx';
import Stock from './pages/Stock.jsx';
import Team from './pages/Team.jsx';

// Each file in features/ may export: default (page), nav { path, label, roles }, and guest { path, Page } for pages without sign-in.
const FEATURES = Object.values(import.meta.glob('./features/*.jsx', { eager: true }));
const ALL = ['manager', 'cashier', 'captain'];
const NAV = [
  ['/today', 'Today', ['manager']], ['/floor', 'Tables', ALL], ['/sell', 'New order', ALL], ['/orders', 'Orders', ALL],
  ['/kitchen', 'Kitchen', [...ALL, 'kitchen']], ['/menu', 'Menu', ['manager', 'cashier', 'kitchen']], ['/stock', 'Stock', ['manager', 'kitchen']],
  ['/guests', 'Guests', ALL], ['/money', 'Cash', ['manager', 'cashier']], ['/reports', 'Reports', ['manager']], ['/team', 'Team', ['manager']], ['/settings', 'Settings', ['manager']],
];
NAV.splice(-1, 0, ...FEATURES.filter((f) => f.nav).map((f) => [f.nav.path, f.nav.label, f.nav.roles]));

const ICONS = { today: Sun, floor: Armchair, sell: CirclePlus, orders: ReceiptText, kitchen: ChefHat, menu: BookOpen, stock: Package, guests: UserRound, campaigns: Megaphone, subscriptions: CalendarHeart, 'guest-pages': QrCode, money: Wallet, reports: ChartColumn, team: UsersRound, settings: Settings2, 'my-work': CalendarCheck };
const GROUPS = [['Service', ['/today', '/floor', '/sell', '/orders', '/kitchen']], ['Manage', ['/menu', '/stock', '/guests', '/subscriptions', '/guest-pages', '/campaigns', '/team']], ['Business', null]];
const groupOf = (path) => GROUPS.find(([, list]) => list?.includes(path))?.[0] || 'Business';
const ROLE = { owner: 'Owner', manager: 'Manager', cashier: 'Cashier', captain: 'Captain', kitchen: 'Kitchen' };

// Browsers offer this once, soon after the page opens, so it is kept until someone wants it.
let install = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); install = e; window.dispatchEvent(new Event('tk:install')); });
window.addEventListener('appinstalled', () => { install = null; window.dispatchEvent(new Event('tk:install')); });
function Install() {
  const [ready, setReady] = useState(!!install);
  useEffect(() => {
    const on = () => setReady(!!install);
    window.addEventListener('tk:install', on);
    return () => window.removeEventListener('tk:install', on);
  }, []);
  return ready && <button type="button" onClick={() => { install.prompt(); install = null; setReady(false); }}><Download aria-hidden="true" />Install the app</button>;
}

class Guard extends Component {
  state = {};
  static getDerivedStateFromError(error) { return { error }; }
  render() {
    return this.state.error ? <div className="empty"><h1>This screen stopped working</h1><p>{this.state.error.message}</p><button type="button" onClick={() => window.location.reload()}>Reload</button></div> : this.props.children;
  }
}

function Clock() {
  const { data, reload } = useData('/clock');
  const { toast } = useApp();
  const working = data?.inAt && !data.outAt;
  const since = data?.breaks?.at(-1)?.to || data?.inAt;
  const go = () => (!working || window.confirm('Clock out now?')) && post('/clock').then(reload, (e) => toast(e.message, true));
  return <button type="button" onClick={go}><Clock3 aria-hidden="true" />{working ? `Clock out (in ${clock(since)})` : data?.outAt ? `Clock in again (out ${clock(data.outAt)})` : 'Clock in'}</button>;
}

function Shell() {
  const { user, outlets, outlet, may, signOut, toast } = useApp();
  const [online, setOnline] = useState(navigator.onLine);
  const [box, setBox] = useState(outbox);
  const [showBox, setShowBox] = useState(false);
  const [pw, setPw] = useState(false);
  const [calls, setCalls] = useState([]);
  const { pathname } = useLocation();
  useEffect(() => { document.querySelector('.links a.active')?.scrollIntoView({ block: 'nearest', inline: 'center' }); }, [pathname]);
  const active = useData(may(...ALL) ? '/orders' : null);
  const waiting = active.data?.filter((o) => o.needsAccept).length || 0;
  useEffect(() => {
    const net = () => { if (navigator.onLine) { ping(); sendSales(); } else setOnline(false); };
    const reach = (e) => { setOnline(e.detail && navigator.onLine); if (e.detail) sendSales(); };
    const sync = () => setBox(outbox());
    const ev = (e) => {
      if (e.detail.kind === 'incoming') toast(`New order: ${e.detail.label}`);
      if (e.detail.kind === 'call') {
        const call = { id: Math.random(), label: e.detail.label, at: new Date() };
        // One line for each table and request. It stays until someone deals with it, or for 15 minutes.
        setCalls((l) => [...l.filter((c) => c.label !== call.label), call]);
        setTimeout(() => setCalls((l) => l.filter((c) => c.id !== call.id)), 15 * 60000);
        chime();
      }
      if (e.detail.kind === 'ready') toast(`${e.detail.label}: ${e.detail.what} ready to serve`, false, 8000);
      if (e.detail.kind === 'stopped') toast(`${e.detail.label} was cancelled. Stop cooking it.`, true, 15000);
    };
    window.addEventListener('online', net); window.addEventListener('offline', net);
    window.addEventListener('tk:reach', reach); window.addEventListener('tk:outbox', sync); window.addEventListener('tk:event', ev);
    const stop = listen();
    sendSales();
    const timer = setInterval(() => { ping(); sendSales(); }, 20000);
    return () => {
      window.removeEventListener('online', net); window.removeEventListener('offline', net);
      window.removeEventListener('tk:reach', reach); window.removeEventListener('tk:outbox', sync); window.removeEventListener('tk:event', ev);
      stop(); clearInterval(timer);
    };
  }, [toast]);
  const discard = async (x) => {
    if (!window.confirm('Discard this sale? It will not be recorded as a sale. The activity log will show that you discarded it.')) return;
    try {
      await post('/orders/discarded', { clientId: x.body.clientId, total: x.total, placedAt: x.body.placedAt, error: x.error });
      dropSale(x.body.clientId);
    } catch (e) { toast(e.message, true); }
  };
  return (
    <div className="shell">
      <nav className="rail" aria-label="Main">
        <div className="brand"><img src="/icon.svg" alt="" /><span>Tablekart</span></div>
        {outlets.length > 1 && <select aria-label="Outlet" value={outlet._id} onChange={(e) => { setOutlet(e.target.value); window.location.reload(); }}>{outlets.map((o) => <option key={o._id} value={o._id}>{o.name}</option>)}</select>}
        <div className="links">{GROUPS.map(([group]) => {
          const links = NAV.filter(([to, , roles]) => may(...roles) && groupOf(to) === group);
          return links.length > 0 && <section key={group} aria-label={group}><h2>{group}</h2>{links.map(([to, label]) => {
            const Icon = ICONS[to.slice(1)] || LayoutGrid;
            return <NavLink key={to} to={to}><Icon aria-hidden="true" /><span>{label}</span>{to === '/orders' && waiting > 0 && <span className="count" aria-label={`${waiting} waiting`}>{waiting}</span>}</NavLink>;
          })}</section>;
        })}</div>
        <details className="account"><summary><b aria-hidden="true">{user.name.split(' ').map((w) => w[0]).slice(0, 2).join('')}</b><span>{user.name}<small>{ROLE[user.role]}</small></span><ChevronsUpDown aria-hidden="true" /></summary><div><Clock /><Install /><button type="button" onClick={() => setPw(true)}><KeyRound aria-hidden="true" />Change password</button><button type="button" onClick={signOut}><LogOut aria-hidden="true" />Sign out</button></div></details>
      </nav>
      <div>
        <div role="status">{calls.map((c) => <div className="strip call" key={c.id}><strong>{c.label}</strong><span>{clock(c.at)}</span><button type="button" onClick={() => setCalls((l) => l.filter((x) => x.id !== c.id))}>Done</button></div>)}</div>
        <PrintAlerts />
        {!online && <div className="strip"><CloudOff aria-hidden="true" />No connection to the server. Counter sales still work. Take each printed ticket to the kitchen.</div>}
        {box.length > 0 && <div className={box.some((x) => x.error) ? 'strip bad' : 'strip'}>{box.length} offline {box.length === 1 ? 'sale' : 'sales'} waiting to be sent. <button type="button" onClick={() => setShowBox(true)}>View</button></div>}
        <Guard><Slot /></Guard>
      </div>
      {showBox && <Dialog title="Offline sales" onClose={() => setShowBox(false)}>{box.map((x) => (
        <div className="spread" key={x.body.clientId}><span>{clock(x.body.placedAt)} · {rupees(x.total)}<br /><small className={x.error ? 'bad-text' : 'mute'}>{x.error || (x.outletId === outlet._id ? 'Waiting for connection' : 'Belongs to another outlet. Switch outlet to send it.')}</small></span>
          {x.error && (may('manager') ? <button type="button" className="danger" onClick={() => discard(x)}>Discard</button> : <small>A manager can discard this</small>)}</div>
      ))}<button type="button" onClick={sendSales}>Send now</button></Dialog>}
      {pw && <Ask title="Change password" submit="Change password" onClose={() => setPw(false)} onSubmit={async (v) => { await post('/me/password', v); toast('Password changed'); }} fields={[{ name: 'current', label: 'Current password', type: 'password', required: true, auto: 'current-password' }, { name: 'next', label: 'New password', type: 'password', required: true, auto: 'new-password', hint: 'At least 10 characters' }]} />}
    </div>
  );
}

function Staff() {
  const [me, setMe] = useState(undefined);
  const [toast, toasts] = useToasts();
  // Printing waits its turn, so a bill never replaces the kitchen ticket before it.
  const [jobs, setJobs] = useState([]);
  const print = useCallback((job) => setJobs((l) => [...l, { id: crypto.randomUUID(), job }]), []);
  const accept = useCallback((data) => {
    forgetPlanSales(data.user._id);
    if (data.outlets.length && !data.outlets.some((o) => o._id === getOutlet())) setOutlet(data.outlets[0]._id);
    setMe(data);
  }, []);
  const refresh = useCallback(() => get('/me').then(accept, (e) => setMe(e.status === 401 ? null : { failed: e.message })), [accept]);
  useEffect(() => {
    refresh();
    const out = () => setMe(null);
    window.addEventListener('tk:signedout', out);
    return () => window.removeEventListener('tk:signedout', out);
  }, [refresh]);
  const done = useCallback((n) => setJobs((l) => l.slice(n)), []);
  const ctx = useMemo(() => me?.user && {
    ...me, outlet: me.outlets.find((o) => o._id === getOutlet()), toast, print, refresh,
    may: (...roles) => me.user.role === 'owner' || roles.includes(me.user.role),
    signOut: async () => { await post('/logout').catch(() => {}); forgetPlanSales(); localStorage.removeItem('tk.cache./me'); setMe(null); },
  }, [me, toast, refresh, print]);
  if (me === undefined) return <p className="empty">Loading…</p>;
  if (me?.failed) return <div className="empty"><p>{me.failed}</p><button type="button" onClick={refresh}>Try again</button></div>;
  if (!me) return <Login onDone={accept} />;
  if (me.mustChange) return <NewPassword onDone={refresh} onSignOut={ctx.signOut} />;
  if (!ctx.outlet) return <p className="empty">Your account has no outlet yet. Ask the owner to add you to one.</p>;
  const home = ctx.may('manager') ? '/today' : ctx.user.role === 'kitchen' ? '/kitchen' : '/floor';
  const pages = { today: <Dashboard />, floor: <Floor />, sell: <Sell />, orders: <Orders />, kitchen: <Kitchen />, menu: <Menu />, stock: <Stock />, guests: <People />, money: <Money />, reports: <Reports />, team: <Team />, settings: <Settings />, ...Object.fromEntries(FEATURES.filter((f) => f.nav).map((f) => [f.nav.path.slice(1), <f.default key={f.nav.path} />])) };
  return (
    <App.Provider value={ctx}>
      <Routes>
        <Route element={<Shell />}>
          {NAV.filter(([, , roles]) => ctx.may(...roles)).map(([to]) => <Route key={to} path={to} element={pages[to.slice(1)]} />)}
          <Route path="*" element={<Navigate to={home} replace />} />
        </Route>
      </Routes>
      {toasts}
      <PrintArea jobs={jobs} done={done} />
    </App.Provider>
  );
}

createRoot(document.getElementById('root')).render(
  <BrowserRouter><Routes>
    <Route path="/t/:token" element={<Store />} />
    <Route path="/store/:slug" element={<Store />} />
    <Route path="/track/:token" element={<Track />} />
    {FEATURES.filter((f) => f.guest).map((f) => <Route key={f.guest.path} path={f.guest.path} element={<f.guest.Page />} />)}
    <Route path="*" element={<Staff />} />
  </Routes></BrowserRouter>,
);
if (import.meta.env.PROD && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
