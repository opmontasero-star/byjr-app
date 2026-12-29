/* ============================================================================
   BYJR OWNER-ONLY INTERACTIVE ANIME CAT COMPANION (Rigged SVG + WebAudio Meow)
   Strictly enabled ONLY for Owner (state.user.is_owner) during private testing.
   ============================================================================ */
(function () {
  const LS_ENABLED = 'byjr_owner_cat_enabled_v1';
  const LS_SOUND = 'byjr_owner_cat_sound_v1';

  let rootEl = null;
  let hideTimer = null;
  let blinkTimer = null;
  let isShowing = false;
  let lastSoundAt = 0;
  let burstCount = 0;
  let audioCtx = null;

  function isEnabled() {
    const v = localStorage.getItem(LS_ENABLED);
    return v === null ? true : v === '1';
  }
  function isSoundOn() {
    const v = localStorage.getItem(LS_SOUND);
    return v === null ? true : v === '1';
  }
  function setEnabled(val) {
    localStorage.setItem(LS_ENABLED, val ? '1' : '0');
    if (!val) hideNow();
  }
  function setSoundOn(val) {
    localStorage.setItem(LS_SOUND, val ? '1' : '0');
  }

  function playMeowSound(force = false) {
    if (!force && !isSoundOn()) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastSoundAt < 4000) return;
    lastSoundAt = nowMs;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const t = audioCtx.currentTime;

      // Dual-oscillator feline vocal cord synthesis + sweeping vowel formant filter ("Mee-ow~")
      const osc1 = audioCtx.createOscillator();
      const osc2 = audioCtx.createOscillator();
      osc1.type = 'sawtooth';
      osc2.type = 'triangle';

      // Pitch contour: soft rise -> peak -> cute downward glide
      osc1.frequency.setValueAtTime(510, t);
      osc1.frequency.exponentialRampToValueAtTime(810, t + 0.14);
      osc1.frequency.exponentialRampToValueAtTime(730, t + 0.27);
      osc1.frequency.exponentialRampToValueAtTime(430, t + 0.48);

      osc2.frequency.setValueAtTime(1020, t);
      osc2.frequency.exponentialRampToValueAtTime(1620, t + 0.14);
      osc2.frequency.exponentialRampToValueAtTime(1460, t + 0.27);
      osc2.frequency.exponentialRampToValueAtTime(860, t + 0.48);

      // Vowel formant filter ("ee" ~ 1950Hz -> "aa/oo" ~ 850Hz)
      const formant = audioCtx.createBiquadFilter();
      formant.type = 'bandpass';
      formant.Q.setValueAtTime(4.2, t);
      formant.frequency.setValueAtTime(950, t);
      formant.frequency.exponentialRampToValueAtTime(2050, t + 0.15);
      formant.frequency.exponentialRampToValueAtTime(840, t + 0.48);

      const softLP = audioCtx.createBiquadFilter();
      softLP.type = 'lowpass';
      softLP.frequency.setValueAtTime(3400, t);

      const g1 = audioCtx.createGain();
      const g2 = audioCtx.createGain();
      const master = audioCtx.createGain();
      g1.gain.setValueAtTime(0.65, t);
      g2.gain.setValueAtTime(0.32, t);

      master.gain.setValueAtTime(0.0001, t);
      master.gain.linearRampToValueAtTime(0.24, t + 0.06);
      master.gain.setValueAtTime(0.22, t + 0.24);
      master.gain.exponentialRampToValueAtTime(0.0008, t + 0.50);

      osc1.connect(g1);
      osc2.connect(g2);
      g1.connect(formant);
      g2.connect(formant);
      formant.connect(softLP);
      softLP.connect(master);
      master.connect(audioCtx.destination);

      osc1.start(t);
      osc2.start(t);
      osc1.stop(t + 0.52);
      osc2.stop(t + 0.52);
    } catch {}
  }

  function buildCatSvg() {
    return `
      <svg class="byjr-cat-svg" viewBox="0 0 260 245" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <defs>
          <linearGradient id="catHoodie" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#f9a8d4"/>
            <stop offset="55%" stop-color="#ec4899"/>
            <stop offset="100%" stop-color="#be185d"/>
          </linearGradient>
          <linearGradient id="catFurGrey" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#9ca3af"/>
            <stop offset="55%" stop-color="#cbd5e1"/>
            <stop offset="100%" stop-color="#f8fafc"/>
          </linearGradient>
          <linearGradient id="catEarPink" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#f9a8d4"/>
            <stop offset="100%" stop-color="#f472b6"/>
          </linearGradient>
          <radialGradient id="catEyeIris" cx="48%" cy="42%" r="54%">
            <stop offset="0%" stop-color="#fbcfe8"/>
            <stop offset="38%" stop-color="#ec4899"/>
            <stop offset="78%" stop-color="#9d174d"/>
            <stop offset="100%" stop-color="#3b0724"/>
          </radialGradient>
          <radialGradient id="catBellGrad" cx="35%" cy="30%" r="70%">
            <stop offset="0%" stop-color="#ffffff"/>
            <stop offset="55%" stop-color="#f9a8d4"/>
            <stop offset="100%" stop-color="#9d174d"/>
          </radialGradient>
          <filter id="catPinkGlow" x="-25%" y="-25%" width="150%" height="150%">
            <feDropShadow dx="0" dy="0" stdDeviation="4.5" flood-color="#f472b6" flood-opacity="0.72"/>
          </filter>
        </defs>

        <!-- Glowing Pink Sparkles -->
        <g class="cat-sparkles" filter="url(#catPinkGlow)">
          <path class="cat-sp sp1" d="M214 68 L218 78 L228 82 L218 86 L214 96 L210 86 L200 82 L210 78 Z" fill="#fdf2f8"/>
          <path class="cat-sp sp2" d="M206 168 L209 175 L216 178 L209 181 L206 188 L203 181 L196 178 L203 175 Z" fill="#f9a8d4"/>
          <path class="cat-sp sp3" d="M28 60 L44 50 L49 62 L35 72 Z" fill="#f472b6" stroke="#fdf2f8" stroke-width="1.5"/>
          <path class="cat-sp sp4" d="M18 78 L33 74 L35 84 L20 88 Z" fill="#f9a8d4" stroke="#fdf2f8" stroke-width="1.4"/>
        </g>

        <!-- Body & Sleek Pink Hoodie -->
        <g class="cat-body" filter="url(#catPinkGlow)">
          <path d="M36 226 C38 186, 68 172, 122 172 C176 172, 206 186, 210 226 C182 238, 66 238, 36 226 Z" fill="url(#catHoodie)" stroke="#3b0724" stroke-width="3.2"/>
          <!-- Hoodie collar folds -->
          <path d="M56 186 C78 172, 166 172, 190 186 C174 202, 152 208, 122 208 C92 208, 70 202, 56 186 Z" fill="#fbcfe8" opacity="0.45"/>
          <!-- Hoodie drawstrings -->
          <path d="M95 196 C93 210, 91 222, 90 232" stroke="#fdf2f8" stroke-width="4" stroke-linecap="round" fill="none"/>
          <path d="M149 196 C151 210, 153 222, 154 232" stroke="#fdf2f8" stroke-width="4" stroke-linecap="round" fill="none"/>
          <!-- Pink Collar + Swaying Bell -->
          <path d="M78 178 C98 189, 146 189, 166 178 L164 191 C145 201, 99 201, 80 191 Z" fill="#db2777" stroke="#3b0724" stroke-width="2.5"/>
          <g class="cat-bell">
            <circle cx="122" cy="202" r="11" fill="url(#catBellGrad)" stroke="#3b0724" stroke-width="2.4"/>
            <line x1="112" y1="201" x2="132" y2="201" stroke="#3b0724" stroke-width="1.8"/>
            <circle cx="122" cy="205" r="2.6" fill="#3b0724"/>
            <line x1="122" y1="207" x2="122" y2="213" stroke="#3b0724" stroke-width="2"/>
          </g>
        </g>

        <!-- Head Group (turns/tilts smoothly toward user) -->
        <g class="cat-head">
          <!-- Left Ear (Independently Articulated) -->
          <g class="cat-ear-l">
            <path d="M68 84 L48 22 C46 15, 55 12, 62 18 L104 54 Z" fill="#8b8f99" stroke="#271422" stroke-width="3.2" stroke-linejoin="round"/>
            <path d="M68 74 L55 30 L94 58 Z" fill="url(#catEarPink)"/>
            <path d="M64 62 L73 56 L68 50 L77 48" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round" fill="none"/>
          </g>

          <!-- Right Ear (Independently Articulated) -->
          <g class="cat-ear-r">
            <path d="M148 56 L192 26 C199 21, 206 27, 203 35 L186 92 Z" fill="#8b8f99" stroke="#271422" stroke-width="3.2" stroke-linejoin="round"/>
            <path d="M156 60 L194 35 L182 82 Z" fill="url(#catEarPink)"/>
            <path d="M180 70 L172 64 L178 58 L169 55" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round" fill="none"/>
          </g>

          <!-- Main Head Shape (Grey & White Anime Tabby) -->
          <path d="M56 106 C54 68, 86 48, 126 50 C166 52, 194 74, 192 112 C192 132, 184 150, 170 162 C154 176, 138 182, 122 182 C104 182, 84 174, 70 160 C58 148, 48 134, 44 126 L54 122 L42 114 L56 106 Z" fill="url(#catFurGrey)" stroke="#271422" stroke-width="3.2" stroke-linejoin="round"/>

          <!-- White Face Mask (Cheeks & Muzzle) -->
          <path d="M62 126 C72 108, 94 102, 124 104 C154 106, 178 114, 186 130 C182 152, 162 176, 122 179 C84 179, 64 156, 62 126 Z" fill="#ffffff"/>

          <!-- Tabby Forehead Stripes (Cool Masculine Touch) -->
          <path d="M112 52 L117 78 L124 51 Z" fill="#64748b"/>
          <path d="M128 52 L127 80 L138 54 Z" fill="#64748b"/>
          <path d="M143 56 L138 78 L153 60 Z" fill="#64748b"/>
          <path d="M74 72 L96 82 L82 65 Z" fill="#64748b" opacity="0.85"/>
          <path d="M178 76 L158 86 L172 68 Z" fill="#64748b" opacity="0.85"/>

          <!-- Subtle Pink Cheek Rim Glow -->
          <ellipse cx="76" cy="134" rx="11" ry="5.5" fill="#f472b6" opacity="0.28"/>
          <ellipse cx="168" cy="138" rx="11" ry="5.5" fill="#f472b6" opacity="0.28"/>

          <!-- Left Eye (Expressive Anime Magenta Eye + Blink Eyelid) -->
          <g class="cat-eye-l">
            <g class="eye-open-l">
              <ellipse cx="96" cy="112" rx="16" ry="17" fill="#fff"/>
              <ellipse cx="98" cy="113" rx="12.5" ry="14.5" fill="url(#catEyeIris)"/>
              <ellipse cx="99" cy="114" rx="5.5" ry="7.2" fill="#2e041b"/>
              <circle cx="93" cy="107" r="4.2" fill="#ffffff"/>
              <circle cx="104" cy="120" r="2.1" fill="#fbcfe8"/>
              <path d="M77 104 C85 92, 108 92, 114 103" stroke="#1f0a17" stroke-width="5.2" stroke-linecap="round" fill="none"/>
            </g>
            <path class="eye-closed-l" d="M79 113 C88 106, 105 106, 113 113" stroke="#1f0a17" stroke-width="4.5" stroke-linecap="round" fill="none"/>
          </g>

          <!-- Right Eye (Supports BOTH Idle Blink AND Playful Wink!) -->
          <g class="cat-eye-r">
            <g class="eye-open-r">
              <ellipse cx="152" cy="115" rx="15.5" ry="16.5" fill="#fff"/>
              <ellipse cx="150" cy="116" rx="12" ry="14" fill="url(#catEyeIris)"/>
              <ellipse cx="149" cy="117" rx="5.2" ry="7" fill="#2e041b"/>
              <circle cx="145" cy="110" r="4" fill="#ffffff"/>
              <circle cx="155" cy="123" r="2" fill="#fbcfe8"/>
              <path d="M135 106 C142 95, 164 95, 170 107" stroke="#1f0a17" stroke-width="5.2" stroke-linecap="round" fill="none"/>
            </g>
            <!-- Cute Anime Wink Arc -->
            <path class="eye-wink-r" d="M135 117 C144 107, 161 107, 171 119" stroke="#1f0a17" stroke-width="4.8" stroke-linecap="round" fill="none"/>
          </g>

          <!-- Cute Pink Nose -->
          <path d="M120 128 L128 128 L124 134 Z" fill="#f472b6" stroke="#3b0724" stroke-width="1.2" stroke-linejoin="round"/>

          <!-- Articulated Mouth (Closed Smirk <-> Open Meow with Fang & Tongue) -->
          <g class="cat-mouth">
            <path class="mouth-closed" d="M111 141 Q118 147 124 140 Q130 147 137 141" stroke="#271422" stroke-width="2.8" stroke-linecap="round" fill="none"/>
            <g class="mouth-open">
              <path d="M108 139 Q124 144 139 140 C138 159, 130 167, 122 167 C113 167, 108 158, 108 139 Z" fill="#881337" stroke="#271422" stroke-width="2.4"/>
              <ellipse cx="122" cy="159" rx="9" ry="6.5" fill="#fb7185"/>
              <!-- Iconic Tiny Anime Fang -->
              <polygon points="111,141 115,141 112.5,147" fill="#ffffff"/>
              <polygon points="133,141 136.5,141 135,146" fill="#ffffff"/>
            </g>
          </g>

          <!-- Fine White Whiskers -->
          <g stroke="#ffffff" stroke-width="1.8" stroke-linecap="round" opacity="0.9">
            <line x1="56" y1="126" x2="26" y2="122"/>
            <line x1="54" y1="134" x2="24" y2="136"/>
            <line x1="190" y1="128" x2="216" y2="124"/>
            <line x1="188" y1="137" x2="214" y2="140"/>
          </g>
        </g>

        <!-- Articulated Waving Paw (Matches Reference Pink Pads!) -->
        <g class="cat-paw">
          <path d="M36 218 C32 192, 34 170, 52 164 C68 159, 82 170, 82 190 L80 220 Z" fill="#ffffff" stroke="#271422" stroke-width="3.2" stroke-linejoin="round"/>
          <ellipse cx="58" cy="196" rx="11" ry="9" fill="#f9a8d4"/>
          <circle cx="46" cy="181" r="4.2" fill="#f9a8d4"/>
          <circle cx="57" cy="175" r="4.5" fill="#f9a8d4"/>
          <circle cx="69" cy="180" r="4.2" fill="#f9a8d4"/>
        </g>
      </svg>
    `;
  }

  function ensureOverlay() {
    if (rootEl) return rootEl;
    rootEl = document.createElement('div');
    rootEl.id = 'byjrAnimeCatOverlay';
    rootEl.className = 'byjr-cat-overlay hidden';
    rootEl.innerHTML = `
      <div class="byjr-cat-stage">
        <div class="byjr-cat-bubble" id="byjrCatBubble">
          <span>Meow~</span>
          <span class="byjr-cat-badge hidden" id="byjrCatBurstBadge">+1</span>
        </div>
        ${buildCatSvg()}
      </div>
    `;
    document.body.appendChild(rootEl);
    return rootEl;
  }

  function stopIdleBlink() {
    if (blinkTimer) {
      clearInterval(blinkTimer);
      blinkTimer = null;
    }
  }

  function startIdleBlink() {
    stopIdleBlink();
    blinkTimer = setInterval(() => {
      if (!rootEl || !isShowing) return;
      if (rootEl.classList.contains('is-winking')) return;
      rootEl.classList.add('is-blinking');
      setTimeout(() => rootEl && rootEl.classList.remove('is-blinking'), 180);
    }, 2200);
  }

  function hideNow() {
    if (!rootEl) return;
    stopIdleBlink();
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = null;
    isShowing = false;
    burstCount = 0;
    rootEl.classList.remove('is-visible', 'is-winking', 'is-meowing', 'is-blinking', 'is-burst');
    rootEl.classList.add('is-exiting');
    setTimeout(() => {
      if (!isShowing && rootEl) {
        rootEl.classList.add('hidden');
        rootEl.classList.remove('is-exiting');
      }
    }, 420);
  }

  function trigger(opts = {}) {
    const isTest = !!opts.test;
    if (!isTest && !isEnabled()) return;
    const el = ensureOverlay();

    // Smart batching: if cat is already visible, do a cute ear-twitch + sparkle pulse without spamming!
    if (isShowing && !isTest) {
      burstCount += 1;
      const b = document.getElementById('byjrCatBurstBadge');
      if (b) {
        b.textContent = `+${burstCount}`;
        b.classList.remove('hidden');
      }
      el.classList.remove('is-burst');
      void el.offsetWidth;
      el.classList.add('is-burst');
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(hideNow, 2800);
      return;
    }

    burstCount = 0;
    const b = document.getElementById('byjrCatBurstBadge');
    if (b) b.classList.add('hidden');

    if (hideTimer) clearTimeout(hideTimer);
    isShowing = true;
    el.classList.remove('hidden', 'is-exiting', 'is-winking', 'is-meowing', 'is-blinking', 'is-burst');
    void el.offsetWidth;
    el.classList.add('is-visible');

    // Step 1 (0.32s): Wink + wave + sparkles
    setTimeout(() => {
      if (!isShowing) return;
      el.classList.add('is-winking');
    }, 320);

    // Step 2 (0.52s): Open mouth + Meow~ bubble + Meow sound
    setTimeout(() => {
      if (!isShowing) return;
      el.classList.add('is-meowing');
      playMeowSound(isTest);
    }, 520);

    // Step 3 (1.12s): Close mouth cleanly after Meow
    setTimeout(() => {
      if (!isShowing) return;
      el.classList.remove('is-meowing');
    }, 1150);

    // Step 4 (1.85s): Unwink & start natural idle blinking
    setTimeout(() => {
      if (!isShowing) return;
      el.classList.remove('is-winking');
      startIdleBlink();
    }, 1850);

    // Step 5 (4.6s): Graceful smooth exit
    hideTimer = setTimeout(hideNow, 4600);
  }

  function renderOwnerSettingsCard(isOwner) {
    const card = document.getElementById('ownerAnimeCatSettingCard');
    if (!card) return;
    card.classList.toggle('hidden', !isOwner);
    if (!isOwner) return;

    const enCb = document.getElementById('ownerCatEnabledToggle');
    const sndCb = document.getElementById('ownerCatSoundToggle');
    const testBtn = document.getElementById('ownerCatTestBtn');
    if (enCb) {
      enCb.checked = isEnabled();
      enCb.onchange = () => setEnabled(enCb.checked);
    }
    if (sndCb) {
      sndCb.checked = isSoundOn();
      sndCb.onchange = () => setSoundOn(sndCb.checked);
    }
    if (testBtn) {
      testBtn.onclick = () => trigger({ test: true });
    }
  }

  window.ByjrAnimeCat = {
    trigger,
    hide: hideNow,
    isEnabled,
    isSoundOn,
    setEnabled,
    setSoundOn,
    renderOwnerSettingsCard,
  };
})();
