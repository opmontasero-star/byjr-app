/* ==========================================================================
   بيجر (Pager) - Full Real-Time Messaging & WebRTC Calling Client
   ========================================================================== */

(() => {
  'use strict';

  // -------------------------------------------------------------------------
  // State & Config
  // -------------------------------------------------------------------------
  const DEFAULT_CLOUD_SERVER = 'https://byjr-app-3.onrender.com';
  let ANIME_TUNNEL_BASE = 'https://patients-scientists-dose-gig.trycloudflare.com';
  const SUPABASE_URL = 'https://urjtwhxodghfmgbwsyfk.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_4d2Cotu4Mb97QDYthJYLbw_EQGlltdX';
  const CLIENT_VERSION = '2.4.0';
  const CLIENT_BUILD = '20261227-141';

  function resolveAnimeStreamUrl(rawUrl) {
    const s = String(rawUrl || '');
    if (!s.startsWith('http://127.0.0.1:8765/')) return mediaFullUrl(s);
    const isOwnerDesktop = !!(state.user && state.user.is_owner && !/Android|iPhone|iPad/i.test(navigator.userAgent));
    if (isOwnerDesktop) return s;
    return s.replace('http://127.0.0.1:8765', ANIME_TUNNEL_BASE);
  }

  // Invisible Always-On Supabase Auth & Profile Sync Layer (zero-sleep fallback & instant cloud sync)
  function _sbEmail(pagerNum) {
    return `u${String(pagerNum || '').replace(/\D/g, '')}@byjr.app`;
  }
  function _sbPass(pw) {
    const s = String(pw || '');
    return s.length < 6 ? `${s}Byjr!` : s;
  }
  async function _sbFetch(path, opts = {}) {
    const headers = Object.assign(
      { apikey: SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
      opts.headers || {}
    );
    const res = await fetch(`${SUPABASE_URL}${path}`, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }
  async function sbSyncSessionInBackground(user, rawPassword) {
    if (!user || !user.pager_number || !rawPassword) return;
    try {
      const email = _sbEmail(user.pager_number);
      const password = _sbPass(rawPassword);
      let authRes = await _sbFetch('/auth/v1/token?grant_type=password', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      if (!authRes.ok) {
        authRes = await _sbFetch('/auth/v1/signup', {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        });
      }
      const accessToken = authRes.data && authRes.data.access_token;
      const uid = authRes.data && authRes.data.user && authRes.data.user.id;
      if (accessToken && uid) {
        localStorage.setItem('byjr_sb_access_token', accessToken);
        localStorage.setItem('byjr_sb_uid', uid);
        await _sbFetch('/rest/v1/byjr_profiles?on_conflict=id', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Prefer: 'resolution=merge-duplicates,return=minimal',
          },
          body: JSON.stringify({
            id: uid,
            pager_number: String(user.pager_number),
            display_name: String(user.display_name || 'مستخدم بيجر').slice(0, 60),
            bio: String(user.bio || ''),
            avatar_url: String(user.avatar_url || ''),
            avatar_color: String(user.avatar_color || '#00c896'),
            last_seen: new Date().toISOString(),
          }),
        }).catch(() => {});
      }
    } catch {}
  }
  async function sbFallbackLogin(pagerNumber, rawPassword) {
    try {
      const email = _sbEmail(pagerNumber);
      const password = _sbPass(rawPassword);
      const authRes = await _sbFetch('/auth/v1/token?grant_type=password', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      if (!authRes.ok || !authRes.data.access_token || !authRes.data.user) return null;
      const accessToken = authRes.data.access_token;
      const uid = authRes.data.user.id;
      localStorage.setItem('byjr_sb_access_token', accessToken);
      localStorage.setItem('byjr_sb_uid', uid);
      const profRes = await _sbFetch(
        `/rest/v1/byjr_profiles?id=eq.${encodeURIComponent(uid)}&select=*`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      const prof = Array.isArray(profRes.data) && profRes.data[0] ? profRes.data[0] : null;
      return {
        token: localStorage.getItem('pager_token') || `sb_${accessToken}`,
        user: {
          id: uid,
          pager_number: (prof && prof.pager_number) || pagerNumber,
          display_name: (prof && prof.display_name) || 'مستخدم بيجر',
          bio: (prof && prof.bio) || '',
          avatar_url: (prof && prof.avatar_url) || '',
          avatar_color: (prof && prof.avatar_color) || '#00c896',
          verified_badge: (prof && prof.verified_badge) || '',
          is_owner: !!(prof && prof.is_owner) || pagerNumber === '100000001',
          settings: {},
        },
      };
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Zero-Knowledge End-to-End Encryption Engine (ECDH P-256 + HKDF-SHA256 + AES-256-GCM)
  // Private key is generated and stored ONLY on this device — NEVER sent to server!
  // -------------------------------------------------------------------------
  const E2EE_PREFIX = 'E2EEv1:';
  const e2eeSharedKeyCache = new Map();
  let myE2EEPrivateKey = null;
  let myE2EEPublicJwkStr = '';

  function _bytesToB64(bytes) {
    let bin = '';
    const arr = new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
    return btoa(bin);
  }
  function _b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function ensureMyE2EEKeypair() {
    if (!window.crypto || !window.crypto.subtle || !state.user || !state.user.pager_number) return;
    const storeKey = `byjr_e2ee_kp_v1_${state.user.pager_number}`;
    try {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(storeKey) || 'null'); } catch {}
      if (!saved || !saved.priv || !saved.pub) {
        const kp = await window.crypto.subtle.generateKey(
          { name: 'ECDH', namedCurve: 'P-256' },
          true,
          ['deriveKey', 'deriveBits']
        );
        const privJwk = await window.crypto.subtle.exportKey('jwk', kp.privateKey);
        const pubJwk = await window.crypto.subtle.exportKey('jwk', kp.publicKey);
        const cleanPub = { kty: 'EC', crv: 'P-256', x: pubJwk.x, y: pubJwk.y, ext: true };
        saved = { priv: privJwk, pub: cleanPub };
        localStorage.setItem(storeKey, JSON.stringify(saved));
      }
      myE2EEPrivateKey = await window.crypto.subtle.importKey(
        'jwk',
        saved.priv,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveKey', 'deriveBits']
      );
      myE2EEPublicJwkStr = JSON.stringify(saved.pub);
      if (state.user.e2ee_public_key !== myE2EEPublicJwkStr && state.token && navigator.onLine) {
        await api('/api/me/e2ee-key', {
          method: 'PUT',
          body: JSON.stringify({ public_key: myE2EEPublicJwkStr }),
        }).catch(() => {});
        state.user.e2ee_public_key = myE2EEPublicJwkStr;
      }
    } catch {}
  }

  async function deriveSharedAesKey(peerPubJwkStr) {
    if (!myE2EEPrivateKey || !peerPubJwkStr || !window.crypto?.subtle) return null;
    if (e2eeSharedKeyCache.has(peerPubJwkStr)) return e2eeSharedKeyCache.get(peerPubJwkStr);
    try {
      const peerJwk = JSON.parse(peerPubJwkStr);
      const peerKey = await window.crypto.subtle.importKey(
        'jwk',
        { kty: 'EC', crv: 'P-256', x: peerJwk.x, y: peerJwk.y, ext: true },
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      const sharedBits = await window.crypto.subtle.deriveBits(
        { name: 'ECDH', public: peerKey },
        myE2EEPrivateKey,
        256
      );
      const hkdfBase = await window.crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
      const aesKey = await window.crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: new TextEncoder().encode('Byjr-ZeroKnowledge-E2EE-v1'),
          info: new TextEncoder().encode('Byjr-Direct-AES-256-GCM'),
        },
        hkdfBase,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      e2eeSharedKeyCache.set(peerPubJwkStr, aesKey);
      return aesKey;
    } catch {
      return null;
    }
  }

  async function e2eeEncryptText(plaintext, peerPubJwkStr) {
    const key = await deriveSharedAesKey(peerPubJwkStr);
    if (!key) return plaintext;
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const ct = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(plaintext)
    );
    return `${E2EE_PREFIX}${_bytesToB64(iv)}:${_bytesToB64(ct)}`;
  }

  async function e2eeDecryptText(content, peerPubJwkStr) {
    if (!content || !content.startsWith(E2EE_PREFIX)) return { text: content || '', encrypted: false };
    const key = await deriveSharedAesKey(peerPubJwkStr);
    if (!key) return { text: 'رسالة جديدة', encrypted: true, locked: true };
    try {
      const rest = content.slice(E2EE_PREFIX.length);
      const sep = rest.indexOf(':');
      if (sep <= 0) throw new Error('bad');
      const iv = _b64ToBytes(rest.slice(0, sep));
      const ct = _b64ToBytes(rest.slice(sep + 1));
      const pt = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
      return { text: new TextDecoder().decode(pt), encrypted: true, locked: false };
    } catch {
      return { text: 'رسالة جديدة', encrypted: true, locked: true };
    }
  }

  async function computeSafetyNumber(peerPubJwkStr) {
    if (!myE2EEPublicJwkStr || !peerPubJwkStr || !window.crypto?.subtle) return '';
    const pair = [myE2EEPublicJwkStr, peerPubJwkStr].sort().join('|');
    const hashBuf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(pair));
    const bytes = new Uint8Array(hashBuf);
    let digits = '';
    for (let i = 0; i < bytes.length && digits.length < 60; i++) {
      digits += String(bytes[i]).padStart(3, '0');
    }
    return digits.slice(0, 60).replace(/(.{5})/g, '$1 ').trim();
  }

  function getNativeBridge() {
    if (window.ByjrNative && typeof window.ByjrNative.startNearby === 'function') return window.ByjrNative;
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.startNearby === 'function') return window.pywebview.api;
    return null;
  }

  const state = {
    lang: localStorage.getItem('pager_lang') || 'ar',
    serverUrl: (localStorage.getItem('pager_server_url') || DEFAULT_CLOUD_SERVER).replace(/\/+$/, ''),
    token: localStorage.getItem('pager_token') || '',
    user: null,
    activeTab: 'chats',
    conversations: [],
    channels: [],
    activeChannel: null,
    channelPosts: [],
    channelRenderLimit: 10,
    contacts: [],
    contactsFilter: 'byjr', // 'byjr' | 'favorites' | 'phone'
    phoneContacts: [],
    calls: [],
    blocks: [],
    activeConv: null,
    messages: [],
    selectMode: false,
    selectTarget: 'chats', // 'chats' | 'contacts'
    selectedConvIds: new Set(),
    selectedContactIds: new Set(),
    msgSelectMode: false,
    selectedMsgIds: new Set(),
    replyToMsg: null,
    storiesGroups: [],
    unreadCount: 0,
    ws: null,
    wsReconnectTimer: null,
    wsPingInterval: null,
    chatSyncInterval: null,
    isOfflineShell: location.protocol === 'file:' || new URLSearchParams(location.search).get('offline') === '1',
    nearbyActive: false,
    nearbyPeers: [],
    nearbyChats: {},
    // Voice recording
    mediaRecorder: null,
    audioChunks: [],
    recInterval: null,
    recSeconds: 0,
    // WebRTC Call state
    call: {
      active: false,
      callId: null,
      callType: 'audio', // audio | video | group_audio | group_video
      peerId: null,
      peerName: '',
      peerNumber: '',
      peerColor: '#00c896',
      conversationId: null,
      isCaller: false,
      pc: null,
      localStream: null,
      remoteStream: null,
      muted: false,
      camOff: false,
      startedAtMs: 0,
      timerInterval: null,
      ringInterval: null,
      pendingOffer: null,
      pendingIce: [],
    },
  };

  const ICE_SERVERS = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'stun:openrelay.metered.ca:80' },
      {
        urls: 'turn:openrelay.metered.ca:80',
        username: 'openrelayproject',
        credential: 'openrelayproject',
      },
      {
        urls: 'turn:openrelay.metered.ca:443',
        username: 'openrelayproject',
        credential: 'openrelayproject',
      },
      {
        urls: 'turn:openrelay.metered.ca:443?transport=tcp',
        username: 'openrelayproject',
        credential: 'openrelayproject',
      },
    ],
    iceCandidatePoolSize: 6,
  };

  const WALLPAPERS = [
    { id: 'byjr', label: 'بيجر الرئيسية', cls: 'wallpaper-byjr' },
    { id: 'ocean', label: 'محيطي', cls: 'wallpaper-ocean' },
    { id: 'midnight', label: 'ليلي', cls: 'wallpaper-midnight' },
    { id: 'emerald', label: 'زمردي', cls: 'wallpaper-emerald' },
    { id: 'sunset', label: 'غروب', cls: 'wallpaper-sunset' },
    { id: 'sand', label: 'رملي', cls: 'wallpaper-sand' },
  ];

  const I18N = {
    ar: {
      brandSubtitle: 'أهلاً بكم في تطبيق رسائل البيجر 👋',
      createAccount: 'إنشاء حساب جديد',
      signIn: 'تسجيل الدخول',
      profileNameLabel: 'اسم الملف الشخصي',
      profileNamePh: 'مثال: أحمد محمد',
      passwordLabel: 'كلمة السر',
      passwordRegPh: 'أدخل كلمة سر قوية (4 أحرف على الأقل)',
      passwordLoginPh: 'أدخل كلمة السر',
      registerSubmit: 'إنشاء حساب',
      pagerNumberLabel: 'رقم بيجر (9 أرقام)',
      pagerNumberPh: 'مثال: 100000001',
      loginSubmit: 'تسجيل الدخول',
      serverConfigTitle: '⚙️ إعدادات الخادم (للربط بين الأجهزة والإنترنت)',
      serverUrlLabel: 'رابط خادم بيجر (Render HTTPS أو Wi-Fi IP)',
      saveServer: 'حفظ الرابط',
      testServer: 'فحص الاتصال',
      navChats: 'الرسائل',
      navChannels: 'قنوات',
      navCalls: 'الاتصالات',
      navContacts: 'جهات الاتصال',
      navSettings: 'الإعدادات',
      langSettingTitle: 'اللغة / Language',
      langSettingSub: 'تغيير لغة التطبيق بين العربية والإنجليزية',
      appearanceTitle: 'المظهر وخلفية المحادثة',
      appearanceSub: 'تغيير خلفية المحادثة، الوضع الفاتح/الداكن، ولون التطبيق',
      headerChats: 'Byjr',
      headerChannels: 'القنوات',
      headerCalls: 'سجل الاتصالات',
      headerContacts: 'جهات الاتصال',
      headerSettings: 'الإعدادات',
      langSwitchBtn: '🌐 English',
      serverUnreachable: 'جاري إعادة الاتصال بالشبكة... يرجى المحاولة بعد لحظات',
    },
    en: {
      brandSubtitle: 'Welcome to Byjr Messaging App 👋',
      createAccount: 'Create Account',
      signIn: 'Sign In',
      profileNameLabel: 'Profile Name',
      profileNamePh: 'e.g. Alex Carter',
      passwordLabel: 'Password',
      passwordRegPh: 'Enter a strong password (min 4 chars)',
      passwordLoginPh: 'Enter your password',
      registerSubmit: 'Create Account',
      pagerNumberLabel: 'Byjr Number (9 digits)',
      pagerNumberPh: 'e.g. 100000001',
      loginSubmit: 'Sign In',
      serverConfigTitle: '⚙️ Server Settings (Multi-device & Internet)',
      serverUrlLabel: 'Byjr Server URL (Render HTTPS or Wi-Fi IP)',
      saveServer: 'Save URL',
      testServer: 'Test Connection',
      navChats: 'Chats',
      navChannels: 'Channels',
      navCalls: 'Calls',
      navContacts: 'Contacts',
      navSettings: 'Settings',
      langSettingTitle: 'Language / اللغة',
      langSettingSub: 'Switch app language between Arabic & English',
      appearanceTitle: 'Appearance & Chat Wallpaper',
      appearanceSub: 'Change chat wallpaper, dark/light theme & accent color',
      headerChats: 'Byjr',
      headerChannels: 'Channels',
      headerCalls: 'Call History',
      headerContacts: 'Contacts',
      headerSettings: 'Settings',
      langSwitchBtn: '🌐 العربية',
      serverUnreachable: 'Reconnecting to network... please try again in a moment',
    },
  };

  function t(key) {
    return (I18N[state.lang] && I18N[state.lang][key]) || I18N.ar[key] || key;
  }

  function applyLanguage(lang) {
    state.lang = lang === 'en' ? 'en' : 'ar';
    localStorage.setItem('pager_lang', state.lang);
    document.documentElement.lang = state.lang;
    document.documentElement.dir = state.lang === 'en' ? 'ltr' : 'rtl';
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      el.placeholder = t(el.dataset.i18nPlaceholder);
    });
    const authLangBtn = $('authLangBtn');
    if (authLangBtn) authLangBtn.textContent = t('langSwitchBtn');
    const titleMap = {
      chats: t('headerChats'),
      channels: t('headerChannels'),
      calls: t('headerCalls'),
      contacts: t('headerContacts'),
      settings: t('headerSettings'),
    };
    if ($('headerTitle')) $('headerTitle').textContent = titleMap[state.activeTab] || 'Byjr';
  }

  function normalizeDigits(str) {
    return String(str || '').replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776));
  }

  function bindPasswordEyeToggles(root = document) {
    root.querySelectorAll('.eye-toggle-btn').forEach((btn) => {
      btn.onclick = () => {
        const inp = document.getElementById(btn.dataset.eyeFor);
        if (!inp) return;
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        btn.textContent = show ? '🙈' : '👁️';
        btn.classList.toggle('showing', show);
      };
    });
  }

  // -------------------------------------------------------------------------
  // DOM Helpers
  // -------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const isCapacitorLocal = () =>
    window.location.origin === 'https://localhost' ||
    window.location.origin === 'http://localhost' ||
    window.location.protocol === 'capacitor:';
  const apiBase = () => {
    let raw = String(state.serverUrl || '').trim().replace(/\/+$/, '').replace(/\/app$/i, '');
    const isBrokenSavedUrl =
      !raw ||
      /pager-chat-backend\.onrender\.com/i.test(raw) ||
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(raw) ||
      (isCapacitorLocal() && /^http:\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(raw)) ||
      !/^https?:\/\//i.test(raw);
    if (isBrokenSavedUrl && (isCapacitorLocal() || /onrender\.com/i.test(window.location.origin))) {
      raw = DEFAULT_CLOUD_SERVER;
      state.serverUrl = DEFAULT_CLOUD_SERVER;
      try { localStorage.setItem('pager_server_url', DEFAULT_CLOUD_SERVER); } catch {}
    }
    if (raw) return raw;
    if (isCapacitorLocal()) return DEFAULT_CLOUD_SERVER;
    return window.location.origin;
  };
  const wsBase = () => {
    const base = apiBase();
    return base.replace(/^http/i, 'ws');
  };
  const mediaFullUrl = (url) => {
    if (!url) return '';
    if (url.startsWith('http://') || url.startsWith('https://')) return url;
    return apiBase() + url;
  };

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatNumberDisplay(num) {
    const clean = String(num || '').replace(/\D/g, '');
    if (clean.length === 9) return `${clean.slice(0, 3)} ${clean.slice(3, 6)} ${clean.slice(6)}`;
    return clean;
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('ar-EG', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 KB';
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  window.__byjrOpenLink = (url, fileName = '') => {
    if (!url) return false;
    const isApkOrExe = /\.(apk|exe)(\?|$)/i.test(url);
    const isMediaDl = /\/download\/|\.(mp4|mp3|zip|pdf|docx)(\?|$)/i.test(url);
    const fn = fileName || (url.split('/').pop().split('?')[0] || 'Byjr-File');

    // For APK/EXE: ALWAYS use direct HTTP navigation so Android WebView uses the server's real
    // Content-Type (application/vnd.android.package-archive) instead of old audio/mpeg bridge!
    if (isApkOrExe) {
      if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.downloadFile === 'function') {
        showToast(`⬇️ جاري تنزيل ${fn}...`);
        window.pywebview.api.downloadFile(url, fn).then(() => showToast(`✅ تم حفظ ${fn}`)).catch(() => { window.location.href = url; });
        return false;
      }
      showToast(`⬇️ جاري تنزيل ${fn}...`);
      window.location.href = url;
      return false;
    }

    if (isMediaDl) {
      if (window.ByjrNative && typeof window.ByjrNative.downloadFile === 'function') {
        window.ByjrNative.downloadFile(url, fn);
        showToast(`⬇️ جاري حفظ ${fn} على جهازك...`);
        return false;
      }
      if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.downloadFile === 'function') {
        showToast(`⬇️ جاري تنزيل ${fn}...`);
        window.pywebview.api.downloadFile(url, fn).then(() => showToast(`✅ تم حفظ ${fn}`)).catch(() => { window.location.href = url; });
        return false;
      }
      window.location.href = url;
      return false;
    }
    try {
      window.location.href = url;
    } catch {}
    return false;
  };

  function linkifyText(raw) {
    const safe = escapeHtml(raw || '');
    return safe.replace(/(https?:\/\/[^\s<]+)/g, (u) => `<a href="${u}" class="msg-link" onclick="event.stopPropagation(); event.preventDefault(); return window.__byjrOpenLink('${u}');">${u}</a>`);
  }

  function renderAvatar(el, { name, color, url }) {
    if (!el) return;
    el.style.backgroundColor = color || '#00c896';
    if (url) {
      el.style.backgroundImage = `url('${mediaFullUrl(url)}')`;
      el.style.backgroundSize = 'cover';
      el.style.backgroundPosition = 'center';
      el.style.backgroundRepeat = 'no-repeat';
      el.textContent = '';
    } else {
      el.style.backgroundImage = '';
      el.textContent = (name || 'B').trim().charAt(0).toUpperCase();
    }
  }

  function applyUserSettings(settings) {
    const s = settings || {};
    document.documentElement.setAttribute('data-theme', s.theme === 'light' ? 'light' : 'dark');
    document.documentElement.setAttribute('data-font', s.font_size || 'medium');
    if (s.accent) {
      document.documentElement.style.setProperty('--accent', s.accent);
    }
    const wp = s.wallpaper || 'byjr';
    const msgContainer = $('chatMessagesContainer');
    if (msgContainer) {
      WALLPAPERS.forEach((w) => msgContainer.classList.remove(w.cls));
      msgContainer.classList.remove('wallpaper-default');
      const customWp = localStorage.getItem('pager_custom_wallpaper');
      if (wp === 'custom' && customWp) {
        msgContainer.style.backgroundImage = `url('${customWp}')`;
        msgContainer.style.backgroundSize = 'cover';
        msgContainer.style.backgroundPosition = 'center';
      } else {
        msgContainer.style.backgroundImage = '';
        msgContainer.style.backgroundSize = '';
        msgContainer.style.backgroundPosition = '';
        msgContainer.classList.add(`wallpaper-${wp}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Local Account & Contacts Vault (Prevents logout/data loss on server updates)
  // -------------------------------------------------------------------------
  function saveVault(user, password = null) {
    if (!user) return;
    let existing = {};
    try { existing = JSON.parse(localStorage.getItem('pager_vault') || '{}'); } catch {}
    const vault = {
      token: state.token || existing.token || '',
      pager_number: user.pager_number,
      display_name: user.display_name,
      password: password || existing.password || '',
      bio: user.bio || '',
      avatar_color: user.avatar_color || '#0ea5ff',
      settings: user.settings || existing.settings || {},
    };
    localStorage.setItem('pager_vault', JSON.stringify(vault));
  }

  function getVault() {
    try { return JSON.parse(localStorage.getItem('pager_vault') || 'null'); } catch { return null; }
  }

  function saveContactsVault(contacts) {
    if (!Array.isArray(contacts)) return;
    const slim = contacts.map((c) => ({ saved_name: c.saved_name, pager_number: c.pager_number }));
    localStorage.setItem('pager_contacts_vault', JSON.stringify(slim));
  }

  function getContactsVault() {
    try { return JSON.parse(localStorage.getItem('pager_contacts_vault') || '[]'); } catch { return []; }
  }

  async function tryRestoreSessionOnServer() {
    const vault = getVault();
    if (!vault || !vault.token || !vault.pager_number) return false;
    try {
      const res = await fetch(apiBase() + '/api/auth/restore-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...vault,
          contacts: getContactsVault(),
        }),
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (data && data.user) {
        state.user = data.user;
        state.token = data.token;
        localStorage.setItem('pager_token', data.token);
        localStorage.setItem('pager_cached_user', JSON.stringify(data.user));
        saveVault(data.user);
        return true;
      }
    } catch {}
    return false;
  }

  // -------------------------------------------------------------------------
  // Global Persistent Background Audio Player (Never stops when leaving page!)
  // -------------------------------------------------------------------------
  const globalAudio = {
    currentUrl: '',
    currentTitle: '',
  };

  function setupGlobalAudioPlayer() {
    const audioEl = $('globalAudioEl');
    const bar = $('miniAudioBar');
    const toggleBtn = $('miniAudioToggleBtn');
    const nextBtn = $('miniAudioNextBtn');
    const closeBtn = $('miniAudioCloseBtn');
    if (!audioEl || !bar) return;

    const syncButtons = () => {
      const paused = audioEl.paused;
      toggleBtn.textContent = paused ? '▶' : '⏸';
      document.querySelectorAll('.track-play-btn').forEach((btn) => {
        const isThis = btn.dataset.trackUrl === globalAudio.currentUrl;
        btn.classList.toggle('playing', isThis && !paused);
        btn.textContent = isThis && !paused ? '⏸ إيقاف مؤقت' : '▶ تشغيل الزامل';
      });
    };

    const playRandomNextTrack = () => {
      const audioTracks = (globalAudio.playlist && globalAudio.playlist.length)
        ? globalAudio.playlist
        : (state.channelPosts || []).filter((p) => p.post_type === 'audio' && p.media_url);
      if (!audioTracks.length) { syncButtons(); return; }
      const candidates = audioTracks.filter((p) => mediaFullUrl(p.media_url) !== globalAudio.currentUrl);
      const pool = candidates.length ? candidates : audioTracks;
      const pick = pool[Math.floor(Math.random() * pool.length)];
      if (pick) {
        window.__playGlobalAudio(
          pick.media_url,
          pick.title || 'زامل',
          globalAudio.channelTitle || 'بيجر • زوامل',
          globalAudio.playlist
        );
      }
    };

    audioEl.addEventListener('play', () => {
      globalAudio.userPaused = false;
      syncButtons();
      try { if (window.ByjrNative && window.ByjrNative.onAudioPlayState) window.ByjrNative.onAudioPlayState(true); } catch {}
    });
    audioEl.addEventListener('pause', () => {
      syncButtons();
      if (globalAudio.userPaused) {
        try { if (window.ByjrNative && window.ByjrNative.onAudioPlayState) window.ByjrNative.onAudioPlayState(false); } catch {}
      }
    });
    // Anti-unexpected-stop watchdog: recover automatically if network stalls while user didn't pause
    audioEl.addEventListener('stalled', () => {
      if (!globalAudio.userPaused && globalAudio.currentUrl && audioEl.paused) {
        const pos = audioEl.currentTime || 0;
        setTimeout(() => {
          if (!globalAudio.userPaused && audioEl.paused) {
            try { audioEl.currentTime = pos; audioEl.play().catch(() => {}); } catch {}
          }
        }, 900);
      }
    });
    // Native Android AudioFocus callback: pause when an external ad plays, resume from exact position when ad closes!
    window.__byjrAudioFocus = (action) => {
      if (action === 'pause_transient') {
        if (!audioEl.paused) {
          globalAudio.pausedByFocus = true;
          audioEl.pause();
        }
      } else if (action === 'resume') {
        if (globalAudio.pausedByFocus && !globalAudio.userPaused && globalAudio.currentUrl) {
          globalAudio.pausedByFocus = false;
          audioEl.play().catch(() => {});
        }
      }
    };
    // Auto-play a random next zamel from the SAME channel when the current one ends!
    audioEl.addEventListener('ended', playRandomNextTrack);
    audioEl.addEventListener('timeupdate', () => {
      const cur = audioEl.currentTime || 0;
      const dur = audioEl.duration || 0;
      $('miniAudioCur').textContent = dur > 0 ? `${formatDuration(cur)}/${formatDuration(dur)}` : formatDuration(cur);
      // Update live seek slider on the active zamel card
      document.querySelectorAll('.track-seek-wrap').forEach((wrap) => {
        if (wrap.dataset.seekUrl === globalAudio.currentUrl) {
          const sl = wrap.querySelector('.track-seek-slider');
          const cEl = wrap.querySelector('.track-time-cur');
          const dEl = wrap.querySelector('.track-time-dur');
          if (sl && !sl.dataset.dragging && dur > 0) {
            sl.value = String(Math.round((cur / dur) * 1000));
          }
          if (cEl) cEl.textContent = formatDuration(cur);
          if (dEl && dur > 0) dEl.textContent = formatDuration(dur);
        }
      });
    });

    toggleBtn.onclick = () => {
      if (audioEl.paused) {
        globalAudio.userPaused = false;
        audioEl.play().catch(() => {});
      } else {
        globalAudio.userPaused = true;
        audioEl.pause();
      }
    };

    if (nextBtn) nextBtn.onclick = playRandomNextTrack;

    closeBtn.onclick = () => {
      audioEl.pause();
      audioEl.removeAttribute('src');
      audioEl.load();
      globalAudio.currentUrl = '';
      globalAudio.currentTitle = '';
      bar.classList.add('hidden');
      syncButtons();
    };

    window.__playGlobalAudio = (url, title, artist = '', sourceTracks = null) => {
      const fullUrl = mediaFullUrl(url);
      // Snapshot the exact channel's audio playlist so random next track ALWAYS stays inside THIS channel!
      if (Array.isArray(sourceTracks) && sourceTracks.length) {
        globalAudio.playlist = sourceTracks.filter((p) => p && p.media_url);
      } else if (!globalAudio.playlist || !globalAudio.playlist.length || (state.activeChannel && globalAudio.channelId !== state.activeChannel.id)) {
        const currentTracks = (state.channelPosts || []).filter((p) => p.post_type === 'audio' && p.media_url);
        if (currentTracks.length) {
          globalAudio.playlist = currentTracks.slice();
          globalAudio.channelId = state.activeChannel ? state.activeChannel.id : null;
        }
      }
      if (artist) {
        globalAudio.channelTitle = artist;
      } else if (state.activeChannel && state.activeChannel.title) {
        globalAudio.channelTitle = state.activeChannel.title;
      }

      if (globalAudio.currentUrl === fullUrl) {
        if (audioEl.paused) {
          globalAudio.userPaused = false;
          globalAudio.pausedByFocus = false;
          audioEl.play().catch(() => {});
        } else {
          globalAudio.userPaused = true;
          audioEl.pause();
        }
        return;
      }
      globalAudio.userPaused = false;
      globalAudio.pausedByFocus = false;
      globalAudio.currentUrl = fullUrl;
      globalAudio.currentTitle = title || 'ملف صوتي';
      // Keep miniAudioBar hidden per user preference so nothing covers the UI!
      bar.classList.add('hidden');

      audioEl.src = fullUrl;
      audioEl.load();
      audioEl.play().catch(() => {
        setTimeout(() => audioEl.play().catch(() => {}), 250);
      });
      syncButtons();

      if ('mediaSession' in navigator) {
        try {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: globalAudio.currentTitle,
            artist,
            album: 'Byjr • بيجر',
            artwork: [{ src: mediaFullUrl('/assets/channel-issa.jpg'), sizes: '512x512', type: 'image/jpeg' }],
          });
          navigator.mediaSession.setActionHandler('play', () => audioEl.play());
          navigator.mediaSession.setActionHandler('pause', () => audioEl.pause());
          navigator.mediaSession.setActionHandler('nexttrack', playRandomNextTrack);
          navigator.mediaSession.setActionHandler('stop', () => closeBtn.click());
        } catch {}
      }
    };
  }

  // -------------------------------------------------------------------------
  // Real-Time Notifications (Unlocked Sound Chime + Strong Vibration + Native Android + Heads-Up)
  // -------------------------------------------------------------------------
  let sharedAudioCtx = null;
  function unlockAudioContext() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!sharedAudioCtx) sharedAudioCtx = new Ctx();
      if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume().catch(() => {});
    } catch {}
  }
  document.addEventListener('pointerdown', unlockAudioContext, { passive: true });

  function playNotifSound() {
    if (state.user?.settings?.notifications_sound === false) return;
    try {
      unlockAudioContext();
      if (!sharedAudioCtx) return;
      const now = sharedAudioCtx.currentTime;
      [784, 1046].forEach((freq, idx) => {
        const osc = sharedAudioCtx.createOscillator();
        const gain = sharedAudioCtx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now + idx * 0.12);
        gain.gain.setValueAtTime(0.18, now + idx * 0.12);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.12 + 0.22);
        osc.connect(gain);
        gain.connect(sharedAudioCtx.destination);
        osc.start(now + idx * 0.12);
        osc.stop(now + idx * 0.12 + 0.24);
      });
    } catch {}
  }

  function getAnimeCatProfileForMe() {
    const num = String(state.user?.pager_number || '').replace(/\D/g, '');
    window.__byjrCurrentPager = num;
    if (num === '776666666') return { theme: 'pink', phrase: 'يا حمودي' };
    if (num === '770303030') return { theme: 'green', phrase: 'مجد ميو' };
    return null;
  }

  let notifBannerTimer = null;
  function triggerMessageNotification(convId, senderName, previewText) {
    if (state.user?.settings?.notifications_messages === false) return;
    playNotifSound();
    const catProf = getAnimeCatProfileForMe();
    if (catProf && window.ByjrAnimeCat) {
      try { window.ByjrAnimeCat.trigger({ senderName, profile: catProf }); } catch {}
    }
    if (navigator.vibrate) {
      try { navigator.vibrate([220, 80, 220, 80, 300]); } catch {}
    }
    // Trigger Native Android Notification (with Byjr app icon + Home Screen numbered badge + high-priority banner!)
    const badgeNum = Math.max(1, (Number(state.unreadCount) || 0) + 1);
    if (window.ByjrNative) {
      try {
        if (typeof window.ByjrNative.notifyWithCount === 'function') {
          window.ByjrNative.notifyWithCount(senderName || 'بيجر • Byjr', previewText || 'رسالة جديدة', badgeNum);
        } else if (typeof window.ByjrNative.notify === 'function') {
          window.ByjrNative.notify(senderName || 'بيجر • Byjr', previewText || 'رسالة جديدة');
        } else if (typeof window.ByjrNative.showNotification === 'function') {
          window.ByjrNative.showNotification(senderName || 'بيجر • Byjr', previewText || 'رسالة جديدة');
        }
      } catch {}
    }
    if (typeof navigator.setAppBadge === 'function') {
      try { navigator.setAppBadge(badgeNum).catch(() => {}); } catch {}
    }

    state.unreadCount += 1;
    const badge = $('chatsUnreadBadge');
    if (badge) {
      badge.textContent = state.unreadCount > 99 ? '99+' : String(state.unreadCount);
      badge.classList.remove('hidden');
    }

    const banner = $('notifBanner');
    if (banner) {
      const convMatch = (state.conversations || []).find((c) => Number(c.id) === Number(convId));
      const isPinkNotif =
        String(state.user?.verified_badge || '').toLowerCase() === 'pink' ||
        String(state.user?.pager_number || '') === '776666666' ||
        String(convMatch?.verified_badge || '').toLowerCase() === 'pink' ||
        getConvPeerPager(convMatch) === '776666666';
      banner.classList.toggle('notif-pink-diamond', isPinkNotif);
      $('notifTitle').innerHTML = escapeHtml(senderName || 'بيجر') + (isPinkNotif ? verifiedBadgeHtml(true, 'pink') : '');
      $('notifText').textContent = previewText || 'رسالة جديدة';
      banner.classList.remove('hidden');
      banner.onclick = async () => {
        banner.classList.add('hidden');
        await loadConversations();
        const conv = state.conversations.find((c) => c.id === convId);
        if (conv) openChatRoom(conv);
      };
      clearTimeout(notifBannerTimer);
      notifBannerTimer = setTimeout(() => banner.classList.add('hidden'), 4500);
    }

    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(senderName || 'بيجر • Byjr', {
          body: previewText || 'لديك رسالة جديدة',
          icon: '/assets/logo.jpg',
        });
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // API Helper
  // -------------------------------------------------------------------------
  async function api(path, options = {}) {
    if (!navigator.onLine) {
      throw new Error(state.lang === 'en' ? 'No internet connection' : 'لا يوجد اتصال بالإنترنت');
    }
    const headers = Object.assign({}, options.headers || {});
    if (state.token) {
      headers['Authorization'] = `Bearer ${state.token}`;
    }
    if (!(options.body instanceof FormData) && options.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const maxAttempts = options.noRetry ? 1 : 6;
    let res = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let base = apiBase();
      if (attempt >= 2 && base !== DEFAULT_CLOUD_SERVER && (isCapacitorLocal() || /onrender\.com/i.test(window.location.origin))) {
        base = DEFAULT_CLOUD_SERVER;
        state.serverUrl = DEFAULT_CLOUD_SERVER;
        try { localStorage.setItem('pager_server_url', DEFAULT_CLOUD_SERVER); } catch {}
      }
      try {
        res = await fetch(base + path, {
          ...options,
          headers,
        });
      } catch (e) {
        lastErr = e;
        res = null;
      }
      const contentType = res ? (res.headers.get('content-type') || '').toLowerCase() : '';
      const isWakeupOrTransient = !res || res.status === 502 || res.status === 503 || res.status === 504 || !contentType.includes('application/json');
      if (!isWakeupOrTransient) {
        break;
      }
      if (attempt < maxAttempts) {
        if (attempt === 1) {
          showToast(state.lang === 'en' ? 'Connecting, please wait...' : 'جاري الاتصال...');
        }
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      throw new Error(t('serverUnreachable'));
    }
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      throw new Error(t('serverUnreachable'));
    }
    if (!res.ok) {
      if (res.status === 423 && !(state.user && state.user.is_owner)) {
        triggerAppLockScreen(data.detail || 'قام صاحب التطبيق هذا المذهل بإغلاقه');
      }
      // Never auto-logout during server updates/restarts; only logout when user clicks Logout!
      throw new Error(data.detail || (state.lang === 'en' ? 'Server error' : 'حدث خطأ في الاتصال بالخادم'));
    }
    return data;
  }

  // -------------------------------------------------------------------------
  // Copy & Share Helpers
  // -------------------------------------------------------------------------
  async function copyText(text, successMsg = 'تم النسخ إلى الحافظة') {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMsg);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(successMsg);
    }
  }

  function verifiedBadgeHtml(isVerified, badgeType = '') {
    if (!isVerified && !badgeType) return '';
    const t = String(badgeType || '').toLowerCase();
    if (t === 'premium') {
      return '<img class="verified-badge-img premium" src="/assets/badge-premium.png?v=2.4.2" alt="VIP" title="توثيق خاص VIP PREMIUM" />';
    }
    if (t === 'gold') {
      return '<img class="verified-badge-img gold" src="/assets/badge-gold.png?v=2.4.2" alt="✓" title="المستوى الثالث • توثيق ذهبي VIP" />';
    }
    if (t === 'green') {
      return '<img class="verified-badge-img green" src="/assets/badge-green.png?v=2.4.2" alt="✓" title="المستوى الثاني • توثيق أخضر" />';
    }
    if (t === 'pink') {
      return '<img class="verified-badge-img pink" src="/assets/badge-red.png?v=2.4.2" alt="✓" title="توثيق وردي ماسي VIP 💎" />';
    }
    if (t === 'red') {
      return '<img class="verified-badge-img red" src="/assets/badge-red.png?v=2.4.2" alt="✓" title="المستوى الأول • توثيق أحمر" />';
    }
    return '<img class="verified-badge-img blue" src="/assets/badge-blue.png?v=2.4.2" alt="✓" title="قناة رسمية موثقة" />';
  }

  async function shareMyNumber() {
    if (!state.user) return;
    const downloadLink = `${apiBase()}/download`;
    const text = `حمّل تطبيق بيجر (Byjr) للأندرويد وتواصل معي!\nرقمي في بيجر: ${state.user.pager_number}\nرابط تحميل التطبيق (APK):\n${downloadLink}`;
    if (navigator.share) {
      try {
        await navigator.share({ title: 'تحميل تطبيق بيجر • Byjr', text, url: downloadLink });
        return;
      } catch {
        // fallback to copy
      }
    }
    await copyText(text, 'تم نسخ رابط تحميل التطبيق ورقمك');
  }

  // -------------------------------------------------------------------------
  // Auth Flow
  // -------------------------------------------------------------------------
  function setupAuthUI() {
    applyLanguage(state.lang);
    bindPasswordEyeToggles(document);
    // Silent background warmup so cloud is already awake before user taps Sign In / Register
    try { fetch(`${DEFAULT_CLOUD_SERVER}/api/health?w=${Date.now()}`, { cache: 'no-store' }).catch(() => {}); } catch {}

    $('authLangBtn').onclick = () => {
      applyLanguage(state.lang === 'ar' ? 'en' : 'ar');
    };

    $('serverUrlInput').value = state.serverUrl || DEFAULT_CLOUD_SERVER;

    $('saveServerUrlBtn').onclick = () => {
      let val = $('serverUrlInput').value.trim().replace(/\/+$/, '').replace(/\/app$/i, '');
      if (!val || /pager-chat-backend\.onrender\.com/i.test(val)) val = DEFAULT_CLOUD_SERVER;
      if (val && !/^https?:\/\//i.test(val)) val = 'https://' + val;
      $('serverUrlInput').value = val;
      state.serverUrl = val;
      localStorage.setItem('pager_server_url', state.serverUrl);
      showToast(state.lang === 'en' ? 'Server URL saved' : 'تم حفظ رابط الخادم بنجاح');
    };

    $('testServerBtn').onclick = async () => {
      $('saveServerUrlBtn').click();
      const statusEl = $('serverStatusText');
      statusEl.textContent = state.lang === 'en' ? 'Checking connection...' : 'جاري فحص الاتصال...';
      try {
        const res = await fetch(apiBase() + '/api/health');
        const data = await res.json();
        if (res.ok && data.status === 'ok') {
          statusEl.textContent = state.lang === 'en' ? '✅ Connected to Byjr server!' : '✅ تم الاتصال بخادم بيجر بنجاح! يمكنك تسجيل الدخول الآن.';
          statusEl.style.color = '#10b981';
        } else {
          throw new Error('bad');
        }
      } catch {
        statusEl.textContent = state.lang === 'en' ? '❌ Could not connect to this URL' : '❌ تعذر الاتصال بهذا الرابط — تأكد منه ومن تشغيل الخادم';
        statusEl.style.color = '#ef4444';
      }
    };

    $('tabRegisterBtn').onclick = () => {
      $('tabRegisterBtn').classList.add('active');
      $('tabLoginBtn').classList.remove('active');
      $('registerForm').classList.remove('hidden');
      $('loginForm').classList.add('hidden');
    };
    $('tabLoginBtn').onclick = () => {
      $('tabLoginBtn').classList.add('active');
      $('tabRegisterBtn').classList.remove('active');
      $('loginForm').classList.remove('hidden');
      $('registerForm').classList.add('hidden');
    };

    $('registerForm').onsubmit = async (e) => {
      e.preventDefault();
      const display_name = $('regName').value.trim();
      const password = $('regPassword').value;
      try {
        const res = await api('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({ display_name, password, device_name: navigator.userAgent.slice(0, 60) }),
        });
        state.token = res.token;
        state.user = res.user;
        localStorage.setItem('pager_token', res.token);
        saveVault(res.user, password);
        sbSyncSessionInBackground(res.user, password);
        applyUserSettings(res.user.settings);

        // Show celebratory 9-digit number modal
        $('welcomePagerNumber').textContent = formatNumberDisplay(res.user.pager_number);
        $('welcomeNumberModal').classList.remove('hidden');
        $('welcomeCopyBtn').onclick = () => copyText(res.user.pager_number, 'تم نسخ رقمك المكون من 9 أرقام');
        $('welcomeShareBtn').onclick = shareMyNumber;
        $('welcomeContinueBtn').onclick = () => {
          $('welcomeNumberModal').classList.add('hidden');
          enterApp();
        };
      } catch (err) {
        showToast(err.message);
      }
    };

    $('loginForm').onsubmit = async (e) => {
      e.preventDefault();
      const stripBidi = (s) => String(s || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim();
      const pager_number = normalizeDigits(stripBidi($('loginNumber').value)).replace(/\D/g, '');
      const password = stripBidi($('loginPassword').value);
      try {
        const res = await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ pager_number, password, device_name: navigator.userAgent.slice(0, 60) }),
        });
        state.token = res.token;
        state.user = res.user;
        localStorage.setItem('pager_token', res.token);
        saveVault(res.user, password);
        sbSyncSessionInBackground(res.user, password);
        applyUserSettings(res.user.settings);
        showToast(`مرحباً بعودتك يا ${res.user.display_name}`);
        enterApp();
      } catch (err) {
        const sbRes = await sbFallbackLogin(pager_number, password);
        if (sbRes && sbRes.user) {
          state.token = sbRes.token;
          state.user = sbRes.user;
          localStorage.setItem('pager_token', sbRes.token);
          saveVault(sbRes.user, password);
          applyUserSettings(sbRes.user.settings);
          showToast(`مرحباً بعودتك يا ${sbRes.user.display_name}`);
          enterApp();
          return;
        }
        const vault = getVault();
        if (vault && vault.pager_number === pager_number && vault.password === password) {
          const restored = await tryRestoreSessionOnServer();
          if (restored) {
            applyUserSettings(state.user.settings);
            showToast(`مرحباً بعودتك يا ${state.user.display_name}`);
            enterApp();
            return;
          }
        }
        showToast(err.message);
      }
    };
  }

  function _urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const arr = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
    return arr;
  }

  async function ensureWebPushSubscribed(promptUser = false) {
    try {
      if (!state.token || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return false;
      if (Notification.permission === 'default' && promptUser) {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') return false;
      }
      if (Notification.permission !== 'granted') return false;
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        const keyRes = await api('/api/push/vapid-public-key');
        const pubKey = keyRes && keyRes.public_key ? String(keyRes.public_key) : '';
        if (!pubKey) return false;
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: _urlBase64ToUint8Array(pubKey),
        });
      }
      const subJson = sub.toJSON ? sub.toJSON() : JSON.parse(JSON.stringify(sub));
      if (subJson && subJson.endpoint && subJson.keys) {
        await api('/api/push/subscribe', {
          method: 'POST',
          body: JSON.stringify({ endpoint: subJson.endpoint, keys: subJson.keys }),
        });
        return true;
      }
    } catch {}
    return false;
  }

  async function unsubscribeWebPush() {
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        const ep = sub.endpoint;
        if (state.token && ep) {
          await api('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: ep }) }).catch(() => {});
        }
        await sub.unsubscribe().catch(() => {});
      }
    } catch {}
  }

  async function enterApp() {
    if ('Notification' in window && Notification.permission === 'default') {
      try { Notification.requestPermission().then(() => ensureWebPushSubscribed(false)).catch(() => {}); } catch {}
    }
    if (state.user) {
      localStorage.setItem('pager_cached_user', JSON.stringify(state.user));
      saveVault(state.user);
      syncProfileToNative(state.user);
      if (window.ByjrNative && typeof window.ByjrNative.saveToken === 'function' && state.token) {
        try { window.ByjrNative.saveToken(state.token, Number(state.user.id) || 0); } catch {}
      }
    }
    document.documentElement.classList.add('byjr-logged-in');
    $('authScreen').classList.add('hidden');
    $('appShell').classList.remove('hidden');
    applyExclusiveUserTheme(state.user);
    renderSettingsProfileHeader();
    await ensureMyE2EEKeypair();
    if ('Notification' in window && Notification.permission === 'default') {
      try { Notification.requestPermission().catch(() => {}); } catch {}
    }
    if (state.user && state.user.early_access && !window.__byjrGoldEarlyTimer) {
      // Gold VIP Early-Access: checks for new updates every 10s so Gold users get updates before everyone else!
      window.__byjrGoldEarlyTimer = setInterval(() => {
        if (navigator.onLine) checkForLiveUpdate();
      }, 10000);
    }
    connectWebSocket();
    ensureWebPushSubscribed(false);
    await Promise.all([loadConversations(), loadStories(), loadChannels(), loadContacts(), loadCalls(), loadBlocks()]);
    // Deep-link from closed-app push notification click (?conv=ID or ?call=ID)
    try {
      const sp = new URLSearchParams(location.search || '');
      const deepConv = Number(sp.get('conv') || 0);
      const deepCall = Number(sp.get('call') || 0);
      if (deepConv > 0) {
        const targetConv = (state.conversations || []).find((c) => Number(c.id) === deepConv);
        if (targetConv) openChatRoom(targetConv);
        history.replaceState({}, '', '/app');
      } else if (deepCall > 0) {
        const pc = await api('/api/calls/pending');
        if (pc && pc.call && pc.call.call_id) {
          window.__lastRungCallId = pc.call.call_id;
          handleIncomingCallEvent(pc.call);
        }
        history.replaceState({}, '', '/app');
      }
    } catch {}
    if (!window.__byjrConvPollTimer) {
      window.__byjrConvPollTimer = setInterval(async () => {
        if (!state.token || !navigator.onLine || state.isOfflineShell) return;
        loadConversations().catch(() => {});
        try {
          if (!state.call || !state.call.active) {
            const pc = await api('/api/calls/pending');
            if (pc && pc.call && pc.call.call_id && window.__lastRungCallId !== pc.call.call_id) {
              window.__lastRungCallId = pc.call.call_id;
              handleIncomingCallEvent(pc.call);
              if (window.ByjrNative && typeof window.ByjrNative.notifyWithCount === 'function') {
                window.ByjrNative.notifyWithCount(
                  '📞 مكالمة واردة • بيجر',
                  `${pc.call.from_user?.display_name || 'مستخدم بيجر'} يتصل بك الآن...`,
                  1
                );
              }
            }
          }
        } catch {}
      }, 6000);
    }
  }

  async function handleLogout(callApi = true) {
    await unsubscribeWebPush();
    if (callApi && state.token) {
      try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    }
    state.token = '';
    state.user = null;
    localStorage.removeItem('pager_token');
    localStorage.removeItem('pager_cached_user');
    localStorage.removeItem('pager_vault');
    if (window.ByjrNative && typeof window.ByjrNative.clearToken === 'function') {
      try { window.ByjrNative.clearToken(); } catch {}
    }
    if (state.ws) {
      try { state.ws.close(); } catch {}
      state.ws = null;
    }
    $('chatRoomView').classList.add('hidden');
    $('dialerView').classList.add('hidden');
    $('newActionView').classList.add('hidden');
    document.documentElement.classList.remove('byjr-logged-in');
    $('appShell').classList.add('hidden');
    $('authScreen').classList.remove('hidden');
  }

  // -------------------------------------------------------------------------
  // Real-Time WebSocket
  // -------------------------------------------------------------------------
  function connectWebSocket() {
    if (!state.token) return;
    clearTimeout(state.wsReconnectTimer);
    if (state.ws) {
      try { state.ws.close(); } catch {}
    }

    const ws = new WebSocket(`${wsBase()}/ws?token=${encodeURIComponent(state.token)}`);
    state.ws = ws;

    ws.onopen = () => {
      $('connectionDot').classList.remove('offline');
      $('connectionDot').classList.add('online');
      $('offlineBanner').classList.add('hidden');
      // 20-second heartbeat keeps WebSocket alive through Render proxy & mobile 4G NAT!
      clearInterval(state.wsPingInterval);
      state.wsPingInterval = setInterval(() => {
        if (state.ws && state.ws.readyState === WebSocket.OPEN) {
          wsSend({ event: 'ping' });
        }
      }, 15000);
      if (state.activeConv) syncNewMessagesIncremental();
      flushOfflineOutbox();
    };

    ws.onclose = (ev) => {
      clearInterval(state.wsPingInterval);
      $('connectionDot').classList.remove('online');
      $('connectionDot').classList.add('offline');
      if (ev && ev.code === 4023) {
        triggerAppLockScreen('قام صاحب التطبيق هذا المذهل بإغلاقه');
        return;
      }
      if (state.token) {
        state.wsReconnectTimer = setTimeout(connectWebSocket, 900);
      }
    };

    ws.onmessage = async (ev) => {
      let data;
      try { data = JSON.parse(ev.data); } catch { return; }

      switch (data.event) {
        case 'app_locked':
          if (!(state.user && state.user.is_owner)) {
            triggerAppLockScreen(data.message || 'قام صاحب التطبيق هذا المذهل بإغلاقه');
          }
          break;
        case 'new_message':
          // Render incoming message INSTANTLY (0ms) — never block on HTTP loadConversations()!
          if (state.activeConv && state.activeConv.id === data.conversation_id) {
            appendMessageToUI(data.message);
            if (data.message && !data.message.is_mine) {
              updateChatPeerStatusDisplay(state.activeConv);
              const catProf = getAnimeCatProfileForMe();
              if (catProf && window.ByjrAnimeCat) {
                try { window.ByjrAnimeCat.trigger({ senderName: data.message.sender_name, profile: catProf }); } catch {}
              }
            }
          }
          if (data.message && !data.message.is_mine && (document.hidden || !state.activeConv || state.activeConv.id !== data.conversation_id)) {
            let preview =
              data.message.msg_type === 'voice'
                ? '🎤 رسالة صوتية'
                : data.message.msg_type === 'image'
                ? '📷 صورة'
                : data.message.msg_type === 'video'
                ? '🎬 فيديو'
                : data.message.content || 'رسالة جديدة';
            if (typeof preview === 'string' && preview.startsWith(E2EE_PREFIX)) {
              const targetConv = state.conversations.find((c) => c.id === data.conversation_id);
              if (targetConv?.peer?.e2ee_public_key) {
                const dec = await e2eeDecryptText(preview, targetConv.peer.e2ee_public_key);
                preview = dec && !dec.locked ? dec.text : 'رسالة جديدة';
              } else {
                preview = 'رسالة جديدة';
              }
            }
            triggerMessageNotification(data.conversation_id, data.message.sender_name, preview);
          }
          // Refresh conversation sidebar asynchronously without blocking message display
          clearTimeout(window.__byjrConvRefreshT);
          window.__byjrConvRefreshT = setTimeout(() => { loadConversations().catch(() => {}); }, 220);
          break;

        case 'messages_deleted':
          if (state.activeConv && state.activeConv.id === data.conversation_id) {
            const delSet = new Set(data.message_ids || []);
            state.messages = state.messages.filter((m) => !delSet.has(m.id));
            delSet.forEach((id) => {
              const el = document.querySelector(`.msg-wrap[data-msg-id="${id}"]`);
              if (el) el.remove();
            });
            updatePinnedMsgBanner();
          }
          await loadConversations();
          break;

        case 'message_updated':
          if (state.activeConv && state.activeConv.id === data.conversation_id && data.message) {
            updateMsgReactionsInPlace(data.message);
          }
          break;

        case 'conversation_updated':
          await loadConversations();
          break;

        case 'receipt_update':
          if (state.activeConv && Number(state.activeConv.id) === Number(data.conversation_id)) {
            const readUp = Number(data.read_up_to) || 0;
            const delivUp = Number(data.delivered_up_to) || 0;
            document.querySelectorAll('.msg-receipt[data-receipt-msg]').forEach((el) => {
              const mid = Number(el.dataset.receiptMsg) || 0;
              if (readUp > 0 && mid <= readUp) {
                el.className = 'msg-receipt read';
                el.textContent = '✓✓';
              } else if (delivUp > 0 && mid <= delivUp && !el.classList.contains('read')) {
                el.className = 'msg-receipt delivered';
                el.textContent = '✓✓';
              }
            });
          }
          break;

        case 'channel_updated':
          await loadChannels();
          if (state.activeChannel && Number(state.activeChannel.id) === Number(data.channel_id)) {
            await loadChannelPosts(state.activeChannel.id, true);
          }
          break;

        case 'stories_updated':
          loadStories().catch(() => {});
          break;

        case 'presence':
          if (state.activeConv && state.activeConv.peer && state.activeConv.peer.id === data.user_id) {
            state.activeConv.is_online = !!data.is_online;
            if (!data.is_online && state.activeConv.peer) {
              state.activeConv.peer.last_seen = new Date().toISOString();
            }
            updateChatPeerStatusDisplay(state.activeConv);
          }
          break;

        case 'typing':
          if (state.activeConv && state.activeConv.id === data.conversation_id) {
            if (data.is_typing) {
              clearInterval(state.peerStatusBlinkTimer);
              const stEl = $('chatPeerStatus');
              if (stEl) {
                stEl.style.opacity = '1';
                stEl.classList.add('status-online');
                stEl.textContent = `${data.display_name} يكتب الآن...`;
              }
            } else {
              updateChatPeerStatusDisplay(state.activeConv);
            }
          }
          break;

        case 'incoming_call':
          handleIncomingCallEvent(data);
          break;

        case 'call_accept':
          await handleCallAcceptedByRemote(data);
          break;

        case 'call_reject':
          showToast('تم رفض المكالمة');
          cleanupCall('rejected');
          break;

        case 'call_end':
          showToast('انتهت المكالمة');
          cleanupCall('ended');
          break;

        case 'webrtc_offer':
          await handleWebRTCOffer(data);
          break;

        case 'webrtc_answer':
          await handleWebRTCAnswer(data);
          break;

        case 'webrtc_ice':
          await handleWebRTCIce(data);
          break;

        case 'ws_voice_chunk':
          handleWsVoiceChunk(data);
          break;
      }
    };
  }

  function wsSend(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
    }
  }

  // -------------------------------------------------------------------------
  // Tabs Navigation
  // -------------------------------------------------------------------------
  function isCurrentUserVerified() {
    if (!state.user) return false;
    return !!(state.user.is_verified || state.user.is_owner || String(state.user.verified_badge || '').trim());
  }

  function canAccessContentHub() {
    if (!state.user) return false;
    return !!(state.user.is_owner || ['770303030', '555555555'].includes(String(state.user.pager_number || '')));
  }

  function updateXTabVisibility() {
    const canSeeX = isCurrentUserVerified();
    document.querySelectorAll('.nav-btn[data-tab="x"], .rail-item[data-rail-tab="x"]').forEach((el) => {
      el.classList.toggle('hidden', !canSeeX);
    });
    const canSeeContent = canAccessContentHub();
    document.querySelectorAll('.nav-btn[data-tab="content"], .rail-item[data-rail-tab="content"]').forEach((el) => {
      el.classList.toggle('hidden', !canSeeContent);
    });
    const isOwner = !!(state.user && state.user.is_owner);
    if ($('contentAddAnimeBtn')) {
      $('contentAddAnimeBtn').classList.toggle('hidden', !isOwner);
      $('contentAddAnimeBtn').style.display = isOwner ? '' : 'none';
    }
    if ($('contentAddEpBtn')) {
      $('contentAddEpBtn').classList.toggle('hidden', !isOwner);
      $('contentAddEpBtn').style.display = isOwner ? '' : 'none';
    }
    if (!canSeeX && state.activeTab === 'x') {
      activateTab('chats');
    }
    if (!canSeeContent && state.activeTab === 'content') {
      activateTab('chats');
    }
  }

  function closeAllRoomViews(exceptId = '') {
    ['chatRoomView', 'channelRoomView', 'dialerView', 'profileMediaView', 'xAccountProfileView', 'contentDetailView'].forEach((id) => {
      if (id === exceptId) return;
      const el = $(id);
      if (el) el.classList.add('hidden');
    });
    if (exceptId !== 'chatRoomView') {
      state.activeConv = null;
      clearInterval(state.peerStatusBlinkTimer);
    }
    if (exceptId !== 'channelRoomView') state.activeChannel = null;
  }

  function activateTab(tab) {
    if (tab === 'x' && !isCurrentUserVerified()) {
      showToast('تبويب المنشورات 𝕏 مخصص للحسابات الموثقة فقط');
      return;
    }
    if (tab === 'content' && !canAccessContentHub()) {
      return;
    }
    document.body.classList.toggle('content-cinema-mode', tab === 'content');
    document.body.classList.toggle('x-fullscreen-mode', tab === 'x');
    if (window.innerWidth < 900 || tab === 'content' || tab === 'x') {
      closeAllRoomViews('');
    }
    state.activeTab = tab;
    exitSelectMode();
    closeAllDropdowns();
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.rail-item[data-rail-tab]').forEach((b) => b.classList.toggle('active', b.dataset.railTab === tab));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    const panelMap = {
      chats: 'tabChats',
      x: 'tabX',
      channels: 'tabChannels',
      content: 'tabContent',
      calls: 'tabCalls',
      contacts: 'tabContacts',
      settings: 'tabSettings',
    };
    if (panelMap[tab] && $(panelMap[tab])) $(panelMap[tab]).classList.add('active');
    const titleMap = {
      chats: 'Byjr',
      x: 'بيجر 𝕏 • المنشورات',
      channels: t('headerChannels'),
      content: 'المحتوى • عالم الأنمي',
      calls: t('headerCalls'),
      contacts: t('headerContacts'),
      settings: t('headerSettings'),
    };
    $('headerTitle').textContent = titleMap[tab] || 'Byjr';
    $('chatsMenuBtn').classList.toggle('hidden', tab !== 'chats');
    if (tab === 'content') loadContentHub();

    if (tab === 'chats') {
      state.unreadCount = 0;
      const badge = $('chatsUnreadBadge');
      if (badge) badge.classList.add('hidden');
      loadConversations();
    }
    if (tab === 'x') loadXFeed(true, true);
    if (tab === 'channels') loadChannels();
    if (tab === 'calls') loadCalls();
    if (tab === 'contacts') loadContacts();
    if (tab === 'settings') renderSettingsProfileHeader();
  }

  function setupTabs() {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.onclick = () => activateTab(btn.dataset.tab);
    });
    document.querySelectorAll('.rail-item[data-rail-tab]').forEach((btn) => {
      btn.onclick = () => activateTab(btn.dataset.railTab);
    });
    document.querySelectorAll('.rail-item[data-rail-action="notifications"]').forEach((btn) => {
      btn.onclick = () => openNotificationsModal();
    });
    if ($('railProfileBtn')) $('railProfileBtn').onclick = () => activateTab('settings');
    if ($('headerQuickCallsBtn')) $('headerQuickCallsBtn').onclick = () => activateTab('calls');
    if ($('welcomeStartChatBtn')) $('welcomeStartChatBtn').onclick = () => openNewDirectChatModal();
  }

  function hideWaEmojiPopup() {
    const pop = $('waEmojiPopup');
    if (pop) pop.classList.add('hidden');
  }

  const EXTRA_EMOJIS = [
    '❤️','👍','🔥','😂','😮','😢','🙏','😍','🥰','🤩','😎','🥳',
    '👏','🙌','💯','✨','🎉','🤝','💪','🌹','💔','😭','😡','🤯',
    '🫡','🤲','🕌','🇵🇸','🇾🇪','🎵','🎶','🎙️','⭐','🌟','💎','👑',
    '✅','❌','⚡','💙','💚','🤍'
  ];

  function showWaEmojiPopup(anchorEl, onPickEmoji) {
    const pop = $('waEmojiPopup');
    if (!pop || !anchorEl) return;
    const rect = anchorEl.getBoundingClientRect();
    const topPos = Math.max(70, rect.top - 58);
    const centerX = Math.min(window.innerWidth - 175, Math.max(175, rect.left + rect.width / 2));
    pop.style.top = `${topPos}px`;
    pop.style.left = `${centerX}px`;
    pop.classList.remove('hidden');
    pop.querySelectorAll('.wa-em[data-em]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        hideWaEmojiPopup();
        await onPickEmoji(btn.dataset.em);
      };
    });
    const moreBtn = $('waEmojiMoreBtn');
    if (moreBtn) {
      moreBtn.onclick = (e) => {
        e.stopPropagation();
        hideWaEmojiPopup();
        openModal(
          state.lang === 'en' ? 'Choose Emoji' : 'اختر إيموجي للتفاعل',
          `<div class="more-emoji-grid">${EXTRA_EMOJIS.map((em) => `<button type="button" class="more-emoji-btn" data-more-em="${em}">${em}</button>`).join('')}</div>`
        );
        document.querySelectorAll('.more-emoji-btn').forEach((b) => {
          b.onclick = async () => {
            closeModal();
            await onPickEmoji(b.dataset.moreEm);
          };
        });
      };
    }
  }

  function closeAllDropdowns() {
    $('chatsDropdown').classList.add('hidden');
    $('chatRoomDropdown').classList.add('hidden');
    hideWaEmojiPopup();
  }

  // -------------------------------------------------------------------------
  // TAB 1: CHATS (Three-Dot Menu, Select All, Delete All, + FAB)
  // -------------------------------------------------------------------------
  async function loadConversations() {
    try {
      const prevMap = new Map((state.conversations || []).map((c) => [c.id, c.last_message ? c.last_message.id : 0]));
      const hadInitialConvs = state.conversations && state.conversations.length > 0;
      const res = await api('/api/conversations');
      state.conversations = res.conversations || [];
      try { localStorage.setItem('byjr_cache_convs', JSON.stringify(state.conversations)); } catch {}
      // Update bottom tab total green unread badge accurately from server counts
      const totalUnread = state.conversations.reduce((acc, c) => acc + (Number(c.unread_count) || 0), 0);
      state.unreadCount = totalUnread;
      const tabBadge = $('chatsUnreadBadge');
      if (tabBadge) {
        if (totalUnread > 0) {
          tabBadge.textContent = totalUnread > 99 ? '99+' : String(totalUnread);
          tabBadge.classList.remove('hidden');
          if (typeof navigator.setAppBadge === 'function') {
            try { navigator.setAppBadge(totalUnread).catch(() => {}); } catch {}
          }
        } else {
          tabBadge.classList.add('hidden');
          if (typeof navigator.clearAppBadge === 'function') {
            try { navigator.clearAppBadge().catch(() => {}); } catch {}
          }
          if (window.ByjrNative && typeof window.ByjrNative.clearNotifications === 'function') {
            try { window.ByjrNative.clearNotifications(); } catch {}
          }
        }
      }
      // Fallback notification if a new message arrived while WS was reconnecting
      if (hadInitialConvs) {
        for (const c of state.conversations) {
          const prevLastId = prevMap.get(c.id) || 0;
          const lm = c.last_message;
          if (lm && lm.id > prevLastId && lm.sender_id !== state.user?.id && (!state.activeConv || state.activeConv.id !== c.id || document.hidden)) {
            let pv = lm.preview || 'رسالة جديدة';
            if (typeof pv === 'string' && pv.startsWith(E2EE_PREFIX)) {
              if (c.peer && c.peer.e2ee_public_key) {
                const dec = await e2eeDecryptText(pv, c.peer.e2ee_public_key);
                pv = dec && !dec.locked ? dec.text : 'رسالة جديدة';
              } else {
                pv = 'رسالة جديدة';
              }
            }
            triggerMessageNotification(c.id, c.title, pv);
          }
        }
      }
      renderConversations();
    } catch {
      if (!state.conversations.length) {
        try {
          const cached = JSON.parse(localStorage.getItem('byjr_cache_convs') || '[]');
          if (cached.length) { state.conversations = cached; renderConversations(); }
        } catch {}
      }
    }
  }

  function bumpConversationToTop(convId, msgObj) {
    const cid = Number(convId);
    if (!cid || !msgObj) return;
    const nowIso = msgObj.created_at || new Date().toISOString();
    const preview =
      msgObj.msg_type === 'voice'
        ? '🎤 رسالة صوتية'
        : msgObj.msg_type === 'image'
        ? '📷 صورة'
        : msgObj.msg_type === 'video'
        ? '🎬 فيديو'
        : msgObj.content || '';
    const lastMsg = {
      id: msgObj.id,
      msg_type: msgObj.msg_type || 'text',
      preview,
      created_at: nowIso,
      sender_id: msgObj.sender_id,
    };
    let found = state.conversations.find((c) => Number(c.id) === cid);
    if (!found && state.activeConv && Number(state.activeConv.id) === cid) {
      found = { ...state.activeConv };
      state.conversations.unshift(found);
    }
    if (found) {
      found.last_message = lastMsg;
      found.updated_at = nowIso;
      if (state.activeConv && Number(state.activeConv.id) === cid) {
        found.unread_count = 0;
      }
      renderConversations();
    }
    loadConversations().catch(() => {});
  }

  function renderConversations() {
    const q = ($('chatsSearchInput').value || '').trim().toLowerCase();
    const list = $('chatsList');
    const chatFilter = state.chatQuickFilter || 'all';
    const bannerCnt = $('chatsBannerCount');
    if (bannerCnt) {
      const totalUnread = state.conversations.reduce((acc, c) => acc + (c.unread_count || 0), 0);
      bannerCnt.textContent = String(totalUnread > 0 ? totalUnread : state.conversations.length);
    }
    const filtered = state.conversations
      .filter((c) => {
        if (chatFilter === 'unread' && !(Number(c.unread_count || 0) > 0)) return false;
        if (chatFilter === 'groups' && c.type !== 'group') return false;
        if (chatFilter === 'verified' && !(c.is_verified || c.verified_badge)) return false;
        return (
          (c.title || '').toLowerCase().includes(q) ||
          (c.subtitle || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (!!a.is_pinned !== !!b.is_pinned) return a.is_pinned ? -1 : 1;
        const ta = (a.last_message && a.last_message.created_at) || a.updated_at || '';
        const tb = (b.last_message && b.last_message.created_at) || b.updated_at || '';
        return tb.localeCompare(ta);
      });

    const isOfflineNow = !navigator.onLine || state.isOfflineShell;
    const nearbyMatches = isOfflineNow
      ? (state.nearbyPeers || []).filter(
          (p) =>
            (p.display_name || '').toLowerCase().includes(q) ||
            (p.pager_number || '').includes(q)
        )
      : [];

    $('chatsEmpty').classList.toggle('hidden', filtered.length > 0 || nearbyMatches.length > 0);
    list.innerHTML = '';

    // When internet is OFF, show currently connected nearby users directly in the chats list (1-tap chat, no Add Contact needed!)
    nearbyMatches.forEach((peer) => {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.innerHTML = `
        <div class="avatar" style="background-color:${escapeHtml(peer.avatar_color || '#0ea5ff')}">
          ${escapeHtml((peer.display_name || 'ب').charAt(0))}
          <span class="online-badge"></span>
        </div>
        <div class="row-content">
          <div class="row-top">
            <span class="row-title">${escapeHtml(peer.display_name || 'مستخدم بيجر')}</span>
            <span class="row-time" style="color:#34d399;font-weight:700;">متصل الآن</span>
          </div>
          <div class="row-sub" dir="ltr" style="text-align:right">${escapeHtml(formatNumberDisplay(peer.pager_number))}</div>
        </div>
      `;
      row.onclick = () => openNearbyChatRoom(peer);
      list.appendChild(row);
    });

    filtered.forEach((conv) => {
      const row = document.createElement('div');
      row.className = 'list-row' + (state.selectedConvIds.has(conv.id) ? ' selected' : '');

      const checkHtml = state.selectMode && state.selectTarget === 'chats'
        ? `<input type="checkbox" class="row-checkbox" ${state.selectedConvIds.has(conv.id) ? 'checked' : ''} />`
        : '';

      const rawPreview = conv.last_message ? conv.last_message.preview : conv.subtitle;
      const isEncPreview = typeof rawPreview === 'string' && rawPreview.startsWith(E2EE_PREFIX);
      const lastPreview = isEncPreview ? 'رسالة جديدة' : rawPreview;
      const lastTime = conv.last_message ? formatTime(conv.last_message.created_at) : '';
      const initial = conv.type === 'self'
        ? (state.user?.display_name || 'م').charAt(0)
        : conv.type === 'group'
        ? '👥'
        : (conv.title || 'ب').charAt(0);
      const avatarStyle = conv.avatar_url
        ? `background-image:url('${mediaFullUrl(conv.avatar_url)}');background-color:${conv.avatar_color}`
        : `background-color:${conv.avatar_color}`;

      const unreadNum = Number(conv.unread_count) || 0;
      const unreadBadgeHtml = unreadNum > 0
        ? `<span class="unread-badge-green">${unreadNum > 99 ? '99+' : unreadNum}</span>`
        : '';

      const peerNumConv = conv.type === 'direct' ? getConvPeerPager(conv) : '';
      const isLionConv = !!(window.ByjrLionVip && window.ByjrLionVip.isLionUser(peerNumConv));
      const vipAvatarCls = isLionConv
        ? ' lion-vip-avatar-host avatar-vip-gold-fire'
        : conv.verified_badge === 'premium'
        ? ' avatar-vip-premium'
        : conv.verified_badge === 'gold'
        ? ' avatar-vip-gold'
        : conv.verified_badge === 'pink'
        ? ' avatar-vip-pink'
        : conv.verified_badge === 'green'
        ? ' avatar-vip-green'
        : conv.verified_badge === 'red'
        ? ' avatar-vip-red'
        : '';
      if (conv.verified_badge === 'pink') row.classList.add('chat-item-pink-diamond');
      if (isLionConv) row.classList.add('chat-item-gold-fire');

      row.innerHTML = `
        ${checkHtml}
        <div class="avatar${vipAvatarCls}" style="${isLionConv ? 'background-color:#140702' : avatarStyle}">
          ${isLionConv ? window.ByjrLionVip.inlineMiniHtml() : (conv.avatar_url ? '' : escapeHtml(initial))}
          ${conv.is_online && conv.type === 'direct' ? '<span class="online-badge"></span>' : ''}
        </div>
        <div class="row-content">
          <div class="row-top">
            <span class="row-title">${conv.is_pinned ? '📌 ' : ''}${escapeHtml(conv.title)}${verifiedBadgeHtml(conv.is_verified, conv.verified_badge)}</span>
            <span class="row-time" ${unreadNum > 0 ? 'style="color:#22c55e;font-weight:700;"' : ''}>${escapeHtml(lastTime)}</span>
          </div>
          <div class="row-bottom-line">
            <div class="row-sub" data-conv-preview="${conv.id}">${escapeHtml(lastPreview)}</div>
            ${unreadBadgeHtml}
          </div>
        </div>
      `;
      if (isEncPreview && conv.peer && conv.peer.e2ee_public_key) {
        e2eeDecryptText(rawPreview, conv.peer.e2ee_public_key).then((dec) => {
          const subEl = row.querySelector(`[data-conv-preview="${conv.id}"]`);
          if (subEl && dec && !dec.locked) subEl.textContent = dec.text;
        });
      }

      // Long-press to select individual chat (Pin / Block / Delete) without copying text!
      let rowTimer = null;
      let longPressed = false;
      row.addEventListener('pointerdown', () => {
        longPressed = false;
        rowTimer = setTimeout(() => {
          longPressed = true;
          if (!state.selectMode || state.selectTarget !== 'chats') {
            enterSelectMode(false, 'chats');
          }
          toggleConvSelection(conv.id);
        }, 420);
      });
      row.addEventListener('pointerup', () => clearTimeout(rowTimer));
      row.addEventListener('pointerleave', () => clearTimeout(rowTimer));

      row.onclick = () => {
        if (longPressed) return;
        if (state.selectMode && state.selectTarget === 'chats') {
          toggleConvSelection(conv.id);
        } else {
          openChatRoom(conv);
        }
      };

      list.appendChild(row);
    });
  }

  function toggleConvSelection(convId) {
    if (state.selectedConvIds.has(convId)) state.selectedConvIds.delete(convId);
    else state.selectedConvIds.add(convId);
    if (state.selectedConvIds.size === 0) exitSelectMode();
    else { updateSelectToolbar(); renderConversations(); }
  }

  function toggleContactSelection(userId) {
    if (state.selectedContactIds.has(userId)) state.selectedContactIds.delete(userId);
    else state.selectedContactIds.add(userId);
    if (state.selectedContactIds.size === 0) exitSelectMode();
    else { updateSelectToolbar(); renderContacts(); }
  }

  function enterSelectMode(selectAll = false, target = 'chats') {
    state.selectMode = true;
    state.selectTarget = target;
    state.selectedConvIds.clear();
    state.selectedContactIds.clear();
    if (selectAll && target === 'chats') {
      state.conversations.forEach((c) => state.selectedConvIds.add(c.id));
    }
    $('selectToolbar').classList.remove('hidden');
    $('normalHeaderActions').classList.add('hidden');
    updateSelectToolbar();
    if (target === 'chats') renderConversations();
    else renderContacts();
  }

  function exitSelectMode() {
    state.selectMode = false;
    state.selectedConvIds.clear();
    state.selectedContactIds.clear();
    $('selectToolbar').classList.add('hidden');
    $('normalHeaderActions').classList.remove('hidden');
    renderConversations();
    renderContacts();
  }

  function updateSelectToolbar() {
    const count = state.selectTarget === 'contacts' ? state.selectedContactIds.size : state.selectedConvIds.size;
    $('selectedCountLabel').textContent = `${count} محدد`;
  }

  let globalSearchTimer = null;
  let globalSearchSeq = 0;

  function highlightMatchHtml(text, term) {
    const safeText = escapeHtml(text || '');
    const safeTerm = escapeHtml(term || '');
    if (!safeTerm) return safeText;
    try {
      const re = new RegExp(`(${safeTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
      return safeText.replace(re, '<mark class="search-mark">$1</mark>');
    } catch {
      return safeText;
    }
  }

  async function runGlobalMessageSearch(rawQuery) {
    const box = $('globalMsgSearchResults');
    if (!box) return;
    const q = (rawQuery || '').trim();
    if (!q) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const seq = ++globalSearchSeq;
    try {
      const res = await api(`/api/search/messages?q=${encodeURIComponent(q)}`);
      if (seq !== globalSearchSeq) return;
      const items = res.results || [];
      if (!items.length) {
        box.classList.add('hidden');
        box.innerHTML = '';
        return;
      }
      // Hide empty-state banner if we found matching messages even when no chat title matched
      $('chatsEmpty').classList.add('hidden');
      box.classList.remove('hidden');
      box.innerHTML = `<div class="search-section-header">🔎 الرسائل المطابقة (${items.length})</div>`;
      items.forEach((m) => {
        const row = document.createElement('div');
        row.className = 'list-row';
        const snippet = m.content.length > 110 ? m.content.slice(0, 110) + '…' : m.content;
        row.innerHTML = `
          <div class="avatar" style="background-color:${escapeHtml(m.conversation_color || '#0ea5ff')};">${escapeHtml((m.conversation_title || 'م').charAt(0))}</div>
          <div class="row-content">
            <div class="row-top">
              <span class="row-title">${escapeHtml(m.conversation_title)}</span>
              <span class="row-time">${escapeHtml(formatTime(m.created_at))}</span>
            </div>
            <div class="row-sub"><strong>${escapeHtml(m.sender_name)}:</strong> ${highlightMatchHtml(snippet, q)}</div>
          </div>
        `;
        row.onclick = async () => {
          const conv = state.conversations.find((c) => c.id === m.conversation_id) || {
            id: m.conversation_id,
            type: 'direct',
            title: m.conversation_title,
            subtitle: '',
            avatar_color: m.conversation_color || '#0ea5ff',
            avatar_url: '',
            is_online: false,
          };
          await openChatRoom(conv);
          setTimeout(() => {
            const target = document.querySelector(`.msg-wrap[data-msg-id="${m.message_id}"]`);
            if (target) {
              target.scrollIntoView({ behavior: 'smooth', block: 'center' });
              target.classList.add('msg-jump-flash');
              setTimeout(() => target.classList.remove('msg-jump-flash'), 1600);
            }
          }, 180);
        };
        box.appendChild(row);
      });
    } catch {}
  }

  function setupChatsActions() {
    document.querySelectorAll('.cqf-pill').forEach((btn) => {
      btn.onclick = () => {
        state.chatQuickFilter = btn.dataset.cqf || 'all';
        document.querySelectorAll('.cqf-pill').forEach((b) => b.classList.toggle('active', b === btn));
        renderConversations();
      };
    });
    $('chatsSearchInput').oninput = () => {
      renderConversations();
      clearTimeout(globalSearchTimer);
      const val = $('chatsSearchInput').value;
      if (!val.trim()) {
        runGlobalMessageSearch('');
      } else {
        globalSearchTimer = setTimeout(() => runGlobalMessageSearch(val), 160);
      }
    };

    // Three-dot menu
    $('chatsMenuBtn').onclick = (e) => {
      e.stopPropagation();
      $('chatsDropdown').classList.toggle('hidden');
    };

    document.querySelectorAll('#chatsDropdown .dropdown-item').forEach((item) => {
      item.onclick = async () => {
        closeAllDropdowns();
        const act = item.dataset.action;
        if (act === 'new-chat') openNewDirectChatModal();
        if (act === 'new-group') openCreateGroupModal();
        if (act === 'chat-settings') openChatSettingsModal();
        if (act === 'select-all') enterSelectMode(true);
        if (act === 'delete-all') {
          if (!state.conversations.length) return showToast('لا توجد محادثات لحذفها');
          if (!confirm('هل أنت متأكد من حذف جميع المحادثات؟')) return;
          try {
            await api('/api/conversations/delete-bulk', {
              method: 'POST',
              body: JSON.stringify({ delete_all: true }),
            });
            showToast('تم حذف جميع المحادثات');
            exitSelectMode();
            loadConversations();
          } catch (err) { showToast(err.message); }
        }
      };
    });

    $('cancelSelectBtn').onclick = exitSelectMode;

    // Pin selected chat(s) or contact(s)
    $('pinSelectedBtn').onclick = async () => {
      try {
        if (state.selectTarget === 'contacts') {
          for (const uid of state.selectedContactIds) {
            await api(`/api/contacts/${uid}/pin`, { method: 'POST' });
          }
          showToast('تم تحديث التثبيت في جهات الاتصال 📌');
          exitSelectMode();
          await loadContacts();
        } else {
          for (const cid of state.selectedConvIds) {
            await api(`/api/conversations/${cid}/pin`, { method: 'POST' });
          }
          showToast('تم تحديث التثبيت في المحادثات 📌');
          exitSelectMode();
          await loadConversations();
        }
      } catch (err) { showToast(err.message); }
    };

    // Block / Unblock selected contact(s) or direct chat peer(s)
    $('blockSelectedBtn').onclick = async () => {
      try {
        if (state.selectTarget === 'contacts') {
          for (const uid of state.selectedContactIds) {
            const c = state.contacts.find((x) => x.user_id === uid);
            if (c && c.is_blocked) await api(`/api/blocks/${uid}`, { method: 'DELETE' });
            else await api(`/api/blocks/${uid}`, { method: 'POST' });
          }
          showToast('تم تحديث حالة الحظر');
          exitSelectMode();
          await Promise.all([loadContacts(), loadBlocks()]);
        } else {
          let changed = 0;
          for (const cid of state.selectedConvIds) {
            const conv = state.conversations.find((x) => x.id === cid);
            if (conv && conv.peer) {
              if (conv.is_blocked) await api(`/api/blocks/${conv.peer.id}`, { method: 'DELETE' });
              else await api(`/api/blocks/${conv.peer.id}`, { method: 'POST' });
              changed++;
            }
          }
          if (!changed) showToast('يمكن الحظر في المحادثات الفردية فقط');
          else showToast('تم تحديث حالة الحظر');
          exitSelectMode();
          await Promise.all([loadConversations(), loadContacts(), loadBlocks()]);
        }
      } catch (err) { showToast(err.message); }
    };

    $('deleteSelectedBtn').onclick = async () => {
      if (state.selectTarget === 'contacts') {
        const ids = Array.from(state.selectedContactIds);
        if (!ids.length) return showToast('لم يتم تحديد أي جهة اتصال');
        if (!confirm(`حذف ${ids.length} جهة اتصال محددة؟`)) return;
        try {
          for (const uid of ids) {
            await api(`/api/contacts/${uid}`, { method: 'DELETE' });
          }
          showToast('تم حذف جهات الاتصال المحددة');
          exitSelectMode();
          await loadContacts();
        } catch (err) { showToast(err.message); }
        return;
      }
      const ids = Array.from(state.selectedConvIds);
      if (!ids.length) return showToast('لم يتم تحديد أي محادثة');
      if (!confirm(`حذف ${ids.length} محادثة محددة؟`)) return;
      try {
        await api('/api/conversations/delete-bulk', {
          method: 'POST',
          body: JSON.stringify({ conversation_ids: ids }),
        });
        showToast('تم حذف المحادثات المحددة');
        exitSelectMode();
        loadConversations();
      } catch (err) { showToast(err.message); }
    };

    // Circular + FAB -> Dedicated New Action Page
    $('chatsFab').onclick = () => $('newActionView').classList.remove('hidden');
    $('newActionBackBtn').onclick = () => $('newActionView').classList.add('hidden');
    $('actionAddContactCard').onclick = () => {
      $('newActionView').classList.add('hidden');
      openAddContactModal();
    };
    $('actionCreateGroupCard').onclick = () => {
      $('newActionView').classList.add('hidden');
      openCreateGroupModal();
    };
    $('actionGroupCallCard').onclick = () => {
      $('newActionView').classList.add('hidden');
      openGroupCallModal();
    };
  }

  // -------------------------------------------------------------------------
  // CHAT ROOM (Text, Voice Notes, Images, Videos, Calls, Block, Wallpaper)
  // -------------------------------------------------------------------------
  async function openChatRoom(conv) {
    closeAllRoomViews('chatRoomView');
    state.activeConv = conv;
    $('chatRoomView').classList.remove('hidden');
    renderAvatar($('chatPeerAvatar'), {
      name: conv.type === 'self' ? (state.user?.display_name || 'مراسلة نفسك') : conv.type === 'group' ? '👥' : conv.title,
      color: conv.avatar_color,
      url: conv.avatar_url,
    });
    const peerAvEl = $('chatPeerAvatar');
    if (peerAvEl) {
      peerAvEl.classList.remove('avatar-vip-premium', 'avatar-vip-gold', 'avatar-vip-gold-fire', 'avatar-vip-pink', 'avatar-vip-green', 'avatar-vip-red');
      const peerPagerHdr = conv.type === 'direct' ? getConvPeerPager(conv) : '';
      const mountedLion = !!(window.ByjrLionVip && window.ByjrLionVip.mountAvatar(peerAvEl, peerPagerHdr, { detailed: false }));
      if (!mountedLion) {
        const pvb = String(conv.verified_badge || '').toLowerCase();
        if (pvb === 'premium') peerAvEl.classList.add('avatar-vip-premium');
        else if (pvb === 'gold') peerAvEl.classList.add('avatar-vip-gold');
        else if (pvb === 'pink') peerAvEl.classList.add('avatar-vip-pink');
        else if (pvb === 'green') peerAvEl.classList.add('avatar-vip-green');
        else if (pvb === 'red') peerAvEl.classList.add('avatar-vip-red');
      }
    }
    $('chatPeerName').innerHTML = escapeHtml(conv.title) + verifiedBadgeHtml(conv.is_verified, conv.verified_badge);
    updateChatPeerStatusDisplay(conv, false);

    // Hide call/block buttons for self chat and official Bot
    const isSelf = conv.type === 'self';
    const isBotConv = !!((conv.peer && conv.peer.is_bot) || getConvPeerPager(conv) === '100000000');
    $('chatAudioCallBtn').classList.toggle('hidden', isSelf || isBotConv);
    $('chatVideoCallBtn').classList.toggle('hidden', isSelf || isBotConv);
    $('chatBlockToggleBtn').classList.toggle('hidden', conv.type !== 'direct');
    if (conv.type === 'direct') {
      $('chatBlockToggleBtn').textContent = conv.is_blocked ? '✅ إلغاء حظر المستخدم' : '🚫 حظر المستخدم';
    }

    applyUserSettings(state.user?.settings);
    const isPinkChat = String(conv.verified_badge || '').toLowerCase() === 'pink' || String(state.user?.verified_badge || '').toLowerCase() === 'pink';
    $('chatMessagesContainer')?.classList.toggle('wallpaper-pink-diamond', isPinkChat);
    await loadMessages(conv.id);
    if (state.activeConv && state.activeConv.id === conv.id) {
      updateChatPeerStatusDisplay(state.activeConv, true);
    }
    // Refresh conversations list so the green unread badge clears immediately after reading!
    loadConversations().catch(() => {});
    // Lightweight incremental sync every 3s while chat is open (only appends new msgs, zero refresh!)
    clearInterval(state.chatSyncInterval);
    state.chatSyncInterval = setInterval(syncNewMessagesIncremental, 1500);
  }

  function formatArabicLastSeen(isoStr) {
    if (!isoStr) return 'آخر ظهور قريباً';
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return 'آخر ظهور قريباً';
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yestStart = new Date(todayStart.getTime() - 86400000);
    let hours = d.getHours();
    const mins = String(d.getMinutes()).padStart(2, '0');
    const ampm = hours >= 12 ? 'م' : 'ص';
    hours = hours % 12 || 12;
    const timeStr = `${hours}:${mins} ${ampm}`;
    if (d >= todayStart) return `آخر ظهور اليوم الساعة ${timeStr}`;
    if (d >= yestStart) return `آخر ظهور أمس الساعة ${timeStr}`;
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `آخر ظهور ${dd}/${mm} الساعة ${timeStr}`;
  }

  function updateChatPeerStatusDisplay(conv, messagesLoaded = true) {
    clearInterval(state.peerStatusBlinkTimer);
    const el = $('chatPeerStatus');
    if (!el || !conv) return;
    el.style.transition = 'opacity 0.35s ease';
    el.style.opacity = '1';
    if (conv.type === 'self') {
      el.classList.remove('status-online');
      el.textContent = 'مراسلة نفسك • مساحتك الخاصة';
      return;
    }
    if (conv.type === 'group') {
      el.classList.remove('status-online');
      el.textContent = conv.subtitle || 'مجموعة';
      return;
    }
    const isBotPeer = !!((conv.peer && conv.peer.is_bot) || getConvPeerPager(conv) === '100000000');
    if (isBotPeer) {
      el.classList.remove('status-online');
      el.textContent = 'بوت رسمي';
      return;
    }
    const statusText = conv.is_online ? 'متصل الآن' : formatArabicLastSeen(conv.peer && conv.peer.last_seen);
    const applyStatusText = () => {
      el.classList.toggle('status-online', !!conv.is_online);
      el.textContent = statusText;
    };
    applyStatusText();

    // For brand-new contacts who haven't replied yet: gently fade between their pager number and status until they reply!
    if (!messagesLoaded) return;
    const peerHasReplied = Array.isArray(state.messages) && state.messages.some((m) => !m.is_mine);
    const peerNum = getConvPeerPager(conv);
    if (!peerHasReplied && peerNum && conv.type === 'direct' && !(conv.peer && conv.peer.is_bot)) {
      let showNum = false;
      state.peerStatusBlinkTimer = setInterval(() => {
        if (!state.activeConv || state.activeConv.id !== conv.id) {
          clearInterval(state.peerStatusBlinkTimer);
          return;
        }
        const repliedNow = Array.isArray(state.messages) && state.messages.some((m) => !m.is_mine);
        if (repliedNow) {
          clearInterval(state.peerStatusBlinkTimer);
          el.style.opacity = '1';
          applyStatusText();
          return;
        }
        showNum = !showNum;
        el.style.opacity = '0';
        setTimeout(() => {
          if (!state.activeConv || state.activeConv.id !== conv.id) return;
          if (showNum) {
            el.classList.remove('status-online');
            el.textContent = formatNumberDisplay(peerNum);
          } else {
            applyStatusText();
          }
          el.style.opacity = '1';
        }, 320);
      }, 3400);
    }
  }

  async function syncNewMessagesIncremental() {
    if (!state.activeConv || !state.token || state.activeConv.is_nearby) return;
    const convId = state.activeConv.id;
    const numericIds = state.messages.map((m) => Number(m.id)).filter((n) => Number.isFinite(n) && n > 0);
    const lastId = numericIds.length ? Math.max(...numericIds) : 0;
    try {
      const res = await api(`/api/conversations/${convId}/messages?after_id=${lastId}`);
      const incoming = res.messages || [];
      if (incoming.length && state.activeConv && state.activeConv.id === convId) {
        incoming.forEach((m) => appendMessageToUI(m, true));
        if (incoming.some((m) => !m.is_mine)) {
          updateChatPeerStatusDisplay(state.activeConv, true);
        }
      }
    } catch {}
  }

  function getConvPeerPager(conv) {
    if (!conv) return '';
    if (conv.peer_pager) return String(conv.peer_pager).replace(/\D/g, '');
    if (conv.peer && conv.peer.pager_number) return String(conv.peer.pager_number).replace(/\D/g, '');
    const digits = String(conv.subtitle || '').replace(/\D/g, '');
    return digits.length >= 6 ? digits : '';
  }

  async function loadMessages(convId) {
    const container = $('chatMessagesContainer');
    container.innerHTML = '<div class="empty-state"><p>جاري تحميل الرسائل...</p></div>';
    const peerPager = getConvPeerPager(state.activeConv);
    const localNearby = peerPager && state.nearbyChats[peerPager] ? state.nearbyChats[peerPager] : [];
    try {
      if (!navigator.onLine || state.isOfflineShell) throw new Error('offline');
      const res = await api(`/api/conversations/${convId}/messages`);
      state.messages = res.messages || [];
      try { localStorage.setItem(`byjr_cache_msgs_${convId}`, JSON.stringify(state.messages.slice(-80))); } catch {}
      // Merge any unsynced nearby messages with this peer
      localNearby.forEach((nm) => {
        if (!state.messages.some((m) => m.id === nm.id)) state.messages.push(nm);
      });
      container.innerHTML = '';
      state.messages.forEach((m) => appendMessageToUI(m, false));
      updatePinnedMsgBanner();
      container.scrollTop = container.scrollHeight;
    } catch {
      let cached = [];
      try { cached = JSON.parse(localStorage.getItem(`byjr_cache_msgs_${convId}`) || '[]'); } catch {}
      const merged = cached.slice();
      localNearby.forEach((nm) => {
        if (!merged.some((m) => m.id === nm.id)) merged.push(nm);
      });
      state.messages = merged;
      container.innerHTML = '';
      if (merged.length) {
        merged.forEach((m) => appendMessageToUI(m, false));
      } else {
        container.innerHTML = '<div class="empty-state"><p>📡 ابدأ المراسلة الآن بدون إنترنت</p></div>';
      }
      updatePinnedMsgBanner();
      container.scrollTop = container.scrollHeight;
    }
  }

  function updatePinnedMsgBanner() {
    const pinned = state.messages.find((m) => m.is_pinned);
    const bar = $('pinnedMsgBar');
    if (!bar) return;
    if (pinned) {
      bar.classList.remove('hidden');
      $('pinnedMsgText').textContent = pinned.content || 'رسالة وسائط مثبتة';
      bar.onclick = () => {
        const el = document.querySelector(`.msg-wrap[data-msg-id="${pinned.id}"]`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      };
    } else {
      bar.classList.add('hidden');
    }
  }

  function appendMessageToUI(msg, scroll = true) {
    if (!msg || !msg.id) return;
    // Deduplicate: never append the same message ID twice (instant send + WebSocket echo + incremental sync)
    if (document.querySelector(`.msg-wrap[data-msg-id="${msg.id}"]`)) return;
    if (!state.messages.some((m) => m.id === msg.id)) {
      state.messages.push(msg);
    }
    const container = $('chatMessagesContainer');
    const wrap = document.createElement('div');
    if (msg.msg_type === 'system') {
      wrap.className = 'msg-wrap system';
      wrap.dataset.msgId = String(msg.id);
      wrap.textContent = msg.content;
      container.appendChild(wrap);
      if (scroll) container.scrollTop = container.scrollHeight;
      return;
    }

    wrap.className = 'msg-wrap ' + (msg.is_mine ? 'mine' : 'theirs');
    wrap.dataset.msgId = String(msg.id);
    wrap.dataset.msgText = msg.content || '';
    const showSender = state.activeConv?.type === 'group' && !msg.is_mine;

    let bodyHtml = '';
    if (msg.is_forwarded) {
      bodyHtml += `<span class="msg-forwarded-tag">↪️ رسالة مُعاد توجيهها</span>`;
    }
    if (msg.reply_preview) {
      bodyHtml += `<div class="msg-reply-quote" data-jump-msg="${msg.reply_preview.id}"><strong>${escapeHtml(msg.reply_preview.sender_name)}</strong><span>${escapeHtml(msg.reply_preview.snippet)}</span></div>`;
    }
    if (msg.msg_type === 'image' && msg.media_url) {
      const full = mediaFullUrl(msg.media_url);
      bodyHtml += `<img src="${full}" class="msg-media-img" alt="صورة" onclick="window.__openLightbox('${full}')" />`;
    } else if (msg.msg_type === 'video' && msg.media_url) {
      bodyHtml += `<video src="${mediaFullUrl(msg.media_url)}" class="msg-media-video" controls playsinline></video>`;
    } else if (msg.msg_type === 'audio' && msg.media_url) {
      const aUrl = mediaFullUrl(msg.media_url);
      const aName = (msg.content || 'Byjr-Audio.mp3').trim();
      const sz = _fmtBytesMB(msg.media_size) || '';
      bodyHtml += `
        <div style="margin-bottom:6px;">
          <div style="font-size:12.5px;font-weight:700;margin-bottom:5px;">🎵 ${escapeHtml(aName)} ${sz ? `<span style="opacity:.7;font-size:11px;">(${sz})</span>` : ''}</div>
          <audio src="${escapeHtml(aUrl)}" controls preload="metadata" style="width:230px;max-width:100%;height:36px;"></audio>
          <div style="margin-top:5px;">
            <a href="${escapeHtml(aUrl)}?download=1&name=${encodeURIComponent(aName)}" class="btn btn-secondary btn-sm" style="text-decoration:none;font-size:11.5px;padding:4px 10px;" onclick="event.stopPropagation(); event.preventDefault(); return window.__byjrOpenLink('${escapeHtml(aUrl)}?download=1&name=${encodeURIComponent(aName)}', '${escapeHtml(aName)}');">⬇️ تنزيل الصوتية</a>
          </div>
        </div>`;
    } else if (msg.msg_type === 'file' && msg.media_url) {
      const fUrl = mediaFullUrl(msg.media_url);
      const fName = (msg.content || 'Byjr-File').trim();
      const sz = _fmtBytesMB(msg.media_size) || 'ملف';
      bodyHtml += `
        <a href="${escapeHtml(fUrl)}?download=1&name=${encodeURIComponent(fName)}" class="apk-file-card" onclick="event.stopPropagation(); event.preventDefault(); return window.__byjrOpenLink('${escapeHtml(fUrl)}?download=1&name=${encodeURIComponent(fName)}', '${escapeHtml(fName)}');"
           style="display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:14px;background:rgba(245,158,11,0.16);border:1.5px solid rgba(251,191,36,0.45);text-decoration:none;color:#fff;margin-bottom:4px;">
          <span style="width:40px;height:40px;border-radius:12px;background:linear-gradient(135deg,#f59e0b,#d97706);display:flex;align-items:center;justify-content:center;font-size:20px;flex-shrink:0;">📄</span>
          <div style="flex:1;min-width:0;">
            <div style="font-weight:800;font-size:13px;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(fName)}</div>
            <div style="font-size:11px;color:#fde68a;">${escapeHtml(sz)} • اضغط للتنزيل والحفظ</div>
          </div>
          <span style="font-size:18px;">⬇️</span>
        </a>`;
    } else if (msg.msg_type === 'voice' && msg.media_url) {
      const vUrl = mediaFullUrl(msg.media_url);
      const initDur = msg.media_duration ? formatDuration(Math.round(Number(msg.media_duration))) : '00:00';
      bodyHtml += `
        <div class="byjr-voice-player" data-voice-url="${escapeHtml(vUrl)}" data-voice-dur="${Number(msg.media_duration) || 0}">
          <button type="button" class="bv-play-btn" title="تشغيل">▶</button>
          <div class="bv-body">
            <input type="range" class="bv-seek" min="0" max="1000" value="0" />
            <div class="bv-meta">
              <span class="bv-time">${initDur}</span>
              <button type="button" class="bv-speed-btn" data-speed="1">1×</button>
            </div>
          </div>
          <audio class="msg-audio hidden" preload="metadata" src="${vUrl}"></audio>
        </div>`;
    }
    const isE2EEEnvelope = typeof msg.content === 'string' && msg.content.startsWith(E2EE_PREFIX);
    if (msg.content) {
      const txt = isE2EEEnvelope ? '' : msg.content;
      bodyHtml += `<div class="msg-text-body">${linkifyText(txt)}</div>`;
      const apkMatch = (msg.media_url && msg.media_url.toLowerCase().includes('.apk'))
        ? [mediaFullUrl(msg.media_url)]
        : txt.match(/https?:\/\/[^\s<]+\.apk/i);
      if (apkMatch) {
        const apkUrl = apkMatch[0];
        bodyHtml += `
          <a href="${escapeHtml(apkUrl)}" class="apk-file-card" onclick="event.stopPropagation(); event.preventDefault(); return window.__byjrOpenLink('${escapeHtml(apkUrl)}', 'Byjr-Pager.apk');"
             style="display:flex;align-items:center;gap:10px;margin-top:8px;padding:10px 12px;border-radius:14px;background:rgba(6,182,212,0.18);border:1.5px solid rgba(34,211,238,0.55);text-decoration:none;color:#fff;">
            <span style="width:42px;height:42px;border-radius:12px;background:linear-gradient(135deg,#06b6d4,#0284c7);display:flex;align-items:center;justify-content:center;font-size:21px;flex-shrink:0;">📱</span>
            <div style="flex:1;min-width:0;">
              <div style="font-weight:800;font-size:13.5px;color:#fff;">Byjr-Pager.apk (للهواتف • Android)</div>
              <div style="font-size:11.5px;color:#bae6fd;">6.9 MB • اضغط للتنزيل الفوري وتحديث الشعار</div>
            </div>
            <span style="font-size:19px;">⬇️</span>
          </a>`;
      }
      const exeMatch = txt.match(/https?:\/\/[^\s<]+\.exe/i);
      if (exeMatch) {
        const exeUrl = exeMatch[0];
        bodyHtml += `
          <a href="${escapeHtml(exeUrl)}" class="apk-file-card" onclick="event.stopPropagation(); event.preventDefault(); return window.__byjrOpenLink('${escapeHtml(exeUrl)}', 'Byjr-Desktop.exe');"
             style="display:flex;align-items:center;gap:10px;margin-top:8px;padding:10px 12px;border-radius:14px;background:rgba(16,185,129,0.18);border:1.5px solid rgba(52,211,153,0.55);text-decoration:none;color:#fff;">
            <span style="width:42px;height:42px;border-radius:12px;background:linear-gradient(135deg,#10b981,#059669);display:flex;align-items:center;justify-content:center;font-size:21px;flex-shrink:0;">💻</span>
            <div style="flex:1;min-width:0;">
              <div style="font-weight:800;font-size:13.5px;color:#fff;">Byjr-Desktop.exe (للابتوب • Windows)</div>
              <div style="font-size:11.5px;color:#a7f3d0;">18.5 MB • اضغط للتنزيل الفوري على الكمبيوتر</div>
            </div>
            <span style="font-size:19px;">⬇️</span>
          </a>`;
      }
      // Show private Reply Reminder chip if user marked this message locally
      try {
        const remMap = JSON.parse(localStorage.getItem('byjr_reply_reminders') || '{}');
        if (remMap[String(msg.id)]) {
          bodyHtml += `<div style="margin-top:6px;display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;background:rgba(245,158,11,0.22);border:1px solid rgba(251,191,36,0.5);color:#fde68a;font-size:11px;font-weight:700;">⏰ تذكير بالرد</div>`;
        }
      } catch {}
      // Slot for optional on-demand Instant Translation (never replaces original text!)
      bodyHtml += `<div class="msg-translation-slot hidden" data-tr-slot="${msg.id}"></div>`;
    }

    const rxList = msg.reactions || [];
    const rxHtml = rxList.length
      ? `<div class="reactions-row">${rxList
          .map(
            (r) =>
              `<button type="button" class="reaction-pill ${r.reacted_by_me ? 'mine' : ''}" data-rx-msg="${msg.id}" data-rx-emoji="${escapeHtml(r.emoji)}">${escapeHtml(r.emoji)} <span>${r.count}</span></button>`
          )
          .join('')}</div>`
      : '';

    const editedTag = msg.edited_at ? `<span class="msg-edited-tag">(تم التعديل)</span>` : '';
    const rStatus = msg.receipt_status || 'sent';
    const receiptHtml = msg.is_mine
      ? `<span class="msg-receipt ${escapeHtml(rStatus)}" data-receipt-msg="${msg.id}">${rStatus === 'sent' ? '✓' : '✓✓'}</span>`
      : '';

    const hasVisibleCaption = Boolean(msg.content && !isE2EEEnvelope && String(msg.content).trim());
    const isMediaBubble = (msg.msg_type === 'image' || msg.msg_type === 'video') && Boolean(msg.media_url);
    const isVoiceBubble = msg.msg_type === 'voice' && Boolean(msg.media_url);
    const bubbleExtraCls = isMediaBubble
      ? (hasVisibleCaption ? ' msg-bubble-media has-caption' : ' msg-bubble-media media-only')
      : (isVoiceBubble ? ' msg-bubble-voice' : '');

    wrap.innerHTML = `
      <div class="msg-bubble${bubbleExtraCls}">
        ${showSender ? `<div class="msg-sender">${escapeHtml(msg.sender_name)} (${escapeHtml(msg.sender_number)})</div>` : ''}
        ${bodyHtml}
        <div class="msg-time">${msg.is_pinned ? '📌 ' : ''}${msg.is_starred ? '⭐ ' : ''}${formatTime(msg.created_at)}${editedTag} ${receiptHtml}</div>
        ${rxHtml}
      </div>
    `;
    if (isE2EEEnvelope && state.activeConv?.peer?.e2ee_public_key) {
      e2eeDecryptText(msg.content, state.activeConv.peer.e2ee_public_key).then((dec) => {
        const bodyEl = wrap.querySelector('.msg-text-body');
        if (bodyEl) bodyEl.textContent = dec.text;
        wrap.dataset.msgText = dec.text;
      });
    }
    const voiceBox = wrap.querySelector('.byjr-voice-player');
    if (voiceBox) {
      const audio = voiceBox.querySelector('audio.msg-audio');
      const playBtn = voiceBox.querySelector('.bv-play-btn');
      const seekEl = voiceBox.querySelector('.bv-seek');
      const timeEl = voiceBox.querySelector('.bv-time');
      const speedBtn = voiceBox.querySelector('.bv-speed-btn');
      const fallbackDur = Number(voiceBox.dataset.voiceDur) || 0;
      const getDur = () => (audio && isFinite(audio.duration) && audio.duration > 0 ? audio.duration : fallbackDur);

      if (playBtn && audio) {
        playBtn.onclick = (e) => {
          e.stopPropagation();
          if (audio.paused) {
            document.querySelectorAll('audio.msg-audio').forEach((other) => {
              if (other !== audio && !other.paused) {
                try { other.pause(); } catch {}
              }
            });
            audio.play().catch(() => showToast('⚠️ تعذر تشغيل هذه الصوتية (ربما قديمة قبل التحديث)'));
          } else {
            audio.pause();
          }
        };
        audio.onplay = () => { playBtn.textContent = '⏸'; };
        audio.onpause = () => { playBtn.textContent = '▶'; };
        audio.onended = () => {
          playBtn.textContent = '▶';
          if (seekEl) seekEl.value = '0';
          if (timeEl) timeEl.textContent = formatDuration(Math.round(getDur()));
        };
        audio.ontimeupdate = () => {
          const d = getDur();
          if (d > 0 && seekEl) seekEl.value = String(Math.min(1000, Math.round((audio.currentTime / d) * 1000)));
          if (timeEl) timeEl.textContent = formatDuration(Math.round(audio.currentTime));
        };
      }
      if (seekEl && audio) {
        seekEl.oninput = (e) => {
          e.stopPropagation();
          const d = getDur();
          if (d > 0) audio.currentTime = (Number(seekEl.value) / 1000) * d;
        };
      }
      if (speedBtn && audio) {
        speedBtn.onclick = (e) => {
          e.stopPropagation();
          const next = speedBtn.dataset.speed === '1' ? '1.5' : speedBtn.dataset.speed === '1.5' ? '2' : '1';
          speedBtn.dataset.speed = next;
          speedBtn.textContent = `${next}×`;
          audio.playbackRate = parseFloat(next);
        };
      }
    }
    const quoteEl = wrap.querySelector('.msg-reply-quote');
    if (quoteEl) {
      quoteEl.onclick = (e) => {
        e.stopPropagation();
        const target = document.querySelector(`.msg-wrap[data-msg-id="${quoteEl.dataset.jumpMsg}"]`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      };
    }
    wrap.querySelectorAll('.reaction-pill').forEach((pill) => {
      pill.onclick = async (e) => {
        e.stopPropagation();
        if (!state.activeConv) return;
        try {
          const res = await api(`/api/conversations/${state.activeConv.id}/messages/${pill.dataset.rxMsg}/react`, {
            method: 'POST',
            body: JSON.stringify({ emoji: pill.dataset.rxEmoji }),
          });
          if (res.message) updateMsgReactionsInPlace(res.message);
        } catch (err) { showToast(err.message); }
      };
    });
    container.appendChild(wrap);

    // Long-press (touch/mouse) or click in select mode to select/delete/react message
    let pressTimer = null;
    const toggleThisMsg = () => {
      const id = Number(wrap.dataset.msgId);
      if (!state.msgSelectMode) {
        state.msgSelectMode = true;
        state.selectedMsgIds.clear();
        $('msgSelectBar').classList.remove('hidden');
      }
      if (state.selectedMsgIds.has(id)) {
        state.selectedMsgIds.delete(id);
        wrap.classList.remove('msg-selected');
      } else {
        state.selectedMsgIds.add(id);
        wrap.classList.add('msg-selected');
      }
      if (state.selectedMsgIds.size === 0) {
        exitMsgSelectMode();
      } else {
        $('msgSelectedCount').textContent = `${state.selectedMsgIds.size} ${state.lang === 'en' ? 'selected' : 'محدد'}`;
        if ($('editSelectedMsgBtn')) {
          const onlyOne = state.selectedMsgIds.size === 1;
          const selObj = onlyOne ? state.messages.find((x) => x.id === Array.from(state.selectedMsgIds)[0]) : null;
          $('editSelectedMsgBtn').classList.toggle('hidden', !(selObj && selObj.is_mine && selObj.msg_type === 'text'));
        }
      }
    };

    wrap.addEventListener('pointerdown', () => {
      pressTimer = setTimeout(() => {
        pressTimer = null;
        toggleThisMsg();
        if (state.activeConv && state.selectedMsgIds.size === 1) {
          const mid = Number(wrap.dataset.msgId);
          showWaEmojiPopup(wrap, async (emoji) => {
            try {
              const res = await api(`/api/conversations/${state.activeConv.id}/messages/${mid}/react`, {
                method: 'POST',
                body: JSON.stringify({ emoji }),
              });
              exitMsgSelectMode();
              if (res.message) updateMsgReactionsInPlace(res.message);
            } catch (err) { showToast(err.message); }
          });
        }
      }, 420);
    });
    wrap.addEventListener('pointerup', () => { clearTimeout(pressTimer); });
    wrap.addEventListener('pointerleave', () => { clearTimeout(pressTimer); });
    wrap.addEventListener('click', () => {
      if (state.msgSelectMode) toggleThisMsg();
    });

    if (scroll) container.scrollTop = container.scrollHeight;
  }

  function updateMsgReactionsInPlace(msg) {
    if (!msg) return;
    const idx = state.messages.findIndex((m) => m.id === msg.id);
    if (idx >= 0) state.messages[idx] = msg;
    const wrap = document.querySelector(`.msg-wrap[data-msg-id="${msg.id}"]`);
    if (!wrap) return;
    const bubble = wrap.querySelector('.msg-bubble');
    if (!bubble) return;
    let row = bubble.querySelector('.reactions-row');
    const rxList = (msg.reactions || []).filter((r) => r.count > 0);
    if (!rxList.length) {
      if (row) row.remove();
      return;
    }
    if (!row) {
      row = document.createElement('div');
      row.className = 'reactions-row';
      bubble.appendChild(row);
    }
    row.innerHTML = rxList
      .map(
        (r) =>
          `<button type="button" class="reaction-pill ${r.reacted_by_me ? 'mine just-reacted' : ''}" data-rx-msg="${msg.id}" data-rx-emoji="${escapeHtml(r.emoji)}">${escapeHtml(r.emoji)} <span>${r.count}</span></button>`
      )
      .join('');
    row.querySelectorAll('.reaction-pill').forEach((pill) => {
      pill.onclick = async (e) => {
        e.stopPropagation();
        if (!state.activeConv) return;
        try {
          const res = await api(`/api/conversations/${state.activeConv.id}/messages/${pill.dataset.rxMsg}/react`, {
            method: 'POST',
            body: JSON.stringify({ emoji: pill.dataset.rxEmoji }),
          });
          if (res.message) updateMsgReactionsInPlace(res.message);
        } catch (err) { showToast(err.message); }
      };
    });
  }

  function exitMsgSelectMode() {
    state.msgSelectMode = false;
    state.selectedMsgIds.clear();
    $('msgSelectBar').classList.add('hidden');
    $('emojiReactBar').classList.add('hidden');
    hideWaEmojiPopup();
    document.querySelectorAll('.msg-wrap.msg-selected').forEach((el) => el.classList.remove('msg-selected'));
  }

  window.__openLightbox = (src) => {
    $('lightboxImg').src = src;
    $('lightbox').classList.remove('hidden');
  };

  function setupChatRoom() {
    $('lightbox').onclick = () => $('lightbox').classList.add('hidden');

    $('chatBackBtn').onclick = () => {
      clearInterval(state.chatSyncInterval);
      exitMsgSelectMode();
      stopVoiceRecording(true);
      $('chatRoomView').classList.add('hidden');
      const wasNearby = !!(state.activeConv && state.activeConv.is_nearby);
      state.activeConv = null;
      if (wasNearby || state.isOfflineShell || !navigator.onLine) {
        renderNearbyPanel();
      } else {
        loadConversations();
      }
    };

    if ($('chatPeerHeaderTap')) {
      $('chatPeerHeaderTap').onclick = () => {
        if (state.activeConv) openProfileMediaView('chat', state.activeConv);
      };
    }

    $('cancelMsgSelectBtn').onclick = exitMsgSelectMode;

    // Emoji reaction picker toggle + click handler
    $('reactSelectedMsgBtn').onclick = () => {
      $('emojiReactBar').classList.toggle('hidden');
    };
    document.querySelectorAll('#emojiReactBar .emoji-opt').forEach((btn) => {
      btn.onclick = async () => {
        if (!state.activeConv || !state.selectedMsgIds.size) return;
        const emoji = btn.dataset.emoji;
        const ids = Array.from(state.selectedMsgIds);
        try {
          for (const mid of ids) {
            await api(`/api/conversations/${state.activeConv.id}/messages/${mid}/react`, {
              method: 'POST',
              body: JSON.stringify({ emoji }),
            });
          }
          exitMsgSelectMode();
          await loadMessages(state.activeConv.id);
        } catch (err) { showToast(err.message); }
      };
    });

    // Star selected message(s)
    $('starSelectedMsgBtn').onclick = async () => {
      if (!state.activeConv || !state.selectedMsgIds.size) return;
      try {
        for (const mid of state.selectedMsgIds) {
          await api(`/api/conversations/${state.activeConv.id}/messages/${mid}/star`, { method: 'POST' });
        }
        exitMsgSelectMode();
        showToast('تم تحديث التمييز بنجمة ⭐');
        await loadMessages(state.activeConv.id);
      } catch (err) { showToast(err.message); }
    };

    // Pin selected message
    $('pinSelectedMsgBtn').onclick = async () => {
      if (!state.activeConv || !state.selectedMsgIds.size) return;
      const mid = Array.from(state.selectedMsgIds)[0];
      try {
        await api(`/api/conversations/${state.activeConv.id}/messages/${mid}/pin`, { method: 'POST' });
        exitMsgSelectMode();
        showToast('تم تحديث تثبيت الرسالة 📌');
        await loadMessages(state.activeConv.id);
      } catch (err) { showToast(err.message); }
    };

    if ($('translateSelectedMsgBtn')) {
      $('translateSelectedMsgBtn').onclick = async () => {
        const ids = Array.from(state.selectedMsgIds);
        if (!ids.length) return;
        const msg = state.messages.find((m) => m.id === ids[0]);
        exitMsgSelectMode();
        if (!msg || !msg.content) { showToast('لا يوجد نص في هذه الرسالة للترجمة'); return; }
        const isAr = /[\u0600-\u06FF]/.test(msg.content);
        const defaultTarget = isAr ? 'en' : 'ar';
        openModal(
          '🌐 الترجمة الفورية للرسالة',
          `
          <div style="padding:10px;border-radius:12px;background:rgba(255,255,255,0.04);font-size:13px;margin-bottom:10px;">
            <div style="font-size:11px;color:var(--muted);margin-bottom:4px;">النص الأصلي (محفوظ كما هو):</div>
            <div>${escapeHtml(msg.content)}</div>
          </div>
          <div style="display:flex;gap:8px;margin-bottom:10px;">
            <select id="trTargetLangSel" style="flex:1;padding:8px;border-radius:10px;background:var(--surface-2);color:var(--text);border:1px solid var(--border);">
              <option value="ar" ${defaultTarget === 'ar' ? 'selected' : ''}>العربية (Arabic)</option>
              <option value="en" ${defaultTarget === 'en' ? 'selected' : ''}>English (الإنجليزية)</option>
              <option value="fr">Français (الفرنسية)</option>
              <option value="es">Español (الإسبانية)</option>
              <option value="de">Deutsch (الألمانية)</option>
              <option value="tr">Türkçe (التركية)</option>
              <option value="ru">Русский (الروسية)</option>
            </select>
            <button id="trRunBtn" type="button" class="btn btn-primary btn-sm">ترجمة <svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg></button>
          </div>
          <div id="trResultBox" style="padding:12px;border-radius:12px;background:rgba(6,182,212,0.12);border:1px solid rgba(34,211,238,0.3);min-height:48px;font-size:14px;line-height:1.6;">⏳ جاري الترجمة...</div>
          <div style="display:flex;gap:8px;margin-top:10px;">
            <button id="trCopyBtn" type="button" class="btn btn-secondary btn-sm" style="flex:1;"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> نسخ الترجمة</button>
            <button id="trAttachBubbleBtn" type="button" class="btn btn-primary btn-sm" style="flex:1;">إظهار أسفل الرسالة ✓</button>
          </div>
          `
        );
        let latestTr = '';
        const runTr = async () => {
          const box = $('trResultBox');
          const tl = $('trTargetLangSel').value;
          box.textContent = '⏳ جاري الترجمة...';
          try {
            const res = await api('/api/translate', {
              method: 'POST',
              body: JSON.stringify({ text: msg.content, target_lang: tl, source_lang: 'auto' }),
            });
            latestTr = res.translated_text || '';
            box.textContent = latestTr;
          } catch (err) {
            box.textContent = `⚠️ ${err.message || 'تعذرت الترجمة حالياً'}`;
          }
        };
        runTr();
        $('trRunBtn').onclick = runTr;
        $('trTargetLangSel').onchange = runTr;
        $('trCopyBtn').onclick = () => { if (latestTr) copyText(latestTr, 'تم نسخ الترجمة ✓'); };
        $('trAttachBubbleBtn').onclick = () => {
          if (latestTr) {
            const slot = document.querySelector(`.msg-translation-slot[data-tr-slot="${msg.id}"]`);
            if (slot) {
              slot.classList.remove('hidden');
              slot.innerHTML = `<div style="margin-top:6px;padding:7px 10px;border-radius:10px;background:rgba(6,182,212,0.14);border-right:3px solid #06b6d4;font-size:12.5px;line-height:1.55;"><div style="font-size:10.5px;color:#38bdf8;font-weight:700;margin-bottom:2px;">🌐 الترجمة:</div>${escapeHtml(latestTr)}</div>`;
            }
          }
          closeModal();
        };
      };
    }

    if ($('remindSelectedMsgBtn')) {
      $('remindSelectedMsgBtn').onclick = () => {
        const ids = Array.from(state.selectedMsgIds);
        exitMsgSelectMode();
        if (!ids.length) return;
        try {
          const map = JSON.parse(localStorage.getItem('byjr_reply_reminders') || '{}');
          const key = String(ids[0]);
          if (map[key]) {
            delete map[key];
            showToast('تمت إزالة تذكير الرد ✓');
          } else {
            map[key] = Date.now();
            showToast('⏰ تم وضع تذكير بالرد (خاص بك فقط دون إشعار الطرف الآخر)');
          }
          localStorage.setItem('byjr_reply_reminders', JSON.stringify(map));
          renderMessages();
        } catch {}
      };
    }

    $('copySelectedMsgsBtn').onclick = () => {
      const texts = [];
      state.selectedMsgIds.forEach((id) => {
        const el = document.querySelector(`.msg-wrap[data-msg-id="${id}"]`);
        if (el && el.dataset.msgText) texts.push(el.dataset.msgText);
      });
      if (texts.length) copyText(texts.join('\n'), state.lang === 'en' ? 'Copied' : 'تم نسخ الرسائل المحددة');
      exitMsgSelectMode();
    };

    if ($('replySelectedMsgBtn')) {
      $('replySelectedMsgBtn').onclick = () => {
        const firstId = Array.from(state.selectedMsgIds)[0];
        const m = state.messages.find((x) => x.id === firstId);
        if (!m) return;
        state.replyToMsg = m;
        $('replyPreviewSender').textContent = m.is_mine ? 'أنت' : (m.sender_name || 'مستخدم');
        $('replyPreviewText').textContent = m.content || 'رسالة وسائط';
        $('replyPreviewBar').classList.remove('hidden');
        exitMsgSelectMode();
        $('messageInput').focus();
      };
    }

    if ($('cancelReplyBtn')) {
      $('cancelReplyBtn').onclick = () => {
        state.replyToMsg = null;
        $('replyPreviewBar').classList.add('hidden');
      };
    }

    if ($('editSelectedMsgBtn')) {
      $('editSelectedMsgBtn').onclick = () => {
        const firstId = Array.from(state.selectedMsgIds)[0];
        const m = state.messages.find((x) => x.id === firstId);
        if (!m || !m.is_mine || m.msg_type !== 'text') return showToast('يمكنك تعديل رسائلك النصية فقط');
        exitMsgSelectMode();
        openModal(
          'تعديل الرسالة ✏️',
          `<form id="editMsgForm">
            <div class="form-group"><textarea id="editMsgInput" rows="3" style="width:100%;" required>${escapeHtml(m.content)}</textarea></div>
            <button type="submit" class="btn btn-primary btn-block">حفظ التعديل</button>
          </form>`
        );
        $('editMsgForm').onsubmit = async (ev) => {
          ev.preventDefault();
          const txt = $('editMsgInput').value.trim();
          if (!txt) return;
          try {
            await api(`/api/conversations/${state.activeConv.id}/messages/${m.id}`, {
              method: 'PATCH',
              body: JSON.stringify({ content: txt }),
            });
            closeModal();
            showToast('تم تعديل الرسالة ✓');
            await loadMessages(state.activeConv.id);
          } catch (err) { showToast(err.message); }
        };
      };
    }

    if ($('forwardSelectedMsgBtn')) {
      $('forwardSelectedMsgBtn').onclick = () => {
        const firstId = Array.from(state.selectedMsgIds)[0];
        if (!firstId || !state.activeConv) return;
        exitMsgSelectMode();
        const convOpts = state.conversations
          .map((c) => `<button type="button" class="btn btn-secondary btn-block" style="margin-bottom:8px;text-align:right;" data-fwd-cid="${c.id}">↪️ ${escapeHtml(c.title)}</button>`)
          .join('');
        openModal('إعادة توجيه إلى...', convOpts || '<p class="muted">لا توجد محادثات أخرى</p>');
        document.querySelectorAll('[data-fwd-cid]').forEach((b) => {
          b.onclick = async () => {
            try {
              await api(`/api/conversations/${state.activeConv.id}/messages/${firstId}/forward`, {
                method: 'POST',
                body: JSON.stringify({ target_conversation_id: Number(b.dataset.fwdCid) }),
              });
              closeModal();
              showToast('تمت إعادة توجيه الرسالة ↪️');
              loadConversations();
            } catch (err) { showToast(err.message); }
          };
        });
      };
    }

    // Delete for Me vs Delete for Everyone (only show 'Everyone' if ALL selected messages are mine!)
    $('deleteSelectedMsgsBtn').onclick = () => {
      if (!state.activeConv || !state.selectedMsgIds.size) return;
      const ids = Array.from(state.selectedMsgIds);
      const selectedObjs = ids.map((id) => state.messages.find((m) => m.id === id)).filter(Boolean);
      const allMine = selectedObjs.length > 0 && selectedObjs.every((m) => m.is_mine);

      openModal(
        `حذف ${ids.length} رسالة محددة`,
        `
        <p class="muted" style="margin-bottom:14px;">${
          allMine
            ? 'اختر طريقة الحذف:'
            : 'رسائل الطرف الآخر أو البوت يمكن حذفها من عندك فقط:'
        }</p>
        <button id="delForMeBtn" class="btn btn-secondary btn-block" style="margin-bottom:10px;"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg> حذف من عندي فقط</button>
        ${allMine ? '<button id="delForEveryoneBtn" class="btn btn-danger btn-block"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg> حذف من كلا الجهتين (للجميع)</button>' : ''}
        `
      );
      const doDelete = async (scope) => {
        closeModal();
        try {
          await api(`/api/conversations/${state.activeConv.id}/messages/delete-bulk`, {
            method: 'POST',
            body: JSON.stringify({ message_ids: ids, scope }),
          });
          ids.forEach((id) => {
            const el = document.querySelector(`.msg-wrap[data-msg-id="${id}"]`);
            if (el) el.remove();
          });
          exitMsgSelectMode();
          showToast(scope === 'me' ? 'تم الحذف من عندك فقط' : 'تم الحذف من كلا الجهتين');
          loadConversations();
        } catch (err) { showToast(err.message); }
      };
      $('delForMeBtn').onclick = () => doDelete('me');
      if ($('delForEveryoneBtn')) {
        $('delForEveryoneBtn').onclick = () => {
          if (confirm('تأكيد: سيتم حذف رسالتك من عندك ومن عند الطرف الآخر نهائياً. هل تريد المتابعة؟')) {
            doDelete('everyone');
          }
        };
      }
    };

    if ($('inChatSearchInput')) {
      $('inChatSearchInput').oninput = () => {
        const q = $('inChatSearchInput').value.trim().toLowerCase();
        document.querySelectorAll('#chatMessagesContainer .msg-wrap').forEach((el) => {
          const txt = (el.dataset.msgText || el.textContent || '').toLowerCase();
          el.style.display = !q || txt.includes(q) ? '' : 'none';
        });
      };
    }
    if ($('inChatSearchCloseBtn')) {
      $('inChatSearchCloseBtn').onclick = () => {
        $('inChatSearchInput').value = '';
        $('inChatSearchBar').classList.add('hidden');
        document.querySelectorAll('#chatMessagesContainer .msg-wrap').forEach((el) => (el.style.display = ''));
      };
    }

    $('chatRoomMenuBtn').onclick = (e) => {
      e.stopPropagation();
      $('chatRoomDropdown').classList.toggle('hidden');
    };

    document.querySelectorAll('#chatRoomDropdown .dropdown-item').forEach((item) => {
      item.onclick = async () => {
        closeAllDropdowns();
        const act = item.dataset.chatAction;
        if (act === 'search-chat') {
          $('inChatSearchBar').classList.remove('hidden');
          $('inChatSearchInput').focus();
        }
        if (act === 'schedule-msg' && state.activeConv) openScheduleMsgModal(state.activeConv.id);
        if (act === 'disappear-msgs' && state.activeConv) openDisappearModal(state.activeConv.id);
        if (act === 'focus-mute' && state.activeConv) {
        const cid = String(state.activeConv.id);
        openModal(
          '🔕 وضع التركيز (كتم مؤقت للمحادثة)',
          `
          <p class="muted" style="font-size:12.5px;margin-bottom:12px;">كتم إشعارات هذه المحادثة مؤقتاً دون تعطيل باقي إشعارات Byjr:</p>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <button type="button" class="btn btn-secondary btn-block" data-mute-hrs="1"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><line x1="1" y1="1" x2="23" y2="23"/></svg> كتم لمدة ساعة واحدة</button>
            <button type="button" class="btn btn-secondary btn-block" data-mute-hrs="8"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><line x1="1" y1="1" x2="23" y2="23"/></svg> كتم لمدة 8 ساعات</button>
            <button type="button" class="btn btn-secondary btn-block" data-mute-hrs="24"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><line x1="1" y1="1" x2="23" y2="23"/></svg> كتم لمدة 24 ساعة</button>
            <button type="button" class="btn btn-primary btn-block" data-mute-hrs="0"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg> إلغاء الكتم وتفعيل الإشعارات</button>
          </div>
          `
        );
        document.querySelectorAll('[data-mute-hrs]').forEach((b) => {
          b.onclick = () => {
            const hrs = Number(b.dataset.muteHrs || 0);
            try {
              const m = JSON.parse(localStorage.getItem('byjr_muted_convs') || '{}');
              if (hrs > 0) {
                m[cid] = Date.now() + hrs * 3600 * 1000;
                showToast(`🔕 تم تفعيل وضع التركيز لمدة ${hrs} ساعة`);
              } else {
                delete m[cid];
                showToast('🔔 تم إلغاء الكتم لهذه المحادثة ✓');
              }
              localStorage.setItem('byjr_muted_convs', JSON.stringify(m));
            } catch {}
            closeModal();
          };
        });
      }
      if (act === 'byjr-ai-chat') openByjrAiModal(true);
        if (act === 'select-msgs') {
          state.msgSelectMode = true;
          state.selectedMsgIds.clear();
          $('msgSelectBar').classList.remove('hidden');
          $('msgSelectedCount').textContent = state.lang === 'en' ? 'Tap messages to select' : 'اضغط على الرسائل لتحديدها';
        }
        if (act === 'wallpaper') openChatSettingsModal();
        if (act === 'toggle-block' && state.activeConv?.peer) {
          const peerId = state.activeConv.peer.id;
          try {
            if (state.activeConv.is_blocked) {
              await api(`/api/blocks/${peerId}`, { method: 'DELETE' });
              state.activeConv.is_blocked = false;
              showToast('تم إلغاء الحظر');
            } else {
              await api(`/api/blocks/${peerId}`, { method: 'POST' });
              state.activeConv.is_blocked = true;
              showToast('تم حظر المستخدم');
            }
            $('chatBlockToggleBtn').textContent = state.activeConv.is_blocked ? '✅ إلغاء حظر المستخدم' : '🚫 حظر المستخدم';
            loadBlocks();
          } catch (err) { showToast(err.message); }
        }
        if (act === 'delete-chat' && state.activeConv) {
          if (!confirm('هل تريد حذف هذه المحادثة؟')) return;
          try {
            await api(`/api/conversations/${state.activeConv.id}`, { method: 'DELETE' });
            $('chatRoomView').classList.add('hidden');
            state.activeConv = null;
            showToast('تم حذف المحادثة');
            loadConversations();
          } catch (err) { showToast(err.message); }
        }
      };
    });

    // Audio / Video calls from Chat Room
    $('chatAudioCallBtn').onclick = () => {
      if (!state.activeConv) return;
      if (state.activeConv.type === 'group') {
        initiateGroupCall(state.activeConv.id, state.activeConv.title, 'group_audio');
      } else if (state.activeConv.peer) {
        initiateDirectCall({ target_user_id: state.activeConv.peer.id }, 'audio');
      }
    };
    $('chatVideoCallBtn').onclick = () => {
      if (!state.activeConv) return;
      if (state.activeConv.type === 'group') {
        initiateGroupCall(state.activeConv.id, state.activeConv.title, 'group_video');
      } else if (state.activeConv.peer) {
        initiateDirectCall({ target_user_id: state.activeConv.peer.id }, 'video');
      }
    };

    // Typing indicator
    let typingTimeout = null;
    const autoResizeMsgInput = () => {
      const inp = $('messageInput');
      if (!inp) return;
      inp.style.height = 'auto';
      inp.style.height = Math.min(112, Math.max(40, inp.scrollHeight)) + 'px';
    };
    $('messageInput').oninput = () => {
      autoResizeMsgInput();
      if (!state.activeConv) return;
      wsSend({ event: 'typing', conversation_id: state.activeConv.id, is_typing: true });
      clearTimeout(typingTimeout);
      typingTimeout = setTimeout(() => {
        if (state.activeConv) wsSend({ event: 'typing', conversation_id: state.activeConv.id, is_typing: false });
      }, 1500);
    };
    $('messageInput').onkeydown = (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !/Android|iPhone|iPad/i.test(navigator.userAgent || '')) {
        ev.preventDefault();
        $('messageComposer').requestSubmit();
      }
    };

    // Offline Outbox Queue (messages sent offline stay queued with 🕒 and deliver automatically when online!)
    function getOfflineOutbox() {
      try { return JSON.parse(localStorage.getItem('byjr_offline_outbox_v1') || '[]') || []; } catch { return []; }
    }
    function saveOfflineOutbox(arr) {
      try { localStorage.setItem('byjr_offline_outbox_v1', JSON.stringify(arr || [])); } catch {}
    }
    window.flushOfflineOutbox = async function flushOfflineOutbox() {
      if (!navigator.onLine || !state.token) return;
      const queue = getOfflineOutbox();
      if (!queue.length) return;
      const remaining = [];
      for (const item of queue) {
        try {
          const res = await api(`/api/conversations/${item.convId}/messages`, {
            method: 'POST',
            body: JSON.stringify({ content: item.content, reply_to_id: item.replyId || null }),
          });
          if (res && res.message) {
            if (state.activeConv && state.activeConv.id === item.convId) {
              const pendingEl = document.querySelector(`[data-msg-id="${item.localId}"]`);
              if (pendingEl) pendingEl.remove();
              appendMessageToUI(res.message, true);
            }
            bumpConversationToTop(item.convId, res.message);
          }
        } catch {
          remaining.push(item);
        }
      }
      saveOfflineOutbox(remaining);
    };
    window.addEventListener('online', () => {
      $('offlineBanner')?.classList.add('hidden');
      flushOfflineOutbox();
    });
    window.addEventListener('offline', () => {
      $('offlineBanner')?.classList.remove('hidden');
    });

    // Send Text (Online: sends immediately; Offline: queues cleanly and delivers automatically when internet returns!)
    $('messageComposer').onsubmit = async (e) => {
      e.preventDefault();
      if (!state.activeConv) return;
      const content = $('messageInput').value.trim();
      if (!content) return;
      $('messageInput').value = '';
      $('messageInput').style.height = '40px';

      const replyId = state.replyToMsg ? state.replyToMsg.id : null;
      state.replyToMsg = null;
      if ($('replyPreviewBar')) $('replyPreviewBar').classList.add('hidden');

      const isOfflineNow = !navigator.onLine || state.isOfflineShell;
      if (isOfflineNow) {
        const localId = 'pending_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
        const q = getOfflineOutbox();
        q.push({ localId, convId: state.activeConv.id, content, replyId, created_at: new Date().toISOString() });
        saveOfflineOutbox(q);
        appendMessageToUI({
          id: localId,
          sender_id: state.user?.id || 0,
          sender_name: state.user?.display_name || 'أنا',
          content: content + '  🕒',
          msg_type: 'text',
          created_at: new Date().toISOString(),
          is_mine: true,
        }, true);
        showToast('🕒 لا يوجد إنترنت — ستُرسل الرسالة تلقائياً عند عودة الاتصال');
        return;
      }

      // 0ms Optimistic Instant Send: draw bubble immediately before network finishes!
      const tempId = 'tmp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
      const optimisticMsg = {
        id: tempId,
        sender_id: state.user?.id || 0,
        sender_name: state.user?.display_name || 'أنا',
        sender_number: state.user?.pager_number || '',
        content,
        msg_type: 'text',
        receipt_status: 'sending',
        created_at: new Date().toISOString(),
        is_mine: true,
      };
      appendMessageToUI(optimisticMsg, true);
      bumpConversationToTop(state.activeConv.id, optimisticMsg);

      try {
        const res = await api(`/api/conversations/${state.activeConv.id}/messages`, {
          method: 'POST',
          noRetry: true,
          body: JSON.stringify({ content, reply_to_id: replyId }),
        });
        if (res && res.message) {
          // Swap temporary optimistic bubble with the confirmed server message cleanly (no duplicate!)
          const tmpEl = document.querySelector(`.msg-wrap[data-msg-id="${tempId}"]`);
          const alreadyHasReal = !!document.querySelector(`.msg-wrap[data-msg-id="${res.message.id}"]`);
          if (tmpEl && !alreadyHasReal) {
            tmpEl.dataset.msgId = String(res.message.id);
            const rc = tmpEl.querySelector('.msg-receipt');
            if (rc) {
              rc.dataset.receiptMsg = String(res.message.id);
              rc.className = `msg-receipt ${res.message.receipt_status || 'sent'}`;
              rc.textContent = (res.message.receipt_status || 'sent') === 'sent' ? '✓' : '✓✓';
            }
            const idx = state.messages.findIndex((m) => m.id === tempId);
            if (idx >= 0) state.messages[idx] = res.message;
            else state.messages.push(res.message);
          } else {
            if (tmpEl) tmpEl.remove();
            state.messages = state.messages.filter((m) => m.id !== tempId);
            appendMessageToUI(res.message, true);
          }
          bumpConversationToTop(state.activeConv.id, res.message);
        }
      } catch (err) {
        const tmpEl = document.querySelector(`.msg-wrap[data-msg-id="${tempId}"]`);
        if (tmpEl) {
          const rc = tmpEl.querySelector('.msg-receipt');
          if (rc) rc.textContent = '!';
        }
        showToast(err?.message || 'تعذر إرسال الرسالة، تأكد من الاتصال بالإنترنت');
      }
    };

    // Attach Menu (Floating Telegram-style Popover)
    let pendingAttachKind = 'file';
    const attachSheet = $('attachSheet');
    $('attachMediaBtn').onclick = (ev) => {
      ev.stopPropagation();
      if (attachSheet) attachSheet.classList.toggle('hidden');
      else $('mediaFileInput').click();
    };
    document.addEventListener('click', (ev) => {
      if (attachSheet && !attachSheet.classList.contains('hidden')) {
        if (!attachSheet.contains(ev.target) && ev.target !== $('attachMediaBtn') && !$('attachMediaBtn').contains(ev.target)) {
          attachSheet.classList.add('hidden');
        }
      }
    });
    document.querySelectorAll('.attach-opt').forEach((opt) => {
      opt.onclick = async () => {
        const kind = opt.dataset.attachKind || 'file';
        if (attachSheet) attachSheet.classList.add('hidden');
        if (kind === 'location') {
          if (!state.activeConv) return;
          if (!navigator.geolocation) {
            showToast('الموقع الجغرافي غير مدعوم على هذا الجهاز');
            return;
          }
          showToast('📍 جاري تحديد موقعك...');
          navigator.geolocation.getCurrentPosition(
            async (pos) => {
              const lat = pos.coords.latitude.toFixed(6);
              const lng = pos.coords.longitude.toFixed(6);
              const locText = `📍 موقعي الحالي:\nhttps://maps.google.com/?q=${lat},${lng}`;
              try {
                const res = await api(`/api/conversations/${state.activeConv.id}/messages`, {
                  method: 'POST',
                  body: JSON.stringify({ content: locText }),
                });
                if (res && res.message) {
                  appendMessageToUI(res.message, true);
                  bumpConversationToTop(state.activeConv.id, res.message);
                }
              } catch (err) {
                showToast(err.message || 'تعذر إرسال الموقع');
              }
            },
            () => showToast('يرجى السماح بصلاحية الموقع أولاً'),
            { enableHighAccuracy: true, timeout: 10000 }
          );
          return;
        }
        if (kind === 'article') {
          const msgEl = $('messageInput');
          if (msgEl) {
            msgEl.value = msgEl.value ? `${msgEl.value}\n\n📰 عنوان المقال:\n` : '📰 عنوان المقال:\n';
            msgEl.focus();
            msgEl.dispatchEvent(new Event('input'));
          }
          return;
        }
        pendingAttachKind = kind === 'media' ? 'file' : kind;
        const inp = $('mediaFileInput');
        if (!inp) return;
        if (kind === 'media') inp.setAttribute('accept', 'image/*,video/*,.jpg,.jpeg,.png,.webp,.gif,.mp4,.mov,.mkv,.webm');
        else if (kind === 'audio') inp.setAttribute('accept', 'audio/*,.mp3,.m4a,.wav,.ogg,.aac,.flac');
        else inp.setAttribute('accept', '*/*');
        inp.click();
      };
    });
    $('mediaFileInput').onchange = async () => {
      const file = $('mediaFileInput').files[0];
      $('mediaFileInput').value = '';
      if (!file || !state.activeConv) return;
      const ft = (file.type || '').toLowerCase();
      const fnLow = (file.name || '').toLowerCase();
      let msgType = pendingAttachKind;
      if (msgType === 'file') {
        if (ft.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif)$/.test(fnLow)) msgType = 'image';
        else if (ft.startsWith('video/') || /\.(mp4|mov|mkv|webm|3gp)$/.test(fnLow)) msgType = 'video';
        else if (ft.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|aac|flac)$/.test(fnLow)) msgType = 'audio';
      }
      const fd = new FormData();
      fd.append('msg_type', msgType);
      fd.append('file', file);
      if (msgType === 'file' || msgType === 'audio') fd.append('caption', file.name || '');
      const lbl = msgType === 'video' ? 'الفيديو' : msgType === 'image' ? 'الصورة' : msgType === 'audio' ? 'الصوتية' : 'الملف';
      showToast(`⏳ جاري رفع ${lbl}...`);
      try {
        const res = await api(`/api/conversations/${state.activeConv.id}/media`, { method: 'POST', body: fd });
        if (res && res.message) {
          appendMessageToUI(res.message, true);
          bumpConversationToTop(state.activeConv.id, res.message);
        }
      } catch (err) {
        showToast(err.message);
      }
    };

    // Voice Recording
    $('recordVoiceBtn').onclick = startVoiceRecording;
    $('cancelVoiceBtn').onclick = () => stopVoiceRecording(true);
    $('sendVoiceBtn').onclick = () => stopVoiceRecording(false);
  }

  async function startVoiceRecording() {
    if (!state.activeConv) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return showToast('الميكروفون غير مدعوم في هذا المتصفح أو يتطلب اتصال HTTPS');
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      state.audioChunks = [];
      state.recSeconds = 0;
      const preferredMimes = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
      const chosenMime = preferredMimes.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) || '';
      const recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
      state.mediaRecorder = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) state.audioChunks.push(e.data);
      };

      recorder.start(250);
      $('voiceRecordingBar').classList.remove('hidden');
      $('messageComposer').classList.add('hidden');
      $('recTimer').textContent = '00:00';
      state.recInterval = setInterval(() => {
        state.recSeconds += 1;
        $('recTimer').textContent = formatDuration(state.recSeconds);
      }, 1000);
    } catch {
      showToast('تعذر الوصول إلى الميكروفون، يرجى السماح بالصلاحية');
    }
  }

  function stopVoiceRecording(cancel) {
    clearInterval(state.recInterval);
    $('voiceRecordingBar').classList.add('hidden');
    $('messageComposer').classList.remove('hidden');

    const recorder = state.mediaRecorder;
    state.mediaRecorder = null;
    if (!recorder) return;

    const convId = state.activeConv?.id;
    const dur = state.recSeconds;

    recorder.onstop = async () => {
      recorder.stream.getTracks().forEach((t) => t.stop());
      if (cancel || !convId || !state.audioChunks.length) return;
      const actualMime = (recorder.mimeType || 'audio/webm').split(';')[0].trim();
      const vExt = actualMime.includes('mp4') ? 'm4a' : actualMime.includes('ogg') ? 'ogg' : 'webm';
      const blob = new Blob(state.audioChunks, { type: actualMime });
      const fd = new FormData();
      fd.append('msg_type', 'voice');
      fd.append('duration', String(Math.max(1, dur)));
      fd.append('file', blob, `voice_${Date.now()}.${vExt}`);
      showToast('جاري إرسال الرسالة الصوتية...');
      try {
        const res = await api(`/api/conversations/${convId}/media`, { method: 'POST', body: fd });
        if (res && res.message) {
          appendMessageToUI(res.message, true);
          bumpConversationToTop(convId, res.message);
        }
      } catch (err) {
        showToast(err.message);
      }
    };

    if (recorder.state !== 'inactive') {
      recorder.stop();
    }
  }

  // -------------------------------------------------------------------------
  // TAB 2: CALLS & DIALER PAGE
  // -------------------------------------------------------------------------
  async function loadCalls() {
    try {
      const res = await api('/api/calls');
      state.calls = res.calls || [];
      renderCalls();
    } catch {}
  }

  function renderCalls() {
    const list = $('callsList');
    $('callsEmpty').classList.toggle('hidden', state.calls.length > 0);
    list.innerHTML = '';

    state.calls.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'list-row';
      const dirIcon = c.direction === 'outgoing' ? `<svg class="ui-svg-sm" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/></svg>` : c.status === 'missed' ? `<svg class="ui-svg-sm" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="17" y1="7" x2="7" y2="17"/><polyline points="17 17 7 17 7 7"/></svg>` : `<svg class="ui-svg-sm" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="17" y1="7" x2="7" y2="17"/><polyline points="17 17 7 17 7 7"/></svg>`;
      const typeLabel =
        c.call_type === 'video'
          ? 'مكالمة فيديو'
          : c.call_type === 'group_video'
          ? 'فيديو جماعي'
          : c.call_type === 'group_audio'
          ? 'صوتي جماعي'
          : 'مكالمة صوتية';
      const durText = c.duration_seconds > 0 ? ` • ${formatDuration(c.duration_seconds)}` : '';

      row.innerHTML = `
        <div class="avatar" style="background-color:${c.peer_color}">${escapeHtml((c.peer_name || 'م').charAt(0))}</div>
        <div class="row-content">
          <div class="row-top">
            <span class="row-title">${escapeHtml(c.peer_name)}</span>
            <span class="row-time">${escapeHtml(formatDateTime(c.started_at))}</span>
          </div>
          <div class="row-sub">${dirIcon} ${typeLabel}${durText} ${c.peer_number ? `• ${escapeHtml(c.peer_number)}` : ''}</div>
        </div>
        <div class="row-actions">
          ${c.peer_id ? `<button class="icon-btn" data-redial="audio" title="اتصال صوتي"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg></button><button class="icon-btn" data-redial="video" title="اتصال فيديو"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg></button>` : ''}
        </div>
      `;

      const audioBtn = row.querySelector('[data-redial="audio"]');
      const videoBtn = row.querySelector('[data-redial="video"]');
      if (audioBtn) audioBtn.onclick = (e) => { e.stopPropagation(); initiateDirectCall({ target_user_id: c.peer_id }, 'audio'); };
      if (videoBtn) videoBtn.onclick = (e) => { e.stopPropagation(); initiateDirectCall({ target_user_id: c.peer_id }, 'video'); };

      list.appendChild(row);
    });
  }

  function setupDialer() {
    $('callsDialerFab').onclick = () => {
      $('dialerInput').value = '';
      $('dialerLookupResult').classList.add('hidden');
      $('dialerView').classList.remove('hidden');
    };
    $('dialerBackBtn').onclick = () => $('dialerView').classList.add('hidden');

    document.querySelectorAll('.dial-key').forEach((key) => {
      key.onclick = () => {
        const d = key.dataset.digit;
        if (!/^\d$/.test(d)) return;
        const inp = $('dialerInput');
        if (inp.value.length < 9) {
          inp.value += d;
          checkDialerNumber(inp.value);
        }
      };
    });

    $('dialerBackspaceBtn').onclick = () => {
      const inp = $('dialerInput');
      inp.value = inp.value.slice(0, -1);
      checkDialerNumber(inp.value);
    };

    $('dialerInput').oninput = () => {
      $('dialerInput').value = $('dialerInput').value.replace(/\D/g, '').slice(0, 9);
      checkDialerNumber($('dialerInput').value);
    };

    $('dialerAudioCallBtn').onclick = () => {
      const num = $('dialerInput').value.trim();
      if (num.length !== 9) return showToast('يرجى إدخال رقم مكون من 9 أرقام');
      initiateDirectCall({ target_pager_number: num }, 'audio');
    };

    $('dialerVideoCallBtn').onclick = () => {
      const num = $('dialerInput').value.trim();
      if (num.length !== 9) return showToast('يرجى إدخال رقم مكون من 9 أرقام');
      initiateDirectCall({ target_pager_number: num }, 'video');
    };

    // Add number to contacts directly from the Dialer page!
    $('dialerAddContactBtn').onclick = () => {
      const num = $('dialerInput').value.trim();
      openAddContactModal(num);
    };
  }

  async function checkDialerNumber(num) {
    const box = $('dialerLookupResult');
    if (num.length !== 9) {
      box.classList.add('hidden');
      return;
    }
    try {
      const res = await api(`/api/users/lookup/${num}`);
      box.classList.remove('hidden', 'error');
      box.textContent = `✅ مستخدم مسجل في بيجر: ${res.user.display_name}`;
    } catch {
      box.classList.remove('hidden');
      box.classList.add('error');
      box.textContent = '❌ هذا الرقم غير مسجل في تطبيق بيجر';
    }
  }

  // -------------------------------------------------------------------------
  // TAB 3: CONTACTS & BLOCKING
  // -------------------------------------------------------------------------
  async function loadContacts() {
    try {
      const res = await api('/api/contacts');
      state.contacts = res.contacts || [];
      if (state.contacts.length) {
        saveContactsVault(state.contacts);
        try { localStorage.setItem('byjr_cache_contacts', JSON.stringify(state.contacts)); } catch {}
      }
      renderContacts();
    } catch {
      if (!state.contacts.length) {
        try {
          const cached = JSON.parse(localStorage.getItem('byjr_cache_contacts') || '[]');
          if (cached.length) { state.contacts = cached; renderContacts(); }
        } catch {}
      }
    }
  }

  async function loadBlocks() {
    try {
      const res = await api('/api/blocks');
      state.blocks = res.blocked || [];
    } catch {}
  }

  async function loadPhoneContacts() {
    if (window.ByjrNative && typeof window.ByjrNative.getPhoneContacts === 'function') {
      try {
        const raw = window.ByjrNative.getPhoneContacts();
        const arr = JSON.parse(raw || '[]');
        if (Array.isArray(arr)) state.phoneContacts = arr;
      } catch {}
    } else if (navigator.contacts && typeof navigator.contacts.select === 'function') {
      try {
        const picked = await navigator.contacts.select(['name', 'tel'], { multiple: true });
        state.phoneContacts = (picked || [])
          .filter((p) => p.tel && p.tel.length)
          .map((p) => ({ name: (p.name && p.name[0]) || 'جهة اتصال', phone: p.tel[0] }));
      } catch {}
    }
    renderContacts();
  }

  function invitePhoneContact(name, phone) {
    const myNum = state.user ? formatNumberDisplay(state.user.pager_number) : '';
    const msg = `مرحباً ${name}! انضم إليّ على تطبيق بيجر (Byjr) للمحادثات والمكالمات الآمنة:\nhttps://byjr-app-3.onrender.com/download\nرقمي في بيجر: ${myNum}`;
    if (navigator.share) {
      navigator.share({ title: 'دعوة لتطبيق بيجر', text: msg, url: 'https://byjr-app-3.onrender.com/download' }).catch(() => {});
    } else {
      const cleanTel = String(phone || '').replace(/[^\d+]/g, '');
      window.open(`sms:${cleanTel}?body=${encodeURIComponent(msg)}`, '_blank');
      copyText(msg, 'تم نسخ رسالة الدعوة');
    }
  }

  function renderContacts() {
    const q = ($('contactsSearchInput').value || '').trim().toLowerCase();
    const list = $('contactsList');
    list.innerHTML = '';

    // Tab 3: Phonebook Contacts (separate from Byjr contacts, with 1-tap Invite!)
    if (state.contactsFilter === 'phone') {
      const filteredPhone = (state.phoneContacts || []).filter(
        (p) => (p.name || '').toLowerCase().includes(q) || (p.phone || '').includes(q)
      );
      $('contactsEmpty').classList.add('hidden');
      if (!filteredPhone.length) {
        list.innerHTML = `
          <div class="empty-state" style="padding:26px 16px;">
            <div class="empty-icon"><svg class="ui-svg-lg" width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg></div>
            <h3>جهات اتصال الهاتف</h3>
            <p style="margin-bottom:14px;">اعرض جهات الاتصال المحفوظة على هاتفك لدعوتهم لتحميل تطبيق بيجر بضغطة واحدة.</p>
            <button id="syncPhoneContactsBtn" type="button" class="btn btn-primary btn-sm"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg> عرض جهات اتصال الهاتف</button>
          </div>
        `;
        const syncBtn = $('syncPhoneContactsBtn');
        if (syncBtn) syncBtn.onclick = loadPhoneContacts;
        return;
      }
      filteredPhone.forEach((p) => {
        const row = document.createElement('div');
        row.className = 'list-row';
        row.innerHTML = `
          <div class="avatar" style="background-color:#f59e0b;">${escapeHtml((p.name || 'ه').charAt(0))}</div>
          <div class="row-content">
            <div class="row-top">
              <span class="row-title">${escapeHtml(p.name)}<span class="contact-source-badge phone">📱 من جهازك</span></span>
            </div>
            <div class="row-sub" dir="ltr" style="text-align:right">${escapeHtml(p.phone)}</div>
          </div>
          <div class="row-actions">
            <button class="btn btn-primary btn-sm" data-invite-phone="1" style="padding:6px 12px;font-size:12px;">📩 دعوة</button>
          </div>
        `;
        row.querySelector('[data-invite-phone]').onclick = (e) => {
          e.stopPropagation();
          invitePhoneContact(p.name, p.phone);
        };
        list.appendChild(row);
      });
      return;
    }

    // Tab 1 (Byjr Contacts: saved + auto-included from chats) & Tab 2 (Favorites)
    let baseList = state.contacts || [];
    if (state.contactsFilter === 'favorites') {
      baseList = baseList.filter((c) => c.is_favorite);
    }
    const filtered = baseList.filter(
      (c) =>
        (c.saved_name || '').toLowerCase().includes(q) ||
        (c.pager_number || '').includes(q)
    );

    $('contactsEmpty').classList.toggle('hidden', filtered.length > 0);

    filtered.forEach((c) => {
      const row = document.createElement('div');
      const isSelected = state.selectMode && state.selectTarget === 'contacts' && state.selectedContactIds.has(c.user_id);
      row.className = 'list-row' + (isSelected ? ' selected' : '');
      const checkHtml = state.selectMode && state.selectTarget === 'contacts'
        ? `<input type="checkbox" class="row-checkbox" ${isSelected ? 'checked' : ''} />`
        : '';
      const avStyle = c.avatar_url
        ? `background-image:url('${mediaFullUrl(c.avatar_url)}');background-color:${c.avatar_color}`
        : `background-color:${c.avatar_color}`;
      const srcBadge = `<span class="contact-source-badge">بيجر</span>`;
      const isLionC = !!(window.ByjrLionVip && window.ByjrLionVip.isLionUser(c.pager_number));
      const cVipCls = isLionC
        ? ' lion-vip-avatar-host avatar-vip-gold-fire'
        : c.verified_badge === 'premium'
        ? ' avatar-vip-premium'
        : c.verified_badge === 'gold'
        ? ' avatar-vip-gold'
        : c.verified_badge === 'green'
        ? ' avatar-vip-green'
        : c.verified_badge === 'red'
        ? ' avatar-vip-red'
        : '';

      row.innerHTML = `
        ${checkHtml}
        <div class="avatar${cVipCls}" style="${isLionC ? 'background-color:#140702' : avStyle}">
          ${isLionC ? window.ByjrLionVip.inlineMiniHtml() : (c.avatar_url ? '' : escapeHtml((c.saved_name || 'م').charAt(0)))}
          ${c.is_online ? '<span class="online-badge"></span>' : ''}
        </div>
        <div class="row-content">
          <div class="row-top">
            <span class="row-title">${c.is_pinned ? '📌 ' : ''}${escapeHtml(c.saved_name)}${verifiedBadgeHtml(c.is_verified, c.verified_badge)}${srcBadge}${c.is_blocked ? ' <small class="muted">(محظور)</small>' : ''}</span>
          </div>
          <div class="row-sub" dir="ltr" style="text-align:right">${escapeHtml(formatNumberDisplay(c.pager_number))}</div>
        </div>
        <div class="row-actions">
          <button class="icon-btn fav-star-btn ${c.is_favorite ? 'is-fav' : ''}" data-act="fav" title="المفضلة">
            <svg class="ui-svg-sm" viewBox="0 0 24 24" fill="${c.is_favorite ? '#fbbf24' : 'none'}" stroke="${c.is_favorite ? '#fbbf24' : 'currentColor'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
          </button>
          <button class="icon-btn" data-act="chat" title="مراسلة">
            <svg class="ui-svg-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
          </button>
          <button class="icon-btn" data-act="audio" title="اتصال صوتي">
            <svg class="ui-svg-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
          </button>
          <button class="icon-btn" data-act="video" title="اتصال فيديو">
            <svg class="ui-svg-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>
          </button>
        </div>
      `;

      // Long-press on contact row -> select for Pin / Block / Delete (no text copy!)
      let cTimer = null;
      let cLongPressed = false;
      row.addEventListener('pointerdown', () => {
        cLongPressed = false;
        cTimer = setTimeout(() => {
          cLongPressed = true;
          if (!state.selectMode || state.selectTarget !== 'contacts') {
            enterSelectMode(false, 'contacts');
          }
          toggleContactSelection(c.user_id);
        }, 420);
      });
      row.addEventListener('pointerup', () => clearTimeout(cTimer));
      row.addEventListener('pointerleave', () => clearTimeout(cTimer));

      row.onclick = () => {
        if (cLongPressed) return;
        if (state.selectMode && state.selectTarget === 'contacts') {
          toggleContactSelection(c.user_id);
        }
      };

      row.querySelector('[data-act="fav"]').onclick = async (e) => {
        e.stopPropagation();
        try {
          const res = await api(`/api/contacts/${c.user_id}/favorite`, { method: 'POST' });
          c.is_favorite = !!res.is_favorite;
          showToast(c.is_favorite ? 'تمت الإضافة إلى المفضلة ⭐' : 'تمت الإزالة من المفضلة');
          loadContacts();
        } catch (err) { showToast(err.message); }
      };
      row.querySelector('[data-act="chat"]').onclick = async (e) => {
        e.stopPropagation();
        try {
          const res = await api('/api/conversations/direct', {
            method: 'POST',
            body: JSON.stringify({ target_user_id: c.user_id }),
          });
          openChatRoom(res.conversation);
        } catch (err) { showToast(err.message); }
      };
      row.querySelector('[data-act="audio"]').onclick = (e) => {
        e.stopPropagation();
        initiateDirectCall({ target_user_id: c.user_id }, 'audio');
      };
      row.querySelector('[data-act="video"]').onclick = (e) => {
        e.stopPropagation();
        initiateDirectCall({ target_user_id: c.user_id }, 'video');
      };

      list.appendChild(row);
    });
  }

  // -------------------------------------------------------------------------
  // CHANNELS (قنوات) - Browse, Create, Subscribe, Audio/Media & Emoji Reacts
  // -------------------------------------------------------------------------
  async function loadChannels() {
    try {
      const res = await api('/api/channels');
      state.channels = res.channels || [];
      try { localStorage.setItem('byjr_cache_channels', JSON.stringify(state.channels)); } catch {}
      renderChannels();
    } catch {
      if (!state.channels.length) {
        try {
          const cached = JSON.parse(localStorage.getItem('byjr_cache_channels') || '[]');
          if (cached.length) { state.channels = cached; renderChannels(); }
        } catch {}
      }
    }
  }

  function renderChannels() {
    const q = ($('channelsSearchInput')?.value || '').trim().toLowerCase();
    const list = $('channelsList');
    if (!list) return;
    const filtered = state.channels.filter(
      (ch) => (ch.title || '').toLowerCase().includes(q) || (ch.description || '').toLowerCase().includes(q)
    );
    $('channelsEmpty').classList.toggle('hidden', filtered.length > 0);
    list.innerHTML = '';

    filtered.forEach((ch) => {
      const row = document.createElement('div');
      row.className = 'list-row';
      const avStyle = ch.avatar_url
        ? `background-image:url('${mediaFullUrl(ch.avatar_url)}');background-color:${ch.avatar_color}`
        : `background-color:${ch.avatar_color}`;
      row.innerHTML = `
        <div class="avatar" style="${avStyle}">
          ${ch.avatar_url ? '' : '📢'}
        </div>
        <div class="row-content">
          <div class="row-top">
            <span class="row-title">${escapeHtml(ch.title)}${verifiedBadgeHtml(ch.is_verified)}</span>
            <span class="row-time">${ch.subscribers_count} مشترك</span>
          </div>
          <div class="row-sub">${escapeHtml(ch.description || `${ch.posts_count} منشور`)}</div>
        </div>
      `;
      row.onclick = () => openChannelRoom(ch);
      list.appendChild(row);
    });
  }

  let activeLiveHls = null;
  let liveStreamActive = false;
  let activeLiveChannelKey = '';

  function stopChannelLiveVideo() {
    liveStreamActive = false;
    activeLiveChannelKey = '';
    try {
      if (activeLiveHls) { activeLiveHls.destroy(); activeLiveHls = null; }
      const v = $('channelLiveVideo');
      if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
      if ($('floatingLivePlayer')) {
        $('floatingLivePlayer').classList.add('hidden');
        $('floatingLivePlayer').classList.remove('minimized');
      }
      if ($('liveQualityMenu')) $('liveQualityMenu').classList.add('hidden');
      if ($('restoreHiddenLiveBtn')) $('restoreHiddenLiveBtn').classList.add('hidden');
    } catch {}
  }

  function makeFloatingLiveDraggable(playerBox) {
    if (!playerBox || playerBox.dataset.dragBound) return;
    playerBox.dataset.dragBound = '1';
    let dragging = false;
    let startX = 0, startY = 0, origLeft = 0, origTop = 0;

    const onDown = (e) => {
      if (e.target && e.target.closest && e.target.closest('button')) return;
      const onBar = e.target && e.target.closest && e.target.closest('.live-footer-bar');
      const isMini = playerBox.classList.contains('minimized');
      if (!onBar && !isMini) return;
      dragging = true;
      const rect = playerBox.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      playerBox.style.transition = 'none';
      playerBox.style.transform = 'none';
      playerBox.style.right = 'auto';
      playerBox.style.bottom = 'auto';
      playerBox.style.left = `${origLeft}px`;
      playerBox.style.top = `${origTop}px`;
      try { playerBox.setPointerCapture(e.pointerId); } catch {}
    };
    const onMove = (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const maxX = Math.max(8, window.innerWidth - playerBox.offsetWidth - 8);
      const maxY = Math.max(8, window.innerHeight - playerBox.offsetHeight - 8);
      playerBox.style.left = `${Math.max(8, Math.min(maxX, origLeft + dx))}px`;
      playerBox.style.top = `${Math.max(8, Math.min(maxY, origTop + dy))}px`;
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      playerBox.style.transition = '';
    };
    playerBox.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  const activeDownloads = new Map();

  function _getSavedMediaSet() {
    try { return new Set(JSON.parse(localStorage.getItem('byjr_saved_media_v1') || '[]')); } catch { return new Set(); }
  }
  function _markMediaSaved(url) {
    try {
      const s = _getSavedMediaSet();
      s.add(url);
      const arr = Array.from(s).slice(-300);
      localStorage.setItem('byjr_saved_media_v1', JSON.stringify(arr));
    } catch {}
  }
  function _fmtBytesMB(bytes) {
    const n = Number(bytes) || 0;
    if (!n) return '';
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }
  function buildTgDownloadBtnHtml(url, fileName, label, sizeBytes = 0) {
    const isSaved = _getSavedMediaSet().has(url);
    const sz = _fmtBytesMB(sizeBytes);
    const titleTxt = isSaved ? 'تم الحفظ في الجهاز' : label;
    const subTxt = sz || (isSaved ? 'اضغط لإعادة الحفظ' : 'تنزيل مباشر');
    return `
      <button type="button" class="ch-media-dl-btn ${isSaved ? 'saved' : ''}" data-ch-dl-url="${escapeHtml(url)}" data-ch-dl-name="${escapeHtml(fileName)}" data-ch-dl-label="${escapeHtml(label)}" data-ch-dl-size="${Number(sizeBytes) || 0}">
        <span class="tg-dl-circle">
          <svg class="tg-dl-svg" viewBox="0 0 30 30">
            <circle class="tg-dl-track" cx="15" cy="15" r="12"></circle>
            <circle class="tg-dl-arc" cx="15" cy="15" r="12" style="stroke-dashoffset:${isSaved ? '0' : '75.4'}"></circle>
          </svg>
          <span class="tg-dl-icon">${isSaved ? '✓' : '↓'}</span>
        </span>
        <span class="tg-dl-meta">
          <span class="tg-dl-title">${escapeHtml(titleTxt)}</span>
          <span class="tg-dl-sub">${escapeHtml(subTxt)}</span>
        </span>
      </button>`;
  }

  async function downloadMediaToDevice(rawUrl, fileName, label = 'الملف', btnEl = null, expectedBytes = 0) {
    const baseFull = rawUrl.startsWith('http') ? rawUrl : `${apiBase()}${rawUrl}`;
    const safeName = (fileName || 'Byjr-File').replace(/[\\/:*?"<>|]+/g, '').trim() || 'Byjr-File';
    const needsDlParam = baseFull.includes('/api/tg/media/') || baseFull.includes('/api/audio/') || baseFull.includes('/uploads/');
    const dlUrl = needsDlParam
      ? (baseFull + (baseFull.includes('?') ? '&' : '?') + `download=1&name=${encodeURIComponent(safeName)}`)
      : baseFull;

    // Cancel active download if clicked again while downloading (Telegram-style ✕)
    if (btnEl && activeDownloads.has(btnEl)) {
      try { activeDownloads.get(btnEl).abort(); } catch {}
      activeDownloads.delete(btnEl);
      btnEl.classList.remove('downloading');
      const arc = btnEl.querySelector('.tg-dl-arc');
      const ico = btnEl.querySelector('.tg-dl-icon');
      const ttl = btnEl.querySelector('.tg-dl-title');
      const sub = btnEl.querySelector('.tg-dl-sub');
      if (arc) arc.style.strokeDashoffset = '75.4';
      if (ico) ico.textContent = '↓';
      if (ttl) ttl.textContent = label;
      if (sub) sub.textContent = _fmtBytesMB(expectedBytes) || 'تنزيل مباشر';
      return;
    }

    const setProgressUI = (pct, loadedBytes, totalBytes) => {
      if (!btnEl) return;
      btnEl.classList.add('downloading');
      btnEl.classList.remove('saved');
      const arc = btnEl.querySelector('.tg-dl-arc');
      const ico = btnEl.querySelector('.tg-dl-icon');
      const ttl = btnEl.querySelector('.tg-dl-title');
      const sub = btnEl.querySelector('.tg-dl-sub');
      const clamped = Math.max(0, Math.min(100, pct));
      if (arc) arc.style.strokeDashoffset = String((75.4 * (1 - clamped / 100)).toFixed(1));
      if (ico) ico.textContent = '✕';
      if (ttl) ttl.textContent = `جاري التنزيل ${Math.round(clamped)}%`;
      if (sub) {
        const lStr = _fmtBytesMB(loadedBytes);
        const tStr = _fmtBytesMB(totalBytes || expectedBytes);
        sub.textContent = (lStr && tStr) ? `${lStr} / ${tStr}` : (lStr || 'جاري الحفظ...');
      }
    };
    const setSavedUI = () => {
      _markMediaSaved(baseFull);
      if (!btnEl) return;
      btnEl.classList.remove('downloading');
      btnEl.classList.add('saved');
      const arc = btnEl.querySelector('.tg-dl-arc');
      const ico = btnEl.querySelector('.tg-dl-icon');
      const ttl = btnEl.querySelector('.tg-dl-title');
      const sub = btnEl.querySelector('.tg-dl-sub');
      if (arc) arc.style.strokeDashoffset = '0';
      if (ico) ico.textContent = '✓';
      if (ttl) ttl.textContent = 'تم الحفظ في الجهاز';
      if (sub) sub.textContent = _fmtBytesMB(expectedBytes) || 'في مجلد التنزيلات';
    };

    // 1) Native Android DownloadManager (saves directly into /Downloads with OS progress notification!)
    if (window.ByjrNative && typeof window.ByjrNative.downloadFile === 'function') {
      setProgressUI(35, 0, expectedBytes);
      const ok = window.ByjrNative.downloadFile(dlUrl, safeName);
      if (ok) {
        setTimeout(() => setProgressUI(80, 0, expectedBytes), 450);
        setTimeout(() => setSavedUI(), 1100);
        showToast(`⬇️ جاري حفظ «${label}» في مجلد التنزيلات (Downloads)`);
        return;
      }
    }
    // 2) Native Windows Desktop downloader -> C:\Users\...\Downloads
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.downloadFile === 'function') {
      setProgressUI(25, 0, expectedBytes);
      try {
        const saved = await window.pywebview.api.downloadFile(dlUrl, safeName);
        if (saved) {
          setSavedUI();
          showToast(`✅ تم حفظ «${label}» في مجلد التنزيلات`);
          return;
        }
      } catch {}
    }
    // 2.5) Android WebView fallback (WebView ignores blob: <a download>, so use real HTTP Content-Disposition: attachment!)
    const isAndroidWV = /Android/i.test(navigator.userAgent || '') && (/; wv\)/i.test(navigator.userAgent || '') || !!window.Capacitor || !!window.ByjrNative);
    if (isAndroidWV) {
      setProgressUI(45, 0, expectedBytes);
      try {
        const a = document.createElement('a');
        a.href = dlUrl;
        a.download = safeName;
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => setSavedUI(), 1200);
        showToast(`⬇️ بدأ تنزيل «${label}» مباشرة إلى جهازك (التنزيلات / المعرض)`);
        return;
      } catch {}
    }
    // 3) Streaming fetch with real Telegram-style circular progress ring -> real Blob save!
    const ctrl = new AbortController();
    if (btnEl) activeDownloads.set(btnEl, ctrl);
    setProgressUI(2, 0, expectedBytes);
    try {
      const resp = await fetch(dlUrl, { signal: ctrl.signal });
      if (!resp.ok) throw new Error('err');
      const total = Number(resp.headers.get('content-length')) || Number(expectedBytes) || 0;
      let blob;
      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        const chunks = [];
        let loaded = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          loaded += value.byteLength;
          const pct = total > 0 ? (loaded / total) * 100 : Math.min(92, (loaded / 2000000) * 100);
          setProgressUI(pct, loaded, total);
        }
        blob = new Blob(chunks, { type: resp.headers.get('content-type') || 'application/octet-stream' });
      } else {
        blob = await resp.blob();
      }
      if (btnEl) activeDownloads.delete(btnEl);
      const bUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = bUrl;
      a.download = safeName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(bUrl), 15000);
      setSavedUI();
      showToast(`✅ تم حفظ «${label}» على جهازك`);
    } catch (err) {
      if (btnEl) activeDownloads.delete(btnEl);
      if (err && err.name === 'AbortError') return;
      if (btnEl) btnEl.classList.remove('downloading');
      window.open(dlUrl, '_blank');
    }
  }

  function loadHlsScript() {
    return new Promise((resolve) => {
      if (window.Hls) return resolve(window.Hls);
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.15/dist/hls.min.js';
      s.onload = () => resolve(window.Hls || null);
      s.onerror = () => resolve(null);
      document.head.appendChild(s);
    });
  }

  async function startAlMasirahLiveStream(mode = 'news') {
    const playerBox = $('floatingLivePlayer');
    const video = $('channelLiveVideo');
    const statusEl = $('channelLiveStatus');
    if (!playerBox || !video) return;
    playerBox.classList.remove('hidden');
    playerBox.classList.remove('minimized');
    if ($('restoreHiddenLiveBtn')) $('restoreHiddenLiveBtn').classList.add('hidden');
    makeFloatingLiveDraggable(playerBox);
    if ($('channelLiveMiniBtn')) $('channelLiveMiniBtn').textContent = '🗕';
    if (liveStreamActive && activeLiveHls && activeLiveChannelKey === mode) return;

    // Switching between News stream and Mubasher stream -> cleanly load the requested independent stream
    if (activeLiveHls) { try { activeLiveHls.destroy(); } catch {} activeLiveHls = null; }
    liveStreamActive = true;
    activeLiveChannelKey = mode;
    const label = 'قناة المسيرة مباشر - البث المباشر';
    if (statusEl) statusEl.textContent = `جاري الاتصال بـ ${label}...`;

    const proxyBase = `${apiBase()}/api/live/hls?url=`;
    const mainChannelUrl = proxyBase + encodeURIComponent('https://live.cdnbridge.tv/AlmasirahMubasher/Mubasher_All/playlist.m3u8');
    const mainChannelBackupUrl = proxyBase + encodeURIComponent('https://live2.cdnbridge.tv/AlmasirahMubasher/Mubasher_All/playlist.m3u8');
    const liveChannelUrl = proxyBase + encodeURIComponent('https://live.cdnbridge.tv/Almasirah/Almasirah_all/playlist.m3u8');
    const urls = mode === 'mubasher' ? [liveChannelUrl] : [mainChannelUrl, mainChannelBackupUrl];
    let idx = 0;

    const speeds = [1, 1.25, 1.5, 2, 0.75];
    let speedIdx = 0;
    if ($('channelLiveSpeedBtn')) {
      $('channelLiveSpeedBtn').textContent = '1×';
      $('channelLiveSpeedBtn').onclick = (e) => {
        e.stopPropagation();
        speedIdx = (speedIdx + 1) % speeds.length;
        video.playbackRate = speeds[speedIdx];
        $('channelLiveSpeedBtn').textContent = `${speeds[speedIdx]}×`;
      };
    }
    if ($('channelLiveHideBtn')) {
      $('channelLiveHideBtn').onclick = (e) => {
        e.stopPropagation();
        playerBox.classList.add('hidden');
        if ($('liveQualityMenu')) $('liveQualityMenu').classList.add('hidden');
        if ($('restoreHiddenLiveBtn')) {
          $('restoreHiddenLiveBtn').classList.remove('hidden');
          $('restoreHiddenLiveBtn').onclick = () => {
            playerBox.classList.remove('hidden');
            $('restoreHiddenLiveBtn').classList.add('hidden');
          };
        }
        showToast('🔴 تم إخفاء نافذة البث — البث مستمر في الخلفية');
      };
    }
    if ($('channelLiveMiniBtn')) {
      $('channelLiveMiniBtn').onclick = (e) => {
        e.stopPropagation();
        const isMini = playerBox.classList.toggle('minimized');
        $('channelLiveMiniBtn').textContent = isMini ? '🗖' : '🗕';
        if ($('liveQualityMenu')) $('liveQualityMenu').classList.add('hidden');
      };
    }
    if ($('channelLiveCloseBtn')) {
      $('channelLiveCloseBtn').onclick = (e) => {
        e.stopPropagation();
        stopChannelLiveVideo();
      };
    }
    if ($('channelLiveMuteBtn')) {
      $('channelLiveMuteBtn').onclick = (e) => {
        e.stopPropagation();
        video.muted = !video.muted;
        $('channelLiveMuteBtn').textContent = video.muted ? '🔇' : '🔊';
      };
    }
    if ($('channelLiveFsBtn')) {
      $('channelLiveFsBtn').onclick = (e) => {
        e.stopPropagation();
        if (video.requestFullscreen) video.requestFullscreen().catch(() => {});
        else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      };
    }

    const frame = $('livePlayerFrame');
    const seekToast = $('liveSeekToast');
    if (frame && !frame.dataset.seekBound) {
      frame.dataset.seekBound = '1';
      let lastTapTime = 0;
      let lastTapSide = '';
      let accumSec = 0;
      let toastTimer = null;
      frame.addEventListener('click', (ev) => {
        if (ev.target && ev.target.closest && ev.target.closest('.live-overlay-controls')) return;
        const rect = frame.getBoundingClientRect();
        const isRight = (ev.clientX - rect.left) >= rect.width / 2;
        const side = isRight ? 'right' : 'left';
        const now = Date.now();
        if (now - lastTapTime <= 420 && lastTapSide === side) {
          const delta = isRight ? 10 : -10;
          accumSec = (lastTapSide === side ? accumSec : 0) + delta;
          const seekable = video.seekable;
          const minT = seekable && seekable.length ? seekable.start(0) : 0;
          const maxT = seekable && seekable.length ? seekable.end(seekable.length - 1) : (video.duration || video.currentTime + 10);
          video.currentTime = Math.max(minT, Math.min(maxT, (video.currentTime || 0) + delta));
          if (seekToast) {
            seekToast.className = `live-seek-toast ${side}`;
            seekToast.textContent = accumSec > 0 ? `+${accumSec} ثوانٍ ⏩` : `⏪ ${accumSec} ثوانٍ`;
            seekToast.classList.remove('hidden');
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => { seekToast.classList.add('hidden'); accumSec = 0; }, 750);
          }
        } else {
          accumSec = 0;
        }
        lastTapTime = now;
        lastTapSide = side;
      });
    }

    const tryNext = async () => {
      if (idx >= urls.length) {
        if (statusEl) statusEl.textContent = '⚠️ البث التلفزيوني متوقف مؤقتاً — يمكنك المحاولة بعد قليل';
        return;
      }
      const u = urls[idx++];
      if (activeLiveHls) { try { activeLiveHls.destroy(); } catch {} activeLiveHls = null; }
      const HlsLib = await loadHlsScript();
      if (HlsLib && HlsLib.isSupported()) {
        const hls = new HlsLib({
          enableWorker: true,
          lowLatencyMode: false,
          startLevel: 0,
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          backBufferLength: 180,
          liveSyncDurationCount: 4,
          liveMaxLatencyDurationCount: 12,
          startFragPrefetch: true,
          fragLoadingTimeOut: 20000,
          manifestLoadingTimeOut: 15000,
          fragLoadingMaxRetry: 10,
          manifestLoadingMaxRetry: 8,
          nudgeMaxRetry: 12,
          capLevelToPlayerSize: true,
        });
        activeLiveHls = hls;
        hls.loadSource(u);
        hls.attachMedia(video);
        hls.on(HlsLib.Events.MANIFEST_PARSED, (_, data) => {
          const levels = (data && Array.isArray(data.levels)) ? data.levels : [];
          let bestIdx = levels.length ? 0 : -1;
          for (let i = 0; i < levels.length; i++) {
            const h = levels[i].height || 0;
            if (h >= 240 && h <= 360) { bestIdx = i; break; }
          }
          if (bestIdx >= 0) {
            hls.currentLevel = bestIdx;
            hls.autoLevelCapping = bestIdx;
            if ($('channelLiveQualityBtn')) $('channelLiveQualityBtn').textContent = `${levels[bestIdx].height || 480}p`;
          }
          const qMenu = $('liveQualityMenu');
          const qBtn = $('channelLiveQualityBtn');
          if (qBtn && qMenu && levels.length) {
            qBtn.onclick = (e) => { e.stopPropagation(); qMenu.classList.toggle('hidden'); };
            const opts = [{ idx: -1, label: 'تلقائي' }].concat(
              levels.map((lv, i) => ({ idx: i, label: `${lv.height || '?'}p` }))
            );
            qMenu.innerHTML = opts
              .map((o) => `<button type="button" class="live-q-opt ${o.idx === bestIdx ? 'active' : ''}" data-qidx="${o.idx}">${o.label}</button>`)
              .join('');
            qMenu.querySelectorAll('.live-q-opt').forEach((b) => {
              b.onclick = (e) => {
                e.stopPropagation();
                const qi = Number(b.dataset.qidx);
                if (qi === -1) {
                  hls.autoLevelCapping = -1;
                  hls.currentLevel = -1;
                  qBtn.textContent = 'تلقائي';
                } else {
                  hls.autoLevelCapping = qi;
                  hls.currentLevel = qi;
                  qBtn.textContent = b.textContent;
                }
                qMenu.querySelectorAll('.live-q-opt').forEach((x) => x.classList.remove('active'));
                b.classList.add('active');
                qMenu.classList.add('hidden');
              };
            });
          }
          if (statusEl) statusEl.textContent = `🔴 مباشر الآن • ${label}`;
          video.muted = false;
          video.play().catch(() => {});
        });
        let netRetries = 0;
        hls.on(HlsLib.Events.ERROR, (_, data) => {
          if (!liveStreamActive || !data || !data.fatal) return;
          if (data.type === HlsLib.ErrorTypes.NETWORK_ERROR) {
            netRetries++;
            if (statusEl) statusEl.textContent = `🔄 جاري تثبيت البث تلقائياً...`;
            setTimeout(() => {
              if (!liveStreamActive || activeLiveHls !== hls) return;
              if (netRetries <= 5) {
                try { hls.startLoad(); } catch {}
              } else {
                netRetries = 0;
                idx = idx % urls.length;
                tryNext();
              }
            }, 1200);
          } else if (data.type === HlsLib.ErrorTypes.MEDIA_ERROR) {
            try { hls.recoverMediaError(); } catch {}
          } else {
            setTimeout(() => {
              if (!liveStreamActive || activeLiveHls !== hls) return;
              idx = idx % urls.length;
              tryNext();
            }, 1500);
          }
        });
        video.onplaying = () => {
          netRetries = 0;
          if (statusEl) statusEl.textContent = `🔴 مباشر الآن • ${label}`;
        };
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = u;
        video.onerror = () => tryNext();
        video.onplaying = () => { if (statusEl) statusEl.textContent = '🔴 قناة المسيرة مباشر - البث المباشر'; };
        video.play().catch(() => {});
      } else {
        tryNext();
      }
    };
    tryNext();
  }

  async function openChannelRoom(ch) {
    closeAllRoomViews('channelRoomView');
    state.activeChannel = ch;
    $('channelRoomView').classList.remove('hidden');
    const title = ch.title || '';
    const isMasirahMubasher = title.includes('البث المباشر');
    const isMasirahNews = title.includes('المسيرة') && !isMasirahMubasher;
    const showLive = isMasirahMubasher || isMasirahNews;
    if ($('channelLiveBar')) {
      $('channelLiveBar').classList.toggle('hidden', !showLive);
      if (showLive) {
        const pill = $('channelLiveBar').querySelector('.live-pill');
        if (pill) {
          pill.innerHTML = '<span class="live-dot"></span> قناة المسيرة مباشر - البث المباشر';
        }
        const tgBtn = $('channelLiveTgBtn');
        if (tgBtn) {
          tgBtn.href = isMasirahMubasher
            ? 'https://t.me/ALMASIRAH_LIVE_YE?livestream'
            : 'https://t.me/almasirah2';
        }
        if ($('channelLivePlayBtn')) {
          $('channelLivePlayBtn').onclick = () => startAlMasirahLiveStream(isMasirahMubasher ? 'mubasher' : 'news');
        }
      }
    }
    renderAvatar($('channelRoomAvatar'), { name: '📢', color: ch.avatar_color, url: ch.avatar_url });
    $('channelRoomTitle').innerHTML = escapeHtml(ch.title) + verifiedBadgeHtml(ch.is_verified);
    $('channelRoomSub').textContent = `${ch.subscribers_count} مشترك • ${ch.posts_count} منشور`;

    const subBtn = $('channelSubscribeBtn');
    const syncSubUI = () => {
      subBtn.textContent = state.activeChannel.is_subscribed ? 'مشترك ✓' : 'اشتراك';
      subBtn.className = state.activeChannel.is_subscribed ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm';
      $('channelRoomSub').textContent = `${state.activeChannel.subscribers_count} مشترك • ${state.activeChannel.posts_count} منشور`;
    };
    syncSubUI();
    subBtn.onclick = async () => {
      try {
        if (state.activeChannel.is_subscribed) {
          await api(`/api/channels/${ch.id}/subscribe`, { method: 'DELETE' });
          state.activeChannel.is_subscribed = false;
          state.activeChannel.subscribers_count = Math.max(0, state.activeChannel.subscribers_count - 1);
        } else {
          await api(`/api/channels/${ch.id}/subscribe`, { method: 'POST' });
          state.activeChannel.is_subscribed = true;
          state.activeChannel.subscribers_count += 1;
        }
        // Update ONLY the button & subscriber count in place — ZERO page refresh!
        syncSubUI();
        loadChannels();
      } catch (err) { showToast(err.message); }
    };

    const canPost = Boolean(ch.is_owner);
    $('channelComposer').classList.toggle('hidden', !canPost);
    if ($('channelReadOnlyBar')) {
      $('channelReadOnlyBar').classList.toggle('hidden', canPost);
    }
    await loadChannelPosts(ch.id);
  }

  function updateChannelPostReactionsInPlace(channelId, post) {
    if (!post) return;
    const idx = state.channelPosts.findIndex((p) => p.id === post.id);
    if (idx >= 0) state.channelPosts[idx] = post;
    const card = document.querySelector(`.channel-post-card[data-post-id="${post.id}"]`);
    if (!card) return;
    let row = card.querySelector('.reactions-row');
    const rxList = (post.reactions || []).filter((r) => r.count > 0);
    if (!rxList.length) {
      if (row) row.remove();
      return;
    }
    if (!row) {
      row = document.createElement('div');
      row.className = 'reactions-row';
      card.appendChild(row);
    }
    row.innerHTML = rxList
      .map(
        (r) =>
          `<button type="button" class="reaction-pill ${r.reacted_by_me ? 'mine just-reacted' : ''}" data-ch-rx="${post.id}" data-ch-em="${escapeHtml(r.emoji)}">${escapeHtml(r.emoji)} <span>${r.count}</span></button>`
      )
      .join('');
    row.querySelectorAll('[data-ch-rx]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        try {
          const res = await api(`/api/channels/${channelId}/posts/${btn.dataset.chRx}/react`, {
            method: 'POST',
            body: JSON.stringify({ emoji: btn.dataset.chEm }),
          });
          if (res.post) updateChannelPostReactionsInPlace(channelId, res.post);
        } catch (err) { showToast(err.message); }
      };
    });
  }

  async function loadChannelPosts(channelId) {
    const box = $('channelPostsContainer');
    box.innerHTML = '<div class="empty-state"><p>جاري تحميل منشورات القناة...</p></div>';
    state.channelRenderLimit = 10;
    if ($('channelSearchInput')) $('channelSearchInput').value = '';
    try {
      const res = await api(`/api/channels/${channelId}/posts`);
      state.channelPosts = res.posts || [];
      renderChannelPosts(channelId);
    } catch (err) { showToast(err.message); }
  }

  function renderChannelPosts(channelId, scrollToBottom = true) {
    const box = $('channelPostsContainer');
    const q = ($('channelSearchInput')?.value || '').trim().toLowerCase();
    const filtered = q
      ? state.channelPosts.filter(
          (p) => (p.title || '').toLowerCase().includes(q) || (p.content || '').toLowerCase().includes(q)
        )
      : state.channelPosts;

    box.innerHTML = '';
    if (!filtered.length) {
      box.innerHTML = `<div class="empty-state"><div class="empty-icon">📢</div><h3>${q ? 'لا توجد نتائج مطابقة للبحث' : 'لا توجد منشورات بعد'}</h3></div>`;
      return;
    }

    // Put "Load older posts" button at TOP and slice the LATEST posts so channels always open at the newest post!
    if (filtered.length > state.channelRenderLimit) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'btn btn-secondary btn-block';
      moreBtn.style.marginBottom = '10px';
      moreBtn.textContent = `⬆️ عرض منشورات أقدم (${filtered.length - state.channelRenderLimit} متبقي)`;
      moreBtn.onclick = () => {
        const prevHeight = box.scrollHeight;
        state.channelRenderLimit += 30;
        renderChannelPosts(channelId, false);
        box.scrollTop = Math.max(0, box.scrollHeight - prevHeight);
      };
      box.appendChild(moreBtn);
    }

    const slice = filtered.slice(-state.channelRenderLimit);
    slice.forEach((p) => {
      const card = document.createElement('div');
      card.className = 'channel-post-card';
      card.dataset.postId = String(p.id);
      let mediaHtml = '';
      if (p.post_type === 'audio' && p.media_url) {
        const fullAudioUrl = mediaFullUrl(p.media_url);
        const isPlayingThis = globalAudio.currentUrl === fullAudioUrl && !$('globalAudioEl').paused;
        const audioName = `${(p.title || 'Byjr-Audio-' + p.id).replace(/[\\/:*?"<>|]+/g, '').trim()}.mp3`;
        mediaHtml = `
          <div class="audio-track-header">
            <div class="audio-track-icon">🎵</div>
            <div class="audio-track-title">${escapeHtml(p.title || 'ملف صوتي')}</div>
            <button type="button" class="track-menu-btn" data-track-menu-url="${escapeHtml(fullAudioUrl)}" data-track-menu-title="${escapeHtml(p.title || 'صوت')}" title="خيارات الصوت">⋮</button>
          </div>
          <button type="button" class="track-play-btn ${isPlayingThis ? 'playing' : ''}" data-track-url="${escapeHtml(fullAudioUrl)}" data-track-title="${escapeHtml(p.title || 'صوت')}">
            ${isPlayingThis ? '⏸ إيقاف مؤقت' : '▶ تشغيل'}
          </button>
          <div class="track-seek-wrap" data-seek-url="${escapeHtml(fullAudioUrl)}">
            <span class="track-time-cur">00:00</span>
            <input type="range" class="track-seek-slider" min="0" max="1000" value="0" />
            <span class="track-time-dur">--:--</span>
          </div>
          <div>${buildTgDownloadBtnHtml(fullAudioUrl, audioName, 'تنزيل الصوتية', p.media_size)}</div>
        `;
      } else if (p.post_type === 'image' && p.media_url) {
        const full = mediaFullUrl(p.media_url);
        mediaHtml = `
          <img src="${full}" class="msg-media-img" onclick="window.__openLightbox('${full}')" />
          <div>${buildTgDownloadBtnHtml(full, `Byjr-Photo-${p.id}.jpg`, 'تنزيل الصورة', p.media_size)}</div>
        `;
      } else if (p.post_type === 'video' && p.media_url) {
        const fullV = mediaFullUrl(p.media_url);
        const vidName = `${(p.title || 'Byjr-Video-' + p.id).replace(/[\\/:*?"<>|]+/g, '').trim()}.mp4`;
        const szLabel = _fmtBytesMB(p.media_size) || 'فيديو HD';
        mediaHtml = `
          <div class="ch-video-poster" data-play-vid-src="${escapeHtml(fullV)}">
            <div class="ch-video-play-circle">▶</div>
            <div style="font-weight:700;font-size:13px;color:#e0f2fe;">اضغط لتشغيل الفيديو فوراً</div>
            <div style="font-size:11.5px;color:#93c5fd;">${escapeHtml(szLabel)}</div>
          </div>
          <div>${buildTgDownloadBtnHtml(fullV, vidName, 'تنزيل الفيديو', p.media_size)}</div>
        `;
      } else if (p.title) {
        mediaHtml = `<div class="audio-track-title" style="margin-bottom:6px;">${escapeHtml(p.title)}</div>`;
      }

      const rxList = (p.reactions || []).filter((r) => r.count > 0);
      const reactsHtml = rxList.length
        ? `<div class="reactions-row">${rxList
            .map(
              (r) =>
                `<button type="button" class="reaction-pill ${r.reacted_by_me ? 'mine' : ''}" data-ch-rx="${p.id}" data-ch-em="${escapeHtml(r.emoji)}">${escapeHtml(r.emoji)} <span>${r.count}</span></button>`
            )
            .join('')}</div>`
        : '';

      card.innerHTML = `
        ${mediaHtml}
        ${p.content ? `<div style="margin-top:6px;white-space:pre-wrap;">${linkifyText(p.content)}</div>` : ''}
        <div class="msg-time" style="margin-top:6px;">${formatDateTime(p.created_at)}</div>
        ${reactsHtml}
      `;

      card.querySelectorAll('.track-play-btn').forEach((playBtn) => {
        playBtn.onclick = (e) => {
          e.stopPropagation();
          const chTracks = (state.channelPosts || []).filter((x) => x.post_type === 'audio' && x.media_url);
          const chName = state.activeChannel ? state.activeChannel.title : 'بيجر • زوامل';
          window.__playGlobalAudio(playBtn.dataset.trackUrl, playBtn.dataset.trackTitle, chName, chTracks);
        };
      });

      // Wire interactive seek / scrub slider on every zamel card
      card.querySelectorAll('.track-seek-wrap').forEach((wrap) => {
        const sl = wrap.querySelector('.track-seek-slider');
        if (!sl) return;
        sl.addEventListener('pointerdown', (e) => { e.stopPropagation(); sl.dataset.dragging = '1'; });
        sl.addEventListener('pointerup', (e) => { e.stopPropagation(); delete sl.dataset.dragging; });
        sl.addEventListener('click', (e) => e.stopPropagation());
        sl.addEventListener('input', (e) => {
          e.stopPropagation();
          const audioEl = $('globalAudioEl');
          if (!audioEl) return;
          const targetUrl = wrap.dataset.seekUrl;
          if (globalAudio.currentUrl === targetUrl && audioEl.duration > 0) {
            audioEl.currentTime = (Number(sl.value) / 1000) * audioEl.duration;
          }
        });
      });

      // On-demand instant video mount (ZERO heavy background buffering until user taps Play!)
      const poster = card.querySelector('.ch-video-poster');
      if (poster) {
        poster.onclick = (e) => {
          e.stopPropagation();
          const vSrc = poster.dataset.playVidSrc;
          const vEl = document.createElement('video');
          vEl.src = vSrc;
          vEl.className = 'msg-media-video';
          vEl.controls = true;
          vEl.playsInline = true;
          vEl.autoplay = true;
          vEl.preload = 'auto';
          poster.replaceWith(vEl);
          vEl.play().catch(() => {});
        };
      }

      card.querySelectorAll('.ch-media-dl-btn').forEach((dlBtn) => {
        dlBtn.onclick = (e) => {
          e.stopPropagation();
          downloadMediaToDevice(
            dlBtn.dataset.chDlUrl,
            dlBtn.dataset.chDlName,
            dlBtn.dataset.chDlLabel || 'الوسائط',
            dlBtn,
            Number(dlBtn.dataset.chDlSize) || 0
          );
        };
      });

      card.querySelectorAll('.track-menu-btn').forEach((menuBtn) => {
        menuBtn.onclick = (e) => {
          e.stopPropagation();
          const url = menuBtn.dataset.trackMenuUrl;
          const title = menuBtn.dataset.trackMenuTitle || 'زامل';
          const sep = url.includes('?') ? '&' : '?';
          const dlUrl = `${url}${sep}download=1&name=${encodeURIComponent(title)}`;
          const fullDlUrl = dlUrl.startsWith('http') ? dlUrl : `${apiBase()}${dlUrl}`;
          const safeFileName = `${title.replace(/[\\/:*?"<>|]+/g, '').trim() || 'Byjr-Zamel'}.mp3`;
          openModal(
            `🎵 ${title}`,
            `
            <button id="tmDownloadBtn" type="button" class="btn btn-primary btn-block" style="margin-bottom:10px;">⬇️ تنزيل الزامل على الجهاز (MP3)</button>
            <button id="tmPlayBtn" type="button" class="btn btn-secondary btn-block" style="margin-bottom:10px;">▶ تشغيل في الخلفية</button>
            <button id="tmShareBtn" type="button" class="btn btn-secondary btn-block"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> مشاركة رابط الزامل</button>
            `
          );
          $('tmDownloadBtn').onclick = async () => {
            closeModal();
            downloadMediaToDevice(fullDlUrl, safeFileName, title);
          };
          $('tmPlayBtn').onclick = () => {
            closeModal();
            const chTracks = (state.channelPosts || []).filter((x) => x.post_type === 'audio' && x.media_url);
            const chName = state.activeChannel ? state.activeChannel.title : 'بيجر • زوامل';
            window.__playGlobalAudio(url, title, chName, chTracks);
          };
          $('tmShareBtn').onclick = async () => {
            closeModal();
            const txt = `🎵 استمع إلى «${title}» على تطبيق بيجر:\n${dlUrl}`;
            if (navigator.share) { try { await navigator.share({ title, text: txt, url: dlUrl }); return; } catch {} }
            await copyText(txt, 'تم نسخ رابط الزامل');
          };
        };
      });

      let chPress = null;
      card.addEventListener('pointerdown', (e) => {
        if (e.target && (e.target.tagName === 'AUDIO' || e.target.classList.contains('track-play-btn') || e.target.classList.contains('track-menu-btn'))) return;
        chPress = setTimeout(() => {
          chPress = null;
          showWaEmojiPopup(card, async (emoji) => {
            try {
              const res = await api(`/api/channels/${channelId}/posts/${p.id}/react`, {
                method: 'POST',
                body: JSON.stringify({ emoji }),
              });
              if (res.post) updateChannelPostReactionsInPlace(channelId, res.post);
            } catch (err) { showToast(err.message); }
          });
        }, 420);
      });
      card.addEventListener('pointerup', () => clearTimeout(chPress));
      card.addEventListener('pointerleave', () => clearTimeout(chPress));

      card.querySelectorAll('[data-ch-rx]').forEach((btn) => {
        btn.onclick = async (e) => {
          e.stopPropagation();
          try {
            const res = await api(`/api/channels/${channelId}/posts/${btn.dataset.chRx}/react`, {
              method: 'POST',
              body: JSON.stringify({ emoji: btn.dataset.chEm }),
            });
            if (res.post) updateChannelPostReactionsInPlace(channelId, res.post);
          } catch (err) { showToast(err.message); }
        };
      });
      box.appendChild(card);
    });

    if (scrollToBottom) {
      box.scrollTop = box.scrollHeight;
      requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
      setTimeout(() => { box.scrollTop = box.scrollHeight; }, 160);
    }
  }

  let pmContext = { mode: 'chat', filter: 'all', items: [] };
  function openProfileMediaView(mode, targetObj) {
    pmContext = { mode, filter: 'all', items: [] };
    $('profileMediaView').classList.remove('hidden');
    $('pmSearchInput').value = '';
    document.querySelectorAll('[data-pm-filter]').forEach((b) => b.classList.toggle('active', b.dataset.pmFilter === 'all'));

    if (mode === 'chat') {
      $('profileMediaHeaderTitle').textContent = 'الملف الشخصي';
      renderAvatar($('pmAvatar'), { name: targetObj.title, color: targetObj.avatar_color, url: targetObj.avatar_url });
      const pmAv = $('pmAvatar');
      const vb = String(targetObj.verified_badge || '').toLowerCase();
      const pmPeerNum = targetObj.type === 'direct' ? getConvPeerPager(targetObj) : '';
      const isLionPm = !!(window.ByjrLionVip && window.ByjrLionVip.isLionUser(pmPeerNum));
      $('profileMediaView')?.classList.toggle('pink-diamond-profile', vb === 'pink');
      $('profileMediaView')?.classList.toggle('gold-fire-profile', isLionPm);
      if (pmAv) {
        pmAv.classList.remove('avatar-vip-premium', 'avatar-vip-gold', 'avatar-vip-gold-fire', 'avatar-vip-pink', 'avatar-vip-green', 'avatar-vip-red');
        const mountedPmLion = !!(window.ByjrLionVip && window.ByjrLionVip.mountAvatar(pmAv, pmPeerNum, { detailed: true, interactive: true, entranceRoar: true }));
        if (!mountedPmLion) {
          if (vb === 'premium') pmAv.classList.add('avatar-vip-premium');
          else if (vb === 'gold') pmAv.classList.add('avatar-vip-gold');
          else if (vb === 'pink') pmAv.classList.add('avatar-vip-pink');
          else if (vb === 'green') pmAv.classList.add('avatar-vip-green');
          else if (vb === 'red') pmAv.classList.add('avatar-vip-red');
        }
      }
      $('pmName').innerHTML = escapeHtml(targetObj.title) + verifiedBadgeHtml(targetObj.is_verified, targetObj.verified_badge);
      const isBot = !!((targetObj.peer && targetObj.peer.is_bot) || getConvPeerPager(targetObj) === '100000000');
      const isSelf = targetObj.type === 'self';
      $('pmSub').textContent = isSelf
        ? 'مساحتك الخاصة'
        : isBot
        ? 'بوت رسمي'
        : targetObj.type === 'group'
        ? (targetObj.subtitle || 'مجموعة')
        : targetObj.is_online
        ? 'متصل الآن'
        : formatArabicLastSeen(targetObj.peer && targetObj.peer.last_seen);
      $('pmSub').classList.toggle('online', !isSelf && !isBot && !!targetObj.is_online);

      const qa = $('pmQuickActions');
      if (qa) {
        const canCall = targetObj.type === 'direct' && !isBot && !isSelf;
        qa.innerHTML = `
          ${canCall ? `<button type="button" class="pm-qa-card" id="pmQaAudio"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg><span>اتصال</span></button>` : ''}
          ${canCall ? `<button type="button" class="pm-qa-card" id="pmQaVideo"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg><span>فيديو</span></button>` : ''}
          <button type="button" class="pm-qa-card" id="pmQaMute"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg><span>كتم</span></button>
          <button type="button" class="pm-qa-card" id="pmQaSearch"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg><span>بحث</span></button>
        `;
        if ($('pmQaAudio')) $('pmQaAudio').onclick = () => { $('profileMediaView').classList.add('hidden'); $('chatAudioCallBtn')?.click(); };
        if ($('pmQaVideo')) $('pmQaVideo').onclick = () => { $('profileMediaView').classList.add('hidden'); $('chatVideoCallBtn')?.click(); };
        if ($('pmQaMute')) $('pmQaMute').onclick = () => { showToast('تم تفعيل وضع الكتم للمحادثة'); };
        if ($('pmQaSearch')) $('pmQaSearch').onclick = () => { $('pmSearchInput')?.focus(); };
      }

      const infoCard = $('pmInfoCard');
      if (infoCard) {
        const peerNum = getConvPeerPager(targetObj);
        const peerBio = (targetObj.peer && targetObj.peer.bio) ? targetObj.peer.bio : '';
        if (peerNum || peerBio) {
          infoCard.classList.remove('hidden');
          infoCard.innerHTML = `
            ${peerNum ? `
              <div class="pm-info-row">
                <div>
                  <div class="pm-info-val" dir="ltr">${escapeHtml(formatNumberDisplay(peerNum))}</div>
                  <div class="pm-info-lbl">رقم بيجر</div>
                </div>
                <button type="button" class="btn btn-secondary btn-sm" id="pmCopyNumBtn" style="border-radius:999px;">نسخ</button>
              </div>
            ` : ''}
            ${peerBio ? `
              <div class="pm-info-row">
                <div>
                  <div class="pm-info-val">${escapeHtml(peerBio)}</div>
                  <div class="pm-info-lbl">النبذة</div>
                </div>
              </div>
            ` : ''}
          `;
          if ($('pmCopyNumBtn')) $('pmCopyNumBtn').onclick = () => copyText(peerNum, 'تم نسخ رقم بيجر');
        } else {
          infoCard.classList.add('hidden');
        }
      }

      const oldE2eeBox = document.getElementById('pmE2eeSafetyBox');
      if (oldE2eeBox) oldE2eeBox.remove();
      // Profile Shared Media: STRICTLY photos, videos, audio & files ONLY (never plain text chat messages!)
      pmContext.items = (state.messages || [])
        .filter((m) => !!m.media_url && ['image', 'video', 'audio', 'voice', 'file'].includes(String(m.msg_type || '').toLowerCase()))
        .map((m) => ({
          type: m.msg_type === 'voice' ? 'audio' : String(m.msg_type || 'file').toLowerCase(),
          title: m.content || (m.msg_type === 'voice' ? 'رسالة صوتية' : m.msg_type === 'image' ? 'صورة' : m.msg_type === 'video' ? 'فيديو' : 'ملف'),
          url: m.media_url,
          created_at: m.created_at,
        }));
    } else {
      $('profileMediaView')?.classList.remove('pink-diamond-profile');
      $('profileMediaHeaderTitle').textContent = 'معلومات القناة';
      renderAvatar($('pmAvatar'), { name: '📢', color: targetObj.avatar_color, url: targetObj.avatar_url });
      $('pmName').innerHTML = escapeHtml(targetObj.title) + verifiedBadgeHtml(targetObj.is_verified, targetObj.verified_badge);
      $('pmSub').textContent = `${targetObj.subscribers_count || 0} مشترك`;
      $('pmSub').classList.remove('online');
      const qa = $('pmQuickActions');
      if (qa) {
        qa.innerHTML = `
          <button type="button" class="pm-qa-card" id="pmQaMute"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg><span>كتم</span></button>
          <button type="button" class="pm-qa-card" id="pmQaShare"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg><span>مشاركة</span></button>
          <button type="button" class="pm-qa-card" id="pmQaSearch"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg><span>بحث</span></button>
        `;
        if ($('pmQaMute')) $('pmQaMute').onclick = () => showToast('تم كتم إشعارات القناة');
        if ($('pmQaShare')) $('pmQaShare').onclick = () => copyText(targetObj.title, 'تم نسخ اسم القناة');
        if ($('pmQaSearch')) $('pmQaSearch').onclick = () => $('pmSearchInput')?.focus();
      }
      const infoCard = $('pmInfoCard');
      if (infoCard) {
        if (targetObj.description) {
          infoCard.classList.remove('hidden');
          infoCard.innerHTML = `<div class="pm-info-row"><div><div class="pm-info-val">${escapeHtml(targetObj.description)}</div><div class="pm-info-lbl">وصف القناة</div></div></div>`;
        } else {
          infoCard.classList.add('hidden');
        }
      }
      pmContext.items = (state.channelPosts || [])
        .filter((p) => !!p.media_url && ['image', 'video', 'audio', 'file'].includes(String(p.post_type || '').toLowerCase()))
        .map((p) => ({
          type: String(p.post_type || 'file').toLowerCase(),
          title: p.title || p.content || 'ملف',
          url: p.media_url,
          created_at: p.created_at,
        }));
    }
    renderProfileMediaItems();
  }

  function renderProfileMediaItems() {
    const q = ($('pmSearchInput').value || '').trim().toLowerCase();
    const list = $('pmItemsList');
    const filtered = pmContext.items.filter((it) => {
      if (!it.url) return false;
      const matchFilter =
        pmContext.filter === 'all' ||
        (pmContext.filter === 'audio' ? (it.type === 'audio' || it.type === 'file') : it.type === pmContext.filter);
      const matchQuery = !q || (it.title || '').toLowerCase().includes(q);
      return matchFilter && matchQuery;
    });
    list.innerHTML = '';
    if (!filtered.length) {
      list.innerHTML = '<div class="empty-state" style="padding:28px 12px;"><p style="margin:0;color:#64748b;">لا توجد صور أو فيديوهات أو ملفات مشتركة بعد</p></div>';
      return;
    }
    const visualItems = filtered.filter((x) => x.type === 'image' || x.type === 'video');
    const otherItems = filtered.filter((x) => x.type !== 'image' && x.type !== 'video');

    if (visualItems.length) {
      const grid = document.createElement('div');
      grid.className = 'pm-media-grid';
      visualItems.slice(0, 60).forEach((it) => {
        const full = mediaFullUrl(it.url);
        const tile = document.createElement('div');
        tile.className = 'pm-media-tile';
        if (it.type === 'image') {
          tile.innerHTML = `<img src="${escapeHtml(full)}" loading="lazy" alt="media" />`;
          tile.onclick = () => window.__openLightbox && window.__openLightbox(full);
        } else {
          tile.innerHTML = `<video src="${escapeHtml(full)}" muted playsinline preload="metadata"></video><span class="pm-tile-badge">▶ فيديو</span>`;
          tile.onclick = () => openModal(it.title || 'فيديو', `<video src="${escapeHtml(full)}" controls autoplay playsinline style="width:100%;border-radius:12px;max-height:70vh;"></video>`);
        }
        grid.appendChild(tile);
      });
      list.appendChild(grid);
    }

    otherItems.slice(0, 40).forEach((it) => {
      const full = mediaFullUrl(it.url);
      const row = document.createElement('div');
      row.className = 'pm-file-row';
      if (it.type === 'audio') {
        row.innerHTML = `
          <div class="pm-file-ico"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg></div>
          <div style="flex:1;min-width:0;">
            <div class="pm-file-title">${escapeHtml(it.title)}</div>
            <div class="pm-file-date">${formatDateTime(it.created_at)}</div>
          </div>
          <button type="button" class="btn btn-primary btn-sm track-play-btn" style="border-radius:999px;" data-track-url="${escapeHtml(full)}" data-track-title="${escapeHtml(it.title)}">▶ تشغيل</button>
        `;
        row.querySelector('.track-play-btn').onclick = (ev) => {
          const b = ev.currentTarget;
          window.__playGlobalAudio(b.dataset.trackUrl, b.dataset.trackTitle);
        };
      } else {
        row.innerHTML = `
          <div class="pm-file-ico"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></div>
          <div style="flex:1;min-width:0;">
            <div class="pm-file-title">${escapeHtml(it.title)}</div>
            <div class="pm-file-date">${formatDateTime(it.created_at)}</div>
          </div>
          <a href="${escapeHtml(full)}" target="_blank" download class="btn btn-secondary btn-sm" style="border-radius:999px;text-decoration:none;">⬇ تنزيل</a>
        `;
      }
      list.appendChild(row);
    });
  }

  function openCreateChannelModal() {
    openModal(
      'إنشاء قناة جديدة',
      `
      <form id="createChannelForm">
        <div class="form-group">
          <label>اسم القناة</label>
          <input id="chTitleInput" type="text" placeholder="مثال: زوامل عيسى الليث" required minlength="2" maxlength="80" />
        </div>
        <div class="form-group">
          <label>وصف القناة</label>
          <input id="chDescInput" type="text" placeholder="نبذة قصيرة عن محتوى القناة" maxlength="200" />
        </div>
        <div class="form-group">
          <label>صورة (لوغو) القناة من المعرض</label>
          <input id="chAvatarInput" type="file" accept="image/*" />
        </div>
        <button type="submit" class="btn btn-primary btn-block">إنشاء القناة <svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11l18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/></svg></button>
      </form>
      `
    );
    $('createChannelForm').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData();
      fd.append('title', $('chTitleInput').value.trim());
      fd.append('description', $('chDescInput').value.trim());
      if ($('chAvatarInput').files[0]) fd.append('avatar', $('chAvatarInput').files[0]);
      try {
        const res = await api('/api/channels', { method: 'POST', body: fd });
        closeModal();
        showToast(res.message);
        await loadChannels();
      } catch (err) { showToast(err.message); }
    };
  }

  function setupChannelsTab() {
    if ($('channelsSearchInput')) $('channelsSearchInput').oninput = renderChannels;
    if ($('channelSearchInput')) {
      $('channelSearchInput').oninput = () => {
        if (state.activeChannel) {
          state.channelRenderLimit = 40;
          renderChannelPosts(state.activeChannel.id);
        }
      };
    }
    if ($('channelHeaderTap')) {
      $('channelHeaderTap').onclick = () => {
        if (state.activeChannel) openProfileMediaView('channel', state.activeChannel);
      };
    }
    if ($('profileMediaBackBtn')) {
      $('profileMediaBackBtn').onclick = () => $('profileMediaView').classList.add('hidden');
    }
    if ($('pmSearchInput')) $('pmSearchInput').oninput = renderProfileMediaItems;
    document.querySelectorAll('[data-pm-filter]').forEach((btn) => {
      btn.onclick = () => {
        pmContext.filter = btn.dataset.pmFilter;
        document.querySelectorAll('[data-pm-filter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderProfileMediaItems();
      };
    });
    if ($('createChannelBtn')) {
      const isOw = !!(state.user && state.user.is_owner);
      $('createChannelBtn').classList.toggle('hidden', !isOw);
      $('createChannelBtn').style.display = isOw ? '' : 'none';
      $('createChannelBtn').onclick = isOw ? openCreateChannelModal : null;
    }
    if ($('channelBackBtn')) {
      $('channelBackBtn').onclick = () => {
        $('channelRoomView').classList.add('hidden');
        state.activeChannel = null;
        loadChannels();
      };
    }
    if ($('channelAttachBtn')) $('channelAttachBtn').onclick = () => $('channelMediaInput').click();
    if ($('channelMediaInput')) {
      $('channelMediaInput').onchange = async () => {
        const f = $('channelMediaInput').files[0];
        $('channelMediaInput').value = '';
        if (!f || !state.activeChannel) return;
        const pType = f.type.startsWith('video/') ? 'video' : f.type.startsWith('image/') ? 'image' : 'audio';
        const fd = new FormData();
        fd.append('post_type', pType);
        fd.append('file', f);
        showToast('جاري رفع الملف إلى القناة...');
        try {
          await api(`/api/channels/${state.activeChannel.id}/media`, { method: 'POST', body: fd });
          await loadChannelPosts(state.activeChannel.id);
        } catch (err) { showToast(err.message); }
      };
    }
    if ($('channelComposer')) {
      $('channelComposer').onsubmit = async (e) => {
        e.preventDefault();
        if (!state.activeChannel) return;
        const content = $('channelPostInput').value.trim();
        if (!content) return;
        $('channelPostInput').value = '';
        try {
          await api(`/api/channels/${state.activeChannel.id}/posts`, {
            method: 'POST',
            body: JSON.stringify({ content }),
          });
          await loadChannelPosts(state.activeChannel.id);
        } catch (err) { showToast(err.message); }
      };
    }
  }

  function setupContactsTab() {
    $('contactsSearchInput').oninput = renderContacts;
    $('contactsAddBtn').onclick = () => openAddContactModal();
    $('contactsInviteBtn').onclick = shareMyNumber;
  }

  // -------------------------------------------------------------------------
  // TAB 4: SETTINGS
  // -------------------------------------------------------------------------
  function applyExclusiveUserTheme(user) {
    const isPinkUniverse = String(user?.pager_number || '').replace(/\D/g, '') === '776666666';
    document.body.classList.toggle('user-pink-universe', isPinkUniverse);
    const targetLogo = isPinkUniverse ? '/assets/logo-pink-blue.png?v=1' : '/assets/logo.jpg?v=2.4.1';
    document.querySelectorAll('img.rail-logo-img, img.header-logo, img.brand-logo, #settingsAvatarRing img, #authScreen img[alt*="Byjr"]').forEach((img) => {
      if (isPinkUniverse && img.src.indexOf('logo-pink-blue.png') === -1) {
        img.src = targetLogo;
      } else if (!isPinkUniverse && img.src.indexOf('logo-pink-blue.png') !== -1) {
        img.src = targetLogo;
      }
    });
    const fav = document.querySelector('link[rel="icon"]');
    if (fav) fav.href = targetLogo;
  }

  function renderSettingsProfileHeader() {
    if (!state.user) return;
    applyExclusiveUserTheme(state.user);
    renderAvatar($('settingsAvatar'), {
      name: state.user.display_name,
      color: state.user.avatar_color,
      url: state.user.avatar_url,
    });
    const myLion = !!(window.ByjrLionVip && window.ByjrLionVip.isLionUser(state.user.pager_number));
    if ($('railUserAvatar')) {
      renderAvatar($('railUserAvatar'), {
        name: state.user.display_name,
        color: state.user.avatar_color,
        url: state.user.avatar_url,
      });
      const railAv = $('railUserAvatar');
      railAv.classList.remove('avatar-vip-premium', 'avatar-vip-gold', 'avatar-vip-gold-fire', 'avatar-vip-green', 'avatar-vip-red');
      if (!myLion || !window.ByjrLionVip.mountAvatar(railAv, state.user.pager_number, { detailed: false })) {
        const rvb = state.user.is_owner ? 'premium' : String(state.user.verified_badge || '').toLowerCase();
        if (rvb === 'premium') railAv.classList.add('avatar-vip-premium');
        else if (rvb === 'gold') railAv.classList.add('avatar-vip-gold');
        else if (rvb === 'green') railAv.classList.add('avatar-vip-green');
        else if (rvb === 'red') railAv.classList.add('avatar-vip-red');
      }
    }
    if ($('desktopNavRail')) $('desktopNavRail').classList.remove('hidden');
    updateXTabVisibility();
    $('settingsDisplayName').innerHTML = escapeHtml(state.user.display_name) + verifiedBadgeHtml(state.user.is_verified, state.user.verified_badge);
    $('settingsBio').textContent = state.user.bio || 'متاح على تطبيق بيجر';
    $('settingsPagerNumber').textContent = formatNumberDisplay(state.user.pager_number);
    const rtSub = $('settingsRingtoneSub');
    if (rtSub) {
      const rtName = (state.user.settings && state.user.settings.ringtone_name) || 'نغمة بيجر الرسمية (الموحدة)';
      rtSub.textContent = `الحالية: ${rtName}`;
    }
    const ownerBtn = $('ownerApkSettingBtn');
    if (ownerBtn) ownerBtn.classList.toggle('hidden', !state.user.is_owner);
    const bcBtn = $('ownerBroadcastSettingBtn');
    if (bcBtn) bcBtn.classList.toggle('hidden', !state.user.is_owner);
    const lockBtn = $('ownerAppLockBtn');
    if (lockBtn) {
      lockBtn.classList.toggle('hidden', !state.user.is_owner);
      if (state.user.is_owner) {
        fetch(`${apiBase()}/api/health?t=${Date.now()}`, { cache: 'no-store' })
          .then((r) => r.json())
          .then((h) => {
            const locked = !!h.app_locked;
            if ($('ownerAppLockSub')) $('ownerAppLockSub').textContent = locked ? 'الحالة الآن: 🔒 مقفول أمام جميع المستخدمين' : 'الحالة الآن: 🔓 مفتوح لجميع المستخدمين';
            if ($('ownerAppLockTitle')) $('ownerAppLockTitle').textContent = locked ? 'فتح التطبيق للجميع' : 'قفل التطبيق للجميع';
            lockBtn.dataset.locked = locked ? '1' : '0';
          }).catch(() => {});
        lockBtn.onclick = async () => {
          const currentlyLocked = lockBtn.dataset.locked === '1';
          const nextLocked = !currentlyLocked;
          if (!confirm(nextLocked ? 'هل تريد قفل التطبيق فوراً أمام جميع المستخدمين؟' : 'هل تريد إعادة فتح التطبيق لجميع المستخدمين؟')) return;
          try {
            const r = await api('/api/owner/app-lock', {
              method: 'POST',
              body: JSON.stringify({ locked: nextLocked }),
            });
            lockBtn.dataset.locked = r.app_locked ? '1' : '0';
            if ($('ownerAppLockSub')) $('ownerAppLockSub').textContent = r.app_locked ? 'الحالة الآن: 🔒 مقفول أمام جميع المستخدمين' : 'الحالة الآن: 🔓 مفتوح لجميع المستخدمين';
            if ($('ownerAppLockTitle')) $('ownerAppLockTitle').textContent = r.app_locked ? 'فتح التطبيق للجميع' : 'قفل التطبيق للجميع';
            showToast(r.app_locked ? 'تم قفل التطبيق أمام المستخدمين بنجاح ✓' : 'تم فتح التطبيق للجميع بنجاح ✓');
          } catch (err) {
            showToast(err?.message || 'تعذر تغيير حالة القفل');
          }
        };
      }
    }
    if (window.ByjrAnimeCat) {
      try { window.ByjrAnimeCat.renderOwnerSettingsCard(getAnimeCatProfileForMe()); } catch {}
    }
    if ($('createChannelBtn')) {
      const isOw = !!(state.user && state.user.is_owner);
      $('createChannelBtn').classList.toggle('hidden', !isOw);
      $('createChannelBtn').style.display = isOw ? '' : 'none';
    }

    // VIP Tier Gradient Avatar Ring + Hero Ring + Sleek Tier Pill (VIP PREMIUM / VIP / Green / Red)
    const sa = $('settingsAvatar');
    const saRing = $('settingsAvatarRing');
    const heroRing = $('settingsHeroRing');
    const tierPill = $('settingsTierPill');
    const vb = state.user.is_owner ? 'premium' : String(state.user.verified_badge || '').toLowerCase();
    const ringCls = vb === 'pink' ? 'ring-vip-pink'
      : myLion ? 'ring-vip-gold-fire'
      : vb === 'premium' ? 'ring-vip-premium'
      : vb === 'gold' ? 'ring-vip-gold'
      : vb === 'green' ? 'ring-vip-green'
      : vb === 'red' ? 'ring-vip-red'
      : 'ring-standard';
    if (saRing) {
      saRing.classList.remove('ring-vip-pink', 'ring-vip-premium', 'ring-vip-gold', 'ring-vip-gold-fire', 'ring-vip-green', 'ring-vip-red', 'ring-standard');
      saRing.classList.add(ringCls);
    }
    if (heroRing) {
      heroRing.classList.remove('ring-vip-pink', 'ring-vip-premium', 'ring-vip-gold', 'ring-vip-gold-fire', 'ring-vip-green', 'ring-vip-red', 'ring-standard');
      heroRing.classList.add(ringCls);
    }
    if (sa) {
      sa.classList.remove('avatar-vip-premium', 'avatar-vip-gold', 'avatar-vip-gold-fire', 'avatar-vip-green', 'avatar-vip-red');
      if (window.ByjrLionVip) window.ByjrLionVip.mountAvatar(sa, state.user.pager_number, { detailed: true, interactive: true });
    }
    if (tierPill) {
      tierPill.classList.remove('hidden', 'tier-premium', 'tier-gold', 'tier-green', 'tier-red');
      if (vb === 'premium') {
        tierPill.textContent = 'VIP PREMIUM';
        tierPill.classList.add('tier-premium');
      } else if (vb === 'gold') {
        tierPill.textContent = 'VIP';
        tierPill.classList.add('tier-gold');
      } else {
        tierPill.classList.add('hidden');
      }
    }
    const oldVip = document.getElementById('vipPerksBannerCard');
    if (oldVip) oldVip.remove();
    const tier = state.user.is_owner ? 'premium' : String(state.user.verified_badge || '').toLowerCase();
    if (tier === 'premium' || tier === 'gold' || tier === 'green' || tier === 'red') {
      const tierLabel = tier === 'premium'
        ? 'التوثيق الخاص VIP PREMIUM (500 MB)'
        : tier === 'gold'
        ? '👑 المستوى الثالث VIP الذهبي (300 MB)'
        : tier === 'green'
        ? '💚 المستوى الثاني الأخضر (200 MB)'
        : '❤️ المستوى الأول الأحمر (150 MB)';
      const tierSub = tier === 'premium'
        ? 'صلاحيات المالك الكاملة + 500 MB + أولوية قصوى + جميع مميزات VIP'
        : tier === 'gold'
        ? 'تحديثات مبكرة قبل الجميع + تخفّي + رد تلقائي + ثيمات VIP'
        : tier === 'green'
        ? 'التخفّي الذكي + الرد التلقائي + ثيمات VIP + تثبيت غير محدود'
        : 'أسماء مشاهدي الحالة + تثبيت 5 محادثات + إرسال حتى 150 MB';
      const card = document.createElement('div');
      card.id = 'vipPerksBannerCard';
      card.className = `vip-perks-card ${tier}`;
      card.innerHTML = `<div><div style="font-weight:800;font-size:13.5px;">${tierLabel}</div><div style="font-size:11.5px;opacity:.85;margin-top:2px;">${tierSub}</div></div><span style="font-size:18px;"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></span>`;
      card.onclick = () => openVipPerksModal(tier);
      const profileCard = $('settingsPagerNumber')?.closest('.settings-profile-card') || $('settingsPagerNumber')?.parentElement;
      if (profileCard) profileCard.insertAdjacentElement('afterend', card);
    }
  }

  function openVipPerksModal(tier) {
    const s = state.user?.settings || {};
    const canAdv = tier === 'premium' || tier === 'gold' || tier === 'green';
    const maxMb = tier === 'premium' ? 500 : tier === 'gold' ? 300 : tier === 'green' ? 200 : 150;
    const maxPins = canAdv ? 'غير محدود' : '5 محادثات';
    const title = tier === 'premium'
      ? '💎 مميزات التوثيق الخاص VIP PREMIUM'
      : tier === 'gold'
      ? '👑 المستوى الثالث — التوثيق الذهبي VIP'
      : tier === 'green'
      ? '💚 المستوى الثاني — التوثيق الأخضر'
      : '❤️ المستوى الأول — التوثيق الأحمر';
    openModal(
      title,
      `
      <div style="font-size:13px;line-height:1.8;margin-bottom:14px;">
        <div>• 📦 الحد الأقصى لإرسال الملفات والحالات: <strong>${maxMb} MB</strong></div>
        <div>• 📌 تثبيت المحادثات: <strong>${maxPins}</strong></div>
        <div>• 👁️ معرفة <strong>أسماء من شاهدوا حالتك</strong> مباشرة</div>
        ${tier === 'gold' ? '<div>• ⚡ <strong>أولوية وصول التحديثات قبل الجميع (Early Access)</strong> مفعّلة تلقائياً</div>' : ''}
      </div>
      ${canAdv ? `
      <div class="toggle-row" style="margin-bottom:10px;">
        <span>🕶️ إخفاء «متصل الآن» وآخر ظهور</span>
        <input id="vipHideOnlineChk" type="checkbox" ${s.hide_online ? 'checked' : ''} />
      </div>
      <div class="toggle-row" style="margin-bottom:10px;">
        <span>✓✓ إخفاء علامتي الصح الزرقاء عند القراءة</span>
        <input id="vipHideReadChk" type="checkbox" ${s.hide_read_receipts ? 'checked' : ''} />
      </div>
      <div class="toggle-row" style="margin-bottom:8px;">
        <span>🤖 تفعيل الرد التلقائي عند الانشغال</span>
        <input id="vipAutoReplyChk" type="checkbox" ${s.auto_reply_enabled ? 'checked' : ''} />
      </div>
      <div class="form-group" style="margin-bottom:12px;">
        <input id="vipAutoReplyInput" type="text" placeholder="مثال: أنا مشغول حالياً، سأرد عليك قريباً" value="${escapeHtml(s.auto_reply_text || '')}" />
      </div>
      <div class="form-group" style="margin-bottom:14px;">
        <label>🎨 لون الثيم الحصري (VIP Accent)</label>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;">
          <button type="button" class="btn btn-secondary btn-sm vip-accent-btn" data-acc="#0ea5ff">💙 كلاسيكي</button>
          <button type="button" class="btn btn-secondary btn-sm vip-accent-btn" data-acc="#22c55e">💚 زمردي VIP</button>
          <button type="button" class="btn btn-secondary btn-sm vip-accent-btn" data-acc="#f59e0b">💛 ذهبي ملكي</button>
          <button type="button" class="btn btn-secondary btn-sm vip-accent-btn" data-acc="#a855f7">💜 بنفسجي فاخر</button>
        </div>
      </div>
      <button id="vipSaveSettingsBtn" type="button" class="btn btn-primary btn-block">حفظ إعدادات التوثيق ✓</button>
      ` : '<div style="font-size:12px;opacity:.8;text-align:center;">جميع مميزات التوثيق الأحمر مفعّلة تلقائياً على حسابك ✨</div>'}
      `
    );
    if (canAdv) {
      let chosenAccent = s.accent || '#0ea5ff';
      document.querySelectorAll('.vip-accent-btn').forEach((b) => {
        b.onclick = () => {
          chosenAccent = b.dataset.acc;
          document.documentElement.style.setProperty('--primary', chosenAccent);
          showToast('تم اختيار لون الثيم ✨');
        };
      });
      $('vipSaveSettingsBtn').onclick = async () => {
        const nextSettings = {
          hide_online: $('vipHideOnlineChk').checked,
          hide_read_receipts: $('vipHideReadChk').checked,
          auto_reply_enabled: $('vipAutoReplyChk').checked,
          auto_reply_text: $('vipAutoReplyInput').value.trim(),
          accent: chosenAccent,
        };
        try {
          const res = await api('/api/me', { method: 'PUT', body: JSON.stringify({ settings: nextSettings }) });
          if (res && res.user) {
            state.user = res.user;
            applyUserSettings(res.user.settings);
          }
          closeModal();
          showToast('تم حفظ مميزات التوثيق بنجاح ✓');
        } catch (err) { showToast(err.message); }
      };
    }
  }

  function setupSettingsTab() {
    $('copyMyNumberBtn').onclick = () => {
      if (state.user) copyText(state.user.pager_number, 'تم نسخ رقمك المكون من 9 أرقام');
    };
    $('shareMyNumberBtn').onclick = shareMyNumber;

    // 1-tap Profile Photo from Gallery directly in Settings header
    const quickAvatarInput = $('quickAvatarInput');
    const triggerAvatarPick = () => quickAvatarInput && quickAvatarInput.click();
    if ($('settingsAvatar')) $('settingsAvatar').onclick = triggerAvatarPick;
    if ($('changeAvatarQuickBtn')) $('changeAvatarQuickBtn').onclick = triggerAvatarPick;
    if (quickAvatarInput) {
      quickAvatarInput.onchange = async () => {
        const f = quickAvatarInput.files[0];
        quickAvatarInput.value = '';
        if (!f) return;
        const fd = new FormData();
        fd.append('file', f);
        showToast(state.lang === 'en' ? 'Uploading profile photo...' : 'جاري رفع صورة الملف الشخصي...');
        try {
          const res = await api('/api/profile/avatar', { method: 'POST', body: fd });
          state.user = res.user;
          renderSettingsProfileHeader();
          showToast(state.lang === 'en' ? 'Profile photo updated!' : 'تم تحديث صورة الملف الشخصي بنجاح ✓');
        } catch (err) {
          showToast(err.message);
        }
      };
    }

    document.querySelectorAll('.settings-item').forEach((btn) => {
      btn.onclick = async () => {
        const s = btn.dataset.setting;
        if (s === 'profile') openProfileModal();
        if (s === 'open-calls') activateTab('calls');
        if (s === 'saved-messages') {
          try {
            const res = await api('/api/conversations/self', { method: 'POST' });
            openChatRoom(res.conversation);
          } catch (err) { showToast(err.message); }
        }
        if (s === 'invite') shareMyNumber();
        if (s === 'privacy') openPrivacyModal();
        if (s === 'notifications') openNotificationsModal();
        if (s === 'ringtone') openRingtoneModal();
        if (s === 'chat-settings') openChatSettingsModal();
        if (s === 'storage') openStorageModal();
        if (s === 'language') openLanguageModal();
        if (s === 'appearance') openAppearanceModal();
        if (s === 'username-qr') openUsernameQrModal();
        if (s === 'vault') openVaultModal();
        if (s === 'sessions') openSessionsModal();
        if (s === 'byjr-ai') openByjrAiModal(false);
        if (s === 'about-byjr') openAboutByjrModal();
        if (s === 'owner-broadcast') openOwnerBroadcastModal();
        if (s === 'owner-apk') openOwnerApkModal();
        if (s === 'logout') {
          if (confirm('هل تريد تسجيل الخروج من حسابك في بيجر؟')) handleLogout(true);
        }
      };
    });
  }

  // -------------------------------------------------------------------------
  // MODALS (Add Contact, New Chat, Create Group, Group Call, Settings)
  // -------------------------------------------------------------------------
  function modalHeroSvg(kind, subtitle) {
    const svgs = {
      notifications: `<svg viewBox="0 0 64 64" fill="none"><defs><linearGradient id="gBell" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#2563eb"/></linearGradient></defs><path d="M32 10c-9.9 0-18 8.1-18 18v12l-5 6h46l-5-6V28c0-9.9-8.1-18-18-18z" fill="url(#gBell)" stroke="#93c5fd" stroke-width="2"/><path d="M26 48a6 6 0 0 0 12 0" stroke="#7dd3fc" stroke-width="3" stroke-linecap="round"/><path d="M51 16c4 4 4 12 0 16M56 12c6 6 6 18 0 24" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/></svg>`,
      privacy: `<svg viewBox="0 0 64 64" fill="none"><defs><linearGradient id="gSh" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#1d4ed8"/></linearGradient></defs><path d="M32 7L12 15v15c0 14 8.6 24.4 20 28 11.4-3.6 20-14 20-28V15L32 7z" fill="url(#gSh)" stroke="#93c5fd" stroke-width="2"/><rect x="24" y="29" width="16" height="13" rx="3" fill="#0b1320" stroke="#7dd3fc" stroke-width="2"/><path d="M27 29v-4a5 5 0 0 1 10 0v4" stroke="#e0f2fe" stroke-width="2.5" stroke-linecap="round"/><circle cx="32" cy="35.5" r="2" fill="#38bdf8"/></svg>`,
      storage: `<svg viewBox="0 0 64 64" fill="none"><defs><linearGradient id="gDb" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#2563eb"/></linearGradient></defs><ellipse cx="28" cy="16" rx="16" ry="6" fill="url(#gDb)" stroke="#93c5fd" stroke-width="2"/><path d="M12 16v12c0 3.3 7.2 6 16 6s16-2.7 16-6V16" fill="url(#gDb)" fill-opacity="0.7" stroke="#93c5fd" stroke-width="2"/><path d="M12 28v12c0 3.3 7.2 6 16 6s16-2.7 16-6V28" fill="url(#gDb)" fill-opacity="0.55" stroke="#7dd3fc" stroke-width="2"/><path d="M44 48h10a6 6 0 0 0 1-11.9A8 8 0 0 0 39.8 34 5.5 5.5 0 0 0 44 48z" fill="#38bdf8" stroke="#e0f2fe" stroke-width="1.8"/></svg>`,
      language: `<svg viewBox="0 0 64 64" fill="none"><defs><linearGradient id="gGl" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#1d4ed8"/></linearGradient></defs><circle cx="32" cy="32" r="22" fill="url(#gGl)" fill-opacity="0.32" stroke="#38bdf8" stroke-width="2.5"/><ellipse cx="32" cy="32" rx="11" ry="22" stroke="#7dd3fc" stroke-width="2"/><line x1="10" y1="32" x2="54" y2="32" stroke="#7dd3fc" stroke-width="2"/><path d="M14 21h36M14 43h36" stroke="#7dd3fc" stroke-width="1.8"/></svg>`,
      appearance: `<svg viewBox="0 0 64 64" fill="none"><defs><linearGradient id="gPal" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#8b5cf6"/><stop offset="55%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#2563eb"/></linearGradient></defs><path d="M32 10C19.8 10 10 19.8 10 32s9.8 22 22 22c3.2 0 5-2 5-4.4 0-1.4-.6-2.5-1.2-3.4-.6-.9-.9-1.8-.9-2.7 0-2.5 2-4.5 4.5-4.5h5.2C50.9 39 54 34.4 54 28.5 54 18.2 44.1 10 32 10z" fill="url(#gPal)" stroke="#c4b5fd" stroke-width="2"/><circle cx="22" cy="26" r="3.2" fill="#fde047"/><circle cx="31" cy="20" r="3.2" fill="#fb7185"/><circle cx="42" cy="24" r="3.2" fill="#34d399"/><circle cx="21" cy="37" r="3.2" fill="#38bdf8"/></svg>`,
      sessions: `<svg viewBox="0 0 64 64" fill="none"><defs><linearGradient id="gDev" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#1d4ed8"/></linearGradient></defs><rect x="8" y="14" width="34" height="24" rx="3" fill="url(#gDev)" fill-opacity="0.45" stroke="#7dd3fc" stroke-width="2.2"/><path d="M4 42h42l-3 4H7l-3-4z" fill="#38bdf8"/><rect x="38" y="22" width="18" height="30" rx="4" fill="#0b1320" stroke="#38bdf8" stroke-width="2.4"/><path d="M44 37l3 3 5-6" stroke="#34d399" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    };
    return `
      <div class="modal-hero-3d">
        <div class="modal-hero-3d-icon">${svgs[kind] || svgs.privacy}</div>
        <div class="modal-hero-sub">${subtitle}</div>
      </div>
    `;
  }

  function openModal(title, htmlContent) {
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = htmlContent;
    $('dynamicModal').classList.remove('hidden');
  }
  function closeModal() {
    stopRingtonePreview();
    $('dynamicModal').classList.add('hidden');
  }

  function openAddContactModal(prefillNumber = '') {
    openModal(
      'إضافة جهة اتصال جديدة',
      `
      <form id="addContactForm">
        <div class="form-group">
          <label>رقم المستخدم في بيجر (9 أرقام)</label>
          <input id="acNumber" type="tel" inputmode="numeric" maxlength="9" dir="ltr" value="${escapeHtml(prefillNumber)}" placeholder="مثال: 482910537" required />
        </div>
        <p class="form-hint">سيظهر المستخدم تلقائياً بالاسم الرسمي الذي اختاره لحسابه.</p>
        <button type="submit" class="btn btn-primary btn-block">حفظ جهة الاتصال</button>
      </form>
      `
    );
    $('addContactForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/contacts', {
          method: 'POST',
          body: JSON.stringify({
            saved_name: 'auto',
            pager_number: $('acNumber').value.trim(),
          }),
        });
        showToast(res.message);
        closeModal();
        await loadContacts();
      } catch (err) {
        showToast(err.message);
      }
    };
  }

  function openNewDirectChatModal() {
    openModal(
      'إنشاء محادثة جديدة',
      `
      <form id="newChatForm">
        <div class="form-group">
          <label>أدخل رقم بيجر (9 أرقام)</label>
          <input id="ncNumber" type="tel" inputmode="numeric" maxlength="9" dir="ltr" placeholder="مثال: 482910537" required />
        </div>
        <button type="submit" class="btn btn-primary btn-block">بدء المحادثة</button>
      </form>
      `
    );
    $('newChatForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/conversations/direct', {
          method: 'POST',
          body: JSON.stringify({ pager_number: $('ncNumber').value.trim() }),
        });
        closeModal();
        openChatRoom(res.conversation);
      } catch (err) {
        showToast(err.message);
      }
    };
  }

  function openCreateGroupModal() {
    const contactChecks = state.contacts.length
      ? state.contacts
          .map(
            (c) => `
          <label class="toggle-row">
            <span>${escapeHtml(c.saved_name)} <small class="muted">(${escapeHtml(c.pager_number)})</small></span>
            <input type="checkbox" class="grp-member-chk" value="${c.user_id}" />
          </label>
        `
          )
          .join('')
      : '<p class="muted" style="margin-bottom:10px;">لا توجد جهات اتصال محفوظة بعد — يمكنك إدخال أرقام الأعضاء أدناه.</p>';

    openModal(
      'إنشاء مجموعة جديدة',
      `
      <form id="createGroupForm">
        <div class="form-group">
          <label>اسم المجموعة</label>
          <input id="grpTitle" type="text" placeholder="مثال: أصدقاء العمل" required minlength="2" maxlength="80" />
        </div>
        <div class="form-group">
          <label>اختر أعضاء من جهات الاتصال</label>
          <div>${contactChecks}</div>
        </div>
        <div class="form-group">
          <label>أو أضف أرقام بيجر إضافية (مفصولة بفاصلة)</label>
          <input id="grpExtraNums" type="text" dir="ltr" placeholder="482910537, 918273645" />
        </div>
        <button type="submit" class="btn btn-primary btn-block">إنشاء المجموعة</button>
      </form>
      `
    );

    $('createGroupForm').onsubmit = async (e) => {
      e.preventDefault();
      const member_ids = Array.from(document.querySelectorAll('.grp-member-chk:checked')).map((el) => Number(el.value));
      const member_numbers = ($('grpExtraNums').value || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      try {
        const res = await api('/api/conversations/group', {
          method: 'POST',
          body: JSON.stringify({
            title: $('grpTitle').value.trim(),
            member_ids,
            member_numbers,
          }),
        });
        closeModal();
        showToast('تم إنشاء المجموعة بنجاح');
        await loadConversations();
        openChatRoom(res.conversation);
      } catch (err) {
        showToast(err.message);
      }
    };
  }

  function openGroupCallModal() {
    const groups = state.conversations.filter((c) => c.type === 'group');
    if (!groups.length) {
      openModal(
        'مكالمة جماعية',
        `
        <p class="muted" style="margin-bottom:14px;">ليس لديك مجموعات بعد. أنشئ مجموعة أولاً ثم ابدأ مكالمة جماعية صوتية أو فيديو مع أعضائها.</p>
        <button id="goCreateGroupBtn" class="btn btn-primary btn-block">إنشاء مجموعة الآن</button>
        `
      );
      $('goCreateGroupBtn').onclick = () => {
        closeModal();
        openCreateGroupModal();
      };
      return;
    }

    const items = groups
      .map(
        (g) => `
      <div class="list-row" style="border-radius:12px;border:1px solid var(--border);margin-bottom:8px;">
        <div class="avatar" style="background-color:${g.avatar_color}">👥</div>
        <div class="row-content">
          <div class="row-title">${escapeHtml(g.title)}</div>
          <div class="row-sub">${escapeHtml(g.subtitle)}</div>
        </div>
        <div class="row-actions">
          <button class="icon-btn" data-gc-audio="${g.id}" data-gc-title="${escapeHtml(g.title)}"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg></button>
          <button class="icon-btn" data-gc-video="${g.id}" data-gc-title="${escapeHtml(g.title)}"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg></button>
        </div>
      </div>
    `
      )
      .join('');

    openModal('اختر مجموعة لبدء مكالمة جماعية', items);
    document.querySelectorAll('[data-gc-audio]').forEach((b) => {
      b.onclick = () => {
        closeModal();
        initiateGroupCall(Number(b.dataset.gcAudio), b.dataset.gcTitle, 'group_audio');
      };
    });
    document.querySelectorAll('[data-gc-video]').forEach((b) => {
      b.onclick = () => {
        closeModal();
        initiateGroupCall(Number(b.dataset.gcVideo), b.dataset.gcTitle, 'group_video');
      };
    });
  }

  function openProfileModal() {
    openModal(
      'الملف الشخصي',
      `
      <div class="center-text" style="margin-bottom:14px;">
        <div class="big-number-box" style="font-size:20px;margin:8px 0;" dir="ltr">${formatNumberDisplay(state.user.pager_number)}</div>
        <div class="btn-row">
          <button id="profCopyBtn" class="btn btn-secondary btn-sm" type="button"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> نسخ الرقم</button>
          <button id="profShareBtn" class="btn btn-secondary btn-sm" type="button"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> مشاركة الرقم</button>
        </div>
      </div>
      <form id="profileForm">
        <div class="form-group">
          <label>اسم الملف الشخصي</label>
          <input id="profName" type="text" value="${escapeHtml(state.user.display_name)}" required />
        </div>
        <div class="form-group">
          <label>النبذة (الحالة)</label>
          <input id="profBio" type="text" value="${escapeHtml(state.user.bio)}" />
        </div>
        <div class="form-group">
          <label>تغيير الصورة الشخصية</label>
          <input id="profAvatarFile" type="file" accept="image/*" />
        </div>
        <button type="submit" class="btn btn-primary btn-block">حفظ التعديلات</button>
      </form>
      `
    );
    $('profCopyBtn').onclick = () => copyText(state.user.pager_number, 'تم نسخ الرقم');
    $('profShareBtn').onclick = shareMyNumber;
    $('profAvatarFile').onchange = async () => {
      const f = $('profAvatarFile').files[0];
      if (!f) return;
      const fd = new FormData();
      fd.append('file', f);
      try {
        const res = await api('/api/profile/avatar', { method: 'POST', body: fd });
        state.user = res.user;
        renderSettingsProfileHeader();
        showToast('تم تحديث الصورة الشخصية');
      } catch (err) { showToast(err.message); }
    };
    $('profileForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/profile', {
          method: 'PUT',
          body: JSON.stringify({
            display_name: $('profName').value.trim(),
            bio: $('profBio').value.trim(),
          }),
        });
        state.user = res.user;
        renderSettingsProfileHeader();
        showToast('تم حفظ الملف الشخصي');
        closeModal();
      } catch (err) { showToast(err.message); }
    };
  }

  async function openPrivacyModal() {
    await loadBlocks();
    const s = state.user.settings || {};
    const blocksHtml = state.blocks.length
      ? state.blocks
          .map(
            (b) => `
          <div class="toggle-row">
            <span>${escapeHtml(b.display_name)} <small class="muted">(${escapeHtml(b.pager_number)})</small></span>
            <button class="btn btn-secondary btn-sm" data-unblock="${b.user_id}">إلغاء الحظر</button>
          </div>
        `
          )
          .join('')
      : '<p class="muted" style="padding:8px 0;">لا يوجد مستخدمون محظورون حالياً.</p>';

    openModal(
      'الخصوصية والأمان',
      `
      ${modalHeroSvg('privacy', 'حماية حسابك وبياناتك')}
      <div class="form-group">
        <label>من يمكنه رؤية آخر ظهور</label>
        <select id="privLastSeen">
          <option value="everyone" ${s.privacy_last_seen === 'everyone' ? 'selected' : ''}>الجميع</option>
          <option value="contacts" ${s.privacy_last_seen === 'contacts' ? 'selected' : ''}>جهات الاتصال فقط</option>
          <option value="nobody" ${s.privacy_last_seen === 'nobody' ? 'selected' : ''}>لا أحد</option>
        </select>
      </div>
      <div class="form-group">
        <label>من يمكنه رؤية الصورة الشخصية</label>
        <select id="privPhoto">
          <option value="everyone" ${s.privacy_profile_photo === 'everyone' ? 'selected' : ''}>الجميع</option>
          <option value="contacts" ${s.privacy_profile_photo === 'contacts' ? 'selected' : ''}>جهات الاتصال فقط</option>
          <option value="nobody" ${s.privacy_profile_photo === 'nobody' ? 'selected' : ''}>لا أحد</option>
        </select>
      </div>
      <button id="savePrivacyBtn" class="btn btn-primary btn-block" style="margin-bottom:16px;">حفظ إعدادات الخصوصية</button>

      <h4 style="margin-bottom:8px;">قائمة المحظورين (${state.blocks.length})</h4>
      <div style="margin-bottom:16px;">${blocksHtml}</div>

      <h4 style="margin-bottom:8px;">تغيير كلمة السر</h4>
      <form id="changePwForm">
        <div class="form-group">
          <div class="password-wrap">
            <input id="curPw" type="password" placeholder="كلمة السر الحالية" required />
            <button type="button" class="eye-toggle-btn" data-eye-for="curPw">👁️</button>
          </div>
        </div>
        <div class="form-group">
          <div class="password-wrap">
            <input id="newPw" type="password" placeholder="كلمة السر الجديدة (4 أحرف+)" required minlength="4" />
            <button type="button" class="eye-toggle-btn" data-eye-for="newPw">👁️</button>
          </div>
        </div>
        <button type="submit" class="btn btn-secondary btn-block">تحديث كلمة السر</button>
      </form>
      `
    );
    bindPasswordEyeToggles($('modalBody'));

    $('savePrivacyBtn').onclick = async () => {
      await updateUserSettings({
        privacy_last_seen: $('privLastSeen').value,
        privacy_profile_photo: $('privPhoto').value,
      });
      showToast('تم حفظ إعدادات الخصوصية');
    };
    document.querySelectorAll('[data-unblock]').forEach((btn) => {
      btn.onclick = async () => {
        await api(`/api/blocks/${btn.dataset.unblock}`, { method: 'DELETE' });
        showToast('تم إلغاء الحظر');
        openPrivacyModal();
      };
    });
    $('changePwForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('/api/profile', {
          method: 'PUT',
          body: JSON.stringify({
            current_password: $('curPw').value,
            new_password: $('newPw').value,
          }),
        });
        showToast('تم تغيير كلمة السر بنجاح');
        closeModal();
      } catch (err) { showToast(err.message); }
    };
  }

  function openAboutByjrModal() {
    openModal(
      'حول Byjr',
      `
      <div class="modal-hero-3d">
        <div class="settings-hero-ring ring-vip-premium" style="width:76px;height:76px;margin-bottom:10px;">
          <img src="assets/logo.jpg?v=2.4.1" alt="Byjr" />
        </div>
        <div style="font-size:22px;font-weight:900;color:#fff;">Byjr</div>
        <div style="font-size:13px;color:#38bdf8;font-weight:700;margin-top:2px;">الإصدار ${CLIENT_VERSION}</div>
        <div class="modal-hero-sub" style="margin-top:4px;">Connect • Share • Enjoy — تواصل بأمان وسرعة عالية</div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;margin-top:6px;">
        <a href="${apiBase()}/privacy" target="_blank" rel="noopener" class="btn btn-secondary btn-block" style="text-decoration:none;">سياسة الخصوصية</a>
        <a href="${apiBase()}/delete-account" target="_blank" rel="noopener" class="btn btn-secondary btn-block" style="text-decoration:none;">إدارة وحذف الحساب</a>
        <a href="${apiBase()}/download" target="_blank" rel="noopener" class="btn btn-primary btn-block" style="text-decoration:none;">الموقع الرسمي وصفحة التحميل</a>
      </div>
      `
    );
  }

  function openNotificationsModal() {
    const s = state.user.settings || {};
    openModal(
      'الإشعارات',
      `
      ${modalHeroSvg('notifications', 'إدارة إشعارات التطبيق')}
      <label class="toggle-row">
        <span>إشعارات الرسائل الجديدة</span>
        <input id="notifMsg" type="checkbox" ${s.notifications_messages !== false ? 'checked' : ''} />
      </label>
      <label class="toggle-row">
        <span>تنبيهات المكالمات الواردة</span>
        <input id="notifCalls" type="checkbox" ${s.notifications_calls !== false ? 'checked' : ''} />
      </label>
      <label class="toggle-row">
        <span>الأصوات والاهتزاز</span>
        <input id="notifSound" type="checkbox" ${s.notifications_sound !== false ? 'checked' : ''} />
      </label>
      <button id="openRingtoneFromNotif" type="button" class="btn btn-secondary btn-block" style="margin-top:8px;">تغيير نغمة الاتصال</button>
      <button id="saveNotifBtn" class="btn btn-primary btn-block" style="margin-top:10px;">حفظ التغييرات</button>
      `
    );
    if ($('openRingtoneFromNotif')) $('openRingtoneFromNotif').onclick = () => openRingtoneModal();
    $('saveNotifBtn').onclick = async () => {
      await updateUserSettings({
        notifications_messages: $('notifMsg').checked,
        notifications_calls: $('notifCalls').checked,
        notifications_sound: $('notifSound').checked,
      });
      showToast('تم حفظ إعدادات الإشعارات');
      closeModal();
    };
  }

  const DEFAULT_RINGTONE_URL = '/assets/byjr-ringtone.mp3';
  const BUILTIN_RINGTONES = [
    { id: DEFAULT_RINGTONE_URL, name: 'نغمة بيجر الرسمية (الموحدة)', desc: 'النغمة الافتراضية لجميع مستخدمي بيجر', icon: '<svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>' },
    { id: 'builtin:classic', name: 'نغمة رنين كلاسيكية', desc: 'نغمة هاتف تقليدية واضحة', icon: '<svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>' },
    { id: 'builtin:melody', name: 'نغمة هادئة متناغمة', desc: 'رنين موسيقي هادئ ولطيف', icon: '<svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/></svg>' },
    { id: 'builtin:digital', name: 'نغمة رقمية حديثة', desc: 'نبضات رقمية عصرية سريعة', icon: '<svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>' },
  ];
  let _ringtonePreviewAudio = null;
  let _ringtonePreviewInterval = null;
  let _ringtonePreviewId = null;

  function playSynthRingtoneOnce(pattern = 'classic', volume = 0.08) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const now = ctx.currentTime;
      const playTone = (freq, start, dur, type = 'sine', vol = volume) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, now + start);
        gain.gain.setValueAtTime(vol, now + start);
        gain.gain.exponentialRampToValueAtTime(0.001, now + start + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + start);
        osc.stop(now + start + dur + 0.02);
      };
      if (pattern === 'melody') {
        playTone(523.25, 0.0, 0.22, 'sine', volume);
        playTone(659.25, 0.22, 0.22, 'sine', volume);
        playTone(783.99, 0.44, 0.35, 'sine', volume);
        playTone(1046.5, 0.82, 0.45, 'sine', volume * 0.9);
      } else if (pattern === 'digital') {
        playTone(880, 0.0, 0.12, 'triangle', volume);
        playTone(1174.66, 0.14, 0.12, 'triangle', volume);
        playTone(880, 0.28, 0.12, 'triangle', volume);
        playTone(1318.5, 0.42, 0.25, 'triangle', volume);
      } else {
        playTone(440, 0.0, 0.45, 'sine', volume);
        playTone(480, 0.0, 0.45, 'sine', volume * 0.7);
      }
      setTimeout(() => { try { ctx.close(); } catch {} }, 1800);
    } catch {}
  }

  function stopRingtonePreview() {
    if (_ringtonePreviewAudio) {
      try { _ringtonePreviewAudio.pause(); _ringtonePreviewAudio.currentTime = 0; } catch {}
      _ringtonePreviewAudio = null;
    }
    if (_ringtonePreviewInterval) {
      clearInterval(_ringtonePreviewInterval);
      _ringtonePreviewInterval = null;
    }
    _ringtonePreviewId = null;
    document.querySelectorAll('.ringtone-preview-btn').forEach((b) => { b.textContent = '▶ معاينة'; });
  }

  function toggleRingtonePreview(rtId, btnEl) {
    if (_ringtonePreviewId === rtId) {
      stopRingtonePreview();
      return;
    }
    stopRingtonePreview();
    _ringtonePreviewId = rtId;
    if (btnEl) btnEl.textContent = '⏹ إيقاف';
    if (rtId.startsWith('builtin:')) {
      const mode = rtId.slice(8);
      playSynthRingtoneOnce(mode, 0.09);
      _ringtonePreviewInterval = setInterval(() => playSynthRingtoneOnce(mode, 0.09), 2000);
    } else {
      const url = rtId.startsWith('http') ? rtId : `${apiBase()}${rtId}`;
      const a = new Audio(url);
      a.loop = true;
      a.volume = 1.0;
      _ringtonePreviewAudio = a;
      a.play().catch(() => {
        showToast('تعذّر تشغيل المعاينة الصوتية حالياً');
        stopRingtonePreview();
      });
    }
  }

  function openRingtoneModal() {
    stopRingtonePreview();
    const s = state.user?.settings || {};
    let curUrl = s.ringtone_url || DEFAULT_RINGTONE_URL;
    if (curUrl === '/api/audio/byjr_default_ringtone.mp3') curUrl = DEFAULT_RINGTONE_URL;
    const curName = s.ringtone_name || 'نغمة بيجر الرسمية (الموحدة)';
    const isCustom = curUrl && !BUILTIN_RINGTONES.some((r) => r.id === curUrl);

    const items = [...BUILTIN_RINGTONES];
    if (isCustom) {
      items.unshift({
        id: curUrl,
        name: curName,
        desc: 'نغمتك الخاصة المختارة من جهازك',
        icon: '📱',
      });
    }

    const cardsHtml = items.map((r) => {
      const active = r.id === curUrl;
      return `
        <div class="ringtone-card" data-rt-id="${escapeHtml(r.id)}" data-rt-name="${escapeHtml(r.name)}"
             style="display:flex;align-items:center;gap:10px;padding:11px 12px;border-radius:14px;margin-bottom:8px;cursor:pointer;
                    border:1.5px solid ${active ? 'var(--primary)' : 'var(--border)'};
                    background:${active ? 'rgba(14,165,255,0.12)' : 'rgba(255,255,255,0.03)'};">
          <span style="font-size:22px;flex-shrink:0;">${r.icon}</span>
          <div style="flex:1;min-width:0;">
            <div style="font-weight:700;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              ${escapeHtml(r.name)} ${active ? '<span style="color:var(--primary);font-size:12px;">✓ مفعّلة</span>' : ''}
            </div>
            <div style="font-size:11.5px;color:var(--muted);margin-top:2px;">${escapeHtml(r.desc)}</div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm ringtone-preview-btn" data-rt-preview="${escapeHtml(r.id)}" style="flex-shrink:0;">▶ معاينة</button>
        </div>
      `;
    }).join('');

    openModal(
      '🎵 نغمة الاتصال',
      `
      <div style="font-size:12.5px;color:var(--muted);margin-bottom:12px;line-height:1.6;">
        النغمة المفعّلة حالياً عند ورود مكالمة: <strong style="color:var(--text);">${escapeHtml(curName)}</strong>
      </div>
      <div id="ringtoneListWrap">${cardsHtml}</div>
      <input id="customRingtoneFileInput" type="file" accept="audio/*" class="hidden" />
      <button id="pickPhoneRingtoneBtn" type="button" class="btn btn-primary btn-block" style="margin-top:12px;">
        <svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg> اختيار نغمة من الهاتف / الجهاز
      </button>
      <div style="font-size:11.5px;color:var(--muted);text-align:center;margin-top:8px;">
        يدعم ملفات الصوت MP3, M4A, WAV, OGG حتى 20 ميجابايت
      </div>
      `
    );

    document.querySelectorAll('.ringtone-preview-btn').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        toggleRingtonePreview(btn.dataset.rtPreview, btn);
      };
    });

    document.querySelectorAll('.ringtone-card').forEach((card) => {
      card.onclick = async () => {
        const rtId = card.dataset.rtId;
        const rtName = card.dataset.rtName;
        stopRingtonePreview();
        try {
          await updateUserSettings({ ringtone_url: rtId, ringtone_name: rtName });
          renderSettingsProfileHeader();
          showToast(`تم تعيين «${rtName}» كنغمة اتصالك ✓`);
          openRingtoneModal();
        } catch (err) {
          showToast(err.message);
        }
      };
    });

    const fileInput = $('customRingtoneFileInput');
    $('pickPhoneRingtoneBtn').onclick = () => fileInput && fileInput.click();
    if (fileInput) {
      fileInput.onchange = async () => {
        const f = fileInput.files[0];
        fileInput.value = '';
        if (!f) return;
        if (f.size > 20 * 1024 * 1024) {
          showToast('حجم النغمة يجب ألا يتجاوز 20 ميجابايت');
          return;
        }
        stopRingtonePreview();
        const btn = $('pickPhoneRingtoneBtn');
        if (btn) { btn.disabled = true; btn.textContent = '⏳ جاري رفع وحفظ النغمة...'; }
        try {
          const fd = new FormData();
          fd.append('file', f);
          const res = await api('/api/me/ringtone', { method: 'POST', body: fd });
          if (res && res.user) state.user = res.user;
          renderSettingsProfileHeader();
          showToast(`تم تعيين نغمتك الخاصة «${res.ringtone_name || f.name}» بنجاح ✓`);
          openRingtoneModal();
        } catch (err) {
          showToast(err.message || 'تعذّر رفع النغمة');
          if (btn) { btn.disabled = false; btn.textContent = '📁 اختيار نغمة من الهاتف / الجهاز'; }
        }
      };
    }
  }

  function openChatSettingsModal() {
    const s = state.user.settings || {};
    const curWp = s.wallpaper || 'default';
    const swatches = WALLPAPERS.map(
      (w) => `<div class="wp-swatch ${w.cls} ${curWp === w.id ? 'active' : ''}" data-wp="${w.id}">${w.label}</div>`
    ).join('');

    openModal(
      'إعدادات المحادثة والخلفية',
      `
      <div class="form-group">
        <label>خلفية الشاشة والمحادثة</label>
        <div class="wallpaper-grid">${swatches}</div>
      </div>
      <div class="form-group">
        <label>المظهر (السمة)</label>
        <select id="csTheme">
          <option value="dark" ${s.theme !== 'light' ? 'selected' : ''}>داكن (Dark)</option>
          <option value="light" ${s.theme === 'light' ? 'selected' : ''}>فاتح (Light)</option>
        </select>
      </div>
      <div class="form-group">
        <label>حجم الخط</label>
        <select id="csFont">
          <option value="small" ${s.font_size === 'small' ? 'selected' : ''}>صغير</option>
          <option value="medium" ${s.font_size !== 'small' && s.font_size !== 'large' ? 'selected' : ''}>متوسط</option>
          <option value="large" ${s.font_size === 'large' ? 'selected' : ''}>كبير</option>
        </select>
      </div>
      <button id="saveChatSettingsBtn" class="btn btn-primary btn-block">تطبيق وحفظ</button>
      `
    );

    let chosenWp = curWp;
    document.querySelectorAll('.wp-swatch').forEach((el) => {
      el.onclick = () => {
        chosenWp = el.dataset.wp;
        document.querySelectorAll('.wp-swatch').forEach((x) => x.classList.remove('active'));
        el.classList.add('active');
      };
    });

    $('saveChatSettingsBtn').onclick = async () => {
      await updateUserSettings({
        wallpaper: chosenWp,
        theme: $('csTheme').value,
        font_size: $('csFont').value,
      });
      showToast('تم تحديث إعدادات المحادثة والمظهر');
      closeModal();
    };
  }

  async function openStorageModal() {
    let stats = { total_messages: 0, images_count: 0, videos_count: 0, voice_count: 0, total_bytes: 0 };
    try { stats = await api('/api/storage'); } catch {}
    const s = state.user.settings || {};

    openModal(
      'البيانات والتخزين',
      `
      ${modalHeroSvg('storage', 'إدارة استهلاك البيانات')}
      <div class="stat-grid">
        <div class="stat-box"><strong>${stats.total_messages}</strong><span>إجمالي الرسائل</span></div>
        <div class="stat-box"><strong>${formatBytes(stats.total_bytes)}</strong><span>مساحة الوسائط</span></div>
        <div class="stat-box"><strong>${stats.images_count}</strong><span>الصور</span></div>
        <div class="stat-box"><strong>${stats.videos_count + stats.voice_count}</strong><span>الفيديو والصوت</span></div>
      </div>
      <label class="toggle-row">
        <span>التنزيل التلقائي للصور</span>
        <input id="autoImg" type="checkbox" ${s.auto_download_images !== false ? 'checked' : ''} />
      </label>
      <label class="toggle-row">
        <span>التنزيل التلقائي للفيديو</span>
        <input id="autoVid" type="checkbox" ${s.auto_download_videos ? 'checked' : ''} />
      </label>
      <label class="toggle-row">
        <span>التنزيل التلقائي للرسائل الصوتية</span>
        <input id="autoVoice" type="checkbox" ${s.auto_download_voice !== false ? 'checked' : ''} />
      </label>
      <button id="saveStorageBtn" class="btn btn-primary btn-block" style="margin-top:14px;">حفظ إعدادات البيانات</button>
      `
    );

    $('saveStorageBtn').onclick = async () => {
      await updateUserSettings({
        auto_download_images: $('autoImg').checked,
        auto_download_videos: $('autoVid').checked,
        auto_download_voice: $('autoVoice').checked,
      });
      showToast('تم حفظ إعدادات البيانات والتخزين');
      closeModal();
    };
  }

  function openLanguageModal() {
    openModal(
      state.lang === 'en' ? 'App Language' : 'اللغة / Language',
      `
      ${modalHeroSvg('language', state.lang === 'en' ? 'Choose your preferred language' : 'اختر لغتك المفضلة')}
      <div class="action-cards-body" style="padding:4px 0;">
        <button id="langArBtn" class="action-big-card" type="button">
          <span class="action-big-icon">🇸🇦</span>
          <div>
            <h4>العربية (Arabic)</h4>
            <p>الواجهة العربية الكاملة من اليمين إلى اليسار</p>
          </div>
        </button>
        <button id="langEnBtn" class="action-big-card" type="button">
          <span class="action-big-icon">🇬🇧</span>
          <div>
            <h4>English (الإنجليزية)</h4>
            <p>Full English interface (Left-to-Right)</p>
          </div>
        </button>
      </div>
      `
    );
    $('langArBtn').onclick = () => {
      applyLanguage('ar');
      closeModal();
      showToast('تم تحويل اللغة إلى العربية');
    };
    $('langEnBtn').onclick = () => {
      applyLanguage('en');
      closeModal();
      showToast('Language switched to English');
    };
  }

  function openAppearanceModal() {
    const s = state.user.settings || {};
    const curWp = s.wallpaper || 'byjr';
    const swatches = WALLPAPERS.map(
      (w) => `<div class="wp-swatch ${w.cls} ${curWp === w.id ? 'active' : ''}" data-app-wp="${w.id}">${w.label}</div>`
    ).join('');

    openModal(
      'المظهر والخلفية',
      `
      ${modalHeroSvg('appearance', 'خصّص مظهر التطبيق كما تحب')}
      <div class="form-group">
        <label>خلفية المحادثة (اضغط للاختيار)</label>
        <div class="wallpaper-grid">${swatches}</div>
      </div>
      <div class="form-group">
        <label>أو اختر صورة مخصصة من جهازك كخلفية للمحادثة</label>
        <input id="customWpFile" type="file" accept="image/*" />
      </div>
      <div class="form-group">
        <label>وضع الشاشة</label>
        <select id="appThemeSelect">
          <option value="dark" ${s.theme !== 'light' ? 'selected' : ''}>مظهر داكن (بيجر الأزرق)</option>
          <option value="light" ${s.theme === 'light' ? 'selected' : ''}>مظهر فاتح</option>
        </select>
      </div>
      <div class="form-group">
        <label>اللون الأساسي للتطبيق</label>
        <select id="appAccentSelect">
          <option value="#0ea5ff" ${!s.accent || s.accent === '#0ea5ff' ? 'selected' : ''}>أزرق بيجر (افتراضي)</option>
          <option value="#00c896" ${s.accent === '#00c896' ? 'selected' : ''}>أخضر زمردي</option>
          <option value="#8b5cf6" ${s.accent === '#8b5cf6' ? 'selected' : ''}>بنفسجي أنيق</option>
          <option value="#f59e0b" ${s.accent === '#f59e0b' ? 'selected' : ''}>ذهبي دافئ</option>
          <option value="#ec4899" ${s.accent === '#ec4899' ? 'selected' : ''}>وردي عصري</option>
        </select>
      </div>
      <button id="saveAppearanceBtn" class="btn btn-primary btn-block">حفظ وتطبيق المظهر</button>
      `
    );

    let chosenWp = curWp;
    document.querySelectorAll('[data-app-wp]').forEach((el) => {
      el.onclick = () => {
        chosenWp = el.dataset.appWp;
        document.querySelectorAll('[data-app-wp]').forEach((x) => x.classList.remove('active'));
        el.classList.add('active');
      };
    });

    $('customWpFile').onchange = () => {
      const f = $('customWpFile').files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          localStorage.setItem('pager_custom_wallpaper', reader.result);
          chosenWp = 'custom';
          document.querySelectorAll('[data-app-wp]').forEach((x) => x.classList.remove('active'));
          showToast('تم اختيار الصورة — اضغط «حفظ وتطبيق المظهر»');
        } catch {
          showToast('حجم الصورة كبير جداً، اختر صورة أصغر');
        }
      };
      reader.readAsDataURL(f);
    };

    $('saveAppearanceBtn').onclick = async () => {
      await updateUserSettings({
        wallpaper: chosenWp,
        theme: $('appThemeSelect').value,
        accent: $('appAccentSelect').value,
      });
      showToast('تم تغيير المظهر وخلفية المحادثة بنجاح');
      closeModal();
    };
  }

  function openOwnerBroadcastModal() {
    openModal(
      '🤖 إرسال تحديث للجميع عبر Admin Bot',
      `
      <form id="ownerBroadcastForm">
        <div class="form-group">
          <label>نص التحديث أو الإشعار الذي سيصل لكل مستخدمي بيجر</label>
          <textarea id="bcContent" rows="4" placeholder="مثال: تم إضافة ميزة حذف الرسائل وتحديث المظهر! استمتعوا بالتحديث الجديد ✨" required minlength="2"></textarea>
        </div>
        <label class="toggle-row">
          <span>إرفاق رابط تحميل أحدث نسخة تلقائياً</span>
          <input id="bcIncludeLink" type="checkbox" checked />
        </label>
        <button type="submit" class="btn btn-primary btn-block" style="margin-top:14px;">🚀 إرسال للجميع عبر Admin Bot</button>
      </form>
      `
    );
    $('ownerBroadcastForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/owner/broadcast', {
          method: 'POST',
          body: JSON.stringify({
            content: $('bcContent').value.trim(),
            include_download_link: $('bcIncludeLink').checked,
          }),
        });
        showToast(res.message);
        closeModal();
      } catch (err) {
        showToast(err.message);
      }
    };
  }

  function openOwnerApkModal() {
    const link = `${apiBase()}/download`;
    openModal(
      'إدارة ملف تحميل بيجر (APK)',
      `
      <p class="muted" style="margin-bottom:12px;">
        رابط صفحة التحميل الذي تشاركه مع الناس:<br/>
        <strong dir="ltr" style="color:var(--accent);">${escapeHtml(link)}</strong>
      </p>
      <div class="form-group">
        <label>رفع ملف Byjr-Pager.apk الجديد إلى الخادم</label>
        <input id="ownerApkFile" type="file" accept=".apk,application/vnd.android.package-archive" />
      </div>
      <button id="uploadApkBtn" class="btn btn-primary btn-block" type="button"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> رفع وتفعيل ملف الـ APK</button>
      <button id="copyDownloadLinkBtn" class="btn btn-secondary btn-block" type="button" style="margin-top:8px;"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> نسخ رابط صفحة التحميل</button>
      `
    );
    $('copyDownloadLinkBtn').onclick = () => copyText(link, 'تم نسخ رابط صفحة التحميل');
    $('uploadApkBtn').onclick = async () => {
      const f = $('ownerApkFile').files[0];
      if (!f) return showToast('اختر ملف .apk أولاً');
      const fd = new FormData();
      fd.append('file', f);
      showToast('جاري رفع ملف الـ APK...');
      try {
        const res = await api('/api/owner/upload-apk', { method: 'POST', body: fd });
        showToast(res.message);
        closeModal();
      } catch (err) {
        showToast(err.message);
      }
    };
  }

  async function updateUserSettings(patch) {
    try {
      const res = await api('/api/profile', {
        method: 'PUT',
        body: JSON.stringify({ settings: patch }),
      });
      state.user = res.user;
      applyUserSettings(res.user.settings);
    } catch (err) {
      showToast(err.message);
    }
  }

  // -------------------------------------------------------------------------
  // REAL-TIME WEBRTC + ENCRYPTED WSS VOICE RELAY CALLING ENGINE
  // -------------------------------------------------------------------------
  let callAudioCtx = null;
  let callGainNode = null;
  let callWsProcessor = null;
  let callWsSource = null;
  let callWsFallbackTimer = null;
  let callWsFallbackActive = false;
  let callNextPlayTime = 0;
  let callSpeakerBoost = true;

  function ensureCallAudioContext() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      if (!callAudioCtx || callAudioCtx.state === 'closed') {
        callAudioCtx = new Ctx();
      }
      if (callAudioCtx.state === 'suspended') {
        callAudioCtx.resume().catch(() => {});
      }
      if (!callGainNode && callAudioCtx) {
        callGainNode = callAudioCtx.createGain();
        callGainNode.gain.value = callSpeakerBoost ? 1.8 : 1.0;
        callGainNode.connect(callAudioCtx.destination);
      }
      return callAudioCtx;
    } catch {
      return null;
    }
  }

  // Must be called synchronously inside user click/tap so mobile WebView unlocks audio!
  function unlockCallAudio() {
    ensureCallAudioContext();
    try {
      const remoteAudio = $('remoteAudio');
      if (remoteAudio) {
        remoteAudio.muted = false;
        remoteAudio.volume = 1.0;
        // Prime audio element on user gesture
        if (!remoteAudio.srcObject) {
          remoteAudio.play().catch(() => {});
        }
      }
    } catch {}
  }

  function setCallQualityBadge(text) {
    const el = $('callQualityBadge');
    if (!el) return;
    if (text) {
      el.textContent = text;
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
    }
  }

  function showCallOverlay({ name, sub, color, status, incoming, isVideo }) {
    $('callOverlay').classList.remove('hidden');
    renderAvatar($('callAvatar'), { name, color });
    $('callPeerTitle').textContent = name;
    $('callPeerSub').textContent = sub || '';
    $('callStatusText').textContent = status;
    setCallQualityBadge('');
    $('incomingCallControls').classList.toggle('hidden', !incoming);
    $('activeCallControls').classList.toggle('hidden', incoming);
    if ($('toggleCamWrap')) $('toggleCamWrap').classList.toggle('hidden', !isVideo);
    else $('toggleCamBtn').classList.toggle('hidden', !isVideo);
  }

  async function startLocalMedia(isVideo) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('⚠️ المكالمات تتطلب صلاحية الميكروفون عبر HTTPS');
      $('callStatusText').textContent = '⚠️ الميكروفون غير متاح في هذا المتصفح';
      return null;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: isVideo ? { facingMode: 'user' } : false,
      });
      state.call.localStream = stream;
      // Activate Android hardware Acoustic Echo Canceller (MODE_IN_COMMUNICATION) + earpiece default for voice calls!
      callSpeakerBoost = !!isVideo;
      if ($('toggleSpeakerBtn')) $('toggleSpeakerBtn').classList.toggle('speaker-active', callSpeakerBoost);
      if (window.ByjrNative && typeof window.ByjrNative.setCallAudioMode === 'function') {
        try { window.ByjrNative.setCallAudioMode(true, callSpeakerBoost); } catch {}
      }
      if (state.call.needWsFallback) {
        state.call.needWsFallback = false;
        startWsVoiceFallback();
      }
      if (isVideo) {
        $('localVideo').srcObject = stream;
        $('localVideo').classList.remove('hidden');
      }
      return stream;
    } catch {
      // Fallback to basic audio:true if advanced constraints fail on older phones
      try {
        const basicStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: isVideo });
        state.call.localStream = basicStream;
        if (isVideo) {
          $('localVideo').srcObject = basicStream;
          $('localVideo').classList.remove('hidden');
        }
        return basicStream;
      } catch {
        showToast('⚠️ يرجى السماح بصلاحية الميكروفون من إعدادات الهاتف لسماع صوتك');
        $('callStatusText').textContent = '⚠️ لم يتم منح صلاحية الميكروفون';
        return null;
      }
    }
  }

  let lastRemoteVoiceAt = 0;

  function startWsVoiceFallback() {
    if (callWsFallbackActive || !state.call.active || !state.call.peerId) return;
    if (!state.call.localStream) {
      state.call.needWsFallback = true;
      return;
    }
    const ctx = ensureCallAudioContext();
    if (!ctx) return;
    callWsFallbackActive = true;
    // Mute WebRTC <audio> while WSS voice relay is active so both engines NEVER double-play / echo!
    const ra = $('remoteAudio');
    if (ra) ra.muted = true;
    setCallQualityBadge('🛡️ صوت سحابي مشفّر وآمن');
    if (!state.call.startedAtMs) startCallTimer();

    try {
      const targetRate = 16000;
      const inRate = ctx.sampleRate || 48000;
      const ratio = inRate / targetRate;
      callWsSource = ctx.createMediaStreamSource(state.call.localStream);
      callWsProcessor = ctx.createScriptProcessor(2048, 1, 1);
      callWsProcessor.onaudioprocess = (ev) => {
        if (!callWsFallbackActive || !state.call.active || state.call.muted || !state.call.peerId) return;
        const input = ev.inputBuffer.getChannelData(0);
        const outLen = Math.floor(input.length / ratio);
        const pcm16 = new Int16Array(outLen);
        let peak = 0;
        // Duck mic gently during loud speaker playback to kill acoustic echo completely
        const duck = (callSpeakerBoost && (Date.now() - lastRemoteVoiceAt) < 260) ? 0.25 : 1.0;
        for (let i = 0; i < outLen; i++) {
          const s = Math.max(-1, Math.min(1, (input[Math.floor(i * ratio)] || 0) * duck));
          const a = Math.abs(s);
          if (a > peak) peak = a;
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        if (peak < 0.012) return;
        const bytes = new Uint8Array(pcm16.buffer);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        wsSend({
          event: 'ws_voice_chunk',
          target_user_id: state.call.peerId,
          call_id: state.call.callId,
          sr: targetRate,
          pcm: btoa(bin),
        });
      };
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      callWsSource.connect(callWsProcessor);
      callWsProcessor.connect(silentGain);
      silentGain.connect(ctx.destination);
    } catch {}
  }

  function stopWsVoiceFallback() {
    callWsFallbackActive = false;
    state.call.needWsFallback = false;
    clearTimeout(callWsFallbackTimer);
    callWsFallbackTimer = null;
    try { if (callWsProcessor) callWsProcessor.disconnect(); } catch {}
    try { if (callWsSource) callWsSource.disconnect(); } catch {}
    callWsProcessor = null;
    callWsSource = null;
    callNextPlayTime = 0;
    const ra = $('remoteAudio');
    if (ra && state.call.active) ra.muted = false;
  }

  function handleWsVoiceChunk(data) {
    if (!state.call.active || !data.pcm) return;
    // Ensure two-way audio: if peer is sending via WSS, immediately mirror our voice back via WSS too!
    if (!callWsFallbackActive) {
      startWsVoiceFallback();
    }
    const ctx = ensureCallAudioContext();
    if (!ctx || !callGainNode) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    lastRemoteVoiceAt = Date.now();
    try {
      const sr = data.sr || 16000;
      const bin = atob(data.pcm);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const pcm16 = new Int16Array(bytes.buffer);
      const audioBuf = ctx.createBuffer(1, pcm16.length, sr);
      const ch = audioBuf.getChannelData(0);
      for (let i = 0; i < pcm16.length; i++) {
        ch[i] = pcm16[i] / 32768;
      }
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(callGainNode);
      const now = ctx.currentTime;
      if (callNextPlayTime < now || callNextPlayTime > now + 0.45) {
        callNextPlayTime = now + 0.03;
      }
      src.start(callNextPlayTime);
      callNextPlayTime += audioBuf.duration;
    } catch {}
  }

  function scheduleWsVoiceFallback() {
    clearTimeout(callWsFallbackTimer);
    callWsFallbackTimer = setTimeout(() => {
      if (!state.call.active) return;
      const st = state.call.pc ? state.call.pc.connectionState : 'none';
      const iceSt = state.call.pc ? state.call.pc.iceConnectionState : 'none';
      if (st !== 'connected' && iceSt !== 'connected' && iceSt !== 'completed') {
        startWsVoiceFallback();
      }
    }, 3500);
  }

  function startRingtone(isOutgoing = false) {
    stopRingtone();
    stopRingtonePreview();
    if (isOutgoing) {
      playSynthRingtoneOnce('classic', 0.05);
      state.call.ringInterval = setInterval(() => playSynthRingtoneOnce('classic', 0.05), 2200);
      return;
    }
    let rtUrl = (state.user && state.user.settings && state.user.settings.ringtone_url) || DEFAULT_RINGTONE_URL;
    if (rtUrl === '/api/audio/byjr_default_ringtone.mp3') rtUrl = DEFAULT_RINGTONE_URL;
    if (rtUrl.startsWith('builtin:')) {
      const mode = rtUrl.slice(8);
      playSynthRingtoneOnce(mode, 0.1);
      state.call.ringInterval = setInterval(() => playSynthRingtoneOnce(mode, 0.1), 2000);
      return;
    }
    try {
      const fullUrl = rtUrl.startsWith('http') ? rtUrl : `${apiBase()}${rtUrl}`;
      const audio = new Audio(fullUrl);
      audio.loop = true;
      audio.volume = 1.0;
      audio.preload = 'auto';
      state.call.ringAudio = audio;
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          // Fallback to Web Audio classic beep if autoplay or network blocks the track
          if (state.call.ringAudio === audio) {
            playSynthRingtoneOnce('classic', 0.08);
            state.call.ringInterval = setInterval(() => playSynthRingtoneOnce('classic', 0.08), 2200);
          }
        });
      }
    } catch {
      playSynthRingtoneOnce('classic', 0.08);
      state.call.ringInterval = setInterval(() => playSynthRingtoneOnce('classic', 0.08), 2200);
    }
  }

  function stopRingtone() {
    if (state.call.ringAudio) {
      try {
        state.call.ringAudio.pause();
        state.call.ringAudio.currentTime = 0;
        state.call.ringAudio.src = '';
      } catch {}
      state.call.ringAudio = null;
    }
    if (state.call.ringInterval) {
      clearInterval(state.call.ringInterval);
      state.call.ringInterval = null;
    }
  }

  function createPeerConnection(targetUserId) {
    if (state.call.pc) {
      try { state.call.pc.close(); } catch {}
    }
    const pc = new RTCPeerConnection(ICE_SERVERS);
    state.call.pc = pc;
    state.call.pendingIce = state.call.pendingIce || [];

    if (state.call.localStream) {
      state.call.localStream.getTracks().forEach((track) => pc.addTrack(track, state.call.localStream));
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        wsSend({
          event: 'webrtc_ice',
          target_user_id: targetUserId,
          candidate: e.candidate,
          call_id: state.call.callId,
        });
      }
    };

    pc.ontrack = (e) => {
      const stream = e.streams && e.streams[0] ? e.streams[0] : new MediaStream([e.track]);
      state.call.remoteStream = stream;
      const isVideo = state.call.callType === 'video' || state.call.callType === 'group_video';
      // Always route remote audio to dedicated <audio> element (unmuted, full volume) and call play()!
      const remoteAudio = $('remoteAudio');
      if (remoteAudio) {
        remoteAudio.srcObject = stream;
        remoteAudio.muted = false;
        remoteAudio.volume = 1.0;
        remoteAudio.play().catch(() => {
          // If autoplay blocked, ensure AudioContext is resumed
          ensureCallAudioContext();
          setTimeout(() => remoteAudio.play().catch(() => {}), 300);
        });
      }
      if (isVideo) {
        $('remoteVideo').srcObject = stream;
        $('remoteVideo').classList.remove('hidden');
        $('remoteVideo').play().catch(() => {});
      }
    };

    const handleConnectedState = () => {
      stopRingtone();
      stopWsVoiceFallback();
      setCallQualityBadge('🟢 اتصال مباشر مشفّر');
      if (!state.call.startedAtMs) startCallTimer();
    };

    const handleFailedOrStalled = () => {
      if (!state.call.active) return;
      try { if (pc.restartIce) pc.restartIce(); } catch {}
      startWsVoiceFallback();
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        handleConnectedState();
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        handleFailedOrStalled();
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        handleConnectedState();
      } else if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
        handleFailedOrStalled();
      }
    };

    return pc;
  }

  async function flushPendingIce(pc) {
    const queue = state.call.pendingIce || [];
    state.call.pendingIce = [];
    for (const cand of queue) {
      try { await pc.addIceCandidate(new RTCIceCandidate(cand)); } catch {}
    }
  }

  function startCallTimer() {
    clearInterval(state.call.timerInterval);
    state.call.startedAtMs = Date.now();
    state.call.timerInterval = setInterval(() => {
      const sec = Math.floor((Date.now() - state.call.startedAtMs) / 1000);
      $('callStatusText').textContent = formatDuration(sec);
    }, 1000);
  }

  async function initiateDirectCall(targetPayload, callType) {
    unlockCallAudio();
    try {
      const res = await api('/api/calls/start', {
        method: 'POST',
        body: JSON.stringify({ ...targetPayload, call_type: callType }),
      });
      const isVideo = callType === 'video';
      state.call.active = true;
      state.call.callId = res.call_id;
      state.call.callType = callType;
      state.call.peerId = res.callee.id;
      state.call.peerName = res.callee.display_name;
      state.call.peerNumber = res.callee.pager_number;
      state.call.peerColor = res.callee.avatar_color;
      state.call.isCaller = true;

      showCallOverlay({
        name: res.callee.display_name,
        sub: formatNumberDisplay(res.callee.pager_number),
        color: res.callee.avatar_color,
        status: res.is_target_online ? 'جاري الرنين...' : 'المستخدم غير متصل حالياً (تم تسجيل المكالمة)',
        incoming: false,
        isVideo,
      });

      await startLocalMedia(isVideo);
      if (res.is_target_online) startRingtone(true);
      loadCalls();
    } catch (err) {
      showToast(err.message);
    }
  }

  async function initiateGroupCall(conversationId, groupTitle, callType) {
    unlockCallAudio();
    try {
      const res = await api('/api/calls/start', {
        method: 'POST',
        body: JSON.stringify({ conversation_id: conversationId, call_type: callType }),
      });
      const isVideo = callType === 'group_video';
      state.call.active = true;
      state.call.callId = res.call_id;
      state.call.callType = callType;
      state.call.conversationId = conversationId;
      state.call.peerId = res.target_user_ids[0] || null;
      state.call.isCaller = true;

      showCallOverlay({
        name: groupTitle,
        sub: isVideo ? 'مكالمة فيديو جماعية' : 'مكالمة صوتية جماعية',
        color: '#8b5cf6',
        status: 'تم إرسال دعوة المكالمة لأعضاء المجموعة...',
        incoming: false,
        isVideo,
      });

      await startLocalMedia(isVideo);
      if (res.is_target_online) startRingtone(true);
      loadCalls();
    } catch (err) {
      showToast(err.message);
    }
  }

  function handleIncomingCallEvent(data) {
    if (state.call.active) {
      wsSend({ event: 'call_reject', target_user_id: data.caller.id, call_id: data.call_id });
      return;
    }
    const isVideo = data.call_type === 'video' || data.call_type === 'group_video';
    state.call.active = true;
    state.call.callId = data.call_id;
    state.call.callType = data.call_type;
    state.call.peerId = data.caller.id;
    state.call.peerName = data.group_title || data.caller.display_name;
    state.call.peerNumber = data.caller.pager_number;
    state.call.peerColor = data.caller.avatar_color;
    state.call.isCaller = false;

    showCallOverlay({
      name: state.call.peerName,
      sub: formatNumberDisplay(data.caller.pager_number),
      color: data.caller.avatar_color,
      status: isVideo ? '📹 مكالمة فيديو واردة...' : '📞 مكالمة صوتية واردة...',
      incoming: true,
      isVideo,
    });
    startRingtone(false);
    if (navigator.vibrate) { try { navigator.vibrate([300, 150, 300, 150, 300]); } catch {} }
    loadCalls();
  }

  async function handleCallAcceptedByRemote(data) {
    if (!state.call.active) return;
    stopRingtone();
    const isVideo = state.call.callType === 'video' || state.call.callType === 'group_video';
    if (!state.call.localStream) await startLocalMedia(isVideo);
    const targetId = data.from_user_id || state.call.peerId;
    state.call.peerId = targetId;
    const pc = createPeerConnection(targetId);
    const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: isVideo });
    await pc.setLocalDescription(offer);
    wsSend({
      event: 'webrtc_offer',
      target_user_id: targetId,
      sdp: offer,
      call_id: state.call.callId,
    });
    $('callStatusText').textContent = 'جاري توصيل الصوت المشفّر...';
    scheduleWsVoiceFallback();
    if (state.call.callId) {
      api(`/api/calls/${state.call.callId}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: 'answered', duration_seconds: 0 }),
      }).catch(() => {});
    }
  }

  async function handleWebRTCOffer(data) {
    if (!state.call.active) return;
    stopRingtone();
    const isVideo = state.call.callType === 'video' || state.call.callType === 'group_video';
    if (!state.call.localStream) await startLocalMedia(isVideo);
    const pc = createPeerConnection(data.from_user_id);
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    await flushPendingIce(pc);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    wsSend({
      event: 'webrtc_answer',
      target_user_id: data.from_user_id,
      sdp: answer,
      call_id: state.call.callId,
    });
    scheduleWsVoiceFallback();
    startCallTimer();
  }

  async function handleWebRTCAnswer(data) {
    if (state.call.pc && data.sdp) {
      await state.call.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      await flushPendingIce(state.call.pc);
      scheduleWsVoiceFallback();
      startCallTimer();
    }
  }

  async function handleWebRTCIce(data) {
    if (!data.candidate) return;
    if (state.call.pc && state.call.pc.remoteDescription) {
      try { await state.call.pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch {}
    } else {
      state.call.pendingIce = state.call.pendingIce || [];
      state.call.pendingIce.push(data.candidate);
    }
  }

  function cleanupCall(finalStatus = 'ended') {
    stopRingtone();
    stopWsVoiceFallback();
    if (window.ByjrNative && typeof window.ByjrNative.setCallAudioMode === 'function') {
      try { window.ByjrNative.setCallAudioMode(false, false); } catch {}
    }
    clearInterval(state.call.timerInterval);
    const durationSec = state.call.startedAtMs ? Math.floor((Date.now() - state.call.startedAtMs) / 1000) : 0;

    if (state.call.callId) {
      api(`/api/calls/${state.call.callId}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: finalStatus, duration_seconds: durationSec }),
      }).catch(() => {});
    }

    if (state.call.pc) {
      try { state.call.pc.close(); } catch {}
    }
    if (state.call.localStream) {
      state.call.localStream.getTracks().forEach((t) => t.stop());
    }

    if ($('remoteAudio')) $('remoteAudio').srcObject = null;
    $('remoteVideo').srcObject = null;
    $('remoteVideo').classList.add('hidden');
    $('localVideo').srcObject = null;
    $('localVideo').classList.add('hidden');
    $('callOverlay').classList.add('hidden');

    state.call = {
      active: false,
      callId: null,
      callType: 'audio',
      peerId: null,
      peerName: '',
      peerNumber: '',
      peerColor: '#00c896',
      conversationId: null,
      isCaller: false,
      pc: null,
      localStream: null,
      remoteStream: null,
      muted: false,
      camOff: false,
      startedAtMs: 0,
      timerInterval: null,
      ringInterval: null,
      pendingOffer: null,
      pendingIce: [],
    };
    loadCalls();
  }

  function setupCallControls() {
    $('acceptCallBtn').onclick = async () => {
      unlockCallAudio();
      stopRingtone();
      const isVideo = state.call.callType === 'video' || state.call.callType === 'group_video';
      await startLocalMedia(isVideo);
      $('incomingCallControls').classList.add('hidden');
      $('activeCallControls').classList.remove('hidden');
      $('callStatusText').textContent = 'جاري توصيل الصوت المشفّر...';
      wsSend({
        event: 'call_accept',
        target_user_id: state.call.peerId,
        call_id: state.call.callId,
      });
      scheduleWsVoiceFallback();
    };

    $('rejectCallBtn').onclick = () => {
      wsSend({
        event: 'call_reject',
        target_user_id: state.call.peerId,
        call_id: state.call.callId,
      });
      cleanupCall('rejected');
    };

    $('endCallBtn').onclick = () => {
      if (state.call.peerId) {
        wsSend({
          event: 'call_end',
          target_user_id: state.call.peerId,
          call_id: state.call.callId,
        });
      }
      cleanupCall('ended');
    };

    $('toggleMuteBtn').onclick = () => {
      if (!state.call.localStream) return;
      state.call.muted = !state.call.muted;
      state.call.localStream.getAudioTracks().forEach((t) => (t.enabled = !state.call.muted));
      $('toggleMuteBtn').classList.toggle('muted-active', state.call.muted);
    };

    $('toggleCamBtn').onclick = () => {
      if (!state.call.localStream) return;
      state.call.camOff = !state.call.camOff;
      state.call.localStream.getVideoTracks().forEach((t) => (t.enabled = !state.call.camOff));
      $('toggleCamBtn').classList.toggle('muted-active', state.call.camOff);
    };

    if ($('toggleSpeakerBtn')) {
      $('toggleSpeakerBtn').onclick = () => {
        callSpeakerBoost = !callSpeakerBoost;
        $('toggleSpeakerBtn').classList.toggle('speaker-active', callSpeakerBoost);
        if (window.ByjrNative && typeof window.ByjrNative.setCallAudioMode === 'function') {
          try { window.ByjrNative.setCallAudioMode(true, callSpeakerBoost); } catch {}
        }
        const ra = $('remoteAudio');
        if (ra) { ra.volume = callSpeakerBoost ? 1.0 : 0.72; }
        if (callGainNode) callGainNode.gain.value = callSpeakerBoost ? 1.35 : 0.85;
        showToast(callSpeakerBoost ? '🔊 تم تفعيل مكبر الصوت' : '🔈 تم إيقاف مكبر الصوت (سماعة الأذن)');
      };
    }
  }

  // -------------------------------------------------------------------------
  // Android Hardware/Gesture Back Button — Step Back One Screen at a Time
  // -------------------------------------------------------------------------
  let lastBackExitTap = 0;
  function pushBackState(tag = 'view') {
    try { history.pushState({ byjr: tag, ts: Date.now() }, ''); } catch {}
  }

  function handleBackStep() {
    if (!$('lightbox').classList.contains('hidden')) { $('lightbox').classList.add('hidden'); return true; }
    if (!$('waEmojiPopup').classList.contains('hidden')) { hideWaEmojiPopup(); return true; }
    if (!$('dynamicModal').classList.contains('hidden')) { closeModal(); return true; }
    if (!$('chatsDropdown').classList.contains('hidden') || !$('chatRoomDropdown').classList.contains('hidden')) { closeAllDropdowns(); return true; }
    if (!$('profileMediaView').classList.contains('hidden')) { $('profileMediaView').classList.add('hidden'); return true; }
    if (state.msgSelectMode) { exitMsgSelectMode(); return true; }
    if (!$('channelRoomView').classList.contains('hidden')) { $('channelBackBtn').click(); return true; }
    if (!$('chatRoomView').classList.contains('hidden')) { $('chatBackBtn').click(); return true; }
    if (!$('dialerView').classList.contains('hidden')) { $('dialerView').classList.add('hidden'); return true; }
    if (!$('newActionView').classList.contains('hidden')) { $('newActionView').classList.add('hidden'); return true; }
    if (state.selectMode) { exitSelectMode(); return true; }
    if (state.user && state.activeTab !== 'chats') {
      const chatsNav = document.querySelector('.nav-btn[data-tab="chats"]');
      if (chatsNav) chatsNav.click();
      return true;
    }
    const now = Date.now();
    if (now - lastBackExitTap > 2000) {
      lastBackExitTap = now;
      showToast(state.lang === 'en' ? 'Press back again to exit Byjr' : 'اضغط مرة أخرى للخروج من بيجر');
      return true;
    }
    return false;
  }

  window.__byjrHandleBack = handleBackStep;

  function setupAndroidBackNavigation() {
    try {
      history.replaceState({ byjr: 'root' }, '');
      history.pushState({ byjr: 'guard' }, '');
    } catch {}

    window.addEventListener('popstate', () => {
      if (handleBackStep()) {
        pushBackState('guard');
      }
    });
  }

  // -------------------------------------------------------------------------
  // Bootstrap
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // NEARBY OFFLINE MESH (Bluetooth / Wi-Fi Direct / Local Wi-Fi — Zero Internet)
  // -------------------------------------------------------------------------
  function syncProfileToNative(user) {
    try {
      const nb = getNativeBridge();
      if (nb && typeof nb.saveProfile === 'function' && user) {
        nb.saveProfile(JSON.stringify({
          pager_number: user.pager_number || '',
          display_name: user.display_name || 'مستخدم بيجر',
          avatar_color: user.avatar_color || '#0ea5ff',
          is_verified: !!user.is_verified,
        }));
      }
    } catch {}
  }

  function loadNativeProfileFallback() {
    try {
      const nb = window.ByjrNative;
      if (nb && typeof nb.getProfile === 'function') {
        const raw = nb.getProfile();
        if (raw) {
          const p = JSON.parse(raw);
          if (p && p.pager_number) return p;
        }
      }
    } catch {}
    try {
      const cached = localStorage.getItem('pager_cached_user');
      if (cached) return JSON.parse(cached);
    } catch {}
    return null;
  }

  function loadOfflineChats() {
    let data = {};
    try {
      const localRaw = localStorage.getItem('byjr_nearby_chats');
      if (localRaw) data = JSON.parse(localRaw) || {};
    } catch {}
    try {
      if (window.ByjrNative && typeof window.ByjrNative.getOfflineChats === 'function') {
        const natRaw = window.ByjrNative.getOfflineChats();
        if (natRaw) {
          const nat = JSON.parse(natRaw) || {};
          Object.keys(nat).forEach((k) => {
            if (!data[k] || (nat[k] && nat[k].length > (data[k]?.length || 0))) {
              data[k] = nat[k];
            }
          });
        }
      }
    } catch {}
    state.nearbyChats = data;
  }

  function saveOfflineChats() {
    try {
      const serialized = JSON.stringify(state.nearbyChats || {});
      localStorage.setItem('byjr_nearby_chats', serialized);
      const nb = getNativeBridge();
      if (nb && typeof nb.saveOfflineChats === 'function') {
        nb.saveOfflineChats(serialized);
      }
    } catch {}
  }

  function startNearbyMesh() {
    // Nearby offline mesh disabled — app supports normal offline browsing + auto-send queue on reconnect
    state.nearbyActive = false;
    state.nearbyPeers = [];
  }

  function stopNearbyMesh() {
    try {
      const nb = getNativeBridge();
      if (nb && typeof nb.stopNearby === 'function') {
        nb.stopNearby();
      }
    } catch {}
    state.nearbyActive = false;
    state.nearbyPeers = [];
    renderNearbyPanel();
  }

  function renderNearbyPanel() {
    const badge = $('nearbyStatusBadge');
    const btn = $('nearbyToggleBtn');
    const list = $('nearbyPeersList');
    if (!badge || !btn || !list) return;

    const hasNative = !!getNativeBridge();
    badge.classList.toggle('active', state.nearbyActive);
    badge.textContent = state.nearbyActive
      ? (state.nearbyPeers.length ? `متصل (${state.nearbyPeers.length} قريب)` : 'جاري البحث...')
      : 'متوقف';
    btn.textContent = state.nearbyActive ? 'إيقاف' : 'تفعيل';

    if (!state.nearbyActive) {
      list.classList.add('hidden');
      list.innerHTML = '';
      return;
    }

    list.classList.remove('hidden');
    if (!hasNative) {
      list.innerHTML = '<div class="nearby-empty-hint">📡 للتواصل بدون نت عبر البلوتوث و Wi-Fi Direct، حدّث التطبيق من رابط التحميل مرة واحدة</div>';
      return;
    }
    if (!state.nearbyPeers.length) {
      list.innerHTML = '<div class="nearby-empty-hint">🔍 جاري البحث عن القريبين (تأكد من تشغيل البلوتوث أو الاتصال بنفس الواي فاي)</div>';
      return;
    }

    list.innerHTML = '';
    state.nearbyPeers.forEach((peer) => {
      const row = document.createElement('div');
      row.className = 'nearby-peer-row';
      const transportLabel = peer.transport === 'lan' ? '📶 شبكة محلية بدون نت' : '📡 بلوتوث / Wi-Fi Direct';
      row.innerHTML = `
        <div class="nearby-peer-info">
          <div class="avatar" style="width:38px;height:38px;font-size:15px;background:${escapeHtml(peer.avatar_color || '#0ea5ff')};">${escapeHtml((peer.display_name || 'ب').slice(0, 1))}</div>
          <div class="nearby-peer-meta">
            <span class="nearby-peer-name">${escapeHtml(peer.display_name || 'مستخدم بيجر')}</span>
            <span class="nearby-peer-sub">${transportLabel} • <span dir="ltr">${escapeHtml(formatNumber(peer.pager_number))}</span></span>
          </div>
        </div>
        <span class="nearby-chat-pill">مراسلة</span>
      `;
      row.onclick = () => openNearbyChatRoom(peer);
      list.appendChild(row);
    });
  }

  function openNearbyChatRoom(peer) {
    clearInterval(state.chatSyncInterval);
    state.activeConv = {
      id: 'nearby_' + peer.pager_number,
      type: 'nearby',
      is_nearby: true,
      peer_pager: peer.pager_number,
      title: peer.display_name || 'مستخدم قريب',
      subtitle: peer.transport === 'lan' ? '📶 قريب منك • شبكة محلية بدون نت' : '📡 قريب منك • بلوتوث / Wi-Fi Direct',
      avatar_color: peer.avatar_color || '#0ea5ff',
      is_online: true,
    };
    $('chatRoomView').classList.remove('hidden');
    renderAvatar($('chatPeerAvatar'), {
      name: state.activeConv.title,
      color: state.activeConv.avatar_color,
      url: '',
    });
    $('chatPeerName').innerHTML = escapeHtml(state.activeConv.title) + ' <span style="font-size:12px;color:#34d399;">📡</span>';
    $('chatPeerStatus').textContent = state.activeConv.subtitle;
    $('chatAudioCallBtn').classList.add('hidden');
    $('chatVideoCallBtn').classList.add('hidden');
    $('chatBlockToggleBtn').classList.add('hidden');

    const container = $('chatMessagesContainer');
    container.innerHTML = '';
    const hist = state.nearbyChats[peer.pager_number] || [];
    state.messages = hist.slice();
    if (!hist.length) {
      container.innerHTML = '<div class="empty-state"><p>📡 محادثة مباشرة بدون إنترنت مع ' + escapeHtml(peer.display_name) + ' — ابدأ الكتابة الآن!</p></div>';
    } else {
      hist.forEach((m) => appendMessageToUI(m, false));
      container.scrollTop = container.scrollHeight;
    }
  }

  let pendingNearbyQueue = [];

  function flushPendingNearbyQueue() {
    if (!pendingNearbyQueue.length) return;
    const remaining = [];
    for (const item of pendingNearbyQueue) {
      let delivered = false;
      try {
        if (window.ByjrNative && typeof window.ByjrNative.sendNearbyMessage === 'function') {
          delivered = !!window.ByjrNative.sendNearbyMessage(item.targetPager, JSON.stringify(item.msg));
        }
      } catch {}
      if (!delivered) remaining.push(item);
    }
    pendingNearbyQueue = remaining;
  }

  function sendNearbyTextMessage(targetPager, content, convId = null) {
    const me = state.user || loadNativeProfileFallback() || { pager_number: '000000000', display_name: 'مستخدم بيجر' };
    const cleanTarget = String(targetPager || '').replace(/\D/g, '') || String(targetPager || '');
    const msg = {
      id: 'nb_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      sender_id: 0,
      sender_pager: me.pager_number,
      sender_name: me.display_name,
      target_pager: cleanTarget,
      content: content,
      msg_type: 'text',
      created_at: new Date().toISOString(),
      is_mine: true,
      is_nearby: true,
    };

    // Always display immediately in UI and persist locally (never block the user!)
    if (!state.nearbyChats[cleanTarget]) state.nearbyChats[cleanTarget] = [];
    state.nearbyChats[cleanTarget].push(msg);
    saveOfflineChats();

    const container = $('chatMessagesContainer');
    if (container && container.querySelector('.empty-state')) container.innerHTML = '';
    appendMessageToUI(msg, true);

    let sent = false;
    const nb = getNativeBridge();
    if (nb && typeof nb.sendNearbyMessage === 'function') {
      if (!state.nearbyActive) {
        try { nb.startNearby(me.pager_number, me.display_name, me.avatar_color || '#0ea5ff'); state.nearbyActive = true; } catch {}
      }
      sent = !!nb.sendNearbyMessage(cleanTarget, JSON.stringify(msg));
    }
    if (!sent) {
      pendingNearbyQueue.push({ targetPager: cleanTarget, msg, convId });
    }
  }

  function setupNearbyMesh() {
    loadOfflineChats();
    window.__byjrNearbyEvent = (jsonStr) => {
      try {
        const evt = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
        if (!evt) return;
        if (evt.type === 'peers') {
          state.nearbyPeers = Array.isArray(evt.peers) ? evt.peers : [];
          if (typeof evt.active === 'boolean') state.nearbyActive = evt.active;
          if (!navigator.onLine || state.isOfflineShell) renderConversations();
          if (state.nearbyPeers.length) flushPendingNearbyQueue();
        } else if (evt.type === 'message' && evt.message) {
          const m = evt.message;
          const myPager = String(state.user?.pager_number || '').replace(/\D/g, '');
          const targetPager = String(m.target_pager || '').replace(/\D/g, '');
          // Ignore messages addressed specifically to a different nearby user
          if (targetPager && myPager && targetPager !== myPager) return;

          const peerPager = String(m.sender_pager || 'unknown').replace(/\D/g, '') || 'unknown';
          const incoming = {
            id: m.id || ('nb_' + Date.now()),
            sender_id: 0,
            sender_pager: peerPager,
            sender_name: m.sender_name || 'مستخدم قريب',
            content: m.content || '',
            msg_type: 'text',
            created_at: m.created_at || new Date().toISOString(),
            is_mine: false,
            is_nearby: true,
          };
          if (!state.nearbyChats[peerPager]) state.nearbyChats[peerPager] = [];
          if (!state.nearbyChats[peerPager].some((x) => x.id === incoming.id)) {
            state.nearbyChats[peerPager].push(incoming);
            saveOfflineChats();
          }
          const openPeerPager = getConvPeerPager(state.activeConv);
          if (state.activeConv && openPeerPager === peerPager) {
            const container = $('chatMessagesContainer');
            if (container && container.querySelector('.empty-state')) container.innerHTML = '';
            appendMessageToUI(incoming, true);
          } else {
            showToast(`📡 ${incoming.sender_name}: ${incoming.content.slice(0, 40)}`);
          }
        }
      } catch {}
    };

    const toggleBtn = $('nearbyToggleBtn');
    if (toggleBtn) {
      toggleBtn.onclick = () => {
        if (state.nearbyActive) stopNearbyMesh();
        else startNearbyMesh();
      };
    }

    const reconnectBtn = $('reconnectOnlineBtn');
    if (reconnectBtn) {
      reconnectBtn.onclick = () => {
        if (window.ByjrNative && typeof window.ByjrNative.openOnlineApp === 'function') {
          if (window.ByjrNative.isOnline()) {
            window.ByjrNative.openOnlineApp();
          } else {
            showToast('⚠️ لا يوجد اتصال بالإنترنت حالياً — ستُرسل الرسائل المعلقة تلقائياً عند عودة الاتصال');
          }
        } else {
          location.reload();
        }
      };
    }

    renderNearbyPanel();
  }

  let liveUpdateInProgress = false;
  async function checkForLiveUpdate() {
    if (liveUpdateInProgress || !navigator.onLine || liveStreamActive) return;
    // Never interrupt user during an active call, story, or while typing
    const inCall = !!(state.call?.active);
    const storyOpen = $('storyViewerModal') && !$('storyViewerModal').classList.contains('hidden');
    const typingNow = document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA');
    if (inCall || storyOpen || typingNow) return;
    try {
      const resp = await fetch(`${apiBase()}/api/health?t=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      if (data && ((data.version && data.version !== CLIENT_VERSION) || (data.build && data.build !== CLIENT_BUILD))) {
        const targetKey = `${data.version || ''}:${data.build || ''}`;
        try {
          const prevKey = sessionStorage.getItem('byjr_reloaded_build') || '';
          const prevTs = Number(sessionStorage.getItem('byjr_reloaded_ts') || 0);
          if (prevKey === targetKey || (Date.now() - prevTs) < 120000) {
            return; // Anti-loop guard: never reload repeatedly for the same build
          }
          sessionStorage.setItem('byjr_reloaded_build', targetKey);
          sessionStorage.setItem('byjr_reloaded_ts', String(Date.now()));
        } catch {}
        liveUpdateInProgress = true;
        try {
          if ('caches' in window) {
            const keys = await caches.keys();
            // ONLY wipe app shell caches — preserve user's offline saved anime ('byjr-anime-offline-v1')!
            await Promise.all(keys.filter((k) => k !== 'byjr-anime-offline-v1').map((k) => caches.delete(k)));
          }
          if ('serviceWorker' in navigator) {
            const regs = await navigator.serviceWorker.getRegistrations();
            // Update SW in place instead of unregistering so Web Push subscriptions stay active!
            await Promise.all(regs.map((r) => r.update().catch(() => {})));
          }
        } catch {}
        if (state.isOfflineShell && window.ByjrNative && typeof window.ByjrNative.openOnlineApp === 'function') {
          window.ByjrNative.openOnlineApp();
        } else {
          location.replace(`${location.pathname}?b=${encodeURIComponent(data.build || data.version)}&t=${Date.now()}`);
        }
      }
    } catch {}
  }

  // -------------------------------------------------------------------------
  // v2.1.0 PRO FEATURES: Stories, Schedule, Disappearing, Vault, @username/QR, PIN, Sessions, Byjr AI
  // -------------------------------------------------------------------------
  async function loadStories() {
    try {
      const res = await api('/api/stories');
      state.storiesGroups = res.groups || [];
      renderStories();
    } catch {}
  }

  function renderStories() {
    const list = $('storiesList');
    if (!list) return;
    list.innerHTML = '';
    (state.storiesGroups || []).forEach((g) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'story-chip';
      const inner = g.avatar_url
        ? `<img src="${mediaFullUrl(g.avatar_url)}" alt="" />`
        : escapeHtml((g.display_name || 'ب').slice(0, 1));
      btn.innerHTML = `
        <span class="story-ring ${g.has_unseen ? '' : 'seen'}" style="${g.avatar_url ? '' : `background:${escapeHtml(g.avatar_color)}`}">${inner}</span>
        <span class="story-name">${escapeHtml(g.is_mine ? 'حالتي' : g.display_name)}</span>
      `;
      btn.onclick = () => openStoryViewer(g);
      list.appendChild(btn);
    });
  }

  function openCreateStoryModal() {
    openModal(
      'إضافة حالة جديدة (تختفي بعد 24 ساعة)',
      `
      <form id="textStoryForm">
        <div class="form-group">
          <label>اكتب حالتك النصية</label>
          <textarea id="storyTextInput" rows="3" maxlength="500" placeholder="شارك لحظتك مع جهات اتصالك..." style="width:100%;"></textarea>
        </div>
        <div class="form-group">
          <label>لون الخلفية</label>
          <div style="display:flex;gap:8px;">
            ${['#0ea5ff', '#061438', '#10b981', '#8b5cf6', '#f59e0b', '#e11d48'].map((c) => `<button type="button" class="story-bg-pick" data-bg="${c}" style="width:30px;height:30px;border-radius:50%;border:2px solid #fff;background:${c};cursor:pointer;"></button>`).join('')}
          </div>
        </div>
        <button type="submit" class="btn btn-primary btn-block" style="margin-bottom:10px;">نشر الحالة النصية</button>
      </form>
      <div style="border-top:1px solid var(--border);padding-top:10px;display:flex;flex-direction:column;gap:8px;">
        <input id="storyMediaFile" type="file" accept="*/*" class="hidden" />
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <button id="storyPickImgBtn" type="button" class="btn btn-secondary btn-sm"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg> صورة من الاستوديو</button>
          <button id="storyPickVidBtn" type="button" class="btn btn-secondary btn-sm"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="2" y1="7" x2="7" y2="7"/><line x1="2" y1="17" x2="7" y2="17"/><line x1="17" y1="17" x2="22" y2="17"/><line x1="17" y1="7" x2="22" y2="7"/></svg> فيديو من الاستوديو</button>
        </div>
        <button id="storyPickMediaBtn" type="button" class="btn btn-secondary btn-block"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg> تصفح الاستوديو والملفات (كل الصور والفيديوهات)</button>
      </div>
      `
    );
    let chosenBg = '#0ea5ff';
    document.querySelectorAll('.story-bg-pick').forEach((b) => {
      b.onclick = () => { chosenBg = b.dataset.bg; showToast('تم اختيار اللون'); };
    });
    $('textStoryForm').onsubmit = async (e) => {
      e.preventDefault();
      const content = $('storyTextInput').value.trim();
      if (!content) return;
      try {
        await api('/api/stories', { method: 'POST', body: JSON.stringify({ content, bg_color: chosenBg }) });
        closeModal();
        showToast('تم نشر حالتك بنجاح ✨');
        loadStories();
      } catch (err) { showToast(err.message); }
    };
    if ($('storyPickImgBtn')) {
      $('storyPickImgBtn').onclick = () => {
        $('storyMediaFile').setAttribute('accept', 'image/*,.jpg,.jpeg,.png,.webp');
        $('storyMediaFile').click();
      };
    }
    if ($('storyPickVidBtn')) {
      $('storyPickVidBtn').onclick = () => {
        $('storyMediaFile').setAttribute('accept', 'video/*,.mp4,.mov,.mkv,.webm,.3gp');
        $('storyMediaFile').click();
      };
    }
    $('storyPickMediaBtn').onclick = () => {
      $('storyMediaFile').setAttribute('accept', '*/*');
      $('storyMediaFile').click();
    };
    $('storyMediaFile').onchange = async () => {
      const f = $('storyMediaFile').files[0];
      if (!f) return;
      const fd = new FormData();
      fd.append('file', f);
      fd.append('caption', $('storyTextInput')?.value?.trim() || '');
      showToast('جاري رفع الحالة...');
      try {
        await api('/api/stories/media', { method: 'POST', body: fd });
        closeModal();
        showToast('تم نشر الحالة بنجاح ✨');
        loadStories();
      } catch (err) { showToast(err.message); }
    };
  }

  let storyTimer = null;
  function openStoryViewer(group) {
    if (!group || !group.stories || !group.stories.length) return;
    let idx = 0;
    const viewer = $('storyViewerModal');
    const stage = $('storyViewerStage');
    const fill = $('storyProgressFill');
    viewer.classList.remove('hidden');

    const showIndex = () => {
      clearInterval(storyTimer);
      if (idx >= group.stories.length) {
        viewer.classList.add('hidden');
        loadStories();
        return;
      }
      const st = group.stories[idx];
      renderAvatar($('storyViewerAvatar'), { name: group.display_name, color: group.avatar_color, url: group.avatar_url });
      $('storyViewerName').textContent = group.display_name;
      $('storyViewerTime').textContent = formatTime(st.created_at);
      $('storyDeleteBtn').classList.toggle('hidden', !st.is_mine);
      $('storyDeleteBtn').onclick = async () => {
        try {
          await api(`/api/stories/${st.id}`, { method: 'DELETE' });
          clearInterval(storyTimer);
          viewer.classList.add('hidden');
          showToast('تم حذف الحالة');
          loadStories();
        } catch (err) { showToast(err.message); }
      };
      const capHtml = st.content ? `<div class="story-caption-overlay">${escapeHtml(st.content)}</div>` : '';
      if (st.media_type === 'image' && st.media_url) {
        stage.style.background = '#020817';
        stage.innerHTML = `<img src="${mediaFullUrl(st.media_url)}" alt="" />${capHtml}`;
      } else if (st.media_type === 'video' && st.media_url) {
        stage.style.background = '#020817';
        stage.innerHTML = `<video id="storyActiveVideo" src="${mediaFullUrl(st.media_url)}" autoplay playsinline controls preload="auto"></video>${capHtml}`;
        const vEl = $('storyActiveVideo');
        if (vEl) {
          vEl.play().catch(() => {
            vEl.muted = true;
            vEl.play().catch(() => {});
          });
          vEl.onended = () => {
            idx += 1;
            showIndex();
          };
        }
      } else {
        stage.style.background = st.bg_color || '#0ea5ff';
        stage.innerHTML = `<div style="padding:28px;font-size:22px;font-weight:800;text-align:center;line-height:1.6;">${escapeHtml(st.content)}</div>`;
      }
      const reactDock = $('storyReactDock');
      if (st.is_mine && st.views_count !== null) {
        const viewersArr = Array.isArray(st.viewers) ? st.viewers : null;
        $('storyViewsFooter').textContent = viewersArr && viewersArr.length
          ? `👁️ المشاهدات (${st.views_count}): ${viewersArr.slice(0, 6).join('، ')}${viewersArr.length > 6 ? '...' : ''}`
          : `👁️ عدد المشاهدات: ${st.views_count}`;
        $('storyViewsFooter').classList.remove('hidden');
        if (reactDock) reactDock.classList.add('hidden');
      } else {
        $('storyViewsFooter').classList.add('hidden');
        api(`/api/stories/${st.id}/view`, { method: 'POST' }).catch(() => {});
        if (reactDock) {
          reactDock.classList.remove('hidden');
          reactDock.querySelectorAll('.story-em-btn').forEach((eb) => {
            eb.onclick = async (ev) => {
              ev.stopPropagation();
              try {
                await api(`/api/stories/${st.id}/react`, {
                  method: 'POST',
                  body: JSON.stringify({ emoji: eb.dataset.sem }),
                });
                showToast(`تم إرسال إعجابك (${eb.dataset.sem}) لصاحب الحالة ✨`);
              } catch (err) { showToast(err.message); }
            };
          });
          const rForm = $('storyReplyForm');
          const rInp = $('storyReplyInput');
          if (rInp) {
            rInp.value = '';
            rInp.onfocus = () => clearInterval(storyTimer);
          }
          if (rForm) {
            rForm.onsubmit = async (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              const txt = (rInp?.value || '').trim();
              if (!txt) return;
              rInp.value = '';
              try {
                await api(`/api/stories/${st.id}/react`, {
                  method: 'POST',
                  body: JSON.stringify({ reply_text: txt }),
                });
                showToast('تم إرسال رسالتك لصاحب الحالة 💬');
              } catch (err) { showToast(err.message); }
            };
          }
        }
      }
      fill.style.width = '0%';
      const vidEl = document.getElementById('storyActiveVideo');
      if (vidEl) {
        vidEl.muted = false;
        vidEl.play().catch(() => {
          vidEl.muted = true;
          vidEl.play().catch(() => {});
        });
        vidEl.onended = () => { idx++; showIndex(); };
        vidEl.ontimeupdate = () => {
          if (vidEl.duration && isFinite(vidEl.duration)) {
            fill.style.width = `${Math.min(100, (vidEl.currentTime / vidEl.duration) * 100)}%`;
          }
        };
      } else {
        let pct = 0;
        storyTimer = setInterval(() => {
          pct += 4;
          fill.style.width = `${Math.min(100, pct)}%`;
          if (pct >= 100) { idx++; showIndex(); }
        }, 200);
      }
    };

    const closeStoryViewerClean = () => {
      clearInterval(storyTimer);
      const activeV = document.getElementById('storyActiveVideo');
      if (activeV) {
        try { activeV.pause(); activeV.src = ''; activeV.load(); } catch {}
      }
      stage.innerHTML = '';
      viewer.classList.add('hidden');
      loadStories();
    };

    stage.onclick = (e) => {
      if (e && e.target && e.target.tagName === 'VIDEO') return;
      const activeV = document.getElementById('storyActiveVideo');
      if (activeV) { try { activeV.pause(); } catch {} }
      idx++;
      showIndex();
    };
    $('storyCloseBtn').onclick = closeStoryViewerClean;
    showIndex();
  }

  async function openScheduleMsgModal(convId) {
    let existing = [];
    try {
      const res = await api(`/api/conversations/${convId}/scheduled`);
      existing = res.scheduled || [];
    } catch {}
    const listHtml = existing.length
      ? existing.map((s) => `<div style="display:flex;justify-content:space-between;align-items:center;padding:8px;border:1px solid var(--border);border-radius:10px;margin-bottom:6px;">
          <div style="min-width:0;flex:1;"><div style="font-size:13px;font-weight:700;">${escapeHtml(s.content)}</div><div class="muted" style="font-size:11px;" dir="ltr">${escapeHtml(s.send_at)}</div></div>
          <button type="button" class="btn btn-danger btn-sm" data-del-sched="${s.id}">إلغاء</button>
        </div>`).join('')
      : '<p class="muted" style="font-size:12px;">لا توجد رسائل مجدولة حالياً.</p>';

    const defDt = new Date(Date.now() + 10 * 60000);
    const localIso = new Date(defDt.getTime() - defDt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    openModal(
      'جدولة رسالة ⏰',
      `
      <form id="schedMsgForm" style="margin-bottom:14px;">
        <div class="form-group"><label>نص الرسالة</label><textarea id="schedContent" rows="2" style="width:100%;" required placeholder="اكتب الرسالة المجدولة..."></textarea></div>
        <div class="form-group"><label>تاريخ ووقت الإرسال</label><input id="schedTime" type="datetime-local" value="${localIso}" required dir="ltr" /></div>
        <button type="submit" class="btn btn-primary btn-block"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg> حفظ الجدولة</button>
      </form>
      <h4 style="margin-bottom:8px;font-size:13px;">الرسائل المجدولة في هذه المحادثة:</h4>
      <div>${listHtml}</div>
      `
    );
    $('schedMsgForm').onsubmit = async (e) => {
      e.preventDefault();
      const content = $('schedContent').value.trim();
      const dtVal = $('schedTime').value;
      if (!content || !dtVal) return;
      try {
        const isoUtc = new Date(dtVal).toISOString();
        await api(`/api/conversations/${convId}/scheduled`, {
          method: 'POST',
          body: JSON.stringify({ content, send_at: isoUtc }),
        });
        showToast('تمت جدولة الرسالة بنجاح ⏰');
        openScheduleMsgModal(convId);
      } catch (err) { showToast(err.message); }
    };
    document.querySelectorAll('[data-del-sched]').forEach((b) => {
      b.onclick = async () => {
        try {
          await api(`/api/conversations/${convId}/scheduled/${b.dataset.delSched}`, { method: 'DELETE' });
          showToast('تم إلغاء الرسالة المجدولة');
          openScheduleMsgModal(convId);
        } catch (err) { showToast(err.message); }
      };
    });
  }

  function openDisappearModal(convId) {
    openModal(
      'الرسائل ذاتية الاختفاء ⏳',
      `
      <p class="muted" style="font-size:12.5px;margin-bottom:12px;">اختر المدة التي تختفي بعدها الرسائل الجديدة تلقائياً في هذه المحادثة:</p>
      <button type="button" class="btn btn-secondary btn-block" style="margin-bottom:8px;" data-dis="0">إيقاف (لا تختفي)</button>
      <button type="button" class="btn btn-secondary btn-block" style="margin-bottom:8px;" data-dis="86400"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 22h14"/><path d="M5 2h14"/><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22"/><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"/></svg> 24 ساعة</button>
      <button type="button" class="btn btn-secondary btn-block" style="margin-bottom:8px;" data-dis="604800"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 22h14"/><path d="M5 2h14"/><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22"/><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"/></svg> 7 أيام</button>
      <button type="button" class="btn btn-secondary btn-block" data-dis="2592000"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 22h14"/><path d="M5 2h14"/><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22"/><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"/></svg> 30 يوماً</button>
      `
    );
    document.querySelectorAll('[data-dis]').forEach((b) => {
      b.onclick = async () => {
        const sec = Number(b.dataset.dis);
        try {
          await api(`/api/conversations/${convId}/disappear`, { method: 'POST', body: JSON.stringify({ seconds: sec }) });
          closeModal();
          showToast(sec === 0 ? 'تم إيقاف الاختفاء الذاتي' : 'تم تفعيل الرسائل ذاتية الاختفاء ⏳');
        } catch (err) { showToast(err.message); }
      };
    });
  }

  function openUsernameQrModal() {
    const u = state.user || {};
    const uname = u.username || '';
    const qrData = encodeURIComponent(`byjr:${u.pager_number || ''}${uname ? '|@' + uname : ''}`);
    const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${qrData}`;
    openModal(
      'معرّف بيجر (@username) ورمز QR 🪪',
      `
      <div class="center-text" style="margin-bottom:14px;">
        <img src="${qrUrl}" alt="QR" style="width:170px;height:170px;border-radius:14px;background:#fff;padding:8px;margin-bottom:8px;" />
        <div style="font-weight:700;font-size:15px;" dir="ltr">${uname ? '@' + escapeHtml(uname) : formatNumber(u.pager_number || '')}</div>
      </div>
      <form id="usernameForm">
        <div class="form-group">
          <label>اختر معرّفاً فريداً (أحرف إنجليزية وأرقام)</label>
          <input id="usernameInput" type="text" dir="ltr" value="${escapeHtml(uname)}" placeholder="مثال: ahmed_2026" minlength="3" maxlength="24" required />
        </div>
        <button type="submit" class="btn btn-primary btn-block">حفظ المعرّف</button>
      </form>
      `
    );
    $('usernameForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/users/me/username', {
          method: 'POST',
          body: JSON.stringify({ username: $('usernameInput').value.trim() }),
        });
        if (res.user) { state.user = res.user; localStorage.setItem('pager_cached_user', JSON.stringify(res.user)); }
        showToast('تم حفظ معرّف بيجر بنجاح ✓');
        openUsernameQrModal();
      } catch (err) { showToast(err.message); }
    };
  }

  async function openVaultModal() {
    let files = [];
    let totalBytes = 0;
    try {
      const res = await api('/api/vault');
      files = res.files || [];
      totalBytes = res.total_bytes || 0;
    } catch {}
    const mb = (totalBytes / (1024 * 1024)).toFixed(2);
    const itemsHtml = files.length
      ? files.map((f) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px;border:1px solid var(--border);border-radius:10px;margin-bottom:6px;">
          <div style="min-width:0;flex:1;">
            <div style="font-size:13px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(f.file_name)}</div>
            <div class="muted" style="font-size:11px;">📁 ${escapeHtml(f.folder)} • ${(f.file_size / 1024).toFixed(1)} KB</div>
          </div>
          <a href="${mediaFullUrl(f.file_url)}" target="_blank" download="${escapeHtml(f.file_name)}" class="btn btn-secondary btn-sm">⬇️</a>
          <button type="button" class="btn btn-danger btn-sm" data-del-vault="${f.id}"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg></button>
        </div>`).join('')
      : '<p class="muted center-text" style="padding:14px 0;">خزنتك الشخصية فارغة حالياً.</p>';

    openModal(
      'خزنة الملفات الشخصية 🗄️',
      `
      <div class="muted" style="font-size:12px;margin-bottom:10px;">المساحة المستخدمة: ${mb} MB / 100 MB</div>
      <div style="display:flex;gap:8px;margin-bottom:12px;">
        <input id="vaultFolderInput" type="text" value="عام" placeholder="اسم المجلد" style="flex:1;" />
        <input id="vaultFileInput" type="file" class="hidden" />
        <button id="vaultUploadBtn" type="button" class="btn btn-primary btn-sm"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> رفع ملف</button>
      </div>
      <div style="max-height:50vh;overflow-y:auto;">${itemsHtml}</div>
      `
    );
    $('vaultUploadBtn').onclick = () => $('vaultFileInput').click();
    $('vaultFileInput').onchange = async () => {
      const f = $('vaultFileInput').files[0];
      if (!f) return;
      const fd = new FormData();
      fd.append('file', f);
      fd.append('folder', $('vaultFolderInput').value.trim() || 'عام');
      showToast('جاري الحفظ في الخزنة...');
      try {
        await api('/api/vault', { method: 'POST', body: fd });
        showToast('تم حفظ الملف في خزنتك 🗄️');
        openVaultModal();
      } catch (err) { showToast(err.message); }
    };
    document.querySelectorAll('[data-del-vault]').forEach((b) => {
      b.onclick = async () => {
        try {
          await api(`/api/vault/${b.dataset.delVault}`, { method: 'DELETE' });
          showToast('تم حذف الملف من الخزنة');
          openVaultModal();
        } catch (err) { showToast(err.message); }
      };
    });
  }

  function openPinLockModal() {
    const currentPin = localStorage.getItem('byjr_app_pin') || '';
    openModal(
      'قفل التطبيق برمز PIN 🔐',
      `
      <p class="muted" style="font-size:13px;margin-bottom:12px;">الحالة الحالية: <strong>${currentPin ? 'مفعّل 🔒' : 'غير مفعّل'}</strong></p>
      <form id="pinSetupForm">
        <div class="form-group">
          <label>أدخل رمز PIN جديد (4 إلى 6 أرقام)</label>
          <input id="newPinInput" type="password" inputmode="numeric" minlength="4" maxlength="6" placeholder="مثال: 1234" dir="ltr" required />
        </div>
        <button type="submit" class="btn btn-primary btn-block" style="margin-bottom:8px;">حفظ وتفعيل القفل 🔐</button>
      </form>
      ${currentPin ? '<button id="disablePinBtn" type="button" class="btn btn-danger btn-block">إلغاء قفل التطبيق</button>' : ''}
      `
    );
    $('pinSetupForm').onsubmit = (e) => {
      e.preventDefault();
      const p = $('newPinInput').value.trim();
      if (!/^\d{4,6}$/.test(p)) return showToast('يرجى إدخال 4 إلى 6 أرقام فقط');
      localStorage.setItem('byjr_app_pin', p);
      closeModal();
      showToast('تم تفعيل قفل التطبيق برمز PIN 🔐');
    };
    if ($('disablePinBtn')) {
      $('disablePinBtn').onclick = () => {
        localStorage.removeItem('byjr_app_pin');
        closeModal();
        showToast('تم إلغاء قفل التطبيق');
      };
    }
  }

  function checkPinLockOnBoot() {
    const savedPin = localStorage.getItem('byjr_app_pin');
    if (!savedPin) return;
    const ov = $('pinLockOverlay');
    if (!ov) return;
    ov.classList.remove('hidden');
    const tryUnlock = () => {
      if ($('pinUnlockInput').value.trim() === savedPin) {
        $('pinUnlockInput').value = '';
        ov.classList.add('hidden');
      } else {
        showToast('رمز PIN غير صحيح');
        $('pinUnlockInput').value = '';
      }
    };
    $('pinUnlockBtn').onclick = tryUnlock;
    $('pinUnlockInput').onkeydown = (e) => { if (e.key === 'Enter') tryUnlock(); };
  }

  async function openSessionsModal() {
    let sessions = [];
    try {
      const res = await api('/api/sessions');
      sessions = res.sessions || [];
    } catch {}
    const rowsHtml = sessions.length
      ? sessions.map((s) => `<div style="display:flex;justify-content:space-between;align-items:center;padding:9px;border:1px solid var(--border);border-radius:10px;margin-bottom:6px;">
          <div>
            <strong style="font-size:13px;">${s.is_current ? `<svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg> هذا الجهاز (نشط الآن)` : `<svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="2" y1="20" x2="22" y2="20"/></svg> جهاز آخر`}</strong>
            <div class="muted" style="font-size:11px;">منذ: ${formatTime(s.created_at)}</div>
          </div>
          <span style="font-size:11px;color:${s.is_current ? '#34d399' : '#94a3b8'};">${s.is_current ? 'حالي' : 'نشط'}</span>
        </div>`).join('')
      : '<p class="muted">جلسة واحدة نشطة حالياً.</p>';

    openModal(
      'الأجهزة النشطة',
      `
      ${modalHeroSvg('sessions', 'أجهزتك المتصلة بالحساب')}
      <div style="margin-bottom:12px;">${rowsHtml}</div>
      <button id="revokeOthersBtn" type="button" class="btn btn-danger btn-block">إنهاء جميع الجلسات الأخرى</button>
      `
    );
    $('revokeOthersBtn').onclick = async () => {
      try {
        await api('/api/sessions/revoke-others', { method: 'POST' });
        showToast('تم إنهاء جميع الجلسات الأخرى بنجاح 🛡️');
        openSessionsModal();
      } catch (err) { showToast(err.message); }
    };
  }

  function openByjrAiModal(inChat = false) {
    const recentMsgs = inChat && state.messages.length ? state.messages.slice(-20).filter((m) => m.content).map((m) => `${m.sender_name || ''}: ${m.content}`) : [];
    const curDraft = ($('messageInput')?.value || '').trim();
    openModal(
      'مساعد Byjr الذكي (Byjr AI)',
      `
      <div class="modal-hero" style="padding:2px 0 10px;">
        <div class="modal-hero-badge" style="width:54px;height:54px;display:flex;align-items:center;justify-content:center;"><svg class="ui-svg-md" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4"/><line x1="8" y1="16" x2="8.01" y2="16"/><line x1="16" y1="16" x2="16.01" y2="16"/></svg></div>
        <div class="modal-hero-sub">مساعد اختياري آمن — لا يرسل أي رسالة تلقائياً دون موافقتك</div>
      </div>
      ${inChat ? `
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
        <button type="button" class="btn btn-secondary btn-sm" id="aiSumShortBtn"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg> ملخص سريع</button>
        <button type="button" class="btn btn-secondary btn-sm" id="aiSumDetBtn"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> ملخص مفصّل</button>
        <button type="button" class="btn btn-secondary btn-sm" id="aiRepliesBtn"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="9" y1="18" x2="15" y2="18"/><line x1="10" y1="22" x2="14" y2="22"/><path d="M15.09 14c.18-.98.65-1.74 1.41-2.5A4.65 4.65 0 0 0 18 8 6 6 0 0 0 6 8c0 1 .23 2.23 1.5 3.5A4.61 4.61 0 0 1 8.91 14"/></svg> ردود مقترحة</button>
      </div>` : ''}
      <div class="form-group" style="margin-bottom:10px;">
        <textarea id="aiWorkInput" rows="3" style="width:100%;" placeholder="اكتب أو الصق النص هنا لتحسينه، تصحيحه، ترجمته، شرحه أو استخراج المهام...">${escapeHtml(curDraft)}</textarea>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
        <button type="button" class="btn btn-secondary btn-sm" data-ai-act="rewrite" data-ai-tone="formal"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2" ry="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg> رسمي</button>
        <button type="button" class="btn btn-secondary btn-sm" data-ai-act="rewrite" data-ai-tone="friendly"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg> ودّي</button>
        <button type="button" class="btn btn-secondary btn-sm" data-ai-act="rewrite" data-ai-tone="polite"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg> أكثر تهذيباً</button>
        <button type="button" class="btn btn-secondary btn-sm" data-ai-act="rewrite" data-ai-tone="short"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg> مختصر</button>
        <button type="button" class="btn btn-secondary btn-sm" data-ai-act="proofread"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg> تصحيح إملائي</button>
        <button type="button" class="btn btn-secondary btn-sm" data-ai-act="extract"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg> استخراج مهام</button>
        <button type="button" class="btn btn-secondary btn-sm" data-ai-act="explain"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg> شرح نص</button>
        <button type="button" class="btn btn-secondary btn-sm" data-ai-act="translate"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg> ترجمة</button>
      </div>
      <div id="aiResultWrap" class="hidden" style="padding:11px;border-radius:12px;background:rgba(6,182,212,0.12);border:1px solid rgba(34,211,238,0.3);margin-bottom:10px;">
        <div id="aiResultText" style="font-size:13.5px;line-height:1.65;white-space:pre-wrap;"></div>
        <div id="aiSuggestionsWrap" style="margin-top:8px;display:flex;flex-wrap:wrap;gap:6px;"></div>
        <div style="display:flex;gap:8px;margin-top:10px;">
          <button type="button" id="aiCopyResBtn" class="btn btn-secondary btn-sm" style="flex:1;"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> نسخ</button>
          ${inChat ? '<button type="button" id="aiInsertResBtn" class="btn btn-primary btn-sm" style="flex:1;"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg> إدراج في حقل الكتابة</button>' : ''}
        </div>
      </div>
      `
    );

    let lastAiText = '';
    const runAi = async (payload) => {
      const wrap = $('aiResultWrap');
      const outEl = $('aiResultText');
      const sugWrap = $('aiSuggestionsWrap');
      wrap.classList.remove('hidden');
      outEl.textContent = '⏳ جاري المعالجة...';
      sugWrap.innerHTML = '';
      try {
        const res = await api('/api/ai/assist', { method: 'POST', body: JSON.stringify(payload) });
        lastAiText = res.result || '';
        outEl.textContent = res.note ? `${lastAiText}\n\n(${res.note})` : lastAiText;
        if (Array.isArray(res.suggestions) && res.suggestions.length && inChat) {
          sugWrap.innerHTML = res.suggestions.map((sg) => `<button type="button" class="btn btn-primary btn-sm" data-pick-sg="${escapeHtml(sg)}">${escapeHtml(sg)}</button>`).join('');
          sugWrap.querySelectorAll('[data-pick-sg]').forEach((b) => {
            b.onclick = () => {
              if ($('messageInput')) { $('messageInput').value = b.dataset.pickSg; $('messageInput').focus(); }
              closeModal();
            };
          });
        }
      } catch (err) {
        outEl.textContent = `⚠️ ${err.message || 'تعذرت المعالجة'}`;
      }
    };

    if ($('aiSumShortBtn')) $('aiSumShortBtn').onclick = () => runAi({ action: 'summarize', messages: recentMsgs, detail: 'short' });
    if ($('aiSumDetBtn')) $('aiSumDetBtn').onclick = () => runAi({ action: 'summarize', messages: recentMsgs, detail: 'detailed' });
    if ($('aiRepliesBtn')) $('aiRepliesBtn').onclick = () => runAi({ action: 'replies', messages: recentMsgs });

    document.querySelectorAll('[data-ai-act]').forEach((b) => {
      b.onclick = () => {
        const txt = ($('aiWorkInput')?.value || '').trim();
        const act = b.dataset.aiAct;
        const targetLang = /[\u0600-\u06FF]/.test(txt) ? 'en' : 'ar';
        runAi({ action: act, text: txt, messages: recentMsgs, tone: b.dataset.aiTone || 'formal', target_lang: targetLang });
      };
    });
    if ($('aiCopyResBtn')) $('aiCopyResBtn').onclick = () => { if (lastAiText) copyText(lastAiText, 'تم نسخ النص ✓'); };
    if ($('aiInsertResBtn')) $('aiInsertResBtn').onclick = () => {
      if (lastAiText && $('messageInput')) { $('messageInput').value = lastAiText; $('messageInput').focus(); }
      closeModal();
    };
  }

  // Cleanly terminate any active call if window/app closes (prevents orphan ringing sessions)
  window.addEventListener('beforeunload', () => {
    try {
      if (state.call && state.call.active && state.call.peerId) {
        wsSend({ event: 'call_end', target_user_id: state.call.peerId, call_id: state.call.callId });
      }
    } catch {}
  });

  let __appLockTriggered = false;
  function triggerAppLockScreen(msgText) {
    if (state.user && state.user.is_owner) return;
    const ov = $('appLockedOverlay');
    if (!ov) return;
    ov.classList.remove('hidden');
    if ($('appLockedTitle')) $('appLockedTitle').textContent = msgText || 'قام صاحب التطبيق هذا المذهل بإغلاقه';
    if (__appLockTriggered) return;
    __appLockTriggered = true;
    try { if (state.ws) state.ws.close(); } catch {}
    const sub = $('appLockedSub');
    const wrap = $('appLockedTimerWrap');
    const numEl = $('appLockedCountdown');
    const barFill = $('appLockedBarFill');
    if (sub) sub.textContent = 'سيُغلق التطبيق بعد 15 ثانية…';
    if (wrap) wrap.classList.add('hidden');
    // After 5s of displaying the message, show the live 10-second countdown (total = 15 seconds)
    setTimeout(() => {
      if (wrap) wrap.classList.remove('hidden');
      let sec = 10;
      if (numEl) numEl.textContent = String(sec);
      if (barFill) barFill.style.width = '100%';
      const iv = setInterval(() => {
        sec -= 1;
        if (numEl) numEl.textContent = String(Math.max(0, sec));
        if (barFill) barFill.style.width = `${Math.max(0, sec * 10)}%`;
        if (sub) sub.textContent = sec > 0 ? `سيُغلق التطبيق خلال ${sec} ثوانٍ…` : 'تم إغلاق التطبيق';
        if (sec <= 0) {
          clearInterval(iv);
          try { if (window.ByjrNative && typeof window.ByjrNative.closeApp === 'function') window.ByjrNative.closeApp(); } catch {}
          try { window.close(); } catch {}
          try {
            if (ov) {
              ov.innerHTML = '<div class="app-locked-card"><div class="app-locked-icon">🔒</div><h2 class="app-locked-title">تم إغلاق التطبيق</h2><p class="app-locked-sub">قام صاحب التطبيق هذا المذهل بإغلاقه.</p></div>';
            }
          } catch {}
        }
      }, 1000);
    }, 5000);
  }

  async function init() {
    try { localStorage.removeItem('byjr_app_pin'); } catch {}
    // Immediate live app-lock check for non-owner users
    try {
      const hResp = await fetch(`${DEFAULT_CLOUD_SERVER}/api/health?lockcheck=${Date.now()}`, { cache: 'no-store' });
      if (hResp.ok) {
        const hData = await hResp.json().catch(() => ({}));
        if (hData && hData.app_locked) {
          let cachedOwner = false;
          try {
            const cu = JSON.parse(localStorage.getItem('pager_cached_user') || 'null');
            cachedOwner = !!(cu && cu.is_owner);
          } catch {}
          if (!cachedOwner) {
            triggerAppLockScreen(hData.lock_message || 'قام صاحب التطبيق هذا المذهل بإغلاقه');
          }
        }
      }
    } catch {}
    if ($('addStoryBtn')) $('addStoryBtn').onclick = openCreateStoryModal;
    document.querySelectorAll('.cfilter-btn').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('.cfilter-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.contactsFilter = btn.dataset.cfilter || 'byjr';
        if (state.contactsFilter === 'phone' && !state.phoneContacts.length) {
          loadPhoneContacts();
        } else {
          renderContacts();
        }
      };
    });
    window.__byjrPhoneContactsReady = () => loadPhoneContacts();
    // Register Network-First Service Worker so Byjr opens seamlessly WITH or WITHOUT internet
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('/sw.js').then((reg) => {
        try { reg.update(); } catch {}
        if (state.token) ensureWebPushSubscribed(false);
      }).catch(() => {});
      navigator.serviceWorker.addEventListener('message', async (ev) => {
        const msg = ev.data;
        if (msg && msg.type === 'byjr_push_click' && msg.payload) {
          if (msg.payload.type === 'call') {
            try {
              const pc = await api('/api/calls/pending');
              if (pc && pc.call && pc.call.call_id) {
                window.__lastRungCallId = pc.call.call_id;
                handleIncomingCallEvent(pc.call);
              }
            } catch {}
          } else if (msg.payload.conversation_id) {
            const cid = Number(msg.payload.conversation_id);
            const targetConv = (state.conversations || []).find((c) => Number(c.id) === cid);
            if (targetConv) openChatRoom(targetConv);
          }
        }
      });
    }
    const verEl = $('appVersionBadge');
    if (verEl) verEl.textContent = `بيجر • الإصدار ${CLIENT_VERSION}`;
    checkForLiveUpdate();
    setInterval(checkForLiveUpdate, 60000);

    setupAndroidBackNavigation();

    window.addEventListener('online', () => {
      if (state.nearbyActive) stopNearbyMesh();
      if (state.isOfflineShell) {
        if (window.ByjrNative && typeof window.ByjrNative.openOnlineApp === 'function') {
          window.ByjrNative.openOnlineApp();
        }
      } else {
        renderConversations();
        if (state.token) {
          if (state.user && state.user.early_access && !window.__byjrGoldEarlyTimer) {
      // Gold VIP Early-Access: checks for new updates every 10s so Gold users get updates before everyone else!
      window.__byjrGoldEarlyTimer = setInterval(() => {
        if (navigator.onLine) checkForLiveUpdate();
      }, 10000);
    }
    connectWebSocket();
          if (state.activeConv && !state.activeConv.is_nearby) syncNewMessagesIncremental();
        }
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        checkForLiveUpdate();
        if (state.token && !state.isOfflineShell) {
          if (!state.ws || state.ws.readyState !== WebSocket.OPEN) connectWebSocket();
          if (state.activeConv && !state.activeConv.is_nearby) syncNewMessagesIncremental();
        }
      }
    });
    window.addEventListener('offline', () => {
      // Automatically and silently activate nearby P2P ONLY when user turns off internet!
      if (!state.nearbyActive && getNativeBridge()) {
        startNearbyMesh();
      }
      renderConversations();
    });
    document.addEventListener('click', closeAllDropdowns);
    $('modalCloseBtn').onclick = closeModal;
    $('dynamicModal').onclick = (e) => {
      if (e.target === $('dynamicModal')) closeModal();
    };

    setupAuthUI();
    setupGlobalAudioPlayer();
    setupTabs();
    setupChatsActions();
    setupNearbyMesh();
    setupChannelsTab();
    setupChatRoom();
    setupDialer();
    setupContactsTab();
    setupSettingsTab();
    setupXTab();
    // Native app feel: block browser right-click context menu on UI chrome
    document.addEventListener('contextmenu', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') e.preventDefault();
    });
    setupCallControls();

    // If booted offline, open full Byjr UI immediately with cached data — AND auto-escape to cloud if Render is actually reachable!
    if (state.isOfflineShell || !navigator.onLine) {
      if (state.isOfflineShell && window.ByjrNative && typeof window.ByjrNative.openOnlineApp === 'function') {
        fetch(`${DEFAULT_CLOUD_SERVER}/api/health?t=${Date.now()}`, { cache: 'no-store' })
          .then((r) => { if (r.ok) window.ByjrNative.openOnlineApp(); })
          .catch(() => {});
      }
      const savedProf = loadNativeProfileFallback() || {
        pager_number: String(Math.floor(200000000 + Math.random() * 700000000)),
        display_name: 'مستخدم بيجر',
        avatar_color: '#0ea5ff',
      };
      state.user = savedProf;
      $('authScreen').classList.add('hidden');
      $('appShell').classList.remove('hidden');
      renderSettingsProfileHeader();
      try {
        state.conversations = JSON.parse(localStorage.getItem('byjr_cache_convs') || '[]');
        state.contacts = JSON.parse(localStorage.getItem('byjr_cache_contacts') || '[]');
        state.channels = JSON.parse(localStorage.getItem('byjr_cache_channels') || '[]');
        renderConversations();
        renderContacts();
        renderChannels();
      } catch {}
      startNearbyMesh();
      return;
    }

    if (state.token) {
      // Instant zero-black-screen restore of cached profile, chats, contacts & channels BEFORE network fetch!
      const cached = localStorage.getItem('pager_cached_user');
      if (cached) {
        try {
          state.user = JSON.parse(cached);
          applyUserSettings(state.user.settings);
          document.documentElement.classList.add('byjr-logged-in');
          $('authScreen').classList.add('hidden');
          $('appShell').classList.remove('hidden');
          renderSettingsProfileHeader();
          state.conversations = JSON.parse(localStorage.getItem('byjr_cache_convs') || '[]');
          state.contacts = JSON.parse(localStorage.getItem('byjr_cache_contacts') || '[]');
          state.channels = JSON.parse(localStorage.getItem('byjr_cache_channels') || '[]');
          renderConversations();
          renderContacts();
          renderChannels();
        } catch {}
      }
      try {
        const res = await api('/api/auth/me');
        state.user = res.user;
        applyUserSettings(res.user.settings);
        await enterApp();
      } catch (err) {
        const restored = await tryRestoreSessionOnServer();
        if (restored) {
          applyUserSettings(state.user.settings);
          await enterApp();
        } else if (!state.user) {
          handleLogout(false);
        } else {
          showToast(state.lang === 'en' ? 'Reconnecting to Byjr server...' : 'جاري إعادة الاتصال بخادم بيجر...');
          if (state.user && state.user.early_access && !window.__byjrGoldEarlyTimer) {
      // Gold VIP Early-Access: checks for new updates every 10s so Gold users get updates before everyone else!
      window.__byjrGoldEarlyTimer = setInterval(() => {
        if (navigator.onLine) checkForLiveUpdate();
      }, 10000);
    }
    connectWebSocket();
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // BYJR X — SOCIAL & BREAKING NEWS FEED TAB
  // -------------------------------------------------------------------------
  const xState = {
    tab: 'for_you',
    category: 'all',
    q: '',
    hashtag: '',
    authorId: 0,
    authorLabel: '',
    offset: 0,
    posts: [],
    hasMore: false,
    pendingFile: null,
    searchTimer: null,
  };

  function formatXContent(text) {
    let safe = escapeHtml(text || '');
    safe = safe.replace(/(#[\w\u0600-\u06FF_]{2,32})/g, '<span class="x-hashtag" data-tag="$1">$1</span>');
    return safe;
  }

  function formatXRelativeTime(iso) {
    if (!iso) return '';
    try {
      const diffSec = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
      if (diffSec < 60) return 'الآن';
      const mins = Math.floor(diffSec / 60);
      if (mins < 60) return `منذ ${mins} د`;
      const hrs = Math.floor(mins / 60);
      if (hrs < 24) return `منذ ${hrs} س`;
      const days = Math.floor(hrs / 24);
      return `منذ ${days} ي`;
    } catch { return ''; }
  }

  function setupXTab() {
    document.querySelectorAll('.x-subtab').forEach((btn) => {
      btn.onclick = () => {
        xState.tab = btn.dataset.xtab;
        document.querySelectorAll('.x-subtab').forEach((b) => b.classList.toggle('active', b === btn));
        const isTrend = xState.tab === 'trending';
        $('xTrendingBox').classList.toggle('hidden', !isTrend);
        $('xFeedList').classList.toggle('hidden', isTrend);
        $('xComposerBox').classList.toggle('hidden', isTrend || xState.tab === 'bookmarks');
        if ($('xCatsBar')) $('xCatsBar').classList.toggle('hidden', isTrend);
        if (isTrend) loadXTrending();
        else loadXFeed(true);
      };
    });

    document.querySelectorAll('.x-cat-pill').forEach((pill) => {
      pill.onclick = () => {
        xState.category = pill.dataset.xcat;
        document.querySelectorAll('.x-cat-pill').forEach((p) => p.classList.toggle('active', p === pill));
        loadXFeed(true);
      };
    });

    const sInput = $('xSearchInput');
    if (sInput) {
      sInput.oninput = () => {
        clearTimeout(xState.searchTimer);
        xState.searchTimer = setTimeout(() => {
          xState.q = sInput.value.trim();
          if (xState.tab === 'trending') {
            xState.tab = 'for_you';
            document.querySelectorAll('.x-subtab').forEach((b) => b.classList.toggle('active', b.dataset.xtab === 'for_you'));
            $('xTrendingBox').classList.add('hidden');
            $('xFeedList').classList.remove('hidden');
            if ($('xCatsBar')) $('xCatsBar').classList.remove('hidden');
          }
          loadXFeed(true);
        }, 320);
      };
    }

    if ($('xClearFilterBtn')) {
      $('xClearFilterBtn').onclick = () => {
        xState.hashtag = '';
        xState.authorId = 0;
        xState.authorLabel = '';
        updateXFilterBar();
        loadXFeed(true);
      };
    }

    if ($('xRefreshBtn')) {
      $('xRefreshBtn').onclick = async () => {
        showToast('🔄 جاري تحديث أحدث المنشورات...');
        try { await api('/api/x/sync', { method: 'POST' }); } catch {}
        await loadXFeed(true, true);
        showToast('تم تحديث المنشورات ✓');
      };
    }

    const mediaInput = $('xMediaInput');
    if ($('xAttachBtn')) $('xAttachBtn').onclick = () => mediaInput && mediaInput.click();
    if (mediaInput) {
      mediaInput.onchange = () => {
        const f = mediaInput.files[0];
        mediaInput.value = '';
        if (!f) return;
        xState.pendingFile = f;
        const wrap = $('xComposerMediaPreview');
        const url = URL.createObjectURL(f);
        const isVid = (f.type || '').startsWith('video/');
        wrap.innerHTML = `
          ${isVid ? `<video src="${url}" controls playsinline></video>` : `<img src="${url}" alt="preview" />`}
          <button id="xRemoveMediaBtn" type="button" class="btn btn-danger btn-sm" style="position:absolute;top:8px;left:8px;">✕ إزالة</button>
        `;
        wrap.classList.remove('hidden');
        $('xRemoveMediaBtn').onclick = () => {
          xState.pendingFile = null;
          wrap.innerHTML = '';
          wrap.classList.add('hidden');
        };
      };
    }

    if ($('xPublishBtn')) {
      $('xPublishBtn').onclick = async () => {
        const txt = ($('xPostInput')?.value || '').trim();
        if (!txt && !xState.pendingFile) {
          showToast('اكتب منشوراً أو أرفق صورة/فيديو أولاً');
          return;
        }
        const btn = $('xPublishBtn');
        btn.disabled = true;
        btn.textContent = '⏳ جاري النشر...';
        try {
          const fd = new FormData();
          fd.append('content', txt);
          fd.append('category', $('xPostCatSelect')?.value || 'general');
          if (xState.pendingFile) fd.append('file', xState.pendingFile);
          const res = await api('/api/x/posts', { method: 'POST', body: fd });
          $('xPostInput').value = '';
          xState.pendingFile = null;
          $('xComposerMediaPreview').innerHTML = '';
          $('xComposerMediaPreview').classList.add('hidden');
          if (res && res.post) {
            xState.posts.unshift(res.post);
            renderXFeed();
          } else {
            await loadXFeed(true);
          }
          showToast('تم نشر منشورك على بيجر 𝕏 ✓');
        } catch (err) {
          showToast(err.message || 'تعذّر النشر');
        } finally {
          btn.disabled = false;
          btn.textContent = 'نشر 𝕏';
        }
      };
    }

    if ($('xLoadMoreBtn')) {
      $('xLoadMoreBtn').onclick = () => loadXFeed(false);
    }

    // Native Pull-to-Refresh gesture (سحب بالإصبع للأسفل في تبويب المنشورات)
    const tabXEl = $('tabX');
    const pullBar = $('xPullRefreshBar');
    if (tabXEl && pullBar) {
      let startY = 0;
      let pulling = false;
      let triggered = false;
      tabXEl.addEventListener('touchstart', (e) => {
        if (tabXEl.scrollTop <= 2 && e.touches.length === 1) {
          startY = e.touches[0].clientY;
          pulling = true;
          triggered = false;
        } else {
          pulling = false;
        }
      }, { passive: true });
      tabXEl.addEventListener('touchmove', (e) => {
        if (!pulling || e.touches.length !== 1) return;
        const dy = e.touches[0].clientY - startY;
        if (dy > 18 && tabXEl.scrollTop <= 2) {
          pullBar.classList.add('visible');
          if (dy >= 68) {
            triggered = true;
            pullBar.textContent = '🔄 اترك للتحديث وجلب منشورات جديدة...';
          } else {
            triggered = false;
            pullBar.textContent = '↓ اسحب للأسفل لتحديث المنشورات';
          }
        }
      }, { passive: true });
      tabXEl.addEventListener('touchend', async () => {
        if (!pulling) return;
        pulling = false;
        if (triggered) {
          pullBar.textContent = '⏳ جاري تحديث المنشورات...';
          try { await api('/api/x/sync', { method: 'POST' }); } catch {}
          await loadXFeed(true, true);
          pullBar.textContent = '✓ تم التحديث';
          setTimeout(() => {
            pullBar.classList.remove('visible');
            pullBar.textContent = '↓ اسحب للأسفل لتحديث المنشورات';
          }, 550);
        } else {
          pullBar.classList.remove('visible');
        }
      });
    }
  }

  function updateXFilterBar() {
    const bar = $('xActiveFilterBar');
    if (!bar) return;
    if (xState.hashtag) {
      $('xActiveFilterLabel').textContent = `تصفية حسب الهاشتاق: ${xState.hashtag}`;
      bar.classList.remove('hidden');
    } else if (xState.authorId > 0) {
      $('xActiveFilterLabel').textContent = `منشورات: ${xState.authorLabel}`;
      bar.classList.remove('hidden');
    } else {
      bar.classList.add('hidden');
    }
  }

  async function loadXFeed(reset = true, freshSeed = false) {
    if (state.user && $('xComposerAvatar')) {
      renderAvatar($('xComposerAvatar'), { name: state.user.display_name, color: state.user.avatar_color, url: state.user.avatar_url });
    }
    const prevIds = (freshSeed && Array.isArray(xState.posts) && xState.posts.length)
      ? xState.posts.slice(0, 25).map((p) => p.id).join(',')
      : '';
    if (reset) {
      xState.offset = 0;
      if (freshSeed || !xState.seed) xState.seed = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    }
    const params = new URLSearchParams({
      tab: xState.tab === 'trending' ? 'for_you' : xState.tab,
      category: 'all',
      q: xState.q,
      hashtag: xState.hashtag,
      author_id: String(xState.authorId || 0),
      seed: xState.seed || '',
      exclude: prevIds,
      limit: '30',
      offset: String(xState.offset),
    });
    const listEl = $('xFeedList');
    if (reset && listEl && !xState.posts.length) {
      listEl.innerHTML = '<div style="text-align:center;padding:28px;color:var(--muted);font-size:13px;">⏳ جاري تحميل المنشورات...</div>';
    }
    try {
      const res = await api(`/api/x/feed?${params.toString()}`);
      const incoming = res.posts || [];
      if (reset) xState.posts = incoming;
      else xState.posts = xState.posts.concat(incoming);
      xState.offset = xState.posts.length;
      xState.hasMore = !!res.has_more;
      renderXFeed();
    } catch (err) {
      setTimeout(async () => {
        try {
          const res2 = await api(`/api/x/feed?${params.toString()}`);
          xState.posts = res2.posts || [];
          xState.offset = xState.posts.length;
          xState.hasMore = !!res2.has_more;
          renderXFeed();
        } catch (err2) {
          showToast(err2.message || 'تعذّر تحميل المنشورات');
        }
      }, 1400);
    }
  }

  async function loadXTrending() {
    const box = $('xTrendingBox');
    if (!box) return;
    box.innerHTML = '<div style="text-align:center;padding:24px;color:var(--muted);">جاري تحميل الترند...</div>';
    try {
      const res = await api('/api/x/trending');
      const trends = res.trends || [];
      if (!trends.length) {
        box.innerHTML = '<div style="text-align:center;padding:24px;color:var(--muted);">لا توجد هاشتاقات رائجة بعد — شارك أول #هاشتاق!</div>';
        return;
      }
      box.innerHTML = trends.map((tr, idx) => `
        <div class="x-trend-item" data-trend-tag="${escapeHtml(tr.tag)}">
          <div>
            <div style="font-size:11px;color:var(--muted);">#${idx + 1} • رائج في بيجر 𝕏</div>
            <div style="font-weight:800;font-size:15px;color:#38bdf8;margin-top:2px;">${escapeHtml(tr.tag)}</div>
          </div>
          <span style="font-size:12px;color:var(--muted);font-weight:700;">${tr.count} منشور</span>
        </div>
      `).join('');
      box.querySelectorAll('.x-trend-item').forEach((el) => {
        el.onclick = () => {
          xState.hashtag = el.dataset.trendTag;
          xState.tab = 'for_you';
          document.querySelectorAll('.x-subtab').forEach((b) => b.classList.toggle('active', b.dataset.xtab === 'for_you'));
          $('xTrendingBox').classList.add('hidden');
          $('xFeedList').classList.remove('hidden');
          $('xComposerBox').classList.remove('hidden');
          if ($('xCatsBar')) $('xCatsBar').classList.remove('hidden');
          updateXFilterBar();
          loadXFeed(true);
        };
      });
    } catch (err) {
      box.innerHTML = `<div style="text-align:center;padding:20px;color:#f87171;">${escapeHtml(err.message)}</div>`;
    }
  }

  function renderXFeed() {
    const list = $('xFeedList');
    const empty = $('xEmptyState');
    const moreBtn = $('xLoadMoreBtn');
    if (!list) return;
    if (!xState.posts.length) {
      list.innerHTML = '';
      if (empty) empty.classList.remove('hidden');
      if (moreBtn) moreBtn.classList.add('hidden');
      return;
    }
    if (empty) empty.classList.add('hidden');
    if (moreBtn) moreBtn.classList.toggle('hidden', !xState.hasMore);

    list.innerHTML = '';
    if (window._xDwellObserver) {
      try { window._xDwellObserver.disconnect(); } catch {}
    }
    const _seenDwell = (window._xSeenDwell = window._xSeenDwell || new Set());
    const _dwellTimers = new Map();
    if (typeof IntersectionObserver !== 'undefined') {
      window._xDwellObserver = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          const pid = Number(en.target.dataset.xPostId || 0);
          if (!pid || _seenDwell.has(pid)) return;
          if (en.isIntersecting) {
            if (!_dwellTimers.has(pid)) {
              _dwellTimers.set(pid, setTimeout(() => {
                _seenDwell.add(pid);
                _dwellTimers.delete(pid);
                api('/api/x/engage', { method: 'POST', body: JSON.stringify({ post_id: pid, action: 'dwell' }) }).catch(() => {});
              }, 2500));
            }
          } else if (_dwellTimers.has(pid)) {
            clearTimeout(_dwellTimers.get(pid));
            _dwellTimers.delete(pid);
          }
        });
      }, { threshold: 0.65 });
    }
    xState.posts.forEach((rawPost) => {
      const isRepost = !!rawPost.repost_of;
      const post = isRepost ? rawPost.repost_of : rawPost;
      const a = post.author || {};
      const canDelete = state.user && (rawPost.author?.id === state.user.id || state.user.is_owner);
      const canFollow = state.user && !a.is_external && a.id > 0 && a.id !== state.user.id;

      const card = document.createElement('article');
      card.className = 'x-card';
      card.dataset.xPostId = String(post.id);
      const mediaUrl = post.media_url
        ? (post.media_url.startsWith('yt:') || post.media_url.startsWith('http') ? post.media_url : `${apiBase()}${post.media_url}`)
        : '';

      card.innerHTML = `
        ${isRepost ? `<div class="x-repost-banner">🔁 أعاد ${escapeHtml(rawPost.author?.display_name || 'مستخدم')} النشر</div>` : ''}
        <div class="x-card-head">
          <div class="avatar sm x-av-slot" style="cursor:pointer;"></div>
          <div class="x-card-meta">
            <div class="x-card-name-row">
              <span class="x-card-name" style="cursor:pointer;">${escapeHtml(a.display_name || 'بيجر')}</span>
              ${verifiedBadgeHtml(a.is_verified, a.verified_badge)}
              <span class="x-card-handle">${escapeHtml(a.handle || '')}</span>
              <span class="x-card-time">· ${formatXRelativeTime(post.created_at)}</span>
            </div>
          </div>
          ${canFollow ? `<button type="button" class="x-follow-btn ${a.is_following ? 'following' : ''}">${a.is_following ? 'متابَع ✓' : 'متابعة'}</button>` : ''}
          ${canDelete ? `<button type="button" class="icon-btn x-del-btn" title="حذف المنشور"><svg class="tab-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg></button>` : ''}
        </div>
        ${post.content ? `<div class="x-card-body">${formatXContent(post.content)}</div>` : ''}
        ${mediaUrl ? `
          <div class="x-card-media" style="${post.media_type === 'audio' ? 'background:rgba(14,165,255,0.1);padding:10px;' : ''}">
            ${post.media_type === 'youtube' && mediaUrl.startsWith('yt:')
              ? `<div class="ch-video-poster x-yt-poster" data-yt-id="${escapeHtml(mediaUrl.slice(3))}" style="min-height:210px;background:#000 url('https://i.ytimg.com/vi/${escapeHtml(mediaUrl.slice(3))}/hqdefault.jpg') center/cover no-repeat;"><div class="ch-video-play-circle">▶</div><div style="font-weight:800;font-size:12px;color:#fff;background:rgba(0,0,0,0.65);padding:3px 10px;border-radius:999px;">فيديو HD • اضغط للتشغيل</div></div>`
              : post.media_type === 'video'
              ? `<div class="ch-video-poster x-vid-poster" data-play-vid-src="${escapeHtml(mediaUrl)}" style="min-height:185px;"><div class="ch-video-play-circle">▶</div><div style="font-weight:700;font-size:12.5px;color:#e0f2fe;">اضغط لتشغيل الفيديو</div></div>`
              : post.media_type === 'audio'
              ? `<audio src="${escapeHtml(mediaUrl)}" controls preload="none" style="width:100%;"></audio>`
              : `<img src="${escapeHtml(mediaUrl)}" loading="lazy" alt="post media" />`}
          </div>
        ` : ''}
        <div class="x-actions">
          <button type="button" class="x-action-btn x-reply-btn">
            <svg class="tab-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            <span>${post.replies_count || 0}</span>
          </button>
          <button type="button" class="x-action-btn x-repost-btn ${post.reposted_by_me ? 'reposted' : ''}">
            <svg class="tab-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>
            <span>${post.reposts_count || 0}</span>
          </button>
          <button type="button" class="x-action-btn x-like-btn ${post.liked_by_me ? 'liked' : ''}">
            <svg class="tab-svg" viewBox="0 0 24 24" fill="${post.liked_by_me ? '#f43f5e' : 'none'}" stroke="${post.liked_by_me ? '#f43f5e' : 'currentColor'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
            <span>${post.likes_count || 0}</span>
          </button>
          <span class="x-action-btn" style="cursor:default;">
            <svg class="tab-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
            <span>${post.views_count || 1}</span>
          </span>
          <button type="button" class="x-action-btn x-bm-btn ${post.bookmarked_by_me ? 'bookmarked' : ''}" title="حفظ">
            <svg class="tab-svg" viewBox="0 0 24 24" fill="${post.bookmarked_by_me ? '#38bdf8' : 'none'}" stroke="${post.bookmarked_by_me ? '#38bdf8' : 'currentColor'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
          </button>
          <button type="button" class="x-action-btn x-share-btn" title="مشاركة">↗️</button>
        </div>
        ${Array.isArray(post.recent_replies) && post.recent_replies.length ? `
          <div class="x-inline-comments" style="margin-top:8px;padding:8px 10px;border-radius:12px;background:rgba(255,255,255,0.035);border:1px solid rgba(56,189,248,0.14);cursor:pointer;">
            ${post.recent_replies.map((rr) => `
              <div style="font-size:12.5px;line-height:1.5;margin-bottom:4px;">
                <strong style="color:#7dd3fc;">${escapeHtml(rr.author?.display_name || '')}:</strong>
                <span>${escapeHtml((rr.content || '').slice(0, 140))}</span>
              </div>
            `).join('')}
            <div style="font-size:11.5px;color:#38bdf8;font-weight:700;margin-top:2px;">💬 عرض جميع التعليقات (${post.replies_count || post.recent_replies.length}) أو إضافة تعليق...</div>
          </div>
        ` : ''}
      `;

      renderAvatar(card.querySelector('.x-av-slot'), {
        name: a.display_name || 'X',
        color: a.avatar_color || '#0ea5ff',
        url: a.avatar_url || '',
      });

      // Open full X-Style Account Profile when tapping avatar, name, or @handle of ANY publisher!
      const openAuthorProfile = (e) => {
        if (e) e.stopPropagation();
        openXAccountProfile(a);
      };
      card.querySelector('.x-av-slot').onclick = openAuthorProfile;
      card.querySelector('.x-card-name').onclick = openAuthorProfile;
      const hEl = card.querySelector('.x-card-handle');
      if (hEl) { hEl.style.cursor = 'pointer'; hEl.onclick = openAuthorProfile; }

      // Hashtag click filter
      card.querySelectorAll('.x-hashtag').forEach((tagEl) => {
        tagEl.onclick = (e) => {
          e.stopPropagation();
          xState.hashtag = tagEl.dataset.tag;
          xState.authorId = 0;
          updateXFilterBar();
          loadXFeed(true);
        };
      });

      // Follow button
      const fBtn = card.querySelector('.x-follow-btn');
      if (fBtn) {
        fBtn.onclick = async () => {
          try {
            const res = await api(`/api/x/follow/${a.id}`, { method: 'POST' });
            a.is_following = res.following;
            fBtn.classList.toggle('following', res.following);
            fBtn.textContent = res.following ? 'متابَع ✓' : 'متابعة';
            showToast(res.following ? `أصبحت تتابع ${a.display_name} ✓` : `تم إلغاء متابعة ${a.display_name}`);
          } catch (err) { showToast(err.message); }
        };
      }

      // Delete button
      const dBtn = card.querySelector('.x-del-btn');
      if (dBtn) {
        dBtn.onclick = async () => {
          if (!confirm('هل تريد حذف هذا المنشور؟')) return;
          try {
            await api(`/api/x/posts/${rawPost.id}`, { method: 'DELETE' });
            xState.posts = xState.posts.filter((p) => p.id !== rawPost.id);
            renderXFeed();
            showToast('تم حذف المنشور ✓');
          } catch (err) { showToast(err.message); }
        };
      }

      // Like button
      const lBtn = card.querySelector('.x-like-btn');
      lBtn.onclick = async () => {
        try {
          const res = await api(`/api/x/posts/${post.id}/like`, { method: 'POST' });
          post.liked_by_me = res.liked;
          post.likes_count = res.likes_count;
          lBtn.classList.toggle('liked', res.liked);
          lBtn.innerHTML = `${res.liked ? '❤️' : '🤍'} <span>${res.likes_count}</span>`;
        } catch (err) { showToast(err.message); }
      };

      // Repost button
      const rpBtn = card.querySelector('.x-repost-btn');
      rpBtn.onclick = async () => {
        try {
          const res = await api(`/api/x/posts/${post.id}/repost`, { method: 'POST' });
          post.reposted_by_me = res.reposted;
          post.reposts_count = res.reposts_count;
          rpBtn.classList.toggle('reposted', res.reposted);
          rpBtn.innerHTML = `🔁 <span>${res.reposts_count}</span>`;
          showToast(res.reposted ? 'تمت إعادة النشر 🔁' : 'تم إلغاء إعادة النشر');
        } catch (err) { showToast(err.message); }
      };

      // Bookmark button
      const bmBtn = card.querySelector('.x-bm-btn');
      bmBtn.onclick = async () => {
        try {
          const res = await api(`/api/x/posts/${post.id}/bookmark`, { method: 'POST' });
          post.bookmarked_by_me = res.bookmarked;
          bmBtn.classList.toggle('bookmarked', res.bookmarked);
          bmBtn.textContent = res.bookmarked ? '🔖' : '📑';
          showToast(res.bookmarked ? 'تم الحفظ في المحفوظات 🔖' : 'تمت الإزالة من المحفوظات');
        } catch (err) { showToast(err.message); }
      };

      // Reply button & inline comments preview
      card.querySelector('.x-reply-btn').onclick = () => openXRepliesModal(post);
      const inlineCmt = card.querySelector('.x-inline-comments');
      if (inlineCmt) inlineCmt.onclick = () => openXRepliesModal(post);

      // Share button
      card.querySelector('.x-share-btn').onclick = () => {
        const shareTxt = `${a.display_name} (${a.handle}):\n${post.content || ''}\n— عبر تطبيق بيجر 𝕏`;
        copyText(shareTxt, 'تم نسخ المنشور للمشاركة ✓');
      };

      // On-demand lightweight YouTube HD embed inside X cards
      const xYtPoster = card.querySelector('.x-yt-poster');
      if (xYtPoster) {
        xYtPoster.onclick = (e) => {
          e.stopPropagation();
          const vid = xYtPoster.dataset.ytId;
          api('/api/x/engage', { method: 'POST', body: JSON.stringify({ post_id: post.id, action: 'media_open' }) }).catch(() => {});
          const ifr = document.createElement('iframe');
          ifr.src = `https://www.youtube.com/embed/${encodeURIComponent(vid)}?autoplay=1&rel=0`;
          ifr.style.width = '100%';
          ifr.style.height = '240px';
          ifr.style.border = '0';
          ifr.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen';
          ifr.allowFullscreen = true;
          xYtPoster.replaceWith(ifr);
        };
      }

      // On-demand lightweight video playback inside X cards
      const xVidPoster = card.querySelector('.x-vid-poster');
      if (xVidPoster) {
        xVidPoster.onclick = (e) => {
          e.stopPropagation();
          api('/api/x/engage', { method: 'POST', body: JSON.stringify({ post_id: post.id, action: 'media_open' }) }).catch(() => {});
          const vEl = document.createElement('video');
          vEl.src = xVidPoster.dataset.playVidSrc;
          vEl.controls = true;
          vEl.playsInline = true;
          vEl.autoplay = true;
          vEl.preload = 'auto';
          vEl.style.width = '100%';
          vEl.style.maxHeight = '360px';
          xVidPoster.replaceWith(vEl);
          vEl.play().catch(() => {});
        };
      }

      // Full HD Lightbox for photos + engagement signal
      const imgEl = card.querySelector('.x-card-media img');
      if (imgEl) {
        imgEl.onclick = () => {
          api('/api/x/engage', { method: 'POST', body: JSON.stringify({ post_id: post.id, action: 'media_open' }) }).catch(() => {});
          openModal(
            a.display_name || 'معاينة الصورة (HD)',
            `<div style="text-align:center;"><img src="${escapeHtml(mediaUrl)}" style="max-width:100%;max-height:75vh;border-radius:12px;object-fit:contain;" /></div>`
          );
        };
      }

      if (window._xDwellObserver) {
        try { window._xDwellObserver.observe(card); } catch {}
      }

      list.appendChild(card);
    });
  }

  let _xProfCurrent = null;
  async function openXAccountProfile(author, mediaOnly = false) {
    if (!author) return;
    _xProfCurrent = author;
    const view = $('xAccountProfileView');
    if (!view) return;
    view.classList.remove('hidden');
    if ($('xProfBackBtn')) $('xProfBackBtn').onclick = () => view.classList.add('hidden');

    document.querySelectorAll('.x-prof-tab').forEach((tb) => {
      tb.classList.toggle('active', (tb.dataset.xptab === 'media') === !!mediaOnly);
      tb.onclick = () => openXAccountProfile(_xProfCurrent, tb.dataset.xptab === 'media');
    });

    const listEl = $('xProfPostsList');
    if (listEl) listEl.innerHTML = '<div style="text-align:center;padding:28px;color:var(--muted);">⏳ جاري فتح صفحة الحساب...</div>';

    try {
      const qs = new URLSearchParams({
        user_id: String(!author.is_external && author.id > 0 ? author.id : 0),
        handle: author.handle || '',
        name: author.display_name || '',
        media_only: mediaOnly ? '1' : '0',
      });
      const res = await api(`/api/x/profile?${qs.toString()}`);
      const p = res.profile || author;
      $('xProfTopTitle').innerHTML = escapeHtml(p.display_name || '') + verifiedBadgeHtml(p.is_verified, p.verified_badge);
      $('xProfTopSub').textContent = `${p.posts_count || 0} منشور`;
      renderAvatar($('xProfAvatar'), { name: p.display_name || 'X', color: p.avatar_color || '#06b6d4', url: p.avatar_url || '' });
      $('xProfName').innerHTML = escapeHtml(p.display_name || '') + verifiedBadgeHtml(p.is_verified, p.verified_badge);
      $('xProfHandle').textContent = p.handle || '';
      $('xProfBio').textContent = p.bio || '';
      $('xProfPostsCnt').textContent = String(p.posts_count || 0);
      $('xProfFollowersCnt').textContent = String(p.followers_count || 0);
      $('xProfFollowingCnt').textContent = String(p.following_count || 0);
      if ($('xProfFollowingWrap')) $('xProfFollowingWrap').classList.toggle('hidden', !!p.is_external);

      const fBtn = $('xProfFollowBtn');
      const canFollow = state.user && !p.is_external && p.id > 0 && p.id !== state.user.id;
      if (fBtn) {
        fBtn.classList.toggle('hidden', !canFollow);
        if (canFollow) {
          fBtn.classList.toggle('following', !!p.is_following);
          fBtn.textContent = p.is_following ? 'متابَع ✓' : 'متابعة';
          fBtn.onclick = async () => {
            try {
              const r = await api(`/api/x/follow/${p.id}`, { method: 'POST' });
              p.is_following = r.following;
              fBtn.classList.toggle('following', r.following);
              fBtn.textContent = r.following ? 'متابَع ✓' : 'متابعة';
              $('xProfFollowersCnt').textContent = String(r.followers_count || 0);
              showToast(r.following ? `أصبحت تتابع ${p.display_name} ✓` : `تم إلغاء متابعة ${p.display_name}`);
            } catch (err) { showToast(err.message); }
          };
        }
      }

      const posts = res.posts || [];
      if (!posts.length) {
        listEl.innerHTML = `<div style="text-align:center;padding:34px;color:var(--muted);">${mediaOnly ? 'لا توجد صور أو فيديوهات لهذا الحساب' : 'لا توجد منشورات بعد'}</div>`;
        return;
      }
      listEl.innerHTML = '';
      posts.forEach((post) => {
        const a = post.author || p;
        const mUrl = post.media_url ? (post.media_url.startsWith('http') ? post.media_url : `${apiBase()}${post.media_url}`) : '';
        const card = document.createElement('article');
        card.className = 'x-card';
        card.innerHTML = `
          <div class="x-card-head">
            <div class="avatar sm x-av-slot"></div>
            <div class="x-card-meta">
              <div class="x-card-name-row">
                <span class="x-card-name">${escapeHtml(a.display_name || '')}</span>
                ${verifiedBadgeHtml(a.is_verified, a.verified_badge)}
                <span class="x-card-time">· ${formatXRelativeTime(post.created_at)}</span>
              </div>
            </div>
          </div>
          ${post.content ? `<div class="x-card-body">${formatXContent(post.content)}</div>` : ''}
          ${mUrl ? `
            <div class="x-card-media" style="${post.media_type === 'audio' ? 'background:rgba(6,182,212,0.1);padding:10px;' : ''}">
              ${post.media_type === 'video'
                ? `<div class="ch-video-poster x-vid-poster" data-play-vid-src="${escapeHtml(mUrl)}" style="min-height:185px;"><div class="ch-video-play-circle">▶</div><div style="font-weight:700;font-size:12.5px;color:#e0f2fe;">اضغط لتشغيل الفيديو</div></div>`
                : post.media_type === 'audio'
                ? `<audio src="${escapeHtml(mUrl)}" controls preload="none" style="width:100%;"></audio>`
                : `<img src="${escapeHtml(mUrl)}" loading="lazy" alt="" />`}
            </div>
          ` : ''}
          <div class="x-actions">
            <button type="button" class="x-action-btn x-reply-btn">💬 <span>${post.replies_count || 0}</span></button>
            <button type="button" class="x-action-btn x-repost-btn ${post.reposted_by_me ? 'reposted' : ''}">🔁 <span>${post.reposts_count || 0}</span></button>
            <button type="button" class="x-action-btn x-like-btn ${post.liked_by_me ? 'liked' : ''}">${post.liked_by_me ? '❤️' : '🤍'} <span>${post.likes_count || 0}</span></button>
            <span class="x-action-btn" style="cursor:default;">👁️ <span>${post.views_count || 1}</span></span>
          </div>
        `;
        renderAvatar(card.querySelector('.x-av-slot'), { name: a.display_name || 'X', color: a.avatar_color || '#06b6d4', url: a.avatar_url || '' });
        const vp = card.querySelector('.x-vid-poster');
        if (vp) {
          vp.onclick = (e) => {
            e.stopPropagation();
            const vEl = document.createElement('video');
            vEl.src = vp.dataset.playVidSrc;
            vEl.controls = true; vEl.playsInline = true; vEl.autoplay = true;
            vEl.style.width = '100%'; vEl.style.maxHeight = '360px';
            vp.replaceWith(vEl);
            vEl.play().catch(() => {});
          };
        }
        const im = card.querySelector('.x-card-media img');
        if (im) im.onclick = () => openModal(a.display_name || 'HD', `<div style="text-align:center;"><img src="${escapeHtml(mUrl)}" style="max-width:100%;max-height:75vh;border-radius:12px;" /></div>`);
        card.querySelector('.x-reply-btn').onclick = () => openXRepliesModal(post);
        const lb = card.querySelector('.x-like-btn');
        lb.onclick = async () => {
          try {
            const r = await api(`/api/x/posts/${post.id}/like`, { method: 'POST' });
            lb.classList.toggle('liked', r.liked);
            lb.innerHTML = `${r.liked ? '❤️' : '🤍'} <span>${r.likes_count}</span>`;
          } catch {}
        };
        const rpb = card.querySelector('.x-repost-btn');
        rpb.onclick = async () => {
          try {
            const r = await api(`/api/x/posts/${post.id}/repost`, { method: 'POST' });
            rpb.classList.toggle('reposted', r.reposted);
            rpb.innerHTML = `🔁 <span>${r.reposts_count}</span>`;
          } catch {}
        };
        listEl.appendChild(card);
      });
    } catch (err) {
      if (listEl) listEl.innerHTML = `<div style="text-align:center;padding:28px;color:#f87171;">${escapeHtml(err.message || 'تعذّر فتح الحساب')}</div>`;
    }
  }

  async function openXRepliesModal(post) {
    openModal(
      `💬 الردود (${post.replies_count || 0})`,
      `
      <div style="padding:10px;border-radius:12px;background:rgba(255,255,255,0.04);margin-bottom:12px;font-size:13px;line-height:1.6;">
        <div style="font-weight:800;margin-bottom:4px;">${escapeHtml(post.author?.display_name || '')} <span style="font-weight:400;color:var(--muted);">${escapeHtml(post.author?.handle || '')}</span></div>
        <div>${escapeHtml(post.content || '')}</div>
      </div>
      <div id="xRepliesList" style="max-height:260px;overflow-y:auto;margin-bottom:12px;">
        <div style="text-align:center;color:var(--muted);padding:12px;">جاري تحميل الردود...</div>
      </div>
      <form id="xReplyForm" style="display:flex;gap:8px;">
        <input id="xReplyInput" type="text" placeholder="اكتب ردك هنا..." required maxlength="800" style="flex:1;" />
        <button type="submit" class="btn btn-primary btn-sm">رد</button>
      </form>
      `
    );

    const loadReplies = async () => {
      try {
        const res = await api(`/api/x/posts/${post.id}/replies`);
        const reps = res.replies || [];
        const box = $('xRepliesList');
        if (!box) return;
        if (!reps.length) {
          box.innerHTML = '<div style="text-align:center;color:var(--muted);padding:14px;">لا توجد ردود بعد — كن أول من يرد!</div>';
          return;
        }
        box.innerHTML = reps.map((r) => `
          <div style="padding:9px 10px;border-bottom:1px solid var(--border);font-size:13px;">
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;">
              <strong>${escapeHtml(r.author?.display_name || '')}</strong>
              ${verifiedBadgeHtml(r.author?.is_verified, r.author?.verified_badge)}
              <span style="font-size:11px;color:var(--muted);">${formatXRelativeTime(r.created_at)}</span>
            </div>
            <div style="line-height:1.55;">${formatXContent(r.content)}</div>
          </div>
        `).join('');
      } catch (err) {
        if ($('xRepliesList')) $('xRepliesList').innerHTML = `<div style="color:#f87171;">${escapeHtml(err.message)}</div>`;
      }
    };
    loadReplies();

    $('xReplyForm').onsubmit = async (e) => {
      e.preventDefault();
      const val = $('xReplyInput').value.trim();
      if (!val) return;
      try {
        const fd = new FormData();
        fd.append('content', val);
        fd.append('reply_to_id', String(post.id));
        await api('/api/x/posts', { method: 'POST', body: fd });
        $('xReplyInput').value = '';
        post.replies_count = (post.replies_count || 0) + 1;
        await loadReplies();
        renderXFeed();
      } catch (err) { showToast(err.message); }
    };
  }

  // =========================================================================
  // OWNER-ONLY BYJR CONTENT / ANIME CINEMA HUB («المحتوى»)
  // =========================================================================
  const contentState = { tab: 'home', version: '', genre: '', q: '', bound: false, activeDetail: null, playingEpId: null, progressMap: {} };
  const _animePreviewUrlCache = new Map();

  async function _getAnimePreviewVideoUrl(animeId, preloadedEps = null) {
    if (_animePreviewUrlCache.has(animeId)) return _animePreviewUrlCache.get(animeId);
    try {
      let eps = preloadedEps;
      if (!eps) {
        const d = await api(`/api/content/items/${animeId}`);
        eps = d && d.episodes ? d.episodes : [];
      }
      const first = eps.find((e) => e && e.video_url);
      const url = first ? resolveAnimeStreamUrl(first.video_url) : '';
      _animePreviewUrlCache.set(animeId, url);
      return url;
    } catch {
      return '';
    }
  }

  function _toNativeTrailerUrl(rawUrl) {
    const s = String(rawUrl || '');
    if (!s) return '';
    if (s.includes('/stream/')) {
      return resolveAnimeStreamUrl(s).replace('/stream/', '/trailer/');
    }
    return resolveAnimeStreamUrl(s);
  }

  function _mountHoverTrailerOnContainer(container, getAnimeInfo, opts = {}) {
    if (!container || container.dataset.hoverTrailerBound) return;
    container.dataset.hoverTrailerBound = '1';
    let hoverTimer = null;
    let activeLayer = null;
    let sceneTimer = null;
    let loopTimer = null;
    let activeToken = 0;

    const stopTrailer = () => {
      activeToken += 1;
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
      if (sceneTimer) { clearInterval(sceneTimer); sceneTimer = null; }
      if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
      if (opts.onActiveChange) opts.onActiveChange(false);
      if (activeLayer) {
        activeLayer.classList.remove('is-visible');
        const dead = activeLayer;
        activeLayer = null;
        setTimeout(() => {
          try {
            const v = dead.querySelector('video');
            if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
            dead.remove();
          } catch {}
        }, 380);
      }
    };

    const startSceneMontage = (wrap, info) => {
      const pool = [...new Set([
        ...(Array.isArray(info.scenes) ? info.scenes : []),
        info.banner_url,
        info.poster_url,
      ].filter(Boolean))];
      if (!pool.length) return;
      let idx = 0;
      const kb = document.createElement('div');
      kb.className = 'cr-hover-trailer-kenburns';
      kb.style.backgroundImage = `url('${pool[0]}')`;
      wrap.appendChild(kb);
      requestAnimationFrame(() => requestAnimationFrame(() => wrap.classList.add('is-visible')));
      if (pool.length > 1) {
        sceneTimer = setInterval(() => {
          if (activeLayer !== wrap) return;
          idx = (idx + 1) % pool.length;
          kb.style.backgroundImage = `url('${pool[idx]}')`;
        }, 3200);
      }
    };

    const startTrailer = async (force = false) => {
      if (activeLayer) return;
      if (!force && !container.matches(':hover')) return;
      const info = getAnimeInfo();
      if (!info || !info.id) return;
      const myToken = ++activeToken;
      const mountTarget = opts.getMountTarget ? opts.getMountTarget() : container;
      if (!mountTarget) return;

      const wrap = document.createElement('div');
      wrap.className = 'cr-hover-trailer-wrap';
      mountTarget.insertBefore(wrap, mountTarget.firstChild);
      activeLayer = wrap;

      // 1) HIGHEST PRIORITY: Real official native MP4 trailer hosted directly inside Byjr!
      const officialNativeTrailer = String(info.trailer_url || '').trim();
      const hasOfficialMp4 = officialNativeTrailer && /\.mp4(\?|$)/i.test(officialNativeTrailer);
      let rawUrl = '';
      let isOfficialFullTrailer = false;
      if (hasOfficialMp4) {
        rawUrl = officialNativeTrailer;
        isOfficialFullTrailer = true;
      } else if (Array.isArray(info.episodes) && info.episodes.length) {
        const firstEp = info.episodes.find((e) => e && e.video_url);
        if (firstEp) rawUrl = firstEp.video_url;
      } else {
        rawUrl = await _getAnimePreviewVideoUrl(info.id, null);
      }
      if (myToken !== activeToken || activeLayer !== wrap) return;

      if (!rawUrl) {
        startSceneMontage(wrap, info);
        if (opts.onActiveChange) opts.onActiveChange(true);
        return;
      }

      const isBridgeClip = !isOfficialFullTrailer && rawUrl.includes('/stream/');
      const videoSrc = isOfficialFullTrailer ? mediaFullUrl(rawUrl) : _toNativeTrailerUrl(rawUrl);
      const vid = document.createElement('video');
      vid.className = 'cr-hover-trailer-video';
      vid.muted = false;
      vid.volume = 0.85;
      vid.loop = true;
      vid.playsInline = true;
      vid.preload = 'auto';
      vid.setAttribute('playsinline', '');
      vid.src = videoSrc;
      wrap.appendChild(vid);

      // Show smooth montage fallback ONLY for non-official previews if slow to buffer
      let showedVideo = false;
      const fallbackTimer = isOfficialFullTrailer ? null : setTimeout(() => {
        if (!showedVideo && activeLayer === wrap) {
          startSceneMontage(wrap, info);
        }
      }, 650);

      const startAt = (isOfficialFullTrailer || isBridgeClip) ? 0 : (info.item_type === 'movie' ? 420 : 210);
      const onPlaySuccess = () => {
        if (activeLayer !== wrap) return;
        showedVideo = true;
        if (fallbackTimer) clearTimeout(fallbackTimer);
        if (sceneTimer) { clearInterval(sceneTimer); sceneTimer = null; }
        const kb = wrap.querySelector('.cr-hover-trailer-kenburns');
        if (kb) kb.remove();
        wrap.classList.add('is-visible');
        vid.classList.add('is-visible');
        if (opts.onActiveChange) opts.onActiveChange(true);
        if (!isOfficialFullTrailer && !isBridgeClip) {
          loopTimer = setInterval(() => {
            if (activeLayer !== wrap) return;
            if (vid.currentTime >= startAt + 20) {
              try { vid.currentTime = startAt; } catch {}
            }
          }, 900);
        }
      };

      vid.addEventListener('loadedmetadata', () => {
        if (activeLayer !== wrap) return;
        if (!isOfficialFullTrailer && !isBridgeClip && startAt > 0 && (vid.duration || 0) > startAt + 25) {
          try { vid.currentTime = startAt; } catch {}
        }
        // Try WITH SOUND first; if browser blocks unmuted autoplay before first click, fall back smoothly to muted
        vid.muted = false;
        vid.play().then(onPlaySuccess).catch(() => {
          if (activeLayer !== wrap) return;
          vid.muted = true;
          vid.play().then(onPlaySuccess).catch(() => {});
        });
      }, { once: true });

      vid.onerror = () => {
        if (activeLayer !== wrap) return;
        if (fallbackTimer) clearTimeout(fallbackTimer);
        try { vid.remove(); } catch {}
        if (!wrap.querySelector('.cr-hover-trailer-kenburns')) {
          startSceneMontage(wrap, info);
          if (opts.onActiveChange) opts.onActiveChange(true);
        }
      };
    };

    container._startOfficialTrailer = () => startTrailer(true);
    container._stopOfficialTrailer = stopTrailer;

    container.addEventListener('mouseenter', () => {
      if (hoverTimer) clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => startTrailer(false), 1100);
    });
    container.addEventListener('mouseleave', () => stopTrailer());
    container.addEventListener('click', (ev) => {
      if (!ev.target.closest('.cr-trailer-pill')) stopTrailer();
    });
  }

  function attachHeroHoverTrailer(heroEl, getActiveSlideItem) {
    _mountHoverTrailerOnContainer(heroEl, getActiveSlideItem, {
      getMountTarget: () => heroEl.querySelector('.cr-hero-slide.active'),
      onActiveChange: (isActive) => {
        if (isActive) heroEl.dataset.hoverPreviewActive = '1';
        else delete heroEl.dataset.hoverPreviewActive;
      },
    });
  }

  function attachDetailHoverTrailer(heroEl, item, eps = null) {
    _mountHoverTrailerOnContainer(heroEl, () => ({ ...item, episodes: eps }));
  }

  function getPrimaryAnimeGenre(item) {
    const hay = `${item.title || ''} ${item.title_en || ''}`.toLowerCase();
    // Strict 1-to-1 primary genre per anime (zero mixing between shelves!)
    if (/re:zero/.test(hay)) return 'isekai';
    if (/berserk|seven deadly sins|nanatsu/.test(hay)) return 'fantasy';
    if (/death note|detective conan|conan|monster|tomodachi/.test(hay)) return 'mystery';
    if (/kaiju|parasyte|fool night/.test(hay)) return 'scifi';
    if (/one-punch|mashle|sakamoto|dan da dan|mob psycho/.test(hay)) return 'comedy';
    if (/solo leveling|wind breaker|vinland/.test(hay)) return 'action';
    if (/jujutsu|dragon ball|attack on titan|fire force|hell's paradise|gachiakuta|black clover|bleach|blue exorcist|demon slayer|one piece/.test(hay)) return 'shonen';
    const cat = String(item.category || '').toLowerCase();
    if (/isekai|إيسيكاي/.test(cat)) return 'isekai';
    if (/fantasy|فانتازيا/.test(cat)) return 'fantasy';
    if (/mystery|thriller|غموض/.test(cat)) return 'mystery';
    if (/sci-fi|خيال علمي/.test(cat)) return 'scifi';
    if (/comedy|كوميديا/.test(cat)) return 'comedy';
    if (/shonen|شونين/.test(cat)) return 'shonen';
    return 'action';
  }

  function matchAnimeGenre(item, g) {
    if (!g) return true;
    if (g === 'new2025' || g === 'new2026') return Number(item.year || 0) >= 2026;
    return getPrimaryAnimeGenre(item) === g;
  }

  function bindContentHubEvents() {
    if (contentState.bound) return;
    contentState.bound = true;
    document.querySelectorAll('.cinema-pill').forEach((btn) => {
      btn.onclick = () => {
        contentState.tab = btn.dataset.ctab || 'home';
        document.querySelectorAll('.cinema-pill').forEach((b) => b.classList.toggle('active', b === btn));
        loadContentHub();
      };
    });
    document.querySelectorAll('.cinema-ver-pill').forEach((btn) => {
      btn.onclick = () => {
        contentState.version = btn.dataset.cver || '';
        document.querySelectorAll('.cinema-ver-pill').forEach((b) => b.classList.toggle('active', b === btn));
        loadContentHub();
      };
    });
    document.querySelectorAll('.cinema-genre-pill').forEach((btn) => {
      btn.onclick = () => {
        contentState.genre = btn.dataset.cgenre || '';
        document.querySelectorAll('.cinema-genre-pill').forEach((b) => b.classList.toggle('active', b === btn));
        loadContentHub();
      };
    });
    document.querySelectorAll('.cinema-see-all').forEach((btn) => {
      btn.onclick = () => {
        const target = btn.dataset.jumpCtab || 'anime';
        contentState.tab = target;
        document.querySelectorAll('.cinema-pill').forEach((b) => b.classList.toggle('active', b.dataset.ctab === target));
        loadContentHub();
      };
    });
    let csTimer = null;
    if ($('contentSearchInput')) {
      $('contentSearchInput').oninput = () => {
        clearTimeout(csTimer);
        csTimer = setTimeout(() => {
          contentState.q = ($('contentSearchInput').value || '').trim();
          loadContentHub();
        }, 280);
      };
    }
    if ($('contentAddAnimeBtn')) $('contentAddAnimeBtn').onclick = () => openAddAnimeModal();
    if ($('contentDetailBackBtn')) {
      $('contentDetailBackBtn').onclick = () => {
        const v = $('contentDetailBody')?.querySelector('video');
        if (v) { try { v.pause(); } catch {} }
        $('contentDetailView')?.classList.add('hidden');
        loadContentHub();
      };
    }
  }

  function animeLogoClass(title) {
    const low = String(title || '').toLowerCase();
    if (low.includes('jujutsu')) return 'anime-logo-jjk';
    if (low.includes('dan da dan')) return 'anime-logo-dandadan';
    if (low.includes('sakamoto')) return 'anime-logo-sakamoto';
    if (low.includes('mashle')) return 'anime-logo-mashle';
    if (low.includes('dragon ball')) return 'anime-logo-dbs';
    return 'anime-logo-default';
  }

  function renderCinemaCardHtml(item) {
    const poster = item.poster_url || '/assets/logo.jpg?v=2.4.1';
    const enTitle = item.title_en || item.title;
    const prog = contentState.progressMap[item.id];
    const progPct = prog && prog.duration_sec > 0 ? Math.min(100, Math.round((prog.position_sec / prog.duration_sec) * 100)) : 0;
    const epCount = Number(item.episodes_count || 0);
    const verSummary = [item.has_sub ? 'مترجم' : '', item.has_dub ? 'مدبلج' : ''].filter(Boolean).join(' • ');
    return `
      <div class="cinema-card" data-anime-id="${item.id}">
        <div class="cinema-poster" style="background-image:url('${escapeHtml(poster)}');">
          <span class="cinema-rating">★ ${Number(item.rating || 8.5).toFixed(1)}</span>
          ${epCount > 0 ? `<span class="cinema-ep-badge">${epCount} حلقة</span>` : ''}
          ${progPct > 2 ? `<div class="cinema-card-prog"><div class="cinema-card-prog-fill" style="width:${progPct}%;"></div></div>` : ''}
          <div class="cinema-card-hover">
            <div class="cinema-hover-title" dir="ltr">${escapeHtml(enTitle)}</div>
            <div class="cinema-hover-meta">
              <span>★ ${Number(item.rating || 8.5).toFixed(1)}</span>
              <span>•</span>
              <span>${epCount > 0 ? `${epCount} حلقة` : 'قريباً'}</span>
            </div>
            <p class="cinema-hover-syn">${escapeHtml(item.synopsis || item.category || '')}</p>
            <div class="cinema-hover-actions">
              <span class="cinema-hover-ico play" title="مشاهدة">▶</span>
              <span class="cinema-hover-ico" title="المفضلة">🔖</span>
              <span class="cinema-hover-ico" title="التفاصيل">+</span>
            </div>
          </div>
        </div>
        <div class="cinema-card-info">
          <div class="cinema-card-title" dir="ltr" style="text-align:right;">${escapeHtml(enTitle)}</div>
          <div class="cinema-card-tags">
            ${item.has_sub ? '<span class="cinema-tag-sub">مترجم</span>' : ''}
            ${item.has_dub ? '<span class="cinema-tag-dub">مدبلج</span>' : ''}
            ${!verSummary ? '<span class="cinema-tag-sub">مترجم</span>' : ''}
          </div>
        </div>
      </div>
    `;
  }

  async function loadContentHub() {
    if (!canAccessContentHub()) return;
    const isOwner = !!(state.user && state.user.is_owner);
    if ($('contentAddAnimeBtn')) {
      $('contentAddAnimeBtn').classList.toggle('hidden', !isOwner);
      $('contentAddAnimeBtn').style.display = isOwner ? '' : 'none';
    }
    bindContentHubEvents();
    const params = new URLSearchParams();
    if (contentState.q) params.set('q', contentState.q);
    if (contentState.tab === 'anime' || contentState.tab === 'movie') params.set('item_type', contentState.tab);
    if (contentState.tab === 'favorites') params.set('favorites_only', 'true');
    if (contentState.version) params.set('version', contentState.version);

    try {
      const data = await api(`/api/content/home?${params.toString()}`);
      if (data && data.tunnel_base && /^https:\/\//.test(data.tunnel_base)) {
        ANIME_TUNNEL_BASE = String(data.tunnel_base).replace(/\/+$/, '');
      }
      contentState.progressMap = {};
      (data.continue_watching || []).forEach((cw) => { contentState.progressMap[cw.anime_id] = cw; });

      const allItems = (data.items || []).filter((it) => matchAnimeGenre(it, contentState.genre));
      const isFiltered = !!(contentState.q || contentState.tab !== 'home' || contentState.version || contentState.genre);
      $('contentHomeSections')?.classList.toggle('hidden', isFiltered);
      $('contentFilteredGrid')?.classList.toggle('hidden', !isFiltered);

      if (isFiltered) {
        const grid = $('contentFilteredGrid');
        if (grid) {
          grid.innerHTML = allItems.length
            ? allItems.map(renderCinemaCardHtml).join('')
            : '<p class="muted" style="grid-column:1/-1;text-align:center;padding:32px;">لا توجد نتائج مطابقة لهذا التصنيف حالياً.</p>';
          grid.querySelectorAll('.cinema-card').forEach((el) => {
            el.onclick = () => openContentDetail(Number(el.dataset.animeId));
          });
        }
        return;
      }

      // Silky 60fps GPU-Crossfade Hero Carousel: 1 crisp HD banner per 2025-2026 / upcoming anime (NO choppy flicker!)
      const hero = $('contentHero');
      const allAnimePool = data.anime || data.items || [];
      // Prioritize anime that have REAL official hosted MP4 trailers first in the Hero Carousel!
      const withOfficialTrailer = allAnimePool
        .filter((x) => x && /\.mp4(\?|$)/i.test(String(x.trailer_url || '')) && (x.banner_url || x.poster_url))
        .sort((a, b) => (b.year || 0) - (a.year || 0) || (b.rating || 0) - (a.rating || 0));
      const newAndUpcoming = allAnimePool
        .filter((x) => Number(x.year || 0) >= 2026 && (x.banner_url || x.poster_url))
        .sort((a, b) => (b.year || 0) - (a.year || 0) || (b.rating || 0) - (a.rating || 0));
      const seenHeroBase = new Set();
      const featList = [];
      for (const it of [...withOfficialTrailer, ...newAndUpcoming, ...(data.featured_list || [])]) {
        const baseKey = String(it.title || '').toLowerCase();
        if (seenHeroBase.has(baseKey)) continue;
        seenHeroBase.add(baseKey);
        featList.push(it);
        if (featList.length >= 6) break;
      }
      if (hero && featList.length) {
        let hIdx = 0;
        if (window._cinemaHeroTimer) clearInterval(window._cinemaHeroTimer);
        if (window._cinemaSceneTimer) clearInterval(window._cinemaSceneTimer);

        hero.innerHTML = `
          <div class="cr-hero-slides">
            ${featList.map((f, i) => {
              const enName = f.title_en || f.title;
              const imgUrl = f.banner_url || f.poster_url;
              const verText = [f.has_sub ? 'مترجم عربي' : '', f.has_dub ? 'مدبلج عربي' : ''].filter(Boolean).join(' • ') || 'مترجم عربي';
              const ctaLabel = f.episodes_count > 0 ? 'ابدأ المشاهدة ح1' : 'قريباً • عرض التفاصيل';
              return `
                <div class="cr-hero-slide ${i === 0 ? 'active' : ''}" data-slide-idx="${i}" data-anime-id="${f.id}">
                  <div class="cinema-hero-bg" style="background-image:url('${escapeHtml(imgUrl)}');"></div>
                  <div class="cinema-hero-grad"></div>
                  <div class="cinema-hero-content">
                    <div class="cinema-hero-logo-box">
                      ${f.logo_url
                        ? `<img class="cr-hero-official-logo${/rezero/i.test(f.logo_url) ? ' cr-logo-white-glow' : ''}" src="${escapeHtml(f.logo_url)}" alt="${escapeHtml(enName)}" />`
                        : `<h2 class="cinema-hero-title-clean" dir="ltr" style="text-align:right;">${escapeHtml(enName)}</h2>`}
                    </div>
                    <div class="cinema-hero-meta-row">
                      <span class="cinema-age-badge">${Number(f.year || 2025) >= 2025 ? f.year : 'قريباً'}</span>
                      <span>${escapeHtml(verText)}</span>
                      <span>•</span>
                      <span>${escapeHtml(f.category || 'شونين')}</span>
                      <span>•</span>
                      <span style="color:#fde047;">★ ${Number(f.rating || 9.0).toFixed(1)}</span>
                    </div>
                    <p class="cinema-hero-desc">${escapeHtml(f.synopsis || f.category)}</p>
                    <div class="cinema-hero-actions">
                      <button type="button" class="cinema-cta-play" data-hplay="${f.id}">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 3 20 12 6 21 6 3"/></svg>
                        <span>${ctaLabel}</span>
                      </button>
                      <button type="button" class="cinema-cta-bm ${f.is_favorite ? 'active' : ''}" data-hfav="${f.id}" title="حفظ في المفضلة">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="${f.is_favorite ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
                      </button>
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
          ${featList.length > 1 ? '<button type="button" class="cinema-hero-arrow prev" data-hnav="-1">‹</button><button type="button" class="cinema-hero-arrow next" data-hnav="1">›</button>' : ''}
          ${featList.length > 1 ? `<div class="cinema-hero-dots">${featList.map((_, i) => `<button type="button" class="cinema-hero-dot ${i === 0 ? 'active' : ''}" data-hdot="${i}"></button>`).join('')}</div>` : ''}
        `;

        const setHeroSlide = (nextIdx) => {
          hIdx = ((nextIdx % featList.length) + featList.length) % featList.length;
          hero.querySelectorAll('.cr-hero-slide').forEach((s, i) => s.classList.toggle('active', i === hIdx));
          hero.querySelectorAll('.cinema-hero-dot').forEach((d, i) => d.classList.toggle('active', i === hIdx));
        };

        hero.onclick = async (ev) => {
          const nav = ev.target.closest('[data-hnav]');
          if (nav) {
            ev.stopPropagation();
            setHeroSlide(hIdx + Number(nav.dataset.hnav));
            return;
          }
          const dot = ev.target.closest('[data-hdot]');
          if (dot) {
            ev.stopPropagation();
            setHeroSlide(Number(dot.dataset.hdot));
            return;
          }
          const favBtn = ev.target.closest('[data-hfav]');
          if (favBtn) {
            ev.stopPropagation();
            const fid = Number(favBtn.dataset.hfav);
            const r = await api(`/api/content/items/${fid}/favorite`, { method: 'POST' });
            favBtn.classList.toggle('active', !!r.is_favorite);
            showToast(r.is_favorite ? 'تمت الإضافة للمفضلة' : 'تمت الإزالة من المفضلة');
            return;
          }
          const cur = featList[hIdx];
          if (cur) openContentDetail(cur.id);
        };

        if (featList.length > 1) {
          window._cinemaHeroTimer = setInterval(() => {
            if (state.activeTab === 'content' && !hero.dataset.hoverPreviewActive) {
              setHeroSlide(hIdx + 1);
            }
          }, 5500);
        }
        // Hover Video Trailer Preview on Hero Carousel slides (1.3s hover -> muted looping preview clip)
        attachHeroHoverTrailer(hero, () => featList[hIdx]);
      }

      // Organized Multi-Shelf Home Page (Crunchyroll / Netflix style)
      const shelvesBox = $('contentShelvesContainer');
      if (shelvesBox) {
        const animeOnly = data.anime || [];
        const moviesOnly = data.movies || [];
        const newThisYear = [...animeOnly]
          .filter((x) => Number(x.year || 0) >= 2026)
          .sort((a, b) => (b.year || 0) - (a.year || 0) || (b.rating || 0) - (a.rating || 0));
        const shelves = [
          { title: 'أنميات جديدة 2026', genre: 'new2026', items: newThisYear },
          { title: 'شونين (Shonen)', genre: 'shonen', items: animeOnly.filter((x) => getPrimaryAnimeGenre(x) === 'shonen') },
          { title: 'أكشن (Action)', genre: 'action', items: animeOnly.filter((x) => getPrimaryAnimeGenre(x) === 'action') },
          { title: 'فانتازيا (Fantasy)', genre: 'fantasy', items: animeOnly.filter((x) => getPrimaryAnimeGenre(x) === 'fantasy') },
          { title: 'إيسيكاي (Isekai)', genre: 'isekai', items: animeOnly.filter((x) => getPrimaryAnimeGenre(x) === 'isekai') },
          { title: 'غموض وإثارة (Mystery)', genre: 'mystery', items: animeOnly.filter((x) => getPrimaryAnimeGenre(x) === 'mystery') },
          { title: 'خيال علمي (Sci-Fi)', genre: 'scifi', items: animeOnly.filter((x) => getPrimaryAnimeGenre(x) === 'scifi') },
          { title: 'كوميديا (Comedy)', genre: 'comedy', items: animeOnly.filter((x) => getPrimaryAnimeGenre(x) === 'comedy') },
          { title: 'أفلام الأنمي', tab: 'movie', items: moviesOnly },
        ].filter((s) => s.items && s.items.length > 0);

        shelvesBox.innerHTML = shelves.map((s, idx) => `
          <div class="cinema-sec-head">
            <h3>${escapeHtml(s.title)}</h3>
            <button type="button" class="cinema-see-all" data-shelf-idx="${idx}">عرض الكل ‹</button>
          </div>
          <div class="cinema-rail">${s.items.map(renderCinemaCardHtml).join('')}</div>
        `).join('');

        shelvesBox.querySelectorAll('.cinema-card').forEach((el) => {
          el.onclick = () => openContentDetail(Number(el.dataset.animeId));
        });
        shelvesBox.querySelectorAll('[data-shelf-idx]').forEach((btn) => {
          btn.onclick = () => {
            const sh = shelves[Number(btn.dataset.shelfIdx)];
            if (!sh) return;
            if (sh.ver) {
              contentState.version = sh.ver;
              document.querySelectorAll('.cinema-ver-pill').forEach((b) => b.classList.toggle('active', b.dataset.cver === sh.ver));
            } else if (sh.genre) {
              contentState.genre = sh.genre;
              document.querySelectorAll('.cinema-genre-pill').forEach((b) => b.classList.toggle('active', b.dataset.cgenre === sh.genre));
            } else if (sh.tab) {
              contentState.tab = sh.tab;
              document.querySelectorAll('.cinema-pill').forEach((b) => b.classList.toggle('active', b.dataset.ctab === sh.tab));
            } else {
              contentState.tab = 'anime';
              document.querySelectorAll('.cinema-pill').forEach((b) => b.classList.toggle('active', b.dataset.ctab === 'anime'));
            }
            loadContentHub();
          };
        });
      }
    } catch (err) {
      showToast(err.message || 'تعذر تحميل قسم المحتوى');
    }
  }

  async function openContentDetail(animeId, autoPlayEpId = null) {
    try {
      const data = await api(`/api/content/items/${animeId}`);
      if (data && data.tunnel_base && /^https:\/\//.test(data.tunnel_base)) {
        ANIME_TUNNEL_BASE = String(data.tunnel_base).replace(/\/+$/, '');
      }
      contentState.activeDetail = data;
      const item = data.item;
      $('contentDetailView')?.classList.remove('hidden');
      $('contentDetailTitle').textContent = item.title;
      $('contentDetailMeta').textContent = `${item.category} • ${item.year} • ★ ${Number(item.rating || 8.5).toFixed(1)}`;
      if ($('contentFavBtn')) {
        $('contentFavBtn').textContent = item.is_favorite ? '★' : '☆';
        $('contentFavBtn').style.color = item.is_favorite ? '#fbbf24' : '';
        $('contentFavBtn').onclick = async () => {
          const r = await api(`/api/content/items/${animeId}/favorite`, { method: 'POST' });
          item.is_favorite = !!r.is_favorite;
          $('contentFavBtn').textContent = item.is_favorite ? '★' : '☆';
          $('contentFavBtn').style.color = item.is_favorite ? '#fbbf24' : '';
          showToast(item.is_favorite ? 'تمت الإضافة إلى المفضلة' : 'تمت الإزالة من المفضلة');
        };
      }
      if ($('contentAddEpBtn')) {
        const isOwner = !!(state.user && state.user.is_owner);
        $('contentAddEpBtn').classList.toggle('hidden', !isOwner);
        $('contentAddEpBtn').style.display = isOwner ? '' : 'none';
        $('contentAddEpBtn').onclick = () => openAddEpisodeModal(animeId, item.title);
      }

      const eps = data.episodes || [];
      let activeVer = data.has_sub_episodes ? 'sub' : (data.has_dub_episodes ? 'dub' : 'all');
      let sortOrder = 'asc';
      let currentEp = autoPlayEpId ? eps.find((e) => e.id === autoPlayEpId) : null;
      const resumeEp = data.progress ? eps.find((e) => e.id === data.progress.episode_id) : null;

      const renderDetail = () => {
        const filteredRaw = activeVer === 'all' ? [...eps] : eps.filter((e) => e.version_type === activeVer);
        const filteredEps = sortOrder === 'desc' ? filteredRaw.reverse() : filteredRaw;
        const resolvedUrl = currentEp ? resolveAnimeStreamUrl(currentEp.video_url) : '';
        const isLocalBridgeEp = !!(currentEp && String(resolvedUrl).startsWith('http://127.0.0.1:8765/stream/'));
        const nativeOpenUrl = isLocalBridgeEp ? resolvedUrl.replace('/stream/', '/open-native/') : '';
        const heroBg = item.banner_url || item.poster_url || '/assets/logo.jpg?v=2.4.1';
        const verLabel = [item.has_dub ? 'العربية 🎤' : '', item.has_sub ? 'العربية 🖹' : ''].filter(Boolean).join(' • ') || 'العربية 🖹';
        const ctaEp = resumeEp || filteredRaw[0] || eps[0];
        const ctaText = resumeEp && data.progress && data.progress.position_sec > 5
          ? `متابعة ح${resumeEp.episode_num}`
          : (ctaEp ? `ابدأ المشاهدة ح${ctaEp.episode_num}` : 'قريباً');
        const _logoContrastCls = (u) => {
          const s = String(u || '').toLowerCase();
          if (s.includes('death_note') || s.includes('black_clover') || s.includes('vinland_saga') || s.includes('monster_manga') || s.includes('gachiakuta')) return ' cr-logo-invert';
          if (s.includes('attack_on_titan') || s.includes('solo_leveling')) return ' cr-logo-glow';
          return '';
        };
        const scenesArr = item.scenes || [];
        const isOwnerUser = !!(state.user && state.user.is_owner);
        const heroBgClean = (scenesArr && scenesArr.length && scenesArr[0]) ? scenesArr[0] : heroBg;

        const heroHtml = `
          <div class="cr-detail-hero" style="background-image:url('${escapeHtml(heroBgClean)}');">
            <div class="cr-detail-hero-grad"></div>
            <div class="cr-detail-more-wrap">
              <button type="button" id="crMoreMenuBtn" class="cr-more-btn">⋮ المزيد</button>
              <div id="crMoreDropdown" class="cr-more-dropdown hidden">
                <button type="button" id="crMarkWatchedBtn">✓ وضع علامة كمشاهد</button>
                ${isOwnerUser ? '<button type="button" id="deleteAnimeItemBtn" style="color:#f87171;"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg> حذف العمل</button>' : ''}
              </div>
            </div>
            <div class="cr-detail-hero-inner">
              ${item.logo_url
                ? `<img class="cr-detail-official-logo${_logoContrastCls(item.logo_url)}" src="${escapeHtml(item.logo_url)}" alt="${escapeHtml(item.title_en || item.title)}" />`
                : `<h1 class="cr-detail-title" dir="ltr">${escapeHtml(item.title_en || item.title)}</h1>`}
              <div class="cr-detail-meta">
                <span class="cinema-age-badge">14+</span>
                <span>${escapeHtml(verLabel)}</span>
                <span>•</span>
                <span>${escapeHtml(item.category || 'شونين')}</span>
              </div>
              <div class="cr-detail-stars">
                <span class="cr-stars-icons">★★★★★</span>
                <strong>${Number(item.rating || 8.8).toFixed(1)}</strong>
                <span class="muted">(${item.year || 2025})</span>
              </div>
              <div class="cr-detail-actions">
                <button type="button" id="crStartWatchBtn" class="cr-cta-orange" ${ctaEp ? '' : 'disabled'}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 3 20 12 6 21 6 3"/></svg>
                  <span>${escapeHtml(ctaText)}</span>
                </button>
                <button type="button" id="crPlayTrailerBtn" class="cr-icon-circle" title="معاينة فيديو سريعة من الأنمي" style="width:auto;padding:0 14px;border-radius:999px;font-size:12.5px;font-weight:800;gap:6px;display:inline-flex;align-items:center;">▶ معاينة</button>
                <button type="button" id="crHeroFavBtn" class="cr-icon-circle ${item.is_favorite ? 'active' : ''}" title="المفضلة"><svg class="ui-svg-sm" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg></button>
                <button type="button" id="crHeroShareBtn" class="cr-icon-circle" title="نسخ اسم الأنمي">⤴</button>
              </div>
              <div class="cr-detail-bottom-grid">
                <p class="cr-detail-syn">${escapeHtml(item.synopsis || 'لا يوجد وصف بعد.')}</p>
                <div class="cr-detail-langs">
                  <div><strong>الصوت:</strong> ${(item.has_dub && item.has_sub) ? 'العربية، اليابانية' : (item.has_dub ? 'العربية (مدبلج)' : 'اليابانية')}</div>
                  <div><strong>الترجمة:</strong> ${item.has_sub ? 'العربية' : 'بدون ترجمة (مدبلج)'}</div>
                </div>
              </div>
            </div>
          </div>
        `;

        const savedQual = localStorage.getItem('byjr_anime_quality') || '1080';
        const isCloudTgEp = !!(currentEp && String(currentEp.video_url || '').includes('/tg-stream/'));
        const altAudioEp = currentEp
          ? eps.find((e) => e.season_num === currentEp.season_num && e.episode_num === currentEp.episode_num && e.version_type !== currentEp.version_type)
          : null;
        const playerHtml = currentEp
          ? `
            <div class="cinema-player-wrap" id="crActivePlayerWrap">
              <div class="cinema-video-stage">
                <video id="cinemaVideoPlayer" controls playsinline preload="auto" crossorigin="anonymous" src="${escapeHtml(resolvedUrl)}"></video>
                <button id="cinemaSkipIntroBtn" type="button" class="cinema-skip-intro-btn hidden" title="تخطي المقدمة (+85 ثانية)">
                  <span>تخطي المقدمة</span>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 4 15 12 5 20 5 4"/><rect x="17" y="4" width="3" height="16" rx="1"/></svg>
                </button>
                <span id="cinemaLiveResBadge" class="cinema-live-res-badge hidden"></span>
              </div>
              <div id="cinemaCodecWarn" class="cinema-codec-warn hidden">
                <span>هذا الفيديو بترميز HEVC/H.265 — شغّله بالمشغّل الأصلي بجودة HD كاملة:</span>
                <button id="cinemaOpenNativeWarnBtn" type="button" class="btn btn-primary btn-sm" style="border-radius:999px;">▶ تشغيل بالمشغّل الأصلي</button>
              </div>
              <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:rgba(15,23,42,0.95);gap:8px;flex-wrap:wrap;">
                <div>
                  <strong style="color:#fff;font-size:14px;">الموسم ${currentEp.season_num} • ح${currentEp.episode_num} — ${escapeHtml(currentEp.title)}</strong>
                  <span class="${currentEp.version_type === 'dub' ? 'cinema-tag-dub' : 'cinema-tag-sub'}" style="margin-inline-start:6px;">${currentEp.version_type === 'dub' ? 'مدبلج عربي' : 'مترجم عربي'}</span>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                  ${altAudioEp ? `<button id="cinemaSwitchAudioBtn" type="button" class="btn btn-primary btn-sm" style="border-radius:999px;">🔊 تبديل الصوت إلى: ${altAudioEp.version_type === 'dub' ? 'مدبلج عربي 🎤' : 'ياباني مترجم 🖹'}</button>` : ''}
                  <select id="cinemaQualitySelect" class="cinema-quality-select" title="اختيار دقة العرض">
                    ${isCloudTgEp
                      ? `<option value="1080" ${savedQual === '1080' ? 'selected' : ''}>⚙ الجودة: أصلي (الأعلى متاحاً)</option>
                         <option value="enhance" ${savedQual === 'enhance' ? 'selected' : ''}>✨ الجودة: تحسين حدة HD+</option>
                         <option value="cinema" ${savedQual === 'cinema' ? 'selected' : ''}>🎬 الجودة: سينمائي دافئ</option>
                         <option value="soft" ${savedQual === 'soft' ? 'selected' : ''}>👁 الجودة: مريح للعين</option>`
                      : `<option value="1080" ${savedQual === '1080' ? 'selected' : ''}>⚙ الدقة: 1080p HD (أصلي)</option>
                         <option value="720" ${savedQual === '720' ? 'selected' : ''}>⚙ الدقة: 720p HD (حقيقي)</option>
                         <option value="480" ${savedQual === '480' ? 'selected' : ''}>⚙ الدقة: 480p SD (حقيقي)</option>
                         <option value="360" ${savedQual === '360' ? 'selected' : ''}>⚙ الدقة: 360p توفير (حقيقي)</option>`}
                  </select>
                  <button id="cinemaSaveOfflineBtn" type="button" class="btn btn-secondary btn-sm" style="border-radius:999px;">💾 حفظ للمشاهدة بدون نت</button>
                  ${isLocalBridgeEp ? `<button id="cinemaOpenNativeBtn" type="button" class="btn btn-secondary btn-sm" style="border-radius:999px;">▶ المشغّل الأصلي</button>` : ''}
                  <button id="cinemaDownloadEpBtn" type="button" class="btn btn-secondary btn-sm" style="border-radius:999px;">⬇ تنزيل للجهاز</button>
                </div>
              </div>
            </div>
          `
          : '';

        const verTabsHtml = (data.has_sub_episodes && data.has_dub_episodes)
          ? `<div style="display:flex;gap:8px;margin-bottom:12px;">
               <button type="button" class="cinema-pill ${activeVer === 'sub' ? 'active' : ''}" data-dver="sub">مترجم عربي</button>
               <button type="button" class="cinema-pill ${activeVer === 'dub' ? 'active' : ''}" data-dver="dub">مدبلج عربي</button>
             </div>`
          : '';

        const epsHtml = filteredEps.length
          ? `<div class="cr-ep-grid">${filteredEps.map((e) => {
              const epStreamUrl = resolveAnimeStreamUrl(e.video_url);
              const isPlaying = currentEp && currentEp.id === e.id;
              const thumbHtml = e.thumbnail_url
                ? `<div class="cr-ep-thumb" style="background-image:url('${escapeHtml(e.thumbnail_url)}');">
                     <span class="cr-ep-dur">${item.item_type === 'movie' ? '1h 40m' : '23m'}</span>
                     <span class="cr-ep-play-overlay">▶</span>
                   </div>`
                : `<div class="cr-ep-thumb" style="background-image:url('${escapeHtml(heroBg)}');">
                     <video class="cr-ep-thumb-vid" muted playsinline preload="metadata" src="${escapeHtml(epStreamUrl)}#t=210"></video>
                     <span class="cr-ep-dur">${item.item_type === 'movie' ? '1h 40m' : '23m'}</span>
                     <span class="cr-ep-play-overlay">▶</span>
                   </div>`;
              return `
                <div class="cr-ep-card ${isPlaying ? 'playing' : ''}" data-play-ep="${e.id}">
                  ${thumbHtml}
                  <div class="cr-ep-meta">
                    <div class="cr-ep-anime-sub" dir="ltr">${escapeHtml(item.title_en || item.title)}</div>
                    <div class="cr-ep-title">ح${e.episode_num} — ${escapeHtml(e.title)}</div>
                    <div class="cr-ep-foot">
                      <span>${e.version_type === 'dub' ? 'مدبلج عربي' : 'مترجم عربي'}</span>
                    </div>
                  </div>
                </div>
              `;
            }).join('')}</div>`
          : '<p class="muted" style="text-align:center;padding:24px;">لم تُرفع حلقات لهذا الأنمي بعد — ستتوفر قريباً.</p>';

        $('contentDetailBody').innerHTML = `
          ${heroHtml}
          ${playerHtml}
          <div class="cr-eps-toolbar">
            <h3 style="margin:0;color:#fff;font-size:17px;">الموسم ${filteredEps[0]?.season_num || 1} • (${filteredEps.length} حلقة)</h3>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              ${verTabsHtml}
              ${filteredEps.length > 0 ? `<button type="button" id="crDownloadSeasonBtn" class="cr-dl-season-btn" title="اختيار مجلد/قرص وتنزيل الموسم كامل مرتب ومرقّم">⬇ تنزيل الموسم كامل (${filteredEps.length})</button>` : ''}
              <button type="button" id="crSortEpsBtn" class="cr-sort-btn">⇅ ${sortOrder === 'asc' ? 'الأقدم' : 'الأحدث'}</button>
            </div>
          </div>
          <div id="crSeasonDlPanel" class="cr-season-dl-panel hidden">
            <div class="cr-season-dl-head">
              <div>
                <div id="crSeasonDlTitle" class="cr-season-dl-title">جاري تجهيز تنزيل الموسم...</div>
                <div id="crSeasonDlSub" class="cr-season-dl-sub"></div>
              </div>
              <button type="button" id="crSeasonDlCancelBtn" class="cr-season-dl-cancel">⏹ إيقاف</button>
            </div>
            <div class="cr-season-dl-track"><div id="crSeasonDlFill" class="cr-season-dl-fill"></div></div>
          </div>
          ${epsHtml}
        `;

        if ($('crMoreMenuBtn')) {
          $('crMoreMenuBtn').onclick = (ev) => {
            ev.stopPropagation();
            $('crMoreDropdown')?.classList.toggle('hidden');
          };
        }
        if ($('crMarkWatchedBtn')) {
          $('crMarkWatchedBtn').onclick = () => {
            $('crMoreDropdown')?.classList.add('hidden');
            showToast('تم وضع علامة كمشاهد ✓');
          };
        }
        if ($('crStartWatchBtn') && ctaEp) {
          $('crStartWatchBtn').onclick = () => {
            currentEp = ctaEp;
            renderDetail();
            setTimeout(() => $('crActivePlayerWrap')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
          };
        }
        if ($('crHeroFavBtn')) {
          $('crHeroFavBtn').onclick = async () => {
            const r = await api(`/api/content/items/${animeId}/favorite`, { method: 'POST' });
            item.is_favorite = !!r.is_favorite;
            showToast(item.is_favorite ? 'تمت الإضافة للمفضلة' : 'تمت الإزالة من المفضلة');
            renderDetail();
          };
        }
        if ($('crHeroShareBtn')) {
          $('crHeroShareBtn').onclick = () => copyText(item.title, 'تم نسخ اسم الأنمي');
        }
        if ($('crSortEpsBtn')) {
          $('crSortEpsBtn').onclick = () => {
            sortOrder = sortOrder === 'asc' ? 'desc' : 'asc';
            renderDetail();
          };
        }

        // Attach Official YouTube Trailer Preview on EVERY anime detail banner (even 0-episode upcoming anime!)
        const detailHeroEl = $('contentDetailBody')?.querySelector('.cr-detail-hero');
        if (detailHeroEl) {
          attachDetailHoverTrailer(detailHeroEl, item, eps);
          if ($('crPlayTrailerBtn')) {
            $('crPlayTrailerBtn').onclick = (ev) => {
              ev.stopPropagation();
              if (detailHeroEl._startOfficialTrailer) detailHeroEl._startOfficialTrailer();
            };
          }
        }

        const vid = $('cinemaVideoPlayer');
        const skipIntroBtn = $('cinemaSkipIntroBtn');
        const resBadge = $('cinemaLiveResBadge');
        const updateLiveResBadge = () => {
          if (!resBadge || !vid) return;
          const w = vid.videoWidth || 0;
          const h = vid.videoHeight || 0;
          if (w > 0 && h > 0) {
            const label = h >= 1000 ? '1080p' : h >= 700 ? '720p' : h >= 450 ? '480p' : `${h}p`;
            resBadge.textContent = `${w}×${h} • ${label}`;
            resBadge.classList.remove('hidden');
          }
        };
        const applyCloudVisualPreset = (mode) => {
          if (!vid) return;
          if (mode === 'enhance') vid.style.filter = 'contrast(1.12) saturate(1.14) brightness(1.03)';
          else if (mode === 'cinema') vid.style.filter = 'contrast(1.08) saturate(1.06) sepia(0.08) brightness(0.98)';
          else if (mode === 'soft') vid.style.filter = 'contrast(0.96) saturate(0.92) brightness(0.93)';
          else vid.style.filter = '';
        };
        if (skipIntroBtn && vid && currentEp) {
          skipIntroBtn.onclick = () => {
            const targetT = Math.min((vid.duration || 9999) - 2, Math.max(90, (vid.currentTime || 0) + 85));
            try { vid.currentTime = targetT; } catch {}
            skipIntroBtn.classList.add('hidden');
            showToast('تم تخطي المقدمة ⏭');
          };
        }
        const launchNative = () => {
          if (!nativeOpenUrl) return;
          fetch(nativeOpenUrl).then(() => showToast('تم فتح الحلقة بالمشغّل الأصلي HD ✓')).catch(() => showToast('تأكد من تشغيل الجسر المحلي على اللابتوب'));
        };
        if ($('cinemaOpenNativeBtn')) $('cinemaOpenNativeBtn').onclick = launchNative;
        if ($('cinemaOpenNativeWarnBtn')) $('cinemaOpenNativeWarnBtn').onclick = launchNative;
        const offlineCacheKey = currentEp ? `/__byjr_offline_ep__/${animeId}/${currentEp.id}` : '';
        const useOfflineBlob = (blob) => {
          try {
            if (vid.__offlineObjUrl) URL.revokeObjectURL(vid.__offlineObjUrl);
            const objUrl = URL.createObjectURL(blob);
            vid.__offlineObjUrl = objUrl;
            const curT = vid.currentTime || 0;
            vid.src = objUrl;
            if (curT > 1) {
              vid.addEventListener('loadedmetadata', () => { try { vid.currentTime = curT; } catch {} }, { once: true });
            }
            vid.load();
          } catch {}
        };
        if (vid && currentEp) {
          vid.onerror = async () => {
            // 1) If offline cached version exists, ALWAYS fall back to playing offline instantly!
            if ('caches' in window && offlineCacheKey) {
              try {
                const c = await caches.open('byjr-anime-offline-v1');
                const hit = (await c.match(offlineCacheKey)) || (await c.match(resolvedUrl));
                if (hit) {
                  useOfflineBlob(await hit.blob());
                  showToast('تم تشغيل الحلقة من النسخة المحفوظة بدون إنترنت ✓');
                  return;
                }
              } catch {}
            }
            // 2) Otherwise fallback from localhost bridge to active Cloudflare tunnel
            if (String(vid.src || '').startsWith('http://127.0.0.1:8765/')) {
              vid.src = String(vid.src).replace('http://127.0.0.1:8765', ANIME_TUNNEL_BASE);
              vid.load();
            }
          };
          vid.addEventListener('loadedmetadata', () => {
            if (data.progress && data.progress.episode_id === currentEp.id && data.progress.position_sec > 3) {
              try { vid.currentTime = data.progress.position_sec; } catch {}
            }
            updateLiveResBadge();
            if ((vid.videoWidth || 0) === 0 && isLocalBridgeEp) {
              $('cinemaCodecWarn')?.classList.remove('hidden');
            }
          });
          let lastSaved = 0;
          vid.ontimeupdate = () => {
            const nowSec = Math.floor(vid.currentTime || 0);
            // Smart «تخطي المقدمة» button visibility (shown during opening intro 0:02..2:30 on EVERY series episode)
            if (skipIntroBtn && item.item_type !== 'movie') {
              const showSkip = nowSec >= 2 && nowSec <= 150;
              skipIntroBtn.classList.toggle('hidden', !showSkip);
            }
            if (nowSec > 0 && Math.abs(nowSec - lastSaved) >= 5) {
              lastSaved = nowSec;
              api('/api/content/progress', {
                method: 'POST',
                body: JSON.stringify({
                  anime_id: animeId,
                  episode_id: currentEp.id,
                  position_sec: vid.currentTime || 0,
                  duration_sec: vid.duration || 0,
                }),
              }).catch(() => {});
            }
          };
        }
        if ($('cinemaSwitchAudioBtn') && altAudioEp && vid) {
          $('cinemaSwitchAudioBtn').onclick = () => {
            const curT = vid.currentTime || 0;
            const wasPlaying = !vid.paused;
            currentEp = altAudioEp;
            activeVer = altAudioEp.version_type;
            renderDetail();
            setTimeout(() => {
              const nv = $('cinemaVideoPlayer');
              if (nv) {
                nv.addEventListener('loadedmetadata', () => {
                  try { if (curT > 1) nv.currentTime = curT; } catch {}
                  if (wasPlaying) nv.play().catch(() => {});
                }, { once: true });
              }
            }, 40);
            showToast(altAudioEp.version_type === 'dub' ? 'تم التبديل إلى الدبلجة العربية 🎤' : 'تم التبديل إلى الصوت الياباني المترجم 🖹');
          };
        }
        if ($('cinemaQualitySelect') && vid && currentEp) {
          if (isCloudTgEp) applyCloudVisualPreset(savedQual);
          $('cinemaQualitySelect').onchange = () => {
            const qVal = $('cinemaQualitySelect').value || '1080';
            localStorage.setItem('byjr_anime_quality', qVal);
            if (isCloudTgEp) {
              applyCloudVisualPreset(qVal);
              const names = {
                '1080': 'الوضع الأصلي (أعلى دقة متاحة)',
                'enhance': 'تحسين حدة وتباين HD+ ✨',
                'cinema': 'الوضع السينمائي الدافئ 🎬',
                'soft': 'وضع مريح للعين 👁',
              };
              showToast(`تم التبديل إلى: ${names[qVal] || 'أصلي'}`);
              return;
            }
            const curT = vid.currentTime || 0;
            const wasPlaying = !vid.paused;
            const sep = resolvedUrl.includes('?') ? '&' : '?';
            const nextUrl = qVal === '1080'
              ? resolvedUrl
              : `${resolvedUrl}${sep}q=${encodeURIComponent(qVal)}&ss=${Math.floor(curT)}`;
            vid.src = nextUrl;
            vid.addEventListener('loadedmetadata', () => {
              if (qVal === '1080' && curT > 1) {
                try { vid.currentTime = curT; } catch {}
              }
              updateLiveResBadge();
              if (wasPlaying) vid.play().catch(() => {});
            }, { once: true });
            vid.load();
            showToast(qVal === '1080' ? 'تم استعادة الجودة الأصلية 1080p HD ✓' : `جاري تحويل البث الحقيقي إلى ${qVal}p عبر ffmpeg...`);
          };
        }
        if ($('cinemaSaveOfflineBtn') && vid && currentEp) {
          const offlineBtn = $('cinemaSaveOfflineBtn');
          const cacheKey = offlineCacheKey;
          if ('caches' in window) {
            caches.open('byjr-anime-offline-v1').then(async (c) => {
              const hit = (await c.match(cacheKey)) || (await c.match(resolvedUrl));
              if (hit) {
                offlineBtn.textContent = '✓ محفوظة بدون نت';
                offlineBtn.classList.add('cinema-offline-saved-btn');
                if (!navigator.onLine) {
                  useOfflineBlob(await hit.blob());
                }
              }
            }).catch(() => {});
          }
          offlineBtn.onclick = async () => {
            if (!('caches' in window)) {
              showToast('المتصفح لا يدعم التخزين المؤقت، استخدم زر التنزيل للجهاز');
              return;
            }
            try {
              offlineBtn.disabled = true;
              offlineBtn.textContent = '⏳ جاري الحفظ 0%...';
              const cache = await caches.open('byjr-anime-offline-v1');
              const resp = await fetch(resolvedUrl, { mode: 'cors' });
              if (!resp.ok) throw new Error('تعذر جلب الحلقة');
              const total = Number(resp.headers.get('Content-Length') || 0);
              if (resp.body && typeof resp.body.getReader === 'function' && total > 0) {
                const reader = resp.body.getReader();
                const chunks = [];
                let received = 0;
                let lastPct = -1;
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  chunks.push(value);
                  received += value.byteLength;
                  const pct = Math.min(99, Math.floor((received * 100) / total));
                  if (pct !== lastPct) {
                    lastPct = pct;
                    offlineBtn.textContent = `⏳ جاري الحفظ ${pct}%...`;
                  }
                }
                const blob = new Blob(chunks, { type: resp.headers.get('Content-Type') || 'video/mp4' });
                await cache.put(cacheKey, new Response(blob, { headers: { 'Content-Type': blob.type } }));
              } else {
                await cache.put(cacheKey, resp.clone());
              }
              offlineBtn.textContent = '✓ محفوظة بدون نت';
              offlineBtn.classList.add('cinema-offline-saved-btn');
              showToast('تم حفظ الحلقة بنجاح — تعمل الآن حتى عند انقطاع الإنترنت ✓');
            } catch {
              offlineBtn.textContent = '💾 حفظ للمشاهدة بدون نت';
              showToast('تعذر الحفظ المؤقت — يمكنك استخدام زر تنزيل للجهاز');
            } finally {
              offlineBtn.disabled = false;
            }
          };
        }
        const cleanWinName = (s) => String(s || 'Anime').replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
        const buildOrderedEpFileName = (epObj, totalCount) => {
          const padLen = Math.max(2, String(totalCount || 12).length);
          const epNumPad = String(epObj.episode_num || 1).padStart(padLen, '0');
          const verLabel = epObj.version_type === 'dub' ? 'مدبلج' : 'مترجم';
          const baseTitle = cleanWinName(item.title || item.title_en || 'Anime');
          if (item.item_type === 'movie') return `${baseTitle} (${verLabel}).mp4`;
          return `${baseTitle} - الموسم ${epObj.season_num || 1} - الحلقة رقم ${epNumPad} (${verLabel}).mp4`;
        };
        const buildEpDownloadUrl = (epObj, fname) => {
          let fullUrl = resolveAnimeStreamUrl(epObj.video_url);
          if (fullUrl.includes('/tg-stream/')) {
            const sep = fullUrl.includes('?') ? '&' : '?';
            fullUrl = `${fullUrl}${sep}dl=1&fname=${encodeURIComponent(fname)}`;
          }
          return fullUrl;
        };
        if ($('cinemaDownloadEpBtn') && currentEp) {
          $('cinemaDownloadEpBtn').onclick = () => {
            const maxEpNum = Math.max(12, ...filteredEps.map((x) => Number(x.episode_num || 0)));
            const fname = buildOrderedEpFileName(currentEp, maxEpNum);
            // Always resolve through tunnel for remote viewers (770303030 & 555555555), NEVER raw 127.0.0.1!
            const fullUrl = buildEpDownloadUrl(currentEp, fname);
            if (window.ByjrNative && typeof window.ByjrNative.downloadFile === 'function') {
              window.ByjrNative.downloadFile(fullUrl, fname, 'video/mp4');
              showToast('جاري تنزيل الحلقة إلى الجهاز...');
            } else {
              const a = document.createElement('a');
              a.href = fullUrl;
              a.download = fname;
              a.rel = 'noopener';
              document.body.appendChild(a);
              a.click();
              a.remove();
              showToast(`بدأ تنزيل: ${fname}`);
            }
          };
        }
        if ($('crDownloadSeasonBtn') && filteredEps.length > 0) {
          const sBtn = $('crDownloadSeasonBtn');
          sBtn.onclick = async () => {
            const orderedEps = [...filteredEps].sort((a, b) => (Number(a.season_num || 1) - Number(b.season_num || 1)) || (Number(a.episode_num || 0) - Number(b.episode_num || 0)));
            const maxEpNum = Math.max(...orderedEps.map((x) => Number(x.episode_num || 0)), orderedEps.length);
            const seasonNum = orderedEps[0]?.season_num || 1;
            const verLabel = orderedEps[0]?.version_type === 'dub' ? 'مدبلج' : 'مترجم';
            const folderName = cleanWinName(`${item.title || item.title_en || 'Anime'} - الموسم ${seasonNum} (${verLabel})`);
            const panel = $('crSeasonDlPanel');
            const titleEl = $('crSeasonDlTitle');
            const subEl = $('crSeasonDlSub');
            const fillEl = $('crSeasonDlFill');
            const cancelBtn = $('crSeasonDlCancelBtn');

            const canPickFolder = typeof window.showDirectoryPicker === 'function';
            if (canPickFolder) {
              let rootHandle = null;
              try {
                rootHandle = await window.showDirectoryPicker({ mode: 'readwrite', startIn: 'downloads' });
              } catch (err) {
                if (err && err.name === 'AbortError') return;
                showToast('تعذر فتح نافذة اختيار المجلد — سيتم استخدام التنزيل المرتب الافتراضي');
              }
              if (rootHandle) {
                let targetDir = rootHandle;
                try {
                  targetDir = await rootHandle.getDirectoryHandle(folderName, { create: true });
                } catch {}
                const controller = new AbortController();
                let cancelled = false;
                if (cancelBtn) {
                  cancelBtn.onclick = () => {
                    cancelled = true;
                    controller.abort();
                    cancelBtn.disabled = true;
                    if (titleEl) titleEl.textContent = '⏹ تم إيقاف تنزيل الموسم (يمكنك الضغط مجدداً للاستكمال)';
                  };
                }
                sBtn.disabled = true;
                panel?.classList.remove('hidden');
                let doneCount = 0;
                let skippedCount = 0;
                try {
                  for (let idx = 0; idx < orderedEps.length; idx++) {
                    if (cancelled) break;
                    const epObj = orderedEps[idx];
                    const fname = buildOrderedEpFileName(epObj, maxEpNum);
                    // Resume support: skip already downloaded files (>100KB)
                    try {
                      const existingHandle = await targetDir.getFileHandle(fname, { create: false });
                      const existingFile = await existingHandle.getFile();
                      if (existingFile && existingFile.size > 100 * 1024) {
                        doneCount++;
                        skippedCount++;
                        if (fillEl) fillEl.style.width = `${Math.round((doneCount * 100) / orderedEps.length)}%`;
                        if (titleEl) titleEl.textContent = `⏭ تم تخطي حلقة موجودة مسبقاً (${doneCount}/${orderedEps.length}): ${fname}`;
                        continue;
                      }
                    } catch {}

                    if (titleEl) titleEl.textContent = `⬇ (${idx + 1}/${orderedEps.length}) ${fname}`;
                    if (subEl) subEl.textContent = `المجلد: ${rootHandle.name} / ${folderName} • جاري بدء التنزيل...`;
                    const dlUrl = buildEpDownloadUrl(epObj, fname);
                    const resp = await fetch(dlUrl, { signal: controller.signal, mode: 'cors' });
                    if (!resp.ok) throw new Error(`HTTP ${resp.status} — ${fname}`);
                    const totalBytes = Number(resp.headers.get('Content-Length') || epObj.file_size || 0);
                    const fh = await targetDir.getFileHandle(fname, { create: true });
                    const writable = await fh.createWritable();
                    const t0 = Date.now();
                    let gotBytes = 0;
                    if (resp.body && typeof resp.body.getReader === 'function') {
                      const reader = resp.body.getReader();
                      while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        await writable.write(value);
                        gotBytes += value.byteLength;
                        const epPct = totalBytes > 0 ? Math.min(1, gotBytes / totalBytes) : 0;
                        const overallPct = Math.round(((idx + epPct) * 100) / orderedEps.length);
                        const mbGot = (gotBytes / (1024 * 1024)).toFixed(1);
                        const mbTot = totalBytes > 0 ? (totalBytes / (1024 * 1024)).toFixed(1) : '?';
                        const speed = ((gotBytes / (1024 * 1024)) / Math.max(0.2, (Date.now() - t0) / 1000)).toFixed(2);
                        if (fillEl) fillEl.style.width = `${overallPct}%`;
                        if (subEl) subEl.textContent = `المجلد: ${rootHandle.name}/${folderName} • ${mbGot} / ${mbTot} MB • ${speed} MB/s`;
                      }
                    } else {
                      const blob = await resp.blob();
                      await writable.write(blob);
                      gotBytes = blob.size;
                    }
                    await writable.close();
                    doneCount++;
                  }
                  if (!cancelled) {
                    if (fillEl) fillEl.style.width = '100%';
                    if (titleEl) titleEl.textContent = `✓ اكتمل تنزيل الموسم (${doneCount}/${orderedEps.length}) داخل "${folderName}"`;
                    if (subEl) subEl.textContent = skippedCount > 0 ? `تم تخطي ${skippedCount} حلقة كانت موجودة مسبقاً.` : 'جميع الحلقات مرتبة ومرقّمة بنجاح.';
                    showToast(`اكتمل تنزيل الموسم كامل (${doneCount} حلقة) داخل "${folderName}" ✓`);
                  }
                } catch (err) {
                  if (!cancelled) {
                    if (titleEl) titleEl.textContent = `⚠ توقف التنزيل عند الحلقة ${doneCount + 1} من ${orderedEps.length}`;
                    if (subEl) subEl.textContent = `${String(err?.message || err)} — اضغط مجدداً على نفس المجلد للاستكمال.`;
                    showToast('تعذر إكمال إحدى الحلقات — يمكنك الاستكمال بالضغط مجدداً');
                  }
                } finally {
                  sBtn.disabled = false;
                  if (cancelBtn) cancelBtn.disabled = false;
                }
                return;
              }
            }

            // Fallback (Android / Safari / Firefox): sequential ordered downloads into chosen browser Downloads location
            let cancelled = false;
            sBtn.disabled = true;
            panel?.classList.remove('hidden');
            if (cancelBtn) {
              cancelBtn.onclick = () => {
                cancelled = true;
                if (titleEl) titleEl.textContent = '⏹ تم إيقاف إرسال باقي الحلقات للتنزيل';
              };
            }
            for (let idx = 0; idx < orderedEps.length; idx++) {
              if (cancelled) break;
              const epObj = orderedEps[idx];
              const fname = buildOrderedEpFileName(epObj, maxEpNum);
              const fullUrl = buildEpDownloadUrl(epObj, fname);
              if (fillEl) fillEl.style.width = `${Math.round(((idx + 1) * 100) / orderedEps.length)}%`;
              if (titleEl) titleEl.textContent = `⬇ جاري إرسال الحلقة ${idx + 1} من ${orderedEps.length}: ${fname}`;
              if (subEl) subEl.textContent = 'على الهاتف/هذا المتصفح تُحفظ الحلقات مرتبة في مجلد التنزيلات المحدد بإعدادات المتصفح.';
              if (window.ByjrNative && typeof window.ByjrNative.downloadFile === 'function') {
                window.ByjrNative.downloadFile(fullUrl, fname, 'video/mp4');
              } else {
                const a = document.createElement('a');
                a.href = fullUrl;
                a.download = fname;
                a.rel = 'noopener';
                document.body.appendChild(a);
                a.click();
                a.remove();
              }
              if (idx < orderedEps.length - 1) {
                await new Promise((r) => setTimeout(r, 1200));
              }
            }
            sBtn.disabled = false;
            if (!cancelled) {
              if (titleEl) titleEl.textContent = `✓ تم بدء تنزيل جميع حلقات الموسم (${orderedEps.length} حلقة) بالترتيب الصحيح`;
              showToast(`بدأ تنزيل الموسم كامل (${orderedEps.length} حلقة) مرتبة ومرقّمة ⬇`);
            }
          };
        }
        $('contentDetailBody').querySelectorAll('[data-dver]').forEach((b) => {
          b.onclick = () => { activeVer = b.dataset.dver; renderDetail(); };
        });
        $('contentDetailBody').querySelectorAll('[data-play-ep]').forEach((row) => {
          row.onclick = (ev) => {
            if (ev.target.closest('[data-del-ep]')) return;
            const eid = Number(row.dataset.playEp);
            currentEp = eps.find((e) => e.id === eid) || currentEp;
            renderDetail();
          };
        });
        $('contentDetailBody').querySelectorAll('[data-del-ep]').forEach((btn) => {
          btn.onclick = async (ev) => {
            ev.stopPropagation();
            if (!confirm('هل تريد حذف هذه الحلقة؟')) return;
            await api(`/api/content/episodes/${btn.dataset.delEp}`, { method: 'DELETE' });
            showToast('تم حذف الحلقة');
            openContentDetail(animeId);
          };
        });
        if ($('deleteAnimeItemBtn')) {
          $('deleteAnimeItemBtn').onclick = async () => {
            if (!confirm(`هل تريد حذف "${item.title}" وجميع حلقاته؟`)) return;
            await api(`/api/content/items/${animeId}`, { method: 'DELETE' });
            showToast('تم حذف العمل');
            $('contentDetailView')?.classList.add('hidden');
            loadContentHub();
          };
        }
      };
      renderDetail();
    } catch (err) {
      showToast(err.message || 'تعذر فتح تفاصيل العمل');
    }
  }

  function openAddAnimeModal() {
    openModal(
      'إضافة أنمي أو فيلم جديد',
      `
      <div class="form-group">
        <label>بحث تلقائي سريع في قاعدة الأنمي العالمية (يجلب البوستر والتقييم تلقائياً)</label>
        <div style="display:flex;gap:6px;">
          <input id="jikanSearchInput" type="text" placeholder="مثال: Naruto, Attack on Titan, Bleach..." />
          <button id="jikanSearchBtn" type="button" class="btn btn-secondary btn-sm">بحث</button>
        </div>
        <div id="jikanResultsBox" style="margin-top:8px;display:flex;flex-direction:column;gap:6px;"></div>
      </div>
      <form id="addAnimeForm">
        <div class="form-group"><label>اسم العمل</label><input id="aaTitle" required placeholder="مثال: Dragon Ball Super" /></div>
        <div class="form-group"><label>رابط البوستر (صورة)</label><input id="aaPoster" placeholder="https://..." /></div>
        <div class="form-group"><label>النبذة / القصة</label><textarea id="aaSynopsis" rows="2" placeholder="وصف مختصر..."></textarea></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div class="form-group"><label>النوع</label><select id="aaType"><option value="anime">أنمي (مسلسل)</option><option value="movie">فيلم أنمي</option></select></div>
          <div class="form-group"><label>التقييم</label><input id="aaRating" type="number" step="0.1" min="1" max="10" value="8.8" /></div>
        </div>
        <div style="display:flex;gap:14px;margin:6px 0 12px;">
          <label style="display:flex;align-items:center;gap:6px;"><input id="aaSub" type="checkbox" checked /> مترجم عربي</label>
          <label style="display:flex;align-items:center;gap:6px;"><input id="aaDub" type="checkbox" /> مدبلج عربي</label>
          <label style="display:flex;align-items:center;gap:6px;"><input id="aaFeat" type="checkbox" /> عرض بالبانر الرئيسي</label>
        </div>
        <button type="submit" class="btn btn-primary btn-block">حفظ وإضافة العمل</button>
      </form>
      `
    );
    $('jikanSearchBtn').onclick = async () => {
      const q = ($('jikanSearchInput').value || '').trim();
      if (q.length < 2) return;
      $('jikanResultsBox').innerHTML = '<div class="muted" style="font-size:12px;">جاري البحث...</div>';
      try {
        const res = await api(`/api/content/jikan-search?q=${encodeURIComponent(q)}`);
        const arr = res.results || [];
        $('jikanResultsBox').innerHTML = arr.length
          ? arr.slice(0, 5).map((r, idx) => `
              <button type="button" class="btn btn-secondary btn-sm" data-pick-jikan="${idx}" style="display:flex;align-items:center;gap:8px;text-align:right;justify-content:flex-start;">
                <img src="${escapeHtml(r.poster_url)}" style="width:28px;height:40px;object-fit:cover;border-radius:4px;" />
                <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(r.title)} (★ ${r.rating})</span>
              </button>
            `).join('')
          : '<div class="muted" style="font-size:12px;">لا توجد نتائج.</div>';
        $('jikanResultsBox').querySelectorAll('[data-pick-jikan]').forEach((b) => {
          b.onclick = () => {
            const pick = arr[Number(b.dataset.pickJikan)];
            if (!pick) return;
            $('aaTitle').value = pick.title;
            $('aaPoster').value = pick.poster_url;
            $('aaSynopsis').value = pick.synopsis;
            $('aaType').value = pick.item_type;
            $('aaRating').value = pick.rating;
            $('jikanResultsBox').innerHTML = '<div style="font-size:12px;color:#34d399;">✓ تم تعبئة بيانات الأنمي والبوستر تلقائياً!</div>';
          };
        });
      } catch {
        $('jikanResultsBox').innerHTML = '<div class="muted" style="font-size:12px;">تعذر البحث حالياً.</div>';
      }
    };
    $('addAnimeForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('/api/content/items', {
          method: 'POST',
          body: JSON.stringify({
            title: $('aaTitle').value.trim(),
            poster_url: $('aaPoster').value.trim(),
            synopsis: $('aaSynopsis').value.trim(),
            item_type: $('aaType').value,
            rating: parseFloat($('aaRating').value || '8.5'),
            has_sub: $('aaSub').checked,
            has_dub: $('aaDub').checked,
            is_featured: $('aaFeat').checked,
          }),
        });
        showToast('تمت إضافة العمل بنجاح ✓');
        closeModal();
        loadContentHub();
      } catch (err) { showToast(err.message); }
    };
  }

  function openAddEpisodeModal(animeId, animeTitle) {
    openModal(
      `إضافة حلقة — ${animeTitle}`,
      `
      <form id="addEpisodeForm">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div class="form-group"><label>الموسم</label><input id="epSeason" type="number" min="1" value="1" required /></div>
          <div class="form-group"><label>رقم الحلقة</label><input id="epNum" type="number" min="1" value="1" required /></div>
        </div>
        <div class="form-group"><label>عنوان الحلقة (اختياري)</label><input id="epTitle" placeholder="مثال: بداية المعركة" /></div>
        <div class="form-group">
          <label>نوع النسخة</label>
          <select id="epVer">
            <option value="sub">مترجم عربي</option>
            <option value="dub">مدبلج عربي</option>
          </select>
        </div>
        <div class="form-group">
          <label>ارفع ملف الحلقة من جهازك (MP4 / MKV / WEBM حتى 500 MB)</label>
          <input id="epFile" type="file" accept="video/*,.mp4,.mkv,.webm,.mov" />
        </div>
        <div class="form-group">
          <label>أو الصق رابط الفيديو المباشر (MP4)</label>
          <input id="epUrl" type="url" placeholder="https://.../episode1.mp4" />
        </div>
        <label class="toggle-row">
          <span>السماح بزر تنزيل الحلقة وحفظها على الجهاز</span>
          <input id="epDl" type="checkbox" checked />
        </label>
        <button id="epSubmitBtn" type="submit" class="btn btn-primary btn-block" style="margin-top:10px;">رفع وإضافة الحلقة</button>
      </form>
      `
    );
    $('addEpisodeForm').onsubmit = async (e) => {
      e.preventDefault();
      const f = $('epFile').files[0];
      const u = ($('epUrl').value || '').trim();
      if (!f && !u) return showToast('اختر ملف الفيديو من جهازك أو الصق رابطه');
      const btn = $('epSubmitBtn');
      btn.disabled = true;
      btn.textContent = '⏳ جاري رفع الحلقة...';
      try {
        const fd = new FormData();
        fd.append('season_num', $('epSeason').value || '1');
        fd.append('episode_num', $('epNum').value || '1');
        fd.append('title', $('epTitle').value.trim());
        fd.append('version_type', $('epVer').value);
        fd.append('video_url', u);
        fd.append('downloadable', $('epDl').checked ? 'true' : 'false');
        if (f) fd.append('file', f);
        await api(`/api/content/items/${animeId}/episodes`, { method: 'POST', body: fd });
        showToast('تمت إضافة الحلقة بنجاح ✓');
        closeModal();
        openContentDetail(animeId);
      } catch (err) {
        showToast(err.message || 'فشل رفع الحلقة');
        btn.disabled = false;
        btn.textContent = 'رفع وإضافة الحلقة';
      }
    };
  }

  init();
})();
