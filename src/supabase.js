import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY;
const workspace = 'lcare-main';
const client = url && key && url.startsWith('https://') ? createClient(url, key, {
  auth: {
    // Keep tokens in this tab's memory only. No cross-app login, URL callbacks or cached identity.
    persistSession: false, autoRefreshToken: true, detectSessionInUrl: false,
    storageKey: 'lcare-private-sales',
  },
}) : null;

let access = null;
let onLock = null;
const invalid = 'تعذّر تسجيل الدخول. تأكّد من بياناتك وصلاحية الحساب للمبيعات.';
const expired = 'انتهت جلسة المبيعات. سجّل الدخول من جديد.';
const unavailable = 'تعذّر الاتصال بنظام المبيعات. تحقّق من الإنترنت وحاول من جديد.';

export function whenLocked(callback) {
  onLock = callback;
  return () => { if (callback === onLock) onLock = null; };
}

function clearAccess(reason) {
  if (!access) return;
  access = null;
  onLock?.(reason);
}

client?.auth.onAuthStateChange(event => {
  if (event === 'SIGNED_OUT') clearAccess(expired);
});

let signingOut;
export function logout(reason = '') {
  clearAccess(reason);
  if (!client) return Promise.resolve();
  if (!signingOut) {
    signingOut = client.auth.signOut({ scope: 'local' })
      .catch(() => {}).finally(() => { signingOut = null; });
  }
  return signingOut;
}

async function permitted() {
  const { data, error } = await client.rpc('lcare_sales_access')
    .abortSignal(AbortSignal.timeout(12000));
  return !error && data === true;
}

export async function login(username, password) {
  if (!client) throw Error(unavailable);
  await signingOut;
  const email = username.trim().toLowerCase();
  if (!email || !password) throw Error(invalid);
  try {
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data?.session) throw Error(invalid);
    const result = await client.auth.getUser();
    if (result.error || !result.data?.user?.id || result.data.user.id !== data.user.id || !(await permitted())) {
      throw Error(invalid);
    }
    access = { version: null, writing: false, seq: 0 };
  } catch (error) {
    await logout();
    throw Error(error.message === invalid ? invalid : unavailable);
  }
}

export async function recheckAccess() {
  const original = access;
  if (!original) return false;
  const allowed = await permitted().catch(() => false);
  if (original !== access) return false;
  if (!allowed) logout(expired);
  return allowed;
}

function requireAccess(session = access) {
  if (!session || session !== access) throw Error(expired);
  return session;
}

async function checkResponse(session, result) {
  requireAccess(session);
  if (result.status === 401 || result.status === 403) {
    logout(expired);
    throw Error(expired);
  }
  if (result.error) {
    if (result.status && !(await recheckAccess())) throw Error(expired);
    throw Error(unavailable);
  }
}

function validRow(row) {
  return Array.isArray(row?.data?.sales) && typeof row.updated_at === 'string'
    && Number.isFinite(Date.parse(row.updated_at));
}

export async function cloudLoad() {
  const session = requireAccess();
  const seq = ++session.seq;
  const result = await client.from('app_state').select('data,updated_at')
    .eq('id',workspace).abortSignal(AbortSignal.timeout(15000)).single();
  await checkResponse(session, result);
  if (!validRow(result.data) || seq !== session.seq) throw Error('تعذّرت قراءة سجل المبيعات. حدّث الصفحة قبل التعديل.');
  session.version = result.data.updated_at;
  return result.data.data;
}

export async function cloudSave(payload) {
  const session = requireAccess();
  if (!session.version || session.writing || !Array.isArray(payload?.sales)) {
    throw Error('انتظر اكتمال المزامنة ثم حدّث المبيعات قبل الحفظ.');
  }
  session.writing = true;
  ++session.seq;
  try {
    // Never insert a missing record or write over a newer copy from another device.
    const result = await client.from('app_state').update({ data: payload })
      .eq('id', workspace).eq('updated_at', session.version).select('updated_at')
      .abortSignal(AbortSignal.timeout(20000)).maybeSingle();
    await checkResponse(session, result);
    if (!result.data?.updated_at || result.data.updated_at === session.version) {
      throw Error('لم يتم الحفظ. حدّث سجل المبيعات وراجع التغييرات قبل إعادة المحاولة.');
    }
    session.version = result.data.updated_at;
    return true;
  } finally {
    session.writing = false;
  }
}

export function cloudSubscribe(onChange) {
  const session = requireAccess();
  const channel = client.channel('app_state_changes').on('postgres_changes',
    { event: 'UPDATE', schema: 'public', table: 'app_state', filter: 'id=eq.' + workspace },
    ({ new: row }) => {
      if (access !== session || !session.version || session.writing || !validRow(row)) return;
      if (Date.parse(row.updated_at) <= Date.parse(session.version)) return;
      if (onChange(row.data) !== false) {
        ++session.seq;
        session.version = row.updated_at;
      }
    }).subscribe();
  return () => { client.removeChannel(channel).catch(() => {}); };
}

export async function protectedFetch(path, options) {
  const session = requireAccess();
  if (path !== '/api/extract') throw Error(invalid);
  const { data } = await client.auth.getSession();
  requireAccess(session);
  if (!data.session) { logout(expired); throw Error(expired); }
  const headers = new Headers(options?.headers);
  headers.set('Authorization', 'Bearer ' + data.session.access_token);
  const response = await fetch(path, { ...options, headers, redirect: 'error', cache: 'no-store' });
  requireAccess(session);
  if (response.status === 401 || response.status === 403) {
    logout(expired);
    throw Error(expired);
  }
  return response;
}
