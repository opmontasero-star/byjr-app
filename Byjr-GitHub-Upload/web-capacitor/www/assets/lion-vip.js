/* ============================================================================
   BYJR EXCLUSIVE ANIMATED ANIME LION VIP AVATAR & GOLD-FIRE FRAME
   Strictly for user 229900666 ("الطاهش البطاش")
   Layered rigged SVG with continuous fire mane, embers, blinking eyes &
   interactive blazing roar shockwave (GPU-accelerated, zero static image).
   ============================================================================ */
(function () {
  const LION_PAGER = '229900666';
  let lionAudioCtx = null;

  function cleanNum(v) {
    return String(v || '').replace(/\D/g, '');
  }

  function getCurrentLoggedInPager() {
    if (window.__byjrCurrentPager) return cleanNum(window.__byjrCurrentPager);
    try {
      const cached = JSON.parse(localStorage.getItem('pager_cached_user') || '{}');
      return cleanNum(cached && cached.pager_number);
    } catch {
      return '';
    }
  }

  function isLionUser(pagerNumber) {
    // STRICTLY SELF-ONLY: Animated Lion VIP & Gold-Fire frame ONLY appears to 229900666 himself, never to other users!
    const target = cleanNum(pagerNumber);
    const me = getCurrentLoggedInPager();
    return target === LION_PAGER && me === LION_PAGER;
  }

  function playSubtleRoarSfx() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!lionAudioCtx) lionAudioCtx = new AC();
      if (lionAudioCtx.state === 'suspended') lionAudioCtx.resume().catch(() => {});
      const t = lionAudioCtx.currentTime;

      // Deep cinematic low-growl + fiery ember whoosh
      const osc = lionAudioCtx.createOscillator();
      const sub = lionAudioCtx.createOscillator();
      osc.type = 'sawtooth';
      sub.type = 'triangle';
      osc.frequency.setValueAtTime(118, t);
      osc.frequency.exponentialRampToValueAtTime(162, t + 0.14);
      osc.frequency.exponentialRampToValueAtTime(74, t + 0.72);
      sub.frequency.setValueAtTime(62, t);
      sub.frequency.exponentialRampToValueAtTime(42, t + 0.72);

      const lp = lionAudioCtx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.Q.setValueAtTime(2.8, t);
      lp.frequency.setValueAtTime(240, t);
      lp.frequency.exponentialRampToValueAtTime(980, t + 0.18);
      lp.frequency.exponentialRampToValueAtTime(210, t + 0.72);

      const gain = lionAudioCtx.createGain();
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.16, t + 0.1);
      gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.76);

      osc.connect(lp);
      sub.connect(lp);
      lp.connect(gain);
      gain.connect(lionAudioCtx.destination);
      osc.start(t);
      sub.start(t);
      osc.stop(t + 0.78);
      sub.stop(t + 0.78);

      // Fiery spark shimmer noise burst
      const bufLen = Math.floor(lionAudioCtx.sampleRate * 0.45);
      const buf = lionAudioCtx.createBuffer(1, bufLen, lionAudioCtx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < bufLen; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / bufLen);
      const noise = lionAudioCtx.createBufferSource();
      noise.buffer = buf;
      const bp = lionAudioCtx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1400, t);
      bp.frequency.exponentialRampToValueAtTime(3200, t + 0.4);
      bp.Q.setValueAtTime(1.2, t);
      const ng = lionAudioCtx.createGain();
      ng.gain.setValueAtTime(0.06, t);
      ng.gain.exponentialRampToValueAtTime(0.0005, t + 0.44);
      noise.connect(bp);
      bp.connect(ng);
      ng.connect(lionAudioCtx.destination);
      noise.start(t);
      noise.stop(t + 0.45);
    } catch {}
  }

  let _uidCounter = 0;

  function buildLionSvg(detailed) {
    const u = `ln${++_uidCounter}`;
    return `
      <svg class="byjr-lion-svg ${detailed ? 'is-detailed' : 'is-mini'}" viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <defs>
          <radialGradient id="${u}_bg" cx="50%" cy="46%" r="54%">
            <stop offset="0%" stop-color="#451a03"/>
            <stop offset="55%" stop-color="#1c0a02"/>
            <stop offset="100%" stop-color="#090402"/>
          </radialGradient>
          <radialGradient id="${u}_aura" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#fde047" stop-opacity="0.55"/>
            <stop offset="50%" stop-color="#f97316" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#dc2626" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="${u}_fireOuter" x1="0%" y1="100%" x2="0%" y2="0%">
            <stop offset="0%" stop-color="#b91c1c"/>
            <stop offset="42%" stop-color="#ea580c"/>
            <stop offset="78%" stop-color="#f59e0b"/>
            <stop offset="100%" stop-color="#fef08a"/>
          </linearGradient>
          <linearGradient id="${u}_maneGold" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="#fef08a"/>
            <stop offset="38%" stop-color="#f59e0b"/>
            <stop offset="74%" stop-color="#b45309"/>
            <stop offset="100%" stop-color="#451a03"/>
          </linearGradient>
          <linearGradient id="${u}_fur" x1="50%" y1="0%" x2="50%" y2="100%">
            <stop offset="0%" stop-color="#fef3c7"/>
            <stop offset="52%" stop-color="#fbbf24"/>
            <stop offset="100%" stop-color="#d97706"/>
          </linearGradient>
          <linearGradient id="${u}_furShade" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stop-color="#d97706"/>
            <stop offset="100%" stop-color="#78350f"/>
          </linearGradient>
          <radialGradient id="${u}_eye" cx="50%" cy="48%" r="55%">
            <stop offset="0%" stop-color="#ffffff"/>
            <stop offset="28%" stop-color="#fef08a"/>
            <stop offset="72%" stop-color="#f59e0b"/>
            <stop offset="100%" stop-color="#b45309"/>
          </radialGradient>
          <radialGradient id="${u}_mouthFire" cx="50%" cy="40%" r="60%">
            <stop offset="0%" stop-color="#fef08a"/>
            <stop offset="45%" stop-color="#ea580c"/>
            <stop offset="100%" stop-color="#450a0a"/>
          </radialGradient>
          <clipPath id="${u}_clip">
            <circle cx="100" cy="100" r="98"/>
          </clipPath>
        </defs>

        <g clip-path="url(#${u}_clip)">
          <!-- Obsidian Volcanic Backdrop + Breathing Fire Aura -->
          <circle cx="100" cy="100" r="100" fill="url(#${u}_bg)"/>
          <circle class="lion-aura" cx="100" cy="96" r="88" fill="url(#${u}_aura)"/>

          <!-- Expanding Roar Shockwave Rings (Triggered on Hover/Tap) -->
          <circle class="lion-shockwave sw1" cx="100" cy="106" r="34" fill="none" stroke="#fef08a" stroke-width="3.5" opacity="0"/>
          <circle class="lion-shockwave sw2" cx="100" cy="106" r="34" fill="none" stroke="#f97316" stroke-width="2.5" opacity="0"/>

          <!-- Layer 1: Blazing Outer Flame Mane -->
          <g class="lion-mane-fire">
            <path d="M100 8 L113 33 L134 12 L135 39 L161 24 L152 52 L182 47 L164 74 L193 80 L169 102 L192 119 L165 129 L179 156 L149 155 L154 181 L126 171 L117 192 L100 176 L83 192 L74 171 L46 181 L51 155 L21 156 L35 129 L8 119 L31 102 L7 80 L36 74 L18 47 L48 52 L39 24 L65 39 L66 12 L87 33 Z"
                  fill="url(#${u}_fireOuter)" opacity="0.95"/>
          </g>

          <!-- Layer 2: Inner Sculpted Golden Anime Mane -->
          <g class="lion-mane-inner">
            <path d="M100 22 L114 42 L133 28 L136 52 L159 44 L151 70 L174 72 L158 94 L176 112 L154 122 L166 146 L141 146 L142 170 L118 160 L100 174 L82 160 L58 170 L59 146 L34 146 L46 122 L24 112 L42 94 L26 72 L49 70 L41 44 L64 52 L67 28 L86 42 Z"
                  fill="url(#${u}_maneGold)" stroke="#1f0d03" stroke-width="2.6" stroke-linejoin="round"/>
            <!-- Highlighted Sharp Flame Locks -->
            <path d="M100 28 L108 48 L92 48 Z" fill="#fef9c3" opacity="0.85"/>
            <path d="M62 46 L76 62 L58 64 Z" fill="#fde047" opacity="0.72"/>
            <path d="M138 46 L142 64 L124 62 Z" fill="#fde047" opacity="0.72"/>
          </g>

          <!-- Layer 3: Head, Articulated Ears & Noble Anime Lion Face -->
          <g class="lion-head">
            <!-- Left & Right Ears -->
            <g class="lion-ear-l">
              <path d="M63 68 L50 42 L78 55 Z" fill="#d97706" stroke="#1f0d03" stroke-width="2.4" stroke-linejoin="round"/>
              <path d="M64 63 L56 49 L73 57 Z" fill="#fef08a" opacity="0.65"/>
            </g>
            <g class="lion-ear-r">
              <path d="M137 68 L150 42 L122 55 Z" fill="#d97706" stroke="#1f0d03" stroke-width="2.4" stroke-linejoin="round"/>
              <path d="M136 63 L144 49 L127 57 Z" fill="#fef08a" opacity="0.65"/>
            </g>

            <!-- Angular Face Shield -->
            <path d="M100 54 L132 62 L145 86 L138 118 L124 139 L100 148 L76 139 L62 118 L55 86 L68 62 Z"
                  fill="url(#${u}_fur)" stroke="#1c0d04" stroke-width="3" stroke-linejoin="round"/>

            <!-- Side Cheek Shading (Sharp Anime Planes) -->
            <path d="M68 62 L79 88 L74 118 L62 118 L55 86 Z" fill="url(#${u}_furShade)" opacity="0.48"/>
            <path d="M132 62 L121 88 L126 118 L138 118 L145 86 Z" fill="url(#${u}_furShade)" opacity="0.48"/>

            <!-- Royal Golden Forehead Crown Mark -->
            <path class="lion-crest-mark" d="M100 58 L106 68 L100 79 L94 68 Z" fill="#fef08a" stroke="#92400e" stroke-width="1.3"/>
            <path d="M84 68 L94 76 M116 68 L106 76" stroke="#92400e" stroke-width="1.8" stroke-linecap="round"/>

            <!-- Fierce Anime Battle Scar Over Right Brow -->
            <path d="M114 70 L125 99" stroke="#991b1b" stroke-width="2.2" stroke-linecap="round" opacity="0.82"/>

            <!-- Bold Angular Brows -->
            <path class="lion-brow-l" d="M65 82 L92 91 L87 95 L63 87 Z" fill="#2b1203"/>
            <path class="lion-brow-r" d="M135 82 L108 91 L113 95 L137 87 Z" fill="#2b1203"/>

            <!-- Blazing Anime Eyes (Blink + Golden Flare) -->
            <g class="lion-eyes">
              <g class="lion-eye-l">
                <polygon points="69,89 91,95 85,103 70,99" fill="#1c0802"/>
                <ellipse cx="81" cy="96.5" rx="6.6" ry="4.4" fill="url(#${u}_eye)"/>
                <ellipse cx="81.5" cy="96.5" rx="1.7" ry="4.2" fill="#1c0802"/>
                <circle cx="78.5" cy="94.8" r="1.4" fill="#ffffff"/>
              </g>
              <g class="lion-eye-r">
                <polygon points="131,89 109,95 115,103 130,99" fill="#1c0802"/>
                <ellipse cx="119" cy="96.5" rx="6.6" ry="4.4" fill="url(#${u}_eye)"/>
                <ellipse cx="118.5" cy="96.5" rx="1.7" ry="4.2" fill="#1c0802"/>
                <circle cx="116" cy="94.8" r="1.4" fill="#ffffff"/>
              </g>
              <!-- Glowing Eye Flare Streaks on Roar -->
              <g class="lion-eye-flare">
                <path d="M58 95 L93 97 L58 99 Z" fill="#fef08a"/>
                <path d="M142 95 L107 97 L142 99 Z" fill="#fef08a"/>
              </g>
            </g>

            <!-- Nose Bridge & Bold Lion Nose -->
            <path d="M93 91 L90 112 L110 112 L107 91" fill="#fde68a" opacity="0.5"/>
            <path d="M89 111 L111 111 L100 121 Z" fill="#2b0f03" stroke="#1c0802" stroke-width="1.2" stroke-linejoin="round"/>
            <path d="M93 113 L103 113" stroke="#f59e0b" stroke-width="1.4" stroke-linecap="round" opacity="0.65"/>

            <!-- Articulated Muzzle & Roaring Jaw -->
            <g class="lion-mouth-closed">
              <path d="M100 121 L100 126" stroke="#1c0802" stroke-width="2.4"/>
              <path d="M80 130 Q91 124 100 126 Q109 124 120 130" stroke="#1c0802" stroke-width="2.6" stroke-linecap="round" fill="none"/>
              <!-- Subtle fierce upper fang tips -->
              <polygon points="84,129 88,128 86,133.5" fill="#fff"/>
              <polygon points="116,129 112,128 114,133.5" fill="#fff"/>
              <!-- Chin Fur -->
              <path d="M86 138 Q100 146 114 138" stroke="#fef3c7" stroke-width="2.6" stroke-linecap="round" fill="none" opacity="0.85"/>
            </g>

            <!-- Roaring Open Jaw (Reveals on Tap / Hover / Entrance!) -->
            <g class="lion-mouth-roar">
              <path d="M78 124 Q100 118 122 124 C124 148, 114 162, 100 162 C86 162, 76 148, 78 124 Z" fill="url(#${u}_mouthFire)" stroke="#1c0802" stroke-width="2.8"/>
              <!-- Upper Fangs -->
              <polygon points="83,124 89,124 86,136" fill="#ffffff"/>
              <polygon points="117,124 111,124 114,136" fill="#ffffff"/>
              <!-- Lower Fangs -->
              <polygon points="87,154 91,155 89,144" fill="#fef3c7"/>
              <polygon points="113,154 109,155 111,144" fill="#fef3c7"/>
              <!-- Glowing Tongue -->
              <ellipse cx="100" cy="151" rx="9" ry="5.5" fill="#ef4444"/>
              <ellipse cx="100" cy="150" rx="5" ry="2.5" fill="#fca5a5"/>
            </g>

            <!-- Fine Golden Whisker Lines -->
            <g stroke="#fef08a" stroke-width="1.2" stroke-linecap="round" opacity="0.7">
              <line x1="77" y1="120" x2="54" y2="117"/>
              <line x1="76" y1="126" x2="52" y2="128"/>
              <line x1="123" y1="120" x2="146" y2="117"/>
              <line x1="124" y1="126" x2="148" y2="128"/>
            </g>
          </g>

          <!-- Layer 7: Continuously Rising Golden Fire Embers -->
          <g class="lion-embers">
            <circle class="emb e1" cx="42" cy="168" r="2.6" fill="#fef08a"/>
            <circle class="emb e2" cx="158" cy="162" r="2.2" fill="#fb923c"/>
            <circle class="emb e3" cx="68" cy="180" r="1.9" fill="#fde047"/>
            <circle class="emb e4" cx="136" cy="176" r="2.5" fill="#fef08a"/>
            <circle class="emb e5" cx="28" cy="128" r="2.1" fill="#f97316"/>
            <circle class="emb e6" cx="172" cy="122" r="2.3" fill="#fde047"/>
          </g>
        </g>
      </svg>
    `;
  }

  function triggerRoar(el, withSfx) {
    if (!el) return;
    el.classList.remove('is-roaring');
    void el.offsetWidth;
    el.classList.add('is-roaring');
    if (withSfx) playSubtleRoarSfx();
    clearTimeout(el.__lionRoarT);
    el.__lionRoarT = setTimeout(() => el.classList.remove('is-roaring'), 1150);
  }

  function mountAvatar(el, pagerNumber, opts = {}) {
    if (!el) return false;
    const isLion = isLionUser(pagerNumber);
    const existing = el.querySelector('.byjr-lion-svg-wrap');
    if (!isLion) {
      if (existing) existing.remove();
      el.classList.remove('lion-vip-avatar-host', 'avatar-vip-gold-fire', 'is-roaring');
      if (el.__lionClickHandler) {
        el.removeEventListener('click', el.__lionClickHandler);
        delete el.__lionClickHandler;
      }
      return false;
    }

    el.textContent = '';
    el.style.backgroundImage = '';
    el.style.backgroundColor = '#140702';
    el.classList.remove('avatar-vip-gold');
    el.classList.add('lion-vip-avatar-host', 'avatar-vip-gold-fire');

    const detailed = !!opts.detailed;
    if (!existing || existing.dataset.detailed !== (detailed ? '1' : '0')) {
      if (existing) existing.remove();
      const wrap = document.createElement('span');
      wrap.className = 'byjr-lion-svg-wrap';
      wrap.dataset.detailed = detailed ? '1' : '0';
      wrap.innerHTML = buildLionSvg(detailed);
      el.appendChild(wrap);
    }

    if (opts.interactive) {
      el.style.cursor = 'pointer';
      el.title = 'اضغط لإطلاق زئير الأسد الذهبي 🦁🔥';
      if (!el.__lionClickHandler) {
        el.__lionClickHandler = (ev) => {
          ev.stopPropagation();
          triggerRoar(el, true);
        };
        el.addEventListener('click', el.__lionClickHandler);
      }
      if (opts.entranceRoar) {
        setTimeout(() => triggerRoar(el, false), 260);
      }
    }
    return true;
  }

  function inlineMiniHtml() {
    return `<span class="byjr-lion-svg-wrap" data-detailed="0">${buildLionSvg(false)}</span>`;
  }

  window.ByjrLionVip = {
    isLionUser,
    mountAvatar,
    inlineMiniHtml,
    triggerRoar,
  };
})();
