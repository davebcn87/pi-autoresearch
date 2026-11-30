(() => {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const mobileQuery = window.matchMedia('(max-width: 640px)');
  const isCompact = () => mobileQuery.matches;
  document.body.classList.add('motion-on');

  const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const d = (s) => `<span class="a-d">${s}</span>`;
  const g = (s) => `<span class="a-g">${s}</span>`;
  const y = (s) => `<span class="a-y">${s}</span>`;
  const r = (s) => `<span class="a-r">${s}</span>`;
  const bl = (s) => `<span class="a-bl">${s}</span>`;
  const p = (s) => `<span class="a-p">${s}</span>`;
  const b = (s) => `<span class="a-b">${s}</span>`;
  const w = (s) => `<span class="a-w">${s}</span>`;

  function piFooter({ cols, input = '', ctxPct = '38.4%', paused = false, branch = 'autoresearch/build-speed' }) {
    const rule = p('─'.repeat(cols));
    const prompt = input ? ` ${w(input)}<span class="a-cur"> </span>` : ` <span class="a-cur"> </span>`;
    const shortBranch = cols < 48 ? 'autoresearch/build' : branch;
    const pathLine = d(`~/site (${shortBranch})`);
    const right = paused ? y('autoresearch paused') : d(cols < 48 ? 'opus • high' : '(anthropic) claude-opus • high');
    const leftText = `${ctxPct}/200k (auto)`;
    const rightLen = paused ? 'autoresearch paused'.length : (cols < 48 ? 11 : 30);
    const pad = ' '.repeat(Math.max(2, cols - leftText.length - rightLen));
    return `${rule}\n${prompt}\n${rule}\n${pathLine}\n${d(leftText)}${pad}${right}`;
  }

  function piScreen(body, footerOpts, totalRows) {
    const footer = piFooter(footerOpts);
    const gap = Math.max(1, totalRows - body.split('\n').length - footer.split('\n').length);
    return `${body}${'\n'.repeat(gap + 1)}${footer}`;
  }

  // Reading progress hairline
  const progress = document.getElementById('read-progress');
  const syncProgress = () => {
    const max = document.documentElement.scrollHeight - window.innerHeight;
    progress.style.transform = `scaleX(${max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0})`;
  };
  syncProgress();
  window.addEventListener('scroll', syncProgress, { passive: true });
  window.addEventListener('resize', syncProgress, { passive: true });

  // Scroll reveals
  const onVisible = new Map();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('is-visible');
      const run = onVisible.get(entry.target);
      if (run) {
        onVisible.delete(entry.target);
        run();
      }
      observer.unobserve(entry.target);
    }
  }, { rootMargin: '0px 0px -6% 0px', threshold: 0.1 });
  document.querySelectorAll('.reveal').forEach((el) => observer.observe(el));

  // Copy buttons
  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    let resetTimer = null;
    btn.addEventListener('click', async () => {
      await copyText(btn.dataset.copy);
      const label = btn.hasAttribute('data-copy-label') ? btn : btn.querySelector('[data-copy-label]');
      if (!label) return;
      clearTimeout(resetTimer);
      label.classList.add('is-swapping');
      setTimeout(() => {
        label.textContent = '✓ Copied';
        btn.classList.add('is-copied');
        label.classList.remove('is-swapping');
      }, reduced ? 0 : 85);
      resetTimer = setTimeout(() => {
        label.classList.add('is-swapping');
        setTimeout(() => {
          label.textContent = 'Copy';
          btn.classList.remove('is-copied');
          label.classList.remove('is-swapping');
        }, reduced ? 0 : 85);
      }, 1800);
    });
  });

  // 1. 1.x vs 2.0 ASCII box-drawing race
  const raceFigure = document.getElementById('race-figure');
  const raceScreen = document.getElementById('race-screen');
  let raceStep = reduced ? 5 : -1;
  let raceTimers = [];

  function drawBoxRow(boxes, activeIndex) {
    const style = (box, idx) => {
      if (idx === activeIndex) return box.kind === 'tool' ? 'a-hi-g' : 'a-hi-y';
      const base = box.kind === 'tool' ? 'a-g' : 'a-y';
      return activeIndex >= 0 && idx < activeIndex ? `${base} a-dim-box` : base;
    };
    const top = boxes.map((box, i) => `<span class="${style(box, i)}">┌${'─'.repeat(box.label.length + 2)}┐</span>`).join('   ');
    const mid = boxes.map((box, i) => `<span class="${style(box, i)}">│ ${box.label} │</span>`).join(d('──▶'));
    const bot = boxes.map((box, i) => `<span class="${style(box, i)}">└${'─'.repeat(box.label.length + 2)}┘</span>`).join('   ');
    return { top, mid, bot };
  }

  function renderRace() {
    const compact = isCompact();
    const v1Active = raceStep >= 0 && raceStep <= 4 ? raceStep : -1;
    const v2Active = raceStep >= 0 && raceStep <= 1 ? raceStep : -1;
    const v2Done = raceStep >= 2;
    const v1Done = raceStep >= 5;

    const v1Status = v1Active === 0 ? y('editing…')
      : v1Active === 1 ? g('running benchmark…')
      : v1Active === 2 ? y('model reading output…')
      : v1Active === 3 ? y('model picking verdict…')
      : v1Active === 4 ? g('calling log_experiment…')
      : d('2 model turns · 3 places to slip');

    const v2Status = v2Active === 0 ? y('editing…')
      : v2Active === 1 ? g('running, deciding, logging…')
      : v2Done ? g('✓ done in 1 turn · 0 manual steps')
      : d('1 model turn · 0 manual steps');

    if (compact) {
      const stepLine = (label, kind, idx, active) => {
        const cls = idx === active
          ? (kind === 'tool' ? 'a-hi-g' : 'a-hi-y')
          : `${kind === 'tool' ? 'a-g' : 'a-y'}${active > idx ? ' a-dim-box' : ''}`;
        return `${idx === active ? '▶' : ' '} <span class="${cls}">[ ${label} ]</span>`;
      };
      raceScreen.innerHTML =
`${d('1.x')}  ${v1Status}
${stepLine('edit', 'agent', 0, v1Active)}
    ${d('↓')}
${stepLine('run_experiment', 'tool', 1, v1Active)}
    ${d('↓')}
${stepLine('read number', 'agent', 2, v1Active)}  ${d('← model')}
    ${d('↓')}
${stepLine('pick status', 'agent', 3, v1Active)}  ${d('← model')}
    ${d('↓')}
${stepLine('log_experiment', 'tool', 4, v1Active)}

${g(b('2.0'))}  ${v2Status}
${stepLine('edit', 'agent', 0, v2Active)}
    ${d('↓')}
${stepLine('run_experiment', 'tool', 1, v2Active)}${v2Done ? `  ${g('✓')}` : ''}`;
      return;
    }

    const v1Boxes = [
      { label: 'edit', kind: 'agent' },
      { label: 'run_experiment', kind: 'tool' },
      { label: 'read #', kind: 'agent' },
      { label: 'pick status', kind: 'agent' },
      { label: 'log_experiment', kind: 'tool' },
    ];
    const v2Boxes = [
      { label: 'edit', kind: 'agent' },
      { label: 'run_experiment', kind: 'tool' },
    ];
    const r1 = drawBoxRow(v1Boxes, v1Active);
    const r2 = drawBoxRow(v2Boxes, v2Active);
    const doneBanner = v2Done ? `   <span class="a-inv-g"> ✓ decided, committed &amp; logged </span>` : '';

    let col = 2;
    const centers = v1Boxes.map((box) => {
      const width = box.label.length + 4;
      const center = col + Math.floor(width / 2);
      col += width + 3;
      return center;
    });
    const [c2, c3, c4] = [centers[2], centers[3], centers[4]];
    const carets = ' '.repeat(c2) + '▲' + ' '.repeat(c3 - c2 - 1) + '▲' + ' '.repeat(c4 - c3 - 1) + '▲';
    const noteText = v1Done ? ' model had to get all 3 right ' : ' 3 places for memory to slip ';
    const spanLen = c4 - c2 - 1;
    const leftDash = Math.max(1, Math.floor((spanLen - noteText.length) / 2));
    const rightDash = Math.max(1, spanLen - noteText.length - leftDash);
    const v1Note = d(`${carets}\n${' '.repeat(c2)}└${'─'.repeat(leftDash)}${noteText}${'─'.repeat(rightDash)}┘`);

    raceScreen.innerHTML =
`${d('1.x')}  ${v1Status}
  ${r1.top}
  ${r1.mid}
  ${r1.bot}
${v1Note}

${g(b('2.0'))}  ${v2Status}
  ${r2.top}
  ${r2.mid}${doneBanner}
  ${r2.bot}`;
  }

  function playRace() {
    raceTimers.forEach(clearTimeout);
    raceTimers = [];
    if (reduced) { raceStep = 5; renderRace(); return; }
    [0, 520, 1220, 1880, 2520, 3150].forEach((ms, i) => {
      raceTimers.push(setTimeout(() => { raceStep = i; renderRace(); }, ms));
    });
  }
  document.getElementById('replay-race').addEventListener('click', playRace);
  renderRace();
  if (!reduced) onVisible.set(raceFigure, () => setTimeout(playRace, 260));

  // 2. Interactive verdict terminal
  const VERDICTS = {
    keep: {
      title: 'run_experiment — keep',
      git: 'code + .auto/ committed',
      render(compact) {
        const cols = compact ? 42 : 76;
        const body = compact
          ? `${g(b('✅ KEEP #12'))}: Cache resized photos\n${d('Baseline:')} 48s ${d('| this:')} ${g('31.20s (-12.4%)')}\n${w('⏱ Loop 7m 2s · run 32s · checks 10s')}\n${d('📝 Git: committed 4f2a9c1')}\n${d('📝 Git (.auto): committed learnings')}`
          : `${g(b('✅ KEEP #12'))}: Cache resized photos between builds\n${d('Baseline build_s: 48s | this:')} ${g('31.20s (-12.4% vs best, -35.0% vs baseline)')}\n${w('⏱ Loop 7m 2s · run 32s · checks 10s · longest: agent/other 6m 20s')}\n${d('📝 Git: committed — [autoresearch/build-speed 4f2a9c1] Cache resized photos')}\n${d('📝 Git (.auto): committed learnings')}`;
        return piScreen(body, { cols, ctxPct: '38.4%' }, 11);
      },
    },
    discard: {
      title: 'run_experiment — discard',
      git: 'code undone · .auto/ committed',
      render(compact) {
        const cols = compact ? 42 : 76;
        const body = compact
          ? `${y(b('– DISCARD #12'))}: Batch photo writes\n${d('Baseline:')} 48s ${d('| this:')} ${y('37.80s (+6.2%)')}\n${w('⏱ Loop 3m 18s · run 38s · checks 10s')}\n${d('📝 Git: reverted code — .auto/ kept')}\n${d('📝 Git (.auto): committed learnings')}`
          : `${y(b('– DISCARD #12'))}: Batch photo writes in parallel\n${d('Baseline build_s: 48s | this:')} ${y('37.80s (+6.2% vs best, -21.3% vs baseline)')}\n${w('⏱ Loop 3m 18s · run 38s · checks 10s · longest: agent/other 2m 30s')}\n${d('📝 Git: reverted code changes (discard) — .auto/ preserved')}\n${d('📝 Git (.auto): committed learnings')}`;
        return piScreen(body, { cols, ctxPct: '39.8%' }, 11);
      },
    },
    checks_failed: {
      title: 'run_experiment — checks_failed',
      git: 'code undone · .auto/ committed',
      render(compact) {
        const cols = compact ? 42 : 76;
        const body = compact
          ? `${r(b('⚠️ CHECKS FAILED #12'))}: Skip validation\n${r('💥 Checks failed (.auto/checks.sh) 10s')}\n${w('⏱ Loop 2m 44s · run 27s · checks 10s')}\n${d('📝 Git: reverted code — .auto/ kept')}\n${d('📝 Git (.auto): committed learnings')}`
          : `${r(b('⚠️ CHECKS FAILED #12'))}: Skip image metadata validation\n${r('💥 Checks failed (.auto/checks.sh) in 10s')}\n${w('⏱ Loop 2m 44s · run 27s · checks 10s · longest: agent/other 2m 7s')}\n${d('📝 Git: reverted code changes (checks_failed) — .auto/ preserved')}\n${d('📝 Git (.auto): committed learnings')}`;
        return piScreen(body, { cols, ctxPct: '39.1%' }, 11);
      },
    },
    crash: {
      title: 'run_experiment — crash',
      git: 'code undone · .auto/ committed',
      render(compact) {
        const cols = compact ? 42 : 76;
        const body = compact
          ? `${r(b('💥 CRASH #12'))}: Stream without buffer\n${r('💥 Benchmark failed (exit 1) in 4s')}\n${w('⏱ Loop 1m 52s · run 4s')}\n${d('📝 Git: reverted code — .auto/ kept')}\n${d('📝 Git (.auto): committed learnings')}`
          : `${r(b('💥 CRASH #12'))}: Stream images without temp buffer\n${r('💥 Benchmark failed (exit code 1) in 4s')}\n${w('⏱ Loop 1m 52s · run 4s · longest: agent/other 1m 48s')}\n${d('📝 Git: reverted code changes (crash) — .auto/ preserved')}\n${d('📝 Git (.auto): committed learnings')}`;
        return piScreen(body, { cols, ctxPct: '38.7%' }, 11);
      },
    },
  };

  let activeVerdict = 'keep';
  const verdictBtns = [...document.querySelectorAll('.rule-btn')];
  const verdictScreen = document.getElementById('verdict-screen');
  const verdictTitle = document.getElementById('verdict-title');
  const verdictGit = document.getElementById('verdict-git');
  let verdictTimer = null;

  function renderVerdict(key, animate = false) {
    const spec = VERDICTS[key];
    if (!spec) return;
    activeVerdict = key;
    verdictTitle.textContent = spec.title;
    verdictGit.textContent = spec.git;
    if (!animate || reduced) { verdictScreen.innerHTML = spec.render(isCompact()); return; }
    clearTimeout(verdictTimer);
    verdictScreen.classList.add('is-swapping');
    verdictTimer = setTimeout(() => {
      verdictScreen.innerHTML = spec.render(isCompact());
      verdictScreen.classList.remove('is-swapping');
    }, 95);
  }
  verdictBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      verdictBtns.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      renderVerdict(btn.dataset.case, true);
    });
  });
  renderVerdict('keep', false);

  // 3. Interactive Esc-to-pause Pi terminal (button + real Escape key when in view)
  const pauseFigure = document.getElementById('pause-figure');
  const pauseScreen = document.getElementById('pause-screen');
  const pauseToggle = document.getElementById('pause-toggle');
  let pauseState = 'running';
  let pauseSpin = 0;
  let pauseSec = 4;
  let resumeTimer = null;

  function renderPause() {
    const compact = isCompact();
    const cols = compact ? 42 : 76;
    const spin = SPINNER[pauseSpin % SPINNER.length];
    const sec = String(pauseSec).padStart(2, '0');
    if (pauseState === 'running') {
      const body = compact
        ? `${b('run_experiment')} ${d('Preload font subset')}\n${y(`⏳ Running ${sec}s…`)} ${bl(spin)}\n\n${d('───')} ${bl('🔬 autoresearch: site build')}\n  ${d('Progress:')} ${y(b('★ build_s: 31.20s'))} ${g('(-35.0%)')}`
        : `${b('run_experiment')} ${d('Preload font subset')}\n${y(`⏳ Running ${sec}s…`)} ${bl(spin)} ${d('(.auto/checks.sh)')}\n\n${d('───')} ${bl('🔬 autoresearch: website build time')} ${d('──────────────────────────')}\n  ${d('Progress:')} ${y(b('★ build_s: 31.20s'))}${d(' #12')} ${g('(-35.0%)')}`;
      pauseScreen.innerHTML = piScreen(body, { cols, ctxPct: '41.1%' }, 12);
    } else if (pauseState === 'paused') {
      const body = compact
        ? `${b('run_experiment')} ${d('Preload font subset')}\n${r('✗ aborted')}\n\n🔬 ${w('autoresearch paused')}\n   ${d('/autoresearch resume to continue')}`
        : `${b('run_experiment')} ${d('Preload font subset')}\n${r('✗ aborted')}\n\n🔬 ${w('autoresearch paused — /autoresearch resume to continue')}`;
      pauseScreen.innerHTML = piScreen(body, { cols, ctxPct: '41.1%', paused: true }, 12);
    } else {
      const body = compact
        ? `${d('Autoresearch mode ON')}\n${d('rules loaded from .auto/prompt.md')}`
        : `${d('Autoresearch mode ON — rules loaded from .auto/prompt.md')}`;
      pauseScreen.innerHTML = piScreen(body, { cols, input: '/autoresearch resume', ctxPct: '41.1%' }, 12);
    }
  }

  function triggerPause() {
    clearTimeout(resumeTimer);
    pauseState = 'paused';
    pauseToggle.textContent = '/autoresearch resume';
    pauseToggle.className = 'term-btn is-resume';
    renderPause();
  }
  function triggerResume() {
    clearTimeout(resumeTimer);
    pauseState = 'resuming';
    pauseToggle.textContent = 'Esc';
    pauseToggle.className = 'term-btn is-keycap';
    renderPause();
    resumeTimer = setTimeout(() => { pauseState = 'running'; renderPause(); }, reduced ? 0 : 750);
  }
  function isInView(el) {
    const rect = el.getBoundingClientRect();
    return rect.top < window.innerHeight && rect.bottom > 0;
  }

  pauseToggle.addEventListener('click', () => (pauseState === 'running' ? triggerPause() : triggerResume()));
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!isInView(pauseFigure) && !pauseFigure.contains(document.activeElement)) return;
    if (pauseState !== 'running') return;
    triggerPause();
  });
  renderPause();
  if (!reduced) {
    setInterval(() => { if (pauseState === 'running') { pauseSpin++; renderPause(); } }, 90);
    setInterval(() => { if (pauseState === 'running') pauseSec = pauseSec >= 29 ? 1 : pauseSec + 1; }, 1000);
  }

  // 4. Multi-stage timing terminal + default toggle
  const timingScreen = document.getElementById('timing-screen');
  const timingTitle = document.getElementById('timing-title');
  const timingToggle = document.getElementById('timing-toggle');
  let showCustomTiming = true;
  let timingSwapTimer = null;

  function renderTiming(animate = false) {
    const compact = isCompact();
    const cols = compact ? 42 : 76;
    const rows = compact ? 18 : 15;
    const draw = () => {
      if (!showCustomTiming) {
        timingTitle.textContent = 'pi — loop timing (default)';
        const body = compact
          ? `${b('run_experiment')} ${d('Cache resized photos')}\n${g('✓')} ${bl('#12')} ${d('(')}${y('31.20s')}${d(')')} ${g('✓ checks 10s')}\n${w('Loop 7m 2s · run 32s · checks 10s')}\n${y('longest: agent/other 6m 20s')}\n\n${d('# .auto/measure.sh (no markers needed)')}\n${d('pnpm build && pnpm bench')}\n${d('echo "METRIC build_s=31.20"')}`
          : `${b('run_experiment')} ${d('Cache resized photos between builds')}\n${g('✓')} ${bl('#12')} ${d('(')}${y('wall: 32s, build_s: 31.20s')}${d(')')} ${d('Cache resized photos │')} ${y('★ best: 31.20s')} ${g('✓ checks 10s')}\n${w('Loop 7m 2s · run 32s · checks 10s · ')}${y('longest: agent/other 6m 20s')}\n\n${d('# .auto/measure.sh — nothing extra required for the line above')}\n${d('pnpm build && pnpm bench')}\n${d('echo "METRIC build_s=31.20"')}`;
        timingScreen.innerHTML = piScreen(body, { cols, ctxPct: '38.4%' }, rows);
      } else {
        timingTitle.textContent = 'pi — loop timing (3 stages)';
        const body = compact
          ? `${b('run_experiment')} ${d('Cache resized photos')}\n${g('✓')} ${bl('#12')} ${d('(')}${y('31.20s')}${d(')')} ${g('✓ checks 10s')}\n${w('Loop 1m 26s · run 58s · checks 10s')}\n${y('longest: build 41s')}\n\n${d('# .auto/measure.sh')}\n${w('echo "TIMING start build"')}${d('; pnpm build')}\n${w('echo "TIMING end build"')}    ${y('# 41s')}\n${w('echo "TIMING start seed"')}${d(';  pnpm seed')}\n${w('echo "TIMING end seed"')}     ${d('#  5s')}\n${w('echo "TIMING start bench"')}${d('; pnpm bench')}\n${w('echo "TIMING end bench"')}    ${d('# 12s')}`
          : `${b('run_experiment')} ${d('Cache resized photos between builds')}\n${g('✓')} ${bl('#12')} ${d('(')}${y('wall: 58s, build_s: 31.20s')}${d(')')} ${d('Cache resized photos │')} ${y('★ best: 31.20s')} ${g('✓ checks 10s')}\n${w('Loop 1m 26s · run 58s · checks 10s · ')}${y('longest: build 41s')}\n\n${d('# .auto/measure.sh — name multiple stages (all saved in .auto/log.jsonl)')}\n${w('echo "TIMING start build"')}${d('; pnpm build; ')}${w('echo "TIMING end build"')}   ${y('# 41s')}\n${w('echo "TIMING start seed"')}${d(';  pnpm seed;  ')}${w('echo "TIMING end seed"')}    ${d('#  5s')}\n${w('echo "TIMING start bench"')}${d('; pnpm bench; ')}${w('echo "TIMING end bench"')}   ${d('# 12s')}\n${d('echo "METRIC build_s=31.20"')}`;
        timingScreen.innerHTML = piScreen(body, { cols, ctxPct: '38.4%' }, rows);
      }
    };
    if (!animate || reduced) { draw(); return; }
    clearTimeout(timingSwapTimer);
    timingScreen.classList.add('is-swapping');
    timingSwapTimer = setTimeout(() => { draw(); timingScreen.classList.remove('is-swapping'); }, 95);
  }
  timingToggle.addEventListener('click', () => {
    showCustomTiming = !showCustomTiming;
    timingToggle.setAttribute('aria-pressed', String(showCustomTiming));
    timingToggle.textContent = showCustomTiming ? 'Default (no markers)' : '3 stages';
    renderTiming(true);
  });
  renderTiming(false);

  mobileQuery.addEventListener('change', () => {
    renderRace();
    renderVerdict(activeVerdict, false);
    renderPause();
    renderTiming(false);
  });
})();
