/* ==========================================================================
   NovaRP · NewEra — app.js
   Public read-only regulations site + Supabase auth & editing (login/password).
   ========================================================================== */
(() => {
  'use strict';

  const DATA = window.NOVA_DATA || { sections: [], memos: [], cheat: [], stats: {} };
  const CFG = window.NOVA_CONFIG || {};
  const HAS_SUPABASE = !!(CFG.supabaseUrl && CFG.supabaseAnonKey && window.supabase && window.supabase.createClient);
  let sb = null;
  if (HAS_SUPABASE) {
    try {
      // Abort any hung Supabase request after 30s so the UI never waits forever.
      const fetchWithTimeout = (input, init = {}) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30000);
        if (init && init.signal) {
          if (init.signal.aborted) controller.abort();
          else init.signal.addEventListener('abort', () => controller.abort(), { once: true });
        }
        return fetch(input, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
      };
      sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
        global: { fetch: fetchWithTimeout },
      });
    } catch (err) {
      console.error('Supabase init failed', err);
      sb = null;
    }
  }

  const INTERNAL_DOMAIN = 'novarp.local';
  const PROFILE_CACHE_KEY = 'novarp_profile_v1';
  const TABS = ['regulation', 'memos', 'reprimands', 'cheat'];
  const ROLE_LABELS = { admin: 'Администратор', editor: 'Редактор', owner: 'Владелец' };
  const KIND_META = {
    warning: { label: 'Предупреждение', cls: 'sev-warn' },
    reprimand: { label: 'Выговор', cls: 'sev-reprimand' },
    strict: { label: 'Строгий выговор', cls: 'sev-dismiss' },
  };

  const state = {
    tab: 'regulation',
    sections: clone(DATA.sections || []),
    memos: clone(DATA.memos || []),
    reprimands: [],
    cheat: DATA.cheat || [],
    profile: null,
    session: null,
    dataSource: HAS_SUPABASE ? 'loading' : 'static',
    search: '',
    memoSearch: '',
    repSearch: '',
    repKind: 'all',
    ruleRefs: [],
    memoRefs: [],
    spyTriggers: [],
    entitySubmit: null,
    formFields: [],
    confirmAction: null,
    accounts: [],
    lastCreds: null,
    needsBootstrap: false,
    modalReturnFocus: null,
    lastFocusedBeforeModal: null,
  };

  /* ------------------------------------------------------------------ utils */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function norm(value) {
    return String(value ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  }

  function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function highlight(text, query) {
    const safe = esc(text);
    const q = String(query || '').trim();
    if (!q) return safe;
    const escaped = esc(q);
    const pattern = escapeRegex(escaped).replace(/\s+/g, '\\s+');
    if (!pattern) return safe;
    try {
      return safe.replace(new RegExp('(' + pattern + ')', 'gi'), '<mark>$1</mark>');
    } catch (_) {
      return safe;
    }
  }

  function debounce(fn, wait = 100) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  }

  function withTimeout(promise, ms, message) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message || 'Превышено время ожидания')), ms);
    });
    return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  function formatDate(value, withTime = false) {
    if (!value) return '—';
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const [y, m, d] = value.split('-');
      return `${d}.${m}.${y}`;
    }
    const dt = new Date(value);
    if (Number.isNaN(dt.getTime())) return String(value);
    const base = dt.toLocaleDateString('ru-RU');
    return withTime ? `${base} ${dt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}` : base;
  }

  function todayLocalISO() {
    const d = new Date();
    const tz = d.getTimezoneOffset() * 60000;
    return new Date(d.getTime() - tz).toISOString().slice(0, 10);
  }

  function severity(sanction) {
    const low = String(sanction || '').toLowerCase();
    if (!low.trim()) return { cls: 'sev-none', key: 'none' };
    if (low.includes('ban') || low.includes('чс')) return { cls: 'sev-ban', key: 'ban' };
    if (low.includes('снятие')) return { cls: 'sev-dismiss', key: 'dismiss' };
    if (low.includes('понижение')) return { cls: 'sev-demote', key: 'demote' };
    if (low.includes('выговор')) return { cls: 'sev-reprimand', key: 'reprimand' };
    if (low.includes('предупреждение')) return { cls: 'sev-warn', key: 'warn' };
    return { cls: 'sev-none', key: 'none' };
  }

  function ruleAnchor(num) {
    return 'rule-' + String(num).replace(/[^0-9a-zA-Zа-яА-Я]+/g, '-').replace(/^-+|-+$/g, '');
  }

  function ruleRange(sec) {
    const rules = sec.rules || [];
    if (!rules.length) return 'нет пунктов';
    const first = rules[0].num;
    const last = rules[rules.length - 1].num;
    return first === last ? first : `${first} – ${last}`;
  }

  function safeExternalUrl(url) {
    const value = String(url || '').trim();
    return /^https?:\/\/[^\s]+$/i.test(value) ? value : '';
  }

  /* ------------------------------------------------------------------- icons */
  const ICON = {
    link: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1 0l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1"/></svg>',
    edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    login: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/></svg>',
    logout: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>',
    users: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    key: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.5 12.5 8-8"/><path d="m16 7 3 3"/><path d="m14 9 2 2"/></svg>',
    power: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/></svg>',
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg>',
  };

  /* ------------------------------------------------------------------- gsap */
  let gsap = null;
  let ScrollTrigger = null;
  let SplitText = null;
  let Flip = null;
  let ScrollToPlugin = null;
  let gsapReady = false;
  const REDUCED = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function initGsap() {
    if (!window.gsap) return;
    gsap = window.gsap;
    ScrollTrigger = window.ScrollTrigger || null;
    SplitText = window.SplitText || null;
    Flip = window.Flip || null;
    ScrollToPlugin = window.ScrollToPlugin || null;
    const plugins = [ScrollTrigger, SplitText, Flip, ScrollToPlugin].filter(Boolean);
    try {
      if (plugins.length) gsap.registerPlugin(...plugins);
      gsapReady = true;
    } catch (err) {
      console.warn('GSAP plugins registration failed', err);
      gsapReady = !!gsap;
    }
  }

  function refreshScrollTriggers() {
    if (!ScrollTrigger) return;
    clearTimeout(refreshScrollTriggers._t);
    refreshScrollTriggers._t = setTimeout(() => {
      try { ScrollTrigger.refresh(); } catch (_) {}
    }, 80);
  }

  function animatePanel(panel) {
    if (!gsapReady || REDUCED || !panel || !gsap) return;
    gsap.fromTo(panel, { opacity: 0, y: 12 }, { opacity: 1, y: 0, duration: 0.35, ease: 'power2.out', clearProps: 'opacity,transform' });
  }

  function animateCards(selector) {
    if (!gsapReady || REDUCED || !gsap) return;
    const items = $$(selector);
    if (!items.length) return;
    gsap.from(items, { opacity: 0, y: 14, duration: 0.45, stagger: 0.04, ease: 'power2.out', clearProps: 'opacity,transform' });
  }

  function animateCounters() {
    const els = $$('.stat-value[data-count]');
    els.forEach((el) => {
      const target = Number(el.dataset.count) || 0;
      if (!gsapReady || REDUCED || !gsap) {
        el.textContent = String(target);
        return;
      }
      const obj = { v: 0 };
      gsap.to(obj, {
        v: target,
        duration: 1.05,
        delay: 0.35,
        ease: 'power2.out',
        onUpdate: () => { el.textContent = String(Math.round(obj.v)); },
        onComplete: () => { el.textContent = String(target); },
      });
    });
  }

  function animateHero() {
    if (!gsapReady || REDUCED || !gsap) return;
    const firstInner = $('#heroTitle .hero-line:not(.accent) .line-inner');
    const accentInner = $('#heroTitle .hero-line.accent .line-inner');
    let animatedFirst = false;
    if (firstInner && SplitText) {
      try {
        const split = new SplitText(firstInner, { type: 'words' });
        gsap.from(split.words, {
          yPercent: 115,
          duration: 0.8,
          delay: 0.06,
          ease: 'power3.out',
          stagger: 0.06,
        });
        animatedFirst = true;
      } catch (_) {}
    }
    if (!animatedFirst && firstInner) {
      gsap.from(firstInner, { yPercent: 115, opacity: 0, duration: 0.8, delay: 0.06, ease: 'power3.out' });
    }
    if (accentInner) {
      gsap.fromTo(accentInner, { yPercent: 115 }, { yPercent: 0, duration: 0.85, delay: 0.15, ease: 'power3.out' });
    }
    if ($('.hero .eyebrow')) gsap.from('.hero .eyebrow', { y: -8, opacity: 0, duration: 0.5, ease: 'power2.out' });
    if ($('.hero-sub')) gsap.from('.hero-sub', { y: 14, opacity: 0, duration: 0.55, delay: 0.25, ease: 'power2.out' });
    if ($('.hero-links')) gsap.from('.hero-links', { y: 10, opacity: 0, duration: 0.5, delay: 0.35, ease: 'power2.out' });
    if ($$('.stat-card').length) gsap.from('.stat-card', { y: 16, opacity: 0, duration: 0.55, delay: 0.28, stagger: 0.07, ease: 'power2.out', clearProps: 'opacity,transform' });
    animateCounters();
  }

  function initRevealAnimations() {
    if (!gsapReady || REDUCED || !gsap || !ScrollTrigger) return;
    $$('#rulesContainer .section-block').forEach((sec) => {
      try {
        gsap.from(sec, {
          opacity: 0,
          y: 18,
          duration: 0.55,
          ease: 'power2.out',
          clearProps: 'opacity,transform',
          scrollTrigger: { trigger: sec, start: 'top 98%', once: true },
        });
      } catch (_) {}
    });
  }

  function scrollToEl(el, offset = 92, smooth = true) {
    if (!el) return;
    const y = Math.max(0, el.getBoundingClientRect().top + window.scrollY - offset);
    if (smooth && gsapReady && ScrollToPlugin && !REDUCED) {
      gsap.to(window, { duration: 0.65, ease: 'power3.inOut', scrollTo: { y, autoKill: false } });
    } else {
      window.scrollTo({ top: y, behavior: smooth && !REDUCED ? 'smooth' : 'auto' });
    }
  }

  /* ------------------------------------------------------------------ toasts & modals */
  function toast(message, type = 'info', timeout = 3600) {
    const host = $('#toasts');
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'error' ? ' error' : type === 'success' ? ' success' : '');
    el.textContent = message;
    host.appendChild(el);
    if (gsapReady && gsap && !REDUCED) {
      gsap.from(el, { opacity: 0, y: 10, scale: 0.97, duration: 0.25, ease: 'power2.out' });
    }
    setTimeout(() => {
      if (gsapReady && gsap && !REDUCED) {
        gsap.to(el, { opacity: 0, y: 6, duration: 0.2, ease: 'power1.in', onComplete: () => el.remove() });
      } else {
        el.remove();
      }
    }, timeout);
  }

  function showFormError(el, message) {
    if (!el) return;
    if (message) {
      el.textContent = message;
      el.classList.add('show');
    } else {
      el.textContent = '';
      el.classList.remove('show');
    }
  }

  function openModal(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    state.lastFocusedBeforeModal = document.activeElement;
    modal.hidden = false;
    requestAnimationFrame(() => modal.classList.add('open'));
    document.body.classList.add('modal-open');
    setTimeout(() => {
      const focusable = modal.querySelector('input:not([type="hidden"]):not([disabled]), select, textarea, button');
      if (focusable) focusable.focus({ preventScroll: true });
    }, 60);
  }

  function closeModal(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    modal.classList.remove('open');
    setTimeout(() => {
      modal.hidden = true;
      if (!document.querySelector('.modal-backdrop.open')) {
        document.body.classList.remove('modal-open');
      }
      if (state.lastFocusedBeforeModal && state.lastFocusedBeforeModal.focus) {
        try { state.lastFocusedBeforeModal.focus({ preventScroll: true }); } catch (_) {}
      }
    }, 180);
  }

  function closeTopModal() {
    const open = $$('.modal-backdrop.open');
    if (!open.length) return false;
    const top = open[open.length - 1];
    if (top.id === 'confirmModal') {
      state.confirmAction = null;
    }
    closeModal(top.id);
    return true;
  }

  function confirmDialog(title, text, okLabel, onOk) {
    $('#confirmTitle').textContent = title || 'Подтвердите действие';
    $('#confirmText').textContent = text || '';
    $('#confirmOk').textContent = okLabel || 'Удалить';
    state.confirmAction = onOk;
    openModal('confirmModal');
  }

  /* ------------------------------------------------------------------ auth helpers */
  const role = () => (state.profile ? state.profile.role : null);
  const isLoggedIn = () => !!(state.profile && state.profile.is_active);
  const canEdit = () => ['editor', 'owner'].includes(role());
  const canAddReprimand = () => ['admin', 'editor', 'owner'].includes(role());
  const isOwner = () => role() === 'owner';

  function updateBodyClasses() {
    document.body.classList.toggle('can-edit', isLoggedIn() && canEdit());
    document.body.classList.toggle('can-admin', isLoggedIn() && canAddReprimand());
    document.body.classList.toggle('can-owner', isLoggedIn() && isOwner());
  }

  function updateAuthUI() {
    updateBodyClasses();
    const area = $('#authArea');
    if (!area) return;
    if (isLoggedIn()) {
      const p = state.profile;
      area.innerHTML = `
        <div class="user-chip" title="${esc(p.display_name || p.login)} · ${esc(ROLE_LABELS[p.role] || p.role)}">
          <span class="user-avatar">${esc(initials(p.display_name || p.login))}</span>
          <span class="user-meta">
            <span class="user-name">${esc(p.display_name || p.login)}</span>
            <span class="user-role">${esc(ROLE_LABELS[p.role] || p.role)}</span>
          </span>
        </div>
        <button class="btn btn-outline owner-only" id="accountsBtn" type="button" title="Аккаунты">
          ${ICON.users}<span>Аккаунты</span>
        </button>
        <button class="btn btn-ghost" id="logoutBtn" type="button" title="Выйти">
          ${ICON.logout}<span class="logout-label">Выйти</span>
        </button>`;
      const accBtn = $('#accountsBtn');
      if (accBtn) accBtn.addEventListener('click', openAccountsModal);
      const logoutBtn = $('#logoutBtn');
      if (logoutBtn) logoutBtn.addEventListener('click', logout);
    } else {
      area.innerHTML = `
        <button class="btn btn-outline" id="loginBtn" type="button">
          ${ICON.login}<span>Войти</span>
        </button>`;
      const loginBtn = $('#loginBtn');
      if (loginBtn) loginBtn.addEventListener('click', openLoginModal);
    }
  }

  function readCachedProfile(userId) {
    try {
      const raw = localStorage.getItem(PROFILE_CACHE_KEY);
      if (!raw) return null;
      const p = JSON.parse(raw);
      if (!p || String(p.id) !== String(userId) || !p.is_active) return null;
      if (!['admin', 'editor', 'owner'].includes(p.role)) return null;
      return { id: p.id, login: p.login, display_name: p.display_name, role: p.role, is_active: true };
    } catch (_) {
      return null;
    }
  }

  function saveCachedProfile(profile) {
    if (!profile) return;
    try {
      localStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify({
        id: profile.id,
        login: profile.login,
        display_name: profile.display_name,
        role: profile.role,
        is_active: profile.is_active !== false,
      }));
    } catch (_) {}
  }

  function clearCachedProfile() {
    try { localStorage.removeItem(PROFILE_CACHE_KEY); } catch (_) {}
  }

  function clearProfile() {
    state.profile = null;
    state.session = null;
    clearCachedProfile();
    updateAuthUI();
  }

  async function fetchProfile(userId) {
    if (!sb) return false;
    let result = null;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const { data, error } = await withTimeout(
          sb
            .from('profiles')
            .select('id, login, display_name, role, is_active')
            .eq('id', userId)
            .maybeSingle(),
          20000,
          'Сервер данных не отвечает. Попробуйте ещё раз.'
        );
        if (error) throw new Error(error.message || 'Ошибка загрузки профиля');
        result = data;
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 900));
      }
    }
    if (lastError) throw lastError;
    if (!result) return false;
    if (!result.is_active) return false;
    state.profile = result;
    saveCachedProfile(result);
    return true;
  }

  function openLoginModal() {
    if (!sb) {
      toast('Авторизация не подключена: не настроены Supabase URL и anon key.', 'error', 5000);
      return;
    }
    showFormError($('#loginError'), '');
    showFormError($('#bootstrapError'), '');
    const loginForm = $('#loginForm');
    const bootForm = $('#bootstrapForm');
    const title = $('#loginTitle');
    const sub = $('#loginSub');
    if (state.needsBootstrap) {
      loginForm.classList.add('hidden');
      bootForm.classList.remove('hidden');
      title.textContent = 'Первый запуск';
      sub.textContent = 'Создайте аккаунт владельца — он сможет управлять остальными аккаунтами.';
    } else {
      bootForm.classList.add('hidden');
      loginForm.classList.remove('hidden');
      title.textContent = 'Вход в панель';
      sub.textContent = 'Введите логин и пароль, чтобы редактировать материалы.';
      const loginInput = $('#loginInput');
      const passwordInput = $('#passwordInput');
      if (loginInput) loginInput.value = '';
      if (passwordInput) passwordInput.value = '';
      const err = $('#loginError');
      if (err) err.classList.remove('show');
    }
    openModal('loginModal');
  }

  async function doLogin(login, password) {
    const cleanLogin = String(login || '').trim().toLowerCase();
    if (!cleanLogin || !password) throw new Error('Введите логин и пароль');
    const { data, error } = await withTimeout(
      sb.auth.signInWithPassword({
        email: `${cleanLogin}@${INTERNAL_DOMAIN}`,
        password: String(password),
      }),
      32000,
      'Сервер авторизации не отвечает. Проверьте соединение и попробуйте ещё раз.'
    );
    if (error) {
      const errMsg = String(error.message || '');
      const status = Number(error.status || 0);
      const isNetwork = error.name === 'AuthRetryableFetchError' || status === 0 || status >= 500 || /fetch|network|abort|timeout/i.test(errMsg);
      throw new Error(isNetwork
        ? 'Сервер авторизации не отвечает. Проверьте соединение и попробуйте ещё раз.'
        : 'Неверный логин или пароль');
    }
    if (!data || !data.session) throw new Error('Неверный логин или пароль');
    state.session = data.session;
    let ok = false;
    try {
      ok = await fetchProfile(data.session.user.id);
    } catch (err) {
      // Auth succeeded — keep the session and cached login for auto-login; show the error.
      state.session = data.session;
      state.profile = null;
      updateAuthUI();
      throw new Error('Вход выполнен, но профиль не загрузился из-за связи. Обновите страницу — вход сохранится автоматически.');
    }
    if (!ok) {
      await sb.auth.signOut().catch(() => {});
      clearCachedProfile();
      state.session = null;
      state.profile = null;
      throw new Error('Аккаунт отключён или профиль не найден');
    }
    updateAuthUI();
  }

  async function logout() {
    if (!sb) return;
    try { await withTimeout(sb.auth.signOut(), 8000, 'timeout'); } catch (_) {}
    clearProfile();
    toast('Вы вышли из аккаунта');
    await loadRemoteData({ silent: true });
  }

  async function invokeAdminUsers(body) {
    if (!sb) throw new Error('Supabase не настроен');
    const { data, error } = await withTimeout(
      sb.functions.invoke('admin-users', { body }),
      20000,
      'Сервер не отвечает. Попробуйте ещё раз.'
    );
    if (error) {
      let message = error.message || 'Ошибка серверной функции';
      try {
        if (error.context && typeof error.context.json === 'function') {
          const payload = await error.context.json();
          if (payload && payload.error) message = payload.error;
        }
      } catch (_) {}
      throw new Error(message);
    }
    if (data && data.error) throw new Error(data.error);
    return data;
  }

  /* ------------------------------------------------------------------ data loading */
  function normalizeSections(secs, rules) {
    const map = new Map();
    (secs || [])
      .slice()
      .sort((a, b) => (a.number - b.number) || (a.id - b.id))
      .forEach((s) => map.set(s.id, { id: s.id, number: s.number, title: s.title, rules: [] }));
    (rules || [])
      .slice()
      .sort((a, b) => ((a.sort_order || 0) - (b.sort_order || 0)) || (a.id - b.id))
      .forEach((r) => {
        const sec = map.get(r.section_id);
        if (!sec) return;
        sec.rules.push({
          id: r.id,
          num: r.num,
          text: r.text,
          sanction: r.sanction || '',
          notes: Array.isArray(r.notes) ? r.notes : [],
          sort_order: r.sort_order || 0,
        });
      });
    return Array.from(map.values());
  }

  async function fetchReprimandsData() {
    const base = 'id, admin_name, kind, reason, evidence_url, issued_by, issued_on, created_by, created_at';
    let res = await sb
      .from('reprimands')
      .select(base + ', creator:profiles!reprimands_created_by_fkey(display_name, login)')
      .order('issued_on', { ascending: false })
      .order('id', { ascending: false });
    if (res.error) {
      res = await sb.from('reprimands').select(base).order('issued_on', { ascending: false }).order('id', { ascending: false });
    }
    if (res.error) throw res.error;
    return (res.data || []).map((r) => ({
      id: r.id,
      admin_name: r.admin_name,
      kind: r.kind,
      reason: r.reason,
      evidence_url: r.evidence_url || '',
      issued_by: r.issued_by,
      issued_on: r.issued_on,
      created_by: r.created_by,
      created_at: r.created_at,
      creator_name: r.creator ? (r.creator.display_name || r.creator.login) : '',
    }));
  }

  async function fetchCoreData() {
    const [secRes, ruleRes, memoRes] = await withTimeout(
      Promise.all([
        sb.from('sections').select('id, number, title').order('number'),
        sb.from('rules').select('id, section_id, num, text, sanction, notes, sort_order').order('sort_order').order('id'),
        sb.from('memos').select('id, title, category, content, sort_order, is_published, updated_at').order('sort_order').order('id'),
      ]),
      22000,
      'Сервер данных не отвечает'
    );
    if (secRes.error) throw secRes.error;
    if (ruleRes.error) throw ruleRes.error;
    if (memoRes.error) throw memoRes.error;
    state.sections = normalizeSections(secRes.data || [], ruleRes.data || []);
    state.memos = (memoRes.data || []).map((m) => ({
      id: m.id,
      title: m.title,
      category: m.category || '',
      content: m.content || '',
      sort_order: m.sort_order || 0,
      is_published: m.is_published !== false,
      updated_at: m.updated_at,
    }));
  }

  async function loadRemoteData({ silent = false } = {}) {
    if (!sb) return false;
    try {
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await fetchCoreData();
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 700));
        }
      }
      if (lastError) throw lastError;
      state.dataSource = 'supabase';
      try {
        state.reprimands = await withTimeout(fetchReprimandsData(), 16000, 'timeout');
      } catch (err) {
        console.warn('Reprimands load failed:', err);
      }
      renderAll();
      return true;
    } catch (err) {
      console.warn('Remote data load failed:', err);
      if (!silent) toast('Не удалось загрузить данные с сервера — показана резервная версия.', 'error', 5000);
      if (state.dataSource !== 'supabase') state.dataSource = 'static';
      return false;
    }
  }

  /* ------------------------------------------------------------------ TOC */
  function renderTOC() {
    const toc = $('#tocList');
    if (!toc) return;
    toc.innerHTML = state.sections
      .map((sec) => `
        <a class="toc-link" href="#sec-${sec.number}" data-sec="${sec.number}" title="${esc(sec.title)}">
          <span class="toc-num">${pad2(sec.number)}</span>
          <span class="toc-title">${esc(sec.title)}</span>
          <span class="toc-count">${sec.rules.length}</span>
        </a>`)
      .join('');
    const meta = $('#tocMeta');
    if (meta) meta.textContent = String(state.sections.length);
    toc.querySelectorAll('.toc-link').forEach((link) => {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        goToSection(Number(link.dataset.sec));
      });
    });
  }

  function setActiveToc(num) {
    $$('.toc-link').forEach((link) => link.classList.toggle('active', Number(link.dataset.sec) === num));
  }

  function goToSection(num) {
    const block = document.querySelector(`.section-block[data-section="${num}"]`);
    if (!block) return;
    if (block.classList.contains('hidden')) {
      applyRulesFilter('', { focus: false });
    }
    requestAnimationFrame(() => {
      scrollToEl(block, 92, true);
      setActiveToc(num);
    });
  }

  /* ------------------------------------------------------------------ RULES rendering */
  function paintRuleRef(ref, query) {
    const rule = ref.rule;
    const q = String(query || '').trim();
    ref.textEl.innerHTML = q ? highlight(rule.text, q) : esc(rule.text);
    const notes = rule.notes || [];
    if (notes.length) {
      ref.notesEl.innerHTML = notes
        .map((n) => `<div class="rule-note"><span class="note-arrow">↳</span>${q ? highlight(n, q) : esc(n)}</div>`)
        .join('');
      ref.notesEl.classList.remove('hidden');
    } else {
      ref.notesEl.innerHTML = '';
      ref.notesEl.classList.add('hidden');
    }
    const san = String(rule.sanction || '').trim();
    if (san) {
      ref.sanEl.innerHTML = q ? highlight(san, q) : esc(san);
    } else {
      ref.sanEl.textContent = '—';
    }
  }

  function renderRules() {
    const cont = $('#rulesContainer');
    if (!cont) return;
    cont.innerHTML = '';
    state.ruleRefs = [];
    if (!state.sections.length) {
      cont.innerHTML = '';
      return;
    }
    state.sections.forEach((sec) => {
      const block = document.createElement('section');
      block.className = 'section-block';
      block.id = `sec-${sec.number}`;
      block.dataset.section = String(sec.number);

      const head = document.createElement('div');
      head.className = 'section-head';
      head.innerHTML = `
        <div class="section-num">${pad2(sec.number)}</div>
        <div class="section-info">
          <h3 class="section-title">${esc(sec.title)}</h3>
          <div class="section-meta">
            <span>${esc(ruleRange(sec))}</span>
            <span class="meta-dot"></span>
            <span>${sec.rules.length} ${plural(sec.rules.length, 'правило', 'правила', 'правил')}</span>
            <span class="section-filter-note hidden"></span>
          </div>
        </div>
        <div class="section-actions">
          <button class="icon-btn editor-only" data-action="edit-section" data-section="${sec.number}" title="Переименовать раздел" aria-label="Переименовать раздел" type="button">${ICON.edit}</button>
          <button class="icon-btn danger editor-only" data-action="delete-section" data-section="${sec.number}" title="Удалить раздел" aria-label="Удалить раздел" type="button">${ICON.trash}</button>
          <button class="btn btn-outline btn-sm editor-only" data-action="add-rule" data-section="${sec.number}" type="button">${ICON.plus}Пункт</button>
        </div>`;
      block.appendChild(head);

      const list = document.createElement('div');
      list.className = 'rules-list';

      if (!sec.rules.length) {
        const empty = document.createElement('div');
        empty.className = 'rule-card';
        empty.innerHTML = '<div class="rule-num">—</div><div class="rule-body"><div class="rule-text muted">В этом разделе пока нет пунктов.</div></div><div class="rule-side"></div>';
        list.appendChild(empty);
      }

      sec.rules.forEach((rule) => {
        const card = document.createElement('article');
        card.className = 'rule-card';
        card.id = ruleAnchor(rule.num);
        card.dataset.num = rule.num;
        if (rule.id != null) card.dataset.ruleId = String(rule.id);
        const sev = severity(rule.sanction);
        card.innerHTML = `
          <div class="rule-num">${esc(rule.num)}</div>
          <div class="rule-body">
            <div class="rule-text"></div>
            <div class="rule-notes hidden"></div>
          </div>
          <div class="rule-side">
            <span class="sanction ${sev.cls}"></span>
            <div class="rule-actions">
              <button class="icon-btn" data-action="copy-link" data-num="${esc(rule.num)}" title="Скопировать ссылку на пункт" aria-label="Скопировать ссылку на пункт" type="button">${ICON.link}</button>
              <button class="icon-btn editor-only" data-action="edit-rule" data-section="${sec.number}" data-rule="${rule.id ?? ''}" data-num="${esc(rule.num)}" title="Редактировать пункт" aria-label="Редактировать пункт" type="button">${ICON.edit}</button>
              <button class="icon-btn danger editor-only" data-action="delete-rule" data-section="${sec.number}" data-rule="${rule.id ?? ''}" data-num="${esc(rule.num)}" title="Удалить пункт" aria-label="Удалить пункт" type="button">${ICON.trash}</button>
            </div>
          </div>`;
        list.appendChild(card);
        const ref = {
          rule,
          sec,
          block,
          card,
          textEl: card.querySelector('.rule-text'),
          notesEl: card.querySelector('.rule-notes'),
          sanEl: card.querySelector('.sanction'),
          searchText: norm([rule.num, rule.text, rule.sanction, ...(rule.notes || [])].join(' ')),
        };
        state.ruleRefs.push(ref);
        paintRuleRef(ref, '');
      });

      block.appendChild(list);
      cont.appendChild(block);
    });
    applyRulesFilter(state.search, { refresh: true });
  }

  function applyRulesFilter(query, opts = {}) {
    const raw = String(query ?? '');
    state.search = raw;
    const q = norm(raw);
    const input = $('#ruleSearch');
    if (input && input.value !== raw && opts.syncInput !== false) input.value = raw;
    const clearBtn = $('#ruleSearchClear');
    if (clearBtn) clearBtn.hidden = !raw;

    let total = 0;
    const counts = new Map();
    state.ruleRefs.forEach((ref) => {
      const match = !q || ref.searchText.includes(q);
      ref.card.classList.toggle('hidden', !match);
      paintRuleRef(ref, match ? raw : '');
      if (match) {
        total += 1;
        counts.set(ref.sec.number, (counts.get(ref.sec.number) || 0) + 1);
      }
    });
    state.sections.forEach((sec) => {
      const count = counts.get(sec.number) || 0;
      const block = document.querySelector(`.section-block[data-section="${sec.number}"]`);
      if (block) {
        block.classList.toggle('hidden', !!q && count === 0);
        const note = block.querySelector('.section-filter-note');
        if (note) {
          note.textContent = q ? `Найдено: ${count} из ${sec.rules.length}` : '';
          note.classList.toggle('hidden', !q);
        }
      }
      const link = document.querySelector(`.toc-link[data-sec="${sec.number}"]`);
      if (link) link.classList.toggle('dimmed', !!q && count === 0);
    });

    const countEl = $('#searchCount');
    if (countEl) countEl.textContent = q ? `Найдено: ${total} из ${state.ruleRefs.length}` : '';
    const emptyEl = $('#rulesEmpty');
    if (emptyEl) emptyEl.classList.toggle('hidden', !(q && total === 0));
    if (opts.focus && input) input.focus();
    if (opts.refresh !== false) refreshScrollTriggers();
  }

  /* ------------------------------------------------------------------ MEMOS */
  function renderMemoContent(content) {
    const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let inList = false;
    const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
    const inline = (line) => esc(line).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    lines.forEach((raw) => {
      const line = raw.trimEnd();
      const trimmed = line.trim();
      if (!trimmed) { closeList(); return; }
      if (/^#{1,3}\s+/.test(trimmed)) {
        closeList();
        out.push(`<h4>${inline(trimmed.replace(/^#{1,3}\s+/, ''))}</h4>`);
        return;
      }
      if (/^[-*•]\s+/.test(trimmed)) {
        if (!inList) { out.push('<ul>'); inList = true; }
        out.push(`<li>${inline(trimmed.replace(/^[-*•]\s+/, ''))}</li>`);
        return;
      }
      closeList();
      out.push(`<p>${inline(trimmed)}</p>`);
    });
    closeList();
    return out.join('');
  }

  function renderMemos() {
    const cont = $('#memosContainer');
    const empty = $('#memosEmpty');
    const emptyTitle = $('#memosEmptyTitle');
    const emptyText = $('#memosEmptyText');
    const countEl = $('#memoCount');
    if (!cont) return;
    const q = norm(state.memoSearch);
    const filtered = state.memos.filter((m) => {
      if (!q) return true;
      return norm([m.title, m.category, m.content].join(' ')).includes(q);
    });
    const clearBtn = $('#memoSearchClear');
    if (clearBtn) clearBtn.hidden = !state.memoSearch;
    if (countEl) {
      if (q) countEl.textContent = `Найдено: ${filtered.length} из ${state.memos.length}`;
      else countEl.textContent = state.memos.length ? `${state.memos.length} ${plural(state.memos.length, 'памятка', 'памятки', 'памяток')}` : '';
    }
    state.memoRefs = [];
    cont.innerHTML = filtered
      .map((m) => `
        <article class="memo-card" data-memo-id="${m.id}">
          <div class="memo-top">
            <span class="memo-cat">${esc(m.category || 'Без категории')}</span>
            ${m.is_published === false ? '<span class="memo-hidden-badge editor-only">Скрыта</span>' : ''}
          </div>
          <h3 class="memo-title">${esc(m.title)}</h3>
          <div class="memo-content">${renderMemoContent(m.content)}</div>
          <div class="memo-foot">
            <span>${m.updated_at ? 'Обновлено: ' + esc(formatDate(m.updated_at)) : 'Памятка'}</span>
            <div class="memo-actions">
              <button class="icon-btn editor-only" data-action="edit-memo" data-id="${m.id}" data-memo-title="${esc(m.title)}" title="Редактировать памятку" aria-label="Редактировать памятку" type="button">${ICON.edit}</button>
              <button class="icon-btn danger editor-only" data-action="delete-memo" data-id="${m.id}" data-memo-title="${esc(m.title)}" title="Удалить памятку" aria-label="Удалить памятку" type="button">${ICON.trash}</button>
            </div>
          </div>
        </article>`)
      .join('');

    if (empty) {
      if (!filtered.length) {
        empty.classList.remove('hidden');
        if (state.memos.length === 0) {
          emptyTitle.textContent = 'Памяток пока нет';
          emptyText.textContent = 'Редакторы могут добавить первую памятку после входа.';
        } else {
          emptyTitle.textContent = 'Ничего не найдено';
          emptyText.textContent = 'Попробуйте изменить запрос или очистите поиск.';
        }
      } else {
        empty.classList.add('hidden');
      }
    }
  }

  /* ------------------------------------------------------------------ REPRIMANDS */
  function renderReprimands() {
    const listEl = $('#reprimandsList');
    const emptyEl = $('#reprimandsEmpty');
    const statsEl = $('#repStats');
    if (!listEl || !statsEl) return;
    const all = state.reprimands || [];
    const stats = { warning: 0, reprimand: 0, strict: 0 };
    all.forEach((r) => { if (stats[r.kind] != null) stats[r.kind] += 1; });
    statsEl.innerHTML = `
      <div class="stat-pill"><b>${all.length}</b><span>всего записей</span></div>
      <div class="stat-pill is-warn"><b>${stats.warning}</b><span>предупреждений</span></div>
      <div class="stat-pill is-rep"><b>${stats.reprimand}</b><span>выговоров</span></div>
      <div class="stat-pill is-strict"><b>${stats.strict}</b><span>строгих выговоров</span></div>`;

    const q = norm(state.repSearch);
    const filtered = all.filter((r) => {
      if (state.repKind !== 'all' && r.kind !== state.repKind) return false;
      if (!q) return true;
      return norm([r.admin_name, r.reason, r.issued_by, r.creator_name, (KIND_META[r.kind] || {}).label].join(' ')).includes(q);
    });

    const clearBtn = $('#repSearchClear');
    if (clearBtn) clearBtn.hidden = !state.repSearch;

    listEl.innerHTML = filtered
      .map((r) => {
        const meta = KIND_META[r.kind] || { label: r.kind, cls: 'sev-none' };
        const url = safeExternalUrl(r.evidence_url);
        return `
        <article class="rep-card" data-rep-id="${r.id}">
          <div class="rep-date">
            <b>${esc(formatDate(r.issued_on))}</b>
            <span>дата</span>
          </div>
          <div class="rep-main">
            <div class="rep-top">
              <span class="rep-admin">${esc(r.admin_name)}</span>
              <span class="sanction ${meta.cls}">${esc(meta.label)}</span>
            </div>
            <p class="rep-reason">${esc(r.reason)}</p>
            <div class="rep-meta">
              <span>Выдал: <b>${esc(r.issued_by || '—')}</b></span>
              ${r.creator_name ? `<span>Добавил: <b>${esc(r.creator_name)}</b></span>` : ''}
              ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Доказательство ↗</a>` : ''}
            </div>
          </div>
          <div class="rep-actions">
            <button class="icon-btn danger editor-only" data-action="delete-reprimand" data-id="${r.id}" title="Удалить запись" aria-label="Удалить запись" type="button">${ICON.trash}</button>
          </div>
        </article>`;
      })
      .join('');

    if (emptyEl) {
      if (!filtered.length) {
        emptyEl.classList.remove('hidden');
        const t = $('#reprimandsEmptyTitle');
        const p = $('#reprimandsEmptyText');
        if (!all.length) {
          t.textContent = 'Записей пока нет';
          p.textContent = isLoggedIn() ? 'Нажмите «Добавить выговор», чтобы внести первую запись.' : 'Администраторы могут добавить первую запись после входа.';
        } else {
          t.textContent = 'Ничего не найдено';
          p.textContent = 'Попробуйте изменить запрос или выбрать другой тип.';
        }
      } else {
        emptyEl.classList.add('hidden');
      }
    }
  }

  /* ------------------------------------------------------------------ CHEAT */
  function renderCheat() {
    const grid = $('#cheatGrid');
    if (!grid) return;
    grid.innerHTML = (state.cheat || [])
      .map((card) => {
        const firstRef = (String(card.cite || '').match(/\d+\.\d+/g) || [])[0];
        const cite = firstRef
          ? `<a class="cheat-cite" href="#${ruleAnchor(firstRef)}" data-rule-link="${ruleAnchor(firstRef)}">${esc(card.cite)}</a>`
          : `<span class="cheat-cite">${esc(card.cite || '')}</span>`;
        return `
          <article class="cheat-card" data-tone="${esc(card.tone || 'blue')}">
            <div class="cheat-head">
              <span class="cheat-title">${esc(card.title)}</span>
              ${cite}
            </div>
            <ul class="cheat-list">
              ${(card.lines || []).map((line) => `<li>${esc(line)}</li>`).join('')}
            </ul>
          </article>`;
      })
      .join('');
  }

  /* ------------------------------------------------------------------ hero stats */
  function computeStats() {
    let rules = 0;
    let sanctions = 0;
    let notes = 0;
    state.sections.forEach((s) => {
      rules += s.rules.length;
      s.rules.forEach((r) => {
        if (String(r.sanction || '').trim()) sanctions += 1;
        notes += (r.notes || []).length;
      });
    });
    return { sections: state.sections.length, rules, sanctions, notes };
  }

  function updateHeroStats() {
    const st = computeStats();
    const values = [st.sections, st.rules, st.sanctions, st.notes];
    $$('#heroStats .stat-value').forEach((el, i) => {
      if (values[i] == null) return;
      el.dataset.count = String(values[i]);
      el.textContent = String(values[i]);
    });
  }

  function renderAll() {
    renderTOC();
    renderRules();
    renderMemos();
    renderReprimands();
    updateHeroStats();
    initScrollSpy();
    if (state.tab === 'cheat') animateCards('#cheatGrid .cheat-card');
  }

  /* ------------------------------------------------------------------ scroll spy */
  function initScrollSpy() {
    if (state.spyTriggers && state.spyTriggers.length) {
      state.spyTriggers.forEach((t) => { try { t.kill(); } catch (_) {} });
      state.spyTriggers = [];
    }
    const blocks = $$('#rulesContainer .section-block');
    if (!blocks.length) return;
    if (ScrollTrigger && gsapReady) {
      blocks.forEach((block) => {
        try {
          const st = ScrollTrigger.create({
            trigger: block,
            start: 'top 130px',
            end: 'bottom 130px',
            onToggle: (self) => { if (self.isActive) setActiveToc(Number(block.dataset.section)); },
          });
          state.spyTriggers.push(st);
        } catch (_) {}
      });
      refreshScrollTriggers();
    } else {
      // simple fallback: active section by scroll position
      window.removeEventListener('scroll', scrollSpyFallback);
      window.addEventListener('scroll', scrollSpyFallback, { passive: true });
      scrollSpyFallback();
    }
  }

  function scrollSpyFallback() {
    if (state.tab !== 'regulation') return;
    const blocks = $$('#rulesContainer .section-block:not(.hidden)');
    let current = null;
    for (const block of blocks) {
      const rect = block.getBoundingClientRect();
      if (rect.top <= 140) current = block;
      else break;
    }
    if (current) setActiveToc(Number(current.dataset.section));
  }

  /* ------------------------------------------------------------------ generic entity form */
  function fieldControl(f) {
    const id = `ff_${f.name}`;
    const val = f.value ?? '';
    if (f.type === 'textarea') {
      return `<textarea class="textarea" id="${id}" name="${esc(f.name)}" placeholder="${esc(f.placeholder || '')}" ${f.required ? 'required' : ''}>${esc(val)}</textarea>`;
    }
    if (f.type === 'select') {
      return `<select class="select" id="${id}" name="${esc(f.name)}" ${f.required ? 'required' : ''}>
        ${(f.options || []).map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(val) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}
      </select>`;
    }
    if (f.type === 'checkbox') {
      return `<label class="form-row-inline"><input type="checkbox" id="${id}" name="${esc(f.name)}" ${val ? 'checked' : ''}><span>${esc(f.text || f.label || '')}</span></label>`;
    }
    const list = f.datalist && f.datalist.length
      ? `<datalist id="${id}_list">${f.datalist.map((x) => `<option value="${esc(x)}"></option>`).join('')}</datalist>`
      : '';
    return `<input class="input" id="${id}" name="${esc(f.name)}" type="${esc(f.type || 'text')}" value="${esc(val)}" placeholder="${esc(f.placeholder || '')}" ${f.datalist && f.datalist.length ? `list="${id}_list"` : ''} ${f.required ? 'required' : ''} ${f.autocomplete ? `autocomplete="${esc(f.autocomplete)}"` : ''} ${f.min != null ? `min="${esc(f.min)}"` : ''} ${f.step != null ? `step="${esc(f.step)}"` : ''} ${f.minlength ? `minlength="${esc(f.minlength)}"` : ''}>${list}`;
  }

  function fieldHtml(f) {
    if (f.type === 'checkbox') {
      return `<div class="field">${fieldControl(f)}${f.hint ? `<p class="form-hint">${esc(f.hint)}</p>` : ''}</div>`;
    }
    return `<div class="field">
      <label for="ff_${esc(f.name)}">${esc(f.label)}</label>
      ${fieldControl(f)}
      ${f.hint ? `<p class="form-hint">${esc(f.hint)}</p>` : ''}
    </div>`;
  }

  function fieldsHtml(fields) {
    return fields
      .map((item) => {
        if (Array.isArray(item)) {
          return `<div class="form-row">${item.map(fieldHtml).join('')}</div>`;
        }
        return fieldHtml(item);
      })
      .join('');
  }

  function flattenFields(fields) {
    const flat = [];
    fields.forEach((item) => {
      if (Array.isArray(item)) item.forEach((f) => flat.push(f));
      else flat.push(item);
    });
    return flat;
  }

  function collectFormData() {
    const data = {};
    state.formFields.forEach((f) => {
      const el = document.getElementById(`ff_${f.name}`);
      if (!el) return;
      if (f.type === 'checkbox') data[f.name] = !!el.checked;
      else data[f.name] = String(el.value ?? '').trim();
    });
    return data;
  }

  function openFormModal({ title, sub, fields, submitText, onSubmit, wide = false }) {
    state.formFields = flattenFields(fields);
    state.entitySubmit = onSubmit;
    $('#formTitle').textContent = title;
    $('#formSub').textContent = sub || '';
    $('#formSub').style.display = sub ? '' : 'none';
    $('#formFields').innerHTML = fieldsHtml(fields);
    $('#formSubmit').textContent = submitText || 'Сохранить';
    $('#formModalDialog').classList.toggle('modal-wide', !!wide);
    showFormError($('#formError'), '');
    openModal('formModal');
  }

  async function onEntitySubmit(e) {
    e.preventDefault();
    if (!state.entitySubmit) return;
    const errEl = $('#formError');
    showFormError(errEl, '');
    const submitBtn = $('#formSubmit');
    submitBtn.disabled = true;
    submitBtn.classList.add('loading');
    try {
      const data = collectFormData();
      await state.entitySubmit(data);
      closeModal('formModal');
    } catch (err) {
      showFormError(errEl, err && err.message ? err.message : String(err));
    } finally {
      submitBtn.disabled = false;
      submitBtn.classList.remove('loading');
    }
  }

  /* ------------------------------------------------------------------ rule / section actions */
  function assertBackend() {
    if (!sb || !isLoggedIn()) throw new Error('Требуется вход');
    if (state.dataSource !== 'supabase') {
      throw new Error('Нет связи с базой данных. Обновите страницу и попробуйте снова.');
    }
  }

  async function ensureReady() {
    if (!sb || !isLoggedIn()) {
      toast('Требуется вход', 'error');
      return false;
    }
    if (state.dataSource === 'supabase') return true;
    toast('Подключаемся к базе данных…', 'info', 1600);
    const ok = await loadRemoteData({ silent: true });
    if (!ok || state.dataSource !== 'supabase') {
      toast('Не удалось подключиться к базе данных. Проверьте соединение и обновите страницу.', 'error', 5000);
      return false;
    }
    return true;
  }

  function findSection(num) {
    return state.sections.find((s) => s.number === Number(num));
  }

  function findRule(sectionNum, ruleId, ruleNum) {
    const sec = findSection(sectionNum);
    if (!sec) return { sec: null, rule: null };
    let rule = sec.rules.find((r) => String(r.id) === String(ruleId)) || null;
    if (!rule && ruleNum) rule = sec.rules.find((r) => r.num === ruleNum) || null;
    return { sec, rule };
  }

  function flashRule(num) {
    const el = document.getElementById(ruleAnchor(num));
    if (!el) return;
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 2400);
  }

  function existingSanctions() {
    const set = new Set(['Предупреждение', 'Выговор', 'Предупреждение / выговор', 'Выговор / понижение / снятие', 'Предупреждение / выговор / понижение / снятие', 'Снятие + ЧС + BAN', 'Понижение / снятие']);
    state.sections.forEach((s) => s.rules.forEach((r) => { if (r.sanction) set.add(r.sanction); }));
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'ru'));
  }

  function openRuleModal(mode, sectionNum, ruleId, ruleNum) {
    const { sec, rule } = mode === 'edit' ? findRule(sectionNum, ruleId, ruleNum) : { sec: findSection(sectionNum), rule: null };
    if (mode === 'edit' && (!sec || !rule)) { toast('Пункт не найден', 'error'); return; }
    if (!sec) { toast('Раздел не найден', 'error'); return; }
    if (sec.id == null) { toast('Данные ещё не загружены с сервера. Попробуйте ещё раз.', 'error'); return; }
    const sectionOptions = state.sections.map((s) => ({ value: s.id, label: `${pad2(s.number)} · ${s.title}` }));
    const fields = [
      [
        { name: 'section_id', label: 'Раздел', type: 'select', value: sec.id, options: sectionOptions, required: true },
        { name: 'num', label: 'Номер пункта', type: 'text', value: rule ? rule.num : '', placeholder: '1.30', required: true },
      ],
      { name: 'text', label: 'Текст пункта', type: 'textarea', value: rule ? rule.text : '', placeholder: 'Сформулируйте правило…', required: true },
      [
        { name: 'sanction', label: 'Взыскание', type: 'text', value: rule ? rule.sanction : '', placeholder: 'Например: Предупреждение / выговор', datalist: existingSanctions(), hint: 'Оставьте пустым, если взыскание не предусмотрено.' },
        { name: 'notes', label: 'Примечания', type: 'textarea', value: rule ? (rule.notes || []).join('\n') : '', placeholder: 'Каждое примечание — с новой строки', hint: 'Например: «Исключение: …» или «Пример: …».' },
      ],
    ];
    openFormModal({
      title: mode === 'edit' ? `Редактировать пункт ${rule.num}` : 'Новый пункт',
      sub: mode === 'edit' ? 'Изменения сразу появятся на сайте.' : `Раздел ${pad2(sec.number)} · ${sec.title}`,
      fields,
      submitText: mode === 'edit' ? 'Сохранить изменения' : 'Добавить пункт',
      onSubmit: async (data) => {
        assertBackend();
        const sectionId = Number(data.section_id);
        const targetSec = state.sections.find((s) => Number(s.id) === sectionId);
        if (!targetSec) throw new Error('Выберите раздел');
        const num = data.num.trim();
        const text = data.text.trim();
        const sanction = data.sanction.trim();
        const notes = data.notes.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
        if (!num) throw new Error('Укажите номер пункта');
        if (!/^\d+(?:\.\d+)+$/.test(num)) throw new Error('Номер пункта должен выглядеть как 1.30 или 3.5.1');
        if (!text) throw new Error('Введите текст пункта');
        const duplicate = state.sections.some((s) => s.rules.some((r) => r.num === num && (mode !== 'edit' || String(r.id) !== String(rule.id))));
        if (duplicate) throw new Error(`Пункт с номером ${num} уже существует`);

        if (mode === 'edit') {
          const { error } = await sb.from('rules').update({
            section_id: sectionId,
            num,
            text,
            sanction,
            notes,
            updated_by: state.profile.id,
          }).eq('id', rule.id);
          if (error) throw new Error(error.message || 'Не удалось сохранить пункт');
          // move/update locally
          if (sec.number !== targetSec.number) {
            sec.rules = sec.rules.filter((r) => String(r.id) !== String(rule.id));
            targetSec.rules.push({ ...rule, num, text, sanction, notes });
          } else {
            Object.assign(rule, { num, text, sanction, notes });
          }
          renderTOC();
          renderRules();
          updateHeroStats();
          initScrollSpy();
          initRevealAnimations();
          toast('Пункт сохранён', 'success');
          setTimeout(() => { scrollToEl(document.getElementById(ruleAnchor(num)), 110, true); flashRule(num); }, 80);
        } else {
          const maxOrder = targetSec.rules.reduce((m, r) => Math.max(m, r.sort_order || 0), 0);
          const { data: inserted, error } = await sb.from('rules').insert({
            section_id: sectionId,
            num,
            text,
            sanction,
            notes,
            sort_order: maxOrder + 1,
            updated_by: state.profile.id,
          }).select('id, num, text, sanction, notes, sort_order').single();
          if (error || !inserted) throw new Error((error && error.message) || 'Не удалось добавить пункт');
          targetSec.rules.push({
            id: inserted.id,
            num: inserted.num,
            text: inserted.text,
            sanction: inserted.sanction || '',
            notes: inserted.notes || [],
            sort_order: inserted.sort_order || 0,
          });
          renderTOC();
          renderRules();
          updateHeroStats();
          initScrollSpy();
          initRevealAnimations();
          toast('Пункт добавлен', 'success');
          setTimeout(() => { scrollToEl(document.getElementById(ruleAnchor(num)), 110, true); flashRule(num); }, 80);
        }
      },
    });
  }

  function openSectionModal(mode, sectionNum) {
    const sec = mode === 'edit' ? findSection(sectionNum) : null;
    if (mode === 'edit' && !sec) { toast('Раздел не найден', 'error'); return; }
    const nextNumber = state.sections.reduce((m, s) => Math.max(m, s.number), 0) + 1;
    const fields = [
      [
        { name: 'number', label: 'Номер раздела', type: 'number', value: sec ? sec.number : nextNumber, min: 1, step: 1, required: true },
        { name: 'title', label: 'Название раздела', type: 'text', value: sec ? sec.title : '', placeholder: 'Название…', required: true },
      ],
    ];
    openFormModal({
      title: mode === 'edit' ? 'Редактировать раздел' : 'Новый раздел',
      sub: mode === 'edit' ? 'Название и номер обновятся в оглавлении и в тексте.' : 'Раздел появится в конце списка.',
      fields,
      submitText: mode === 'edit' ? 'Сохранить' : 'Добавить раздел',
      onSubmit: async (data) => {
        assertBackend();
        const number = parseInt(data.number, 10);
        const title = data.title.trim();
        if (!Number.isFinite(number) || number < 1) throw new Error('Укажите корректный номер раздела');
        if (!title) throw new Error('Введите название раздела');
        const dup = state.sections.some((s) => s.number === number && (mode !== 'edit' || s.id !== sec.id));
        if (dup) throw new Error(`Раздел с номером ${number} уже существует`);
        if (mode === 'edit') {
          const { error } = await sb.from('sections').update({ number, title }).eq('id', sec.id);
          if (error) throw new Error(error.message || 'Не удалось сохранить раздел');
          sec.number = number;
          sec.title = title;
          state.sections.sort((a, b) => a.number - b.number);
          renderAll();
          toast('Раздел сохранён', 'success');
        } else {
          const maxOrder = state.sections.reduce((m, s) => Math.max(m, s.sort_order || s.number || 0), 0);
          const { data: inserted, error } = await sb.from('sections').insert({ number, title, sort_order: maxOrder + 1 }).select('id, number, title').single();
          if (error || !inserted) throw new Error((error && error.message) || 'Не удалось создать раздел');
          state.sections.push({ id: inserted.id, number: inserted.number, title: inserted.title, rules: [] });
          state.sections.sort((a, b) => a.number - b.number);
          renderAll();
          toast('Раздел добавлен', 'success');
        }
      },
    });
  }

  function deleteRule(sectionNum, ruleId, ruleNum) {
    const { sec, rule } = findRule(sectionNum, ruleId, ruleNum);
    if (!sec || !rule) return;
    confirmDialog('Удалить пункт?', `Пункт ${rule.num} будет удалён из регламента. Это действие нельзя отменить.`, 'Удалить', async () => {
      try {
        assertBackend();
        const { error } = await sb.from('rules').delete().eq('id', rule.id);
        if (error) throw new Error(error.message);
        sec.rules = sec.rules.filter((r) => String(r.id) !== String(rule.id));
        renderTOC();
        renderRules();
        updateHeroStats();
        initScrollSpy();
        initRevealAnimations();
        toast(`Пункт ${rule.num} удалён`, 'success');
      } catch (err) {
        toast(err.message || 'Не удалось удалить пункт', 'error');
      }
    });
  }

  function deleteSection(sectionNum) {
    const sec = findSection(sectionNum);
    if (!sec) return;
    const count = sec.rules.length;
    confirmDialog('Удалить раздел?', `Раздел «${sec.title}» и все его пункты (${count}) будут удалены. Это действие нельзя отменить.`, 'Удалить раздел', async () => {
      try {
        assertBackend();
        const { error } = await sb.from('sections').delete().eq('id', sec.id);
        if (error) throw new Error(error.message);
        state.sections = state.sections.filter((s) => s.number !== sec.number);
        renderAll();
        toast('Раздел удалён', 'success');
      } catch (err) {
        toast(err.message || 'Не удалось удалить раздел', 'error');
      }
    });
  }

  async function copyRuleLink(num) {
    const id = ruleAnchor(num);
    const base = location.origin && location.origin !== 'null' ? location.origin + location.pathname : location.href.split('#')[0].split('?')[0];
    const url = `${base}?tab=regulation#${id}`;
    try {
      await navigator.clipboard.writeText(url);
      toast(`Ссылка на пункт ${num} скопирована`, 'success');
    } catch (_) {
      try {
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        toast(`Ссылка на пункт ${num} скопирована`, 'success');
      } catch (e) {
        toast(url, 'info', 6000);
      }
    }
  }

  /* ------------------------------------------------------------------ memo actions */
  function findMemo(id, title) {
    let memo = state.memos.find((m) => String(m.id) === String(id)) || null;
    if (!memo && title) memo = state.memos.find((m) => m.title === title) || null;
    return memo;
  }

  function openMemoModal(mode, id, title) {
    const memo = mode === 'edit' ? findMemo(id, title) : null;
    if (mode === 'edit' && !memo) { toast('Памятка не найдена', 'error'); return; }
    const fields = [
      [
        { name: 'title', label: 'Заголовок', type: 'text', value: memo ? memo.title : '', placeholder: 'Например, Памятка по репортам', required: true },
        { name: 'category', label: 'Категория', type: 'text', value: memo ? memo.category : '', placeholder: 'Например, Обращения игроков' },
      ],
      { name: 'content', label: 'Текст памятки', type: 'textarea', value: memo ? memo.content : '', placeholder: 'Обычный текст. Заголовки: ### Заголовок. Списки: - пункт. Жирный текст: **важно**.', required: true, hint: 'Поддерживается простое форматирование: «### Заголовок», списки через «- », выделение **жирным**.' },
      { name: 'is_published', label: 'Публикация', type: 'checkbox', value: memo ? memo.is_published !== false : true, text: 'Показывать памятку всем посетителям' },
    ];
    openFormModal({
      title: mode === 'edit' ? 'Редактировать памятку' : 'Новая памятка',
      sub: mode === 'edit' ? 'Изменения сразу появятся на сайте.' : 'Памятка появится в разделе «Памятки».',
      fields,
      submitText: mode === 'edit' ? 'Сохранить' : 'Создать памятку',
      onSubmit: async (data) => {
        assertBackend();
        const title = data.title.trim();
        const content = data.content.trim();
        if (!title) throw new Error('Введите заголовок');
        if (!content) throw new Error('Введите текст памятки');
        if (mode === 'edit') {
          const { data: updated, error } = await sb.from('memos').update({
            title,
            category: data.category.trim(),
            content,
            is_published: !!data.is_published,
            updated_by: state.profile.id,
          }).eq('id', memo.id).select('id, title, category, content, sort_order, is_published, updated_at').single();
          if (error || !updated) throw new Error((error && error.message) || 'Не удалось сохранить памятку');
          Object.assign(memo, {
            title: updated.title,
            category: updated.category || '',
            content: updated.content,
            is_published: updated.is_published !== false,
            updated_at: updated.updated_at,
          });
          renderMemos();
          toast('Памятка сохранена', 'success');
        } else {
          const maxOrder = state.memos.reduce((m, x) => Math.max(m, x.sort_order || 0), 0);
          const { data: inserted, error } = await sb.from('memos').insert({
            title,
            category: data.category.trim(),
            content,
            sort_order: maxOrder + 10,
            is_published: !!data.is_published,
            updated_by: state.profile.id,
          }).select('id, title, category, content, sort_order, is_published, updated_at').single();
          if (error || !inserted) throw new Error((error && error.message) || 'Не удалось создать памятку');
          state.memos.push({
            id: inserted.id,
            title: inserted.title,
            category: inserted.category || '',
            content: inserted.content,
            sort_order: inserted.sort_order || 0,
            is_published: inserted.is_published !== false,
            updated_at: inserted.updated_at,
          });
          state.memos.sort((a, b) => ((a.sort_order || 0) - (b.sort_order || 0)) || (a.id - b.id));
          renderMemos();
          toast('Памятка создана', 'success');
        }
      },
    });
  }

  function deleteMemo(id, title) {
    const memo = findMemo(id, title);
    if (!memo) return;
    confirmDialog('Удалить памятку?', `Памятка «${memo.title}» будет удалена. Это действие нельзя отменить.`, 'Удалить', async () => {
      try {
        assertBackend();
        const { error } = await sb.from('memos').delete().eq('id', memo.id);
        if (error) throw new Error(error.message);
        state.memos = state.memos.filter((m) => String(m.id) !== String(memo.id));
        renderMemos();
        toast('Памятка удалена', 'success');
      } catch (err) {
        toast(err.message || 'Не удалось удалить памятку', 'error');
      }
    });
  }

  /* ------------------------------------------------------------------ reprimand actions */
  function openReprimandModal() {
    if (!isLoggedIn()) { openLoginModal(); return; }
    const names = Array.from(new Set(state.reprimands.map((r) => r.admin_name).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'ru'));
    const fields = [
      [
        { name: 'admin_name', label: 'Администратор', type: 'text', value: '', placeholder: 'Ник администратора', datalist: names, required: true },
        { name: 'kind', label: 'Тип', type: 'select', value: 'warning', options: [
          { value: 'warning', label: 'Предупреждение' },
          { value: 'reprimand', label: 'Выговор' },
          { value: 'strict', label: 'Строгий выговор' },
        ], required: true },
      ],
      [
        { name: 'issued_on', label: 'Дата', type: 'date', value: todayLocalISO(), required: true },
        { name: 'issued_by', label: 'Кто выдал', type: 'text', value: state.profile.display_name || state.profile.login, placeholder: 'Ник выдавшего', required: true },
      ],
      { name: 'reason', label: 'Причина', type: 'textarea', value: '', placeholder: 'Кратко опишите нарушение и пункт правил', required: true },
      { name: 'evidence_url', label: 'Ссылка на доказательство', type: 'url', value: '', placeholder: 'https://…', hint: 'Необязательно. Допускаются только ссылки http:// или https://.' },
    ];
    openFormModal({
      title: 'Добавить выговор',
      sub: 'Запись сразу появится в публичном списке.',
      fields,
      submitText: 'Добавить запись',
      onSubmit: async (data) => {
        assertBackend();
        if (!canAddReprimand()) throw new Error('Недостаточно прав');
        const adminName = data.admin_name.trim();
        const reason = data.reason.trim();
        const issuedBy = data.issued_by.trim();
        const issuedOn = data.issued_on || todayLocalISO();
        const evidence = data.evidence_url.trim();
        if (!adminName) throw new Error('Укажите администратора');
        if (!reason) throw new Error('Укажите причину');
        if (!issuedBy) throw new Error('Укажите, кто выдал взыскание');
        if (evidence && !safeExternalUrl(evidence)) throw new Error('Ссылка на доказательство должна начинаться с http:// или https://');
        if (!KIND_META[data.kind]) throw new Error('Выберите тип взыскания');
        const { data: inserted, error } = await sb.from('reprimands').insert({
          admin_name: adminName,
          kind: data.kind,
          reason,
          evidence_url: evidence,
          issued_by: issuedBy,
          issued_on: issuedOn,
          created_by: state.profile.id,
        }).select('id, admin_name, kind, reason, evidence_url, issued_by, issued_on, created_by, created_at').single();
        if (error || !inserted) throw new Error((error && error.message) || 'Не удалось добавить запись');
        state.reprimands.unshift({
          ...inserted,
          creator_name: state.profile.display_name || state.profile.login,
        });
        state.reprimands.sort((a, b) => (String(b.issued_on) + String(b.id).padStart(8, '0')).localeCompare(String(a.issued_on) + String(a.id).padStart(8, '0')));
        state.repKind = 'all';
        $$('#repFilters .filter-chip').forEach((c) => c.classList.toggle('active', c.dataset.kind === 'all'));
        renderReprimands();
        toast('Выговор добавлен', 'success');
        animateCards('#reprimandsList .rep-card');
      },
    });
  }

  function deleteReprimand(id) {
    const rep = state.reprimands.find((r) => String(r.id) === String(id));
    if (!rep) return;
    confirmDialog('Удалить запись?', `Запись о взыскании для «${rep.admin_name}» будет удалена из списка.`, 'Удалить', async () => {
      try {
        assertBackend();
        const { error } = await sb.from('reprimands').delete().eq('id', rep.id);
        if (error) throw new Error(error.message);
        state.reprimands = state.reprimands.filter((r) => String(r.id) !== String(rep.id));
        renderReprimands();
        toast('Запись удалена', 'success');
      } catch (err) {
        toast(err.message || 'Не удалось удалить запись', 'error');
      }
    });
  }

  /* ------------------------------------------------------------------ accounts */
  function genPassword(len = 12) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const arr = new Uint32Array(len);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(arr);
    else for (let i = 0; i < len; i += 1) arr[i] = Math.floor(Math.random() * 1e9);
    let out = '';
    for (let i = 0; i < len; i += 1) out += chars[arr[i] % chars.length];
    return out;
  }

  async function openAccountsModal() {
    if (!isOwner()) return;
    showFormError($('#accError'), '');
    $('#createdCreds').classList.add('hidden');
    openModal('accountsModal');
    await loadAccounts();
  }

  async function loadAccounts() {
    const list = $('#accountsList');
    if (!list || !sb) return;
    list.innerHTML = '<div class="accounts-loading">Загрузка аккаунтов…</div>';
    const { data, error } = await sb
      .from('profiles')
      .select('id, login, display_name, role, is_active, created_at')
      .order('created_at', { ascending: true });
    if (error) {
      list.innerHTML = `<div class="accounts-loading">Ошибка загрузки: ${esc(error.message)}</div>`;
      return;
    }
    state.accounts = data || [];
    renderAccounts();
  }

  function renderAccounts() {
    const list = $('#accountsList');
    if (!list) return;
    if (!state.accounts.length) {
      list.innerHTML = '<div class="accounts-loading">Аккаунтов пока нет.</div>';
      return;
    }
    list.innerHTML = state.accounts
      .map((a) => {
        const isSelf = state.profile && a.id === state.profile.id;
        return `
        <div class="account-row ${a.is_active ? '' : 'inactive'}" data-id="${esc(a.id)}">
          <div class="account-login">
            <b>${esc(a.display_name || a.login)}${isSelf ? ' <span class="muted">(вы)</span>' : ''}</b>
            <span>@${esc(a.login)} · создан ${esc(formatDate(a.created_at))}</span>
          </div>
          <select class="select" data-acc-action="role" ${isSelf ? 'disabled' : ''} aria-label="Роль">
            ${['admin', 'editor', 'owner'].map((v) => `<option value="${v}" ${a.role === v ? 'selected' : ''}>${esc(ROLE_LABELS[v])}</option>`).join('')}
          </select>
          <span class="account-status">${a.is_active ? 'Активен' : 'Отключён'}</span>
          <div class="account-actions">
            <button class="icon-btn" data-acc-action="reset" title="Сбросить пароль" aria-label="Сбросить пароль" type="button">${ICON.key}</button>
            <button class="icon-btn" data-acc-action="toggle" title="${a.is_active ? 'Отключить' : 'Включить'}" aria-label="${a.is_active ? 'Отключить' : 'Включить'}" type="button" ${isSelf ? 'disabled' : ''}>${ICON.power}</button>
            <button class="icon-btn danger" data-acc-action="delete" title="Удалить аккаунт" aria-label="Удалить аккаунт" type="button" ${isSelf ? 'disabled' : ''}>${ICON.trash}</button>
          </div>
        </div>`;
      })
      .join('');
  }

  function showCreds(login, password, title = 'Данные для входа — сохраните их сейчас:') {
    state.lastCreds = { login, password };
    const box = $('#createdCreds');
    if (!box) return;
    box.innerHTML = `<div>${esc(title)}</div>
      <div class="cred-row" style="margin-top:6px">
        <span>Логин: <code>${esc(login)}</code></span>
        <span>Пароль: <code>${esc(password)}</code></span>
        <button class="btn btn-ghost btn-sm" id="copyCredsBtn" type="button">Копировать</button>
      </div>`;
    box.classList.remove('hidden');
    const btn = $('#copyCredsBtn');
    if (btn) {
      btn.addEventListener('click', async () => {
        const text = `Логин: ${login}\nПароль: ${password}`;
        try { await navigator.clipboard.writeText(text); toast('Логин и пароль скопированы', 'success'); } catch (_) { toast('Не удалось скопировать', 'error'); }
      });
    }
  }

  async function onCreateAccountSubmit(e) {
    e.preventDefault();
    if (!isOwner()) return;
    const errEl = $('#accError');
    showFormError(errEl, '');
    const login = $('#accLogin').value.trim().toLowerCase();
    const displayName = $('#accName').value.trim();
    const roleValue = $('#accRole').value;
    const password = $('#accPassword').value;
    const btn = $('#accCreateBtn');
    try {
      if (!/^[a-zA-Z0-9_.-]{2,32}$/.test(login)) throw new Error('Логин: 2–32 символа, только латиница, цифры, точка, дефис, подчёркивание');
      if (!displayName) throw new Error('Укажите отображаемое имя');
      if (password.length < 6) throw new Error('Пароль должен быть не короче 6 символов');
      btn.disabled = true;
      btn.classList.add('loading');
      await invokeAdminUsers({ action: 'create', login, password, display_name: displayName, role: roleValue });
      showCreds(login, password, 'Аккаунт создан. Данные для входа — сохраните их сейчас:');
      $('#accLogin').value = '';
      $('#accName').value = '';
      $('#accPassword').value = '';
      $('#accRole').value = 'admin';
      toast('Аккаунт создан', 'success');
      await loadAccounts();
    } catch (err) {
      showFormError(errEl, err.message || String(err));
    } finally {
      btn.disabled = false;
      btn.classList.remove('loading');
    }
  }

  async function onAccountsListClick(e) {
    const btn = e.target.closest('[data-acc-action]');
    if (!btn) return;
    const row = btn.closest('.account-row');
    if (!row) return;
    const id = row.dataset.id;
    const account = state.accounts.find((a) => String(a.id) === String(id));
    if (!account) return;
    if (btn.tagName === 'SELECT') return;
    const action = btn.dataset.accAction;
    try {
      if (action === 'reset') {
        const password = genPassword();
        await invokeAdminUsers({ action: 'reset_password', target_id: id, password });
        showCreds(account.login, password, `Новый пароль для @${account.login}:`);
        toast('Пароль сброшен', 'success');
      } else if (action === 'toggle') {
        const active = !account.is_active;
        await invokeAdminUsers({ action: 'set_active', target_id: id, active });
        account.is_active = active;
        renderAccounts();
        toast(active ? 'Аккаунт включён' : 'Аккаунт отключён', 'success');
      } else if (action === 'delete') {
        confirmDialog('Удалить аккаунт?', `Аккаунт @${account.login} будет удалён без возможности восстановления.`, 'Удалить', async () => {
          try {
            await invokeAdminUsers({ action: 'delete_user', target_id: id });
            state.accounts = state.accounts.filter((a) => String(a.id) !== String(id));
            renderAccounts();
            toast('Аккаунт удалён', 'success');
          } catch (err) {
            toast(err.message || 'Не удалось удалить аккаунт', 'error');
          }
        });
      }
    } catch (err) {
      toast(err.message || 'Ошибка', 'error');
      await loadAccounts();
    }
  }

  async function onAccountsListChange(e) {
    const sel = e.target.closest('select[data-acc-action="role"]');
    if (!sel) return;
    const row = sel.closest('.account-row');
    if (!row) return;
    const id = row.dataset.id;
    const account = state.accounts.find((a) => String(a.id) === String(id));
    if (!account) return;
    const newRole = sel.value;
    try {
      await invokeAdminUsers({ action: 'update_role', target_id: id, role: newRole });
      account.role = newRole;
      toast('Роль обновлена', 'success');
      if (account.id === state.profile.id && newRole !== 'owner') {
        state.profile.role = newRole;
        updateAuthUI();
      }
    } catch (err) {
      toast(err.message || 'Не удалось изменить роль', 'error');
      sel.value = account.role;
    }
  }

  /* ------------------------------------------------------------------ tabs & routing */
  function positionIndicator(btn) {
    const ind = $('#navIndicator');
    if (!ind || !btn) return;
    ind.style.left = `${btn.offsetLeft}px`;
    ind.style.width = `${btn.offsetWidth}px`;
  }

  function moveNavIndicator(btn, animate = true) {
    const ind = $('#navIndicator');
    if (!ind || !btn) return;
    if (animate && gsapReady && Flip && gsap && !REDUCED) {
      try {
        const stateFlip = Flip.getState(ind);
        positionIndicator(btn);
        Flip.from(stateFlip, { duration: 0.32, ease: 'power3.out' });
        return;
      } catch (_) {}
    }
    positionIndicator(btn);
  }

  function switchTab(name, opts = {}) {
    if (!TABS.includes(name)) name = 'regulation';
    const changed = state.tab !== name;
    state.tab = name;
    $$('.tab-panel').forEach((panel) => panel.classList.toggle('active', panel.dataset.panel === name));
    const activeBtn = document.querySelector(`.nav-tab[data-tab="${name}"]`);
    $$('.nav-tab').forEach((btn) => btn.classList.toggle('active', btn === activeBtn));
    moveNavIndicator(activeBtn, opts.animate !== false && changed);

    if (opts.updateUrl !== false) {
      try {
        const url = new URL(location.href);
        if (name === 'regulation') url.searchParams.delete('tab');
        else url.searchParams.set('tab', name);
        if (name !== 'regulation') url.hash = '';
        history.replaceState(null, '', url.pathname + url.search + url.hash);
      } catch (_) {}
    }

    if (changed && opts.animate !== false) {
      const panel = document.getElementById(`tab-${name}`);
      animatePanel(panel);
    }
    if (name === 'cheat') animateCards('#cheatGrid .cheat-card');
    if (name === 'memos') animateCards('#memosContainer .memo-card');
    if (name === 'reprimands') animateCards('#reprimandsList .rep-card');
    if (name === 'regulation') refreshScrollTriggers();
  }

  function focusRuleByAnchor(anchor, { animate = true } = {}) {
    const el = document.getElementById(anchor);
    if (!el) return false;
    if (state.tab !== 'regulation') switchTab('regulation', { animate: false, updateUrl: false });
    try { history.replaceState(null, '', location.pathname + location.search.replace(/([?&])tab=[^&]*&?/, '$1').replace(/[?&]$/, '') + '#' + anchor); } catch (_) {}
    if (state.search) applyRulesFilter('', { focus: false });
    requestAnimationFrame(() => {
      scrollToEl(el, 110, animate);
      el.classList.remove('flash');
      void el.offsetWidth;
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 2500);
    });
    return true;
  }

  function handleInitialRoute() {
    let params;
    try { params = new URLSearchParams(location.search); } catch (_) { params = new URLSearchParams(); }
    const requested = params.get('tab');
    const hash = decodeURIComponent(String(location.hash || '').replace(/^#/, ''));
    const tab = TABS.includes(requested) ? requested : 'regulation';
    switchTab(tab, { animate: false, updateUrl: false });
    positionIndicatorActive();
    if (hash) {
      setTimeout(() => {
        if (focusRuleByAnchor(hash, { animate: false })) return;
        const target = document.getElementById(hash);
        if (target) scrollToEl(target, 100, false);
      }, 250);
    }
  }

  function positionIndicatorActive() {
    const active = $('.nav-tab.active');
    if (active) positionIndicator(active);
  }

  /* ------------------------------------------------------------------ events */
  function bindEvents() {
    // tabs
    $$('.nav-tab').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
    $$('[data-goto-tab]').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.gotoTab)));
    $$('[data-tab-link]').forEach((a) => a.addEventListener('click', (e) => {
      e.preventDefault();
      switchTab(a.dataset.tabLink);
      window.scrollTo({ top: 0, behavior: REDUCED ? 'auto' : 'smooth' });
    }));

    // rule search
    const ruleSearch = $('#ruleSearch');
    if (ruleSearch) {
      const run = debounce(() => applyRulesFilter(ruleSearch.value, { syncInput: false }), 70);
      ruleSearch.addEventListener('input', run);
      ruleSearch.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          if (ruleSearch.value) { applyRulesFilter('', { focus: true }); }
          else ruleSearch.blur();
        }
        if (e.key === 'Enter') {
          const firstVisible = state.ruleRefs.find((r) => !r.card.classList.contains('hidden'));
          if (firstVisible) scrollToEl(firstVisible.card, 120, true);
        }
      });
    }
    const ruleClear = $('#ruleSearchClear');
    if (ruleClear) ruleClear.addEventListener('click', () => applyRulesFilter('', { focus: true }));
    const rulesEmptyReset = $('#rulesEmptyReset');
    if (rulesEmptyReset) rulesEmptyReset.addEventListener('click', () => applyRulesFilter('', { focus: true }));

    // search jump button
    const searchJump = $('#searchJump');
    if (searchJump) searchJump.addEventListener('click', jumpToSearch);

    // rules container delegation
    const rulesCont = $('#rulesContainer');
    if (rulesCont) {
      rulesCont.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const action = btn.dataset.action;
        if (action === 'copy-link') {
          copyRuleLink(btn.dataset.num);
          return;
        }
        if (!(await ensureReady())) return;
        if (action === 'edit-rule') openRuleModal('edit', btn.dataset.section, btn.dataset.rule, btn.dataset.num);
        else if (action === 'delete-rule') deleteRule(btn.dataset.section, btn.dataset.rule, btn.dataset.num);
        else if (action === 'add-rule') openRuleModal('add', btn.dataset.section);
        else if (action === 'edit-section') openSectionModal('edit', btn.dataset.section);
        else if (action === 'delete-section') deleteSection(btn.dataset.section);
      });
    }
    const addSectionBtn = $('#addSectionBtn');
    if (addSectionBtn) addSectionBtn.addEventListener('click', async () => { if (await ensureReady()) openSectionModal('add'); });

    // memos
    const addMemoBtn = $('#addMemoBtn');
    if (addMemoBtn) addMemoBtn.addEventListener('click', async () => { if (await ensureReady()) openMemoModal('add'); });
    const memoSearch = $('#memoSearch');
    if (memoSearch) {
      memoSearch.addEventListener('input', debounce(() => { state.memoSearch = memoSearch.value; renderMemos(); }, 60));
    }
    const memoClear = $('#memoSearchClear');
    if (memoClear) memoClear.addEventListener('click', () => { state.memoSearch = ''; if (memoSearch) { memoSearch.value = ''; memoSearch.focus(); } renderMemos(); });
    const memosCont = $('#memosContainer');
    if (memosCont) {
      memosCont.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        if (!(await ensureReady())) return;
        if (btn.dataset.action === 'edit-memo') openMemoModal('edit', btn.dataset.id, btn.dataset.memoTitle);
        else if (btn.dataset.action === 'delete-memo') deleteMemo(btn.dataset.id, btn.dataset.memoTitle);
      });
    }

    // reprimands
    const addRepBtn = $('#addReprimandBtn');
    if (addRepBtn) addRepBtn.addEventListener('click', async () => { if (await ensureReady()) openReprimandModal(); });
    const repSearch = $('#repSearch');
    if (repSearch) repSearch.addEventListener('input', debounce(() => { state.repSearch = repSearch.value; renderReprimands(); }, 60));
    const repClear = $('#repSearchClear');
    if (repClear) repClear.addEventListener('click', () => { state.repSearch = ''; if (repSearch) { repSearch.value = ''; repSearch.focus(); } renderReprimands(); });
    const repFilters = $('#repFilters');
    if (repFilters) {
      repFilters.addEventListener('click', (e) => {
        const chip = e.target.closest('.filter-chip');
        if (!chip) return;
        state.repKind = chip.dataset.kind;
        $$('.filter-chip', repFilters).forEach((c) => c.classList.toggle('active', c === chip));
        renderReprimands();
      });
    }
    const repList = $('#reprimandsList');
    if (repList) {
      repList.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-action="delete-reprimand"]');
        if (!btn) return;
        if (!(await ensureReady())) return;
        deleteReprimand(btn.dataset.id);
      });
    }

    // cheat references
    const cheatGrid = $('#cheatGrid');
    if (cheatGrid) {
      cheatGrid.addEventListener('click', (e) => {
        const link = e.target.closest('[data-rule-link]');
        if (!link) return;
        e.preventDefault();
        focusRuleByAnchor(link.dataset.ruleLink, { animate: true });
      });
    }

    // login forms
    const loginForm = $('#loginForm');
    if (loginForm) {
      loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        showFormError($('#loginError'), '');
        const btn = $('#loginSubmit');
        const login = $('#loginInput').value;
        const password = $('#passwordInput').value;
        try {
          btn.disabled = true;
          btn.classList.add('loading');
          await doLogin(login, password);
          btn.disabled = false;
          btn.classList.remove('loading');
          closeModal('loginModal');
          toast(`Добро пожаловать, ${state.profile.display_name || state.profile.login}!`, 'success');
          $('#passwordInput').value = '';
          loadRemoteData({ silent: true });
        } catch (err) {
          showFormError($('#loginError'), (err && err.message) || 'Не удалось войти');
          btn.disabled = false;
          btn.classList.remove('loading');
        } finally {
          btn.disabled = false;
          btn.classList.remove('loading');
        }
      });
    }
    const bootForm = $('#bootstrapForm');
    if (bootForm) {
      bootForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        showFormError($('#bootstrapError'), '');
        const btn = $('#bootstrapSubmit');
        const code = $('#bootCode').value.trim();
        const login = $('#bootLogin').value.trim().toLowerCase();
        const displayName = $('#bootName').value.trim();
        const password = $('#bootPassword').value;
        try {
          if (!code) throw new Error('Введите код первичной настройки');
          if (!/^[a-zA-Z0-9_.-]{2,32}$/.test(login)) throw new Error('Логин: 2–32 символа, только латиница, цифры, точка, дефис, подчёркивание');
          if (!displayName) throw new Error('Укажите отображаемое имя');
          if (password.length < 6) throw new Error('Пароль должен быть не короче 6 символов');
          btn.disabled = true;
          btn.classList.add('loading');
          await invokeAdminUsers({ action: 'bootstrap', code, login, password, display_name: displayName });
          state.needsBootstrap = false;
          await doLogin(login, password);
          closeModal('loginModal');
          toast('Аккаунт владельца создан — вы вошли', 'success');
          loadRemoteData({ silent: true });
        } catch (err) {
          showFormError($('#bootstrapError'), (err && err.message) || 'Не удалось создать владельца');
        } finally {
          btn.disabled = false;
          btn.classList.remove('loading');
        }
      });
    }

    // accounts
    const createAccForm = $('#createAccountForm');
    if (createAccForm) createAccForm.addEventListener('submit', onCreateAccountSubmit);
    const accGen = $('#accGenerate');
    if (accGen) accGen.addEventListener('click', () => { $('#accPassword').value = genPassword(); });
    const accList = $('#accountsList');
    if (accList) {
      accList.addEventListener('click', onAccountsListClick);
      accList.addEventListener('change', onAccountsListChange);
    }
    const accRefresh = $('#accountsRefresh');
    if (accRefresh) accRefresh.addEventListener('click', loadAccounts);

    // entity form
    const entityForm = $('#entityForm');
    if (entityForm) entityForm.addEventListener('submit', onEntitySubmit);

    // confirm modal
    const confirmCancel = $('#confirmCancel');
    if (confirmCancel) confirmCancel.addEventListener('click', () => { state.confirmAction = null; closeModal('confirmModal'); });
    const confirmOk = $('#confirmOk');
    if (confirmOk) {
      confirmOk.addEventListener('click', async () => {
        const action = state.confirmAction;
        state.confirmAction = null;
        closeModal('confirmModal');
        if (action) await action();
      });
    }

    // generic modal close
    document.addEventListener('click', (e) => {
      const closer = e.target.closest('[data-close-modal]');
      if (closer) {
        state.confirmAction = null;
        closeModal(closer.dataset.closeModal);
        return;
      }
      if (e.target.classList && e.target.classList.contains('modal-backdrop')) {
        state.confirmAction = null;
        closeModal(e.target.id);
      }
    });

    // keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable);
      if (e.key === 'Escape') {
        if (closeTopModal()) return;
        if (typing && e.target.id === 'ruleSearch' && state.search) {
          applyRulesFilter('', { focus: true });
        }
        return;
      }
      if ((e.key === '/' && !typing) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        jumpToSearch();
      }
    });

    window.addEventListener('resize', debounce(() => {
      const active = $('.nav-tab.active');
      if (active) positionIndicator(active);
    }, 100));

    // Reconnect data automatically when the network comes back or the tab is refocused.
    window.addEventListener('online', () => {
      if (sb && state.dataSource !== 'supabase') loadRemoteData({ silent: true });
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && sb && isLoggedIn() && state.dataSource !== 'supabase') loadRemoteData({ silent: true });
    });

    document.addEventListener('keydown', (e) => {
      // focus trap for open modals (simple)
      if (e.key !== 'Tab') return;
      const open = $$('.modal-backdrop.open');
      if (!open.length) return;
      const modal = open[open.length - 1];
      const focusable = $$('button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), a[href]', modal)
        .filter((el) => el.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
  }

  function jumpToSearch() {
    const openModalEl = $('.modal-backdrop.open');
    if (openModalEl) closeModal(openModalEl.id);
    if (state.tab !== 'regulation') switchTab('regulation');
    setTimeout(() => {
      const input = $('#ruleSearch');
      if (input) {
        input.focus({ preventScroll: false });
        input.select();
        try { input.scrollIntoView({ block: 'center', behavior: REDUCED ? 'auto' : 'smooth' }); } catch (_) {}
      }
    }, 60);
  }

  /* ------------------------------------------------------------------ init */
  async function refreshProfileInBackground(session) {
    try {
      const ok = await fetchProfile(session.user.id);
      if (!ok) {
        const hadProfile = !!state.profile;
        clearCachedProfile();
        await sb.auth.signOut().catch(() => {});
        state.profile = null;
        state.session = null;
        updateAuthUI();
        if (hadProfile) toast('Аккаунт отключён или профиль не найден', 'error', 5000);
        return;
      }
      updateAuthUI();
    } catch (err) {
      // Network problems: keep the cached profile, so auto-login still works offline.
      console.warn('Profile refresh failed:', err);
      if (state.profile) updateAuthUI();
    }
  }

  async function initAuth() {
    if (!sb) { updateAuthUI(); return; }
    try {
      let session = null;
      try {
        const res = await withTimeout(sb.auth.getSession(), 8000, 'timeout');
        session = res && res.data ? res.data.session : null;
      } catch (err) {
        console.warn('getSession failed:', err);
      }
      if (session) {
        state.session = session;
        const cached = readCachedProfile(session.user.id);
        if (cached) {
          state.profile = cached;
          updateAuthUI();
        }
        updateAuthUI();
        refreshProfileInBackground(session);
      } else {
        updateAuthUI();
      }
      // Never block the UI on this RPC; first-launch check happens in background.
      withTimeout(sb.rpc('needs_bootstrap'), 8000, 'timeout')
        .then(({ data, error }) => { if (!error) state.needsBootstrap = data === true; })
        .catch(() => {});
      loadRemoteData({ silent: true });
    } catch (err) {
      console.warn('Auth init error', err);
      updateAuthUI();
    }
  }

  async function init() {
    initGsap();
    renderCheat();
    renderTOC();
    renderRules();
    renderMemos();
    renderReprimands();
    updateHeroStats();
    updateAuthUI();
    bindEvents();
    handleInitialRoute();
    animateHero();
    initRevealAnimations();
    initScrollSpy();

    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => {
        positionIndicatorActive();
        refreshScrollTriggers();
      }).catch(() => {});
    }
    window.addEventListener('load', () => { positionIndicatorActive(); refreshScrollTriggers(); });
    initAuth();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
