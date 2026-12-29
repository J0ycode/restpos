import { useCallback, useEffect, useRef, useState } from 'react';

let outletId = localStorage.getItem('tk.outlet') || '';
export const getOutlet = () => outletId;
export const setOutlet = (id) => {
  outletId = id;
  localStorage.setItem('tk.outlet', id);
};

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export const isOffline = (e) => e?.status === 0;

// These are enough to keep selling when the connection drops.
const KEEP = ['/me', '/items', '/categories', '/addons', '/tables'];

/* Whether the server answers. Wi-Fi can be fine while the server or the internet beyond it is not. */
let reachable = true;
const setReachable = (yes) => {
  if (yes === reachable) return;
  reachable = yes;
  window.dispatchEvent(new CustomEvent('tk:reach', { detail: yes }));
};
export const ping = () => fetch('/api/health', { signal: AbortSignal.timeout(8000) }).then((r) => setReachable(r.ok), () => setReachable(false));
// A connection that hangs is as good as none. Selling must not wait for it.
const hurry = (method, path) => (path.startsWith('/orders') || (method === 'GET' && KEEP.includes(path)) || (method === 'POST' && /^\/subscriptions(\/\w+\/accept)?$/.test(path)) ? AbortSignal.timeout(10000) : undefined);

export async function api(method, path, body) {
  const key = `tk.cache.${path === '/me' ? '' : outletId}${path}`;
  const keep = method === 'GET' && KEEP.includes(path);
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method, headers: { 'Content-Type': 'application/json', 'x-outlet': outletId }, body: body === undefined ? undefined : JSON.stringify(body), signal: hurry(method, path),
    });
    if ([502, 503, 504].includes(res.status)) throw new Error('unreachable');
    setReachable(true);
  } catch {
    setReachable(false);
    const saved = keep && localStorage.getItem(key);
    if (saved) return JSON.parse(saved);
    throw new ApiError(0, 'No connection to the server');
  }
  const data = await res.json().catch(() => (res.ok ? null : {}));
  // The connection dropped halfway through the reply, so nobody knows what it said.
  if (data === null) throw new ApiError(0, 'No connection to the server');
  if (!res.ok) {
    if (res.status === 401 && path !== '/login') window.dispatchEvent(new Event('tk:signedout'));
    throw new ApiError(res.status, data.error || 'Something went wrong');
  }
  if (keep) localStorage.setItem(key, JSON.stringify(data));
  return data;
}
export const get = (p) => api('GET', p);
export const post = (p, b = {}) => api('POST', p, b);
export const patch = (p, b) => api('PATCH', p, b);
export const put = (p, b) => api('PUT', p, b);

/* ---- live updates ---- */
export function listen() {
  let es;
  let opened = false;
  const open = () => {
    es?.close();
    es = new EventSource(`/api/events?outlet=${outletId}`);
    es.onopen = () => {
      // After a gap we may have missed something, so reload everything on screen.
      if (opened) window.dispatchEvent(new CustomEvent('tk:event', { detail: { kind: 'all' } }));
      opened = true;
    };
    es.onerror = ping;
    es.onmessage = (m) => window.dispatchEvent(new CustomEvent('tk:event', { detail: JSON.parse(m.data) }));
  };
  // Browsers allow about six connections to a site, so a page that is left must give its one back.
  const leave = () => es.close();
  const back = (e) => e.persisted && open();
  open();
  window.addEventListener('pagehide', leave);
  window.addEventListener('pageshow', back);
  return () => {
    es.close();
    window.removeEventListener('pagehide', leave);
    window.removeEventListener('pageshow', back);
  };
}
const touches = (path, ev) => {
  if (ev.kind === 'all') return true;
  if (ev.kind === 'data') return path.startsWith(ev.path);
  return /^\/(orders|kitchen|dashboard|register|public\/track)/.test(path);
};

/** Load a path and keep it fresh. */
export function useData(path) {
  const [state, set] = useState({ data: null, error: null });
  const latest = useRef(0);
  const reload = useCallback(async () => {
    if (!path) return;
    const n = ++latest.current;
    try {
      const data = await get(path);
      if (n === latest.current) set({ data, error: null });
    } catch (error) {
      if (n === latest.current) set((s) => ({ data: s.data, error }));
    }
  }, [path]);
  useEffect(() => {
    set({ data: null, error: null });
    reload();
    let timer;
    const on = (e) => {
      if (!path || !touches(path, e.detail)) return;
      clearTimeout(timer);
      timer = setTimeout(reload, 120);
    };
    window.addEventListener('tk:event', on);
    return () => {
      latest.current++;
      clearTimeout(timer);
      window.removeEventListener('tk:event', on);
    };
  }, [path, reload]);
  return { ...state, reload };
}

/* ---- a meal plan sale whose reply has not come ---- */
// It holds a customer's details, so it stays in this tab and only for the person who took the payment.
const PLAN_SALE = 'tk.plansale.';
const planSaleKey = () => PLAN_SALE + outletId;
export const keptPlanSale = () => JSON.parse(sessionStorage.getItem(planSaleKey()) || 'null');
export const keepPlanSale = (sale) => sessionStorage.setItem(planSaleKey(), JSON.stringify(sale));
export const dropPlanSale = () => sessionStorage.removeItem(planSaleKey());
/** Forgets the kept sales of every outlet, except those of this user. */
export const forgetPlanSales = (userId) => Object.keys(sessionStorage).filter((k) => k.startsWith(PLAN_SALE) && (!userId || JSON.parse(sessionStorage.getItem(k)).userId !== userId)).forEach((k) => sessionStorage.removeItem(k));

/* ---- sales made without a connection ---- */
const BOX = 'tk.outbox';
export const outbox = () => JSON.parse(localStorage.getItem(BOX) || '[]');
const saveBox = (list) => {
  localStorage.setItem(BOX, JSON.stringify(list));
  window.dispatchEvent(new Event('tk:outbox'));
};
export const queueSale = (body, total) => saveBox([...outbox(), { outletId, body: { ...body, placedAt: new Date().toISOString() }, total }]);
export const dropSale = (clientId) => saveBox(outbox().filter((x) => x.body.clientId !== clientId));
let sending = false;
export async function sendSales() {
  if (sending || !outbox().length) return;
  sending = true;
  try {
    for (const sale of outbox()) {
      if (sale.outletId !== outletId) continue;
      try {
        await post('/orders', sale.body);
        dropSale(sale.body.clientId);
      } catch (e) {
        if (isOffline(e) || e.status === 401) break;
        saveBox(outbox().map((x) => (x.body.clientId === sale.body.clientId ? { ...x, error: e.message } : x)));
      }
    }
  } finally {
    sending = false;
  }
}
