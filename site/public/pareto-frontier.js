(() => {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const mobileQuery = window.matchMedia('(max-width: 640px)');
  const isCompact = () => mobileQuery.matches;
  document.body.classList.add('motion-on');

  const SWAP_MS = 95;
  const WIDE_COLS = 76;
  const COMPACT_COLS = 42;
  const terminalCols = () => (isCompact() ? COMPACT_COLS : WIDE_COLS);

  const tint = (className) => (text) => `<span class="${className}">${text}</span>`;
  const dim = tint('a-d');
  const green = tint('a-g');
  const yellow = tint('a-y');
  const red = tint('a-r');
  const blue = tint('a-bl');
  const purple = tint('a-p');
  const bold = tint('a-b');
  const bright = tint('a-w');
  const glowGreen = tint('a-hi-g');
  const glowYellow = tint('a-hi-y');

  // ---------------------------------------------------------------------------
  // Page chrome
  // ---------------------------------------------------------------------------

  function trackReadingProgress() {
    const hairline = document.getElementById('read-progress');
    const sync = () => {
      const scrollable = document.documentElement.scrollHeight - window.innerHeight;
      const read = scrollable > 0 ? window.scrollY / scrollable : 0;
      hairline.style.transform = `scaleX(${Math.min(1, Math.max(0, read))})`;
    };
    sync();
    window.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('resize', sync, { passive: true });
  }

  const firstSightings = new Map();
  const onFirstSight = (element, run) => firstSightings.set(element, run);

  function revealOnScroll() {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('is-visible');
        firstSightings.get(entry.target)?.();
        firstSightings.delete(entry.target);
        observer.unobserve(entry.target);
      }
    }, { rootMargin: '0px 0px -6% 0px', threshold: 0.1 });
    document.querySelectorAll('.reveal').forEach((element) => observer.observe(element));
  }

  function copyThroughSelection(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  }

  // The clipboard API rejects without permission or focus, so a refusal falls back to a selection copy.
  async function copyText(text) {
    if (!navigator.clipboard || !window.isSecureContext) return copyThroughSelection(text);
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return copyThroughSelection(text);
    }
  }

  const COPIED_LABEL_MS = 1800;
  const LABEL_BLUR_MS = reduced ? 0 : 85;

  function wireCopyButton(button) {
    const label = button.hasAttribute('data-copy-label') ? button : button.querySelector('[data-copy-label]');
    let resetTimer = null;
    const relabel = (text, copied) => {
      label.classList.add('is-swapping');
      setTimeout(() => {
        label.textContent = text;
        button.classList.toggle('is-copied', copied);
        label.classList.remove('is-swapping');
      }, LABEL_BLUR_MS);
    };
    button.addEventListener('click', async () => {
      const copied = await copyText(button.dataset.copy);
      if (!copied || !label) return;
      clearTimeout(resetTimer);
      relabel('✓ Copied', true);
      resetTimer = setTimeout(() => relabel('Copy', false), COPIED_LABEL_MS);
    });
  }

  // ---------------------------------------------------------------------------
  // Terminal helpers
  // ---------------------------------------------------------------------------

  function piFooter(contextUsed) {
    const cols = terminalCols();
    const rule = purple('─'.repeat(cols));
    const branch = isCompact() ? 'autoresearch/serve' : 'autoresearch/serve-speed';
    const model = isCompact() ? 'opus • high' : '(anthropic) claude-opus • high';
    const usage = `${contextUsed}/200k (auto)`;
    const gap = ' '.repeat(Math.max(2, cols - usage.length - model.length));
    return [rule, ' <span class="a-cur"> </span>', rule, dim(`~/engine (${branch})`), `${dim(usage)}${gap}${dim(model)}`];
  }

  function piScreen(lines, contextUsed, totalRows) {
    const footer = piFooter(contextUsed);
    const spacer = Array(Math.max(1, totalRows - lines.length - footer.length)).fill('');
    return [...lines, ...spacer, ...footer].join('\n');
  }

  const padToRows = (lines, rows) => [...lines, ...Array(Math.max(0, rows - lines.length)).fill('')];

  const swapTimers = new WeakMap();

  function redraw(screen, draw, animate) {
    clearTimeout(swapTimers.get(screen));
    if (!animate || reduced) {
      screen.classList.remove('is-swapping');
      draw();
      return;
    }
    screen.classList.add('is-swapping');
    swapTimers.set(screen, setTimeout(() => {
      draw();
      screen.classList.remove('is-swapping');
    }, SWAP_MS));
  }

  const widgetTitle = () =>
    `${dim('───')}${blue(' 🔬 autoresearch: serve speed ')}${dim('─'.repeat(isCompact() ? 4 : 41))}`;

  const runsLine = (count) => `  ${dim('Runs:')} ${count}  ${green(`${count} kept`)}`;

  const champion = (goal, [value, change, run]) =>
    `${yellow(bold(`★ ${goal}: ${value}`))}${change ? green(` ${change}`) : ''}${dim(` #${run}`)}`;

  function frontierLines({ size, solo, crowd }) {
    const heading = dim(`Frontier (${size}):`);
    if (!isCompact()) return [`  ${heading} ${champion('solo_tps', solo)}${dim(' · ')}${champion('crowd_tps', crowd)}`];
    return [`  ${heading} ${champion('solo_tps', solo)}`, `  ${dim('·')} ${champion('crowd_tps', crowd)}`];
  }

  function wireChoices(group, key, choose) {
    const buttons = [...group.querySelectorAll(`[data-${key}]`)];
    buttons.forEach((button) => {
      button.addEventListener('click', () => {
        buttons.forEach((other) => other.setAttribute('aria-pressed', String(other === button)));
        choose(button.dataset[key]);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // The same two runs, judged by one number (v2.0) and by both (v2.2)
  // ---------------------------------------------------------------------------

  const RIVAL_RUNS = [
    {
      name: 'Run A',
      solo: { value: '380', change: '-5.0%', tone: 'cost' },
      crowd: { value: '600', change: '+76.5%', tone: 'gain' },
      oneNumber: { verdict: 'discard', note: 'code undone' },
      both: { verdict: 'keep', note: '+29.5% on balance' },
    },
    {
      name: 'Run B',
      solo: { value: '412', change: '+3.0%', tone: 'gain' },
      crowd: { value: '170', change: '-50.0%', tone: 'cliff' },
      oneNumber: { verdict: 'keep', note: 'committed' },
      both: { verdict: 'discard', note: '-28.2% on balance' },
    },
  ];
  // v2.0 rules on both runs first, then v2.2 does: the reader sees the old calls before the new ones.
  const RULING_ORDER = [[0, 'oneNumber'], [1, 'oneNumber'], [0, 'both'], [1, 'both']];
  const MORAL_STEP = RULING_ORDER.length + 1;
  const RULING_BEATS_MS = [0, 500, 1150, 1800, 2450, 3100];
  const MORAL = 'One number threw away A and committed B.';

  const VERDICT_WORD = { keep: 'KEEP', discard: 'DISCARD' };
  const VERDICT_TINT = { keep: green, discard: yellow };
  const VERDICT_GLOW = { keep: glowGreen, discard: glowYellow };
  const CHANGE_TINT = { gain: green, cost: yellow, cliff: red };

  const RUN_COLUMN = 32;
  const ONE_NUMBER_COLUMN = 21;

  const rulesFigure = document.getElementById('rules-figure');
  const rulesScreen = document.getElementById('rules-screen');
  let rulesStep = reduced ? MORAL_STEP : 0;
  let rulesTimers = [];

  const rulingStep = (runIndex, rule) =>
    RULING_ORDER.findIndex(([index, name]) => index === runIndex && name === rule) + 1;

  function paintedVerdict(runIndex, rule) {
    const { verdict } = RIVAL_RUNS[runIndex][rule];
    const isNewest = rulesStep === rulingStep(runIndex, rule);
    return isNewest ? VERDICT_GLOW[verdict] : VERDICT_TINT[verdict];
  }

  const isRuled = (runIndex, rule) => rulesStep >= rulingStep(runIndex, rule);

  const metricCell = (name, { value, change, tone }) =>
    `${dim(name.padEnd(9))}  ${value}  ${CHANGE_TINT[tone](change.padStart(6))}`;

  function wideRuling(runIndex, rule, width) {
    if (!isRuled(runIndex, rule)) return { word: ' '.repeat(width), note: ' '.repeat(width) };
    const { verdict, note } = RIVAL_RUNS[runIndex][rule];
    return {
      word: paintedVerdict(runIndex, rule)(VERDICT_WORD[verdict].padEnd(width)),
      note: dim(note.padEnd(width)),
    };
  }

  function wideRunRows(run, runIndex) {
    const oneNumber = wideRuling(runIndex, 'oneNumber', ONE_NUMBER_COLUMN);
    const both = wideRuling(runIndex, 'both', 0);
    return [
      ` ${bright(run.name)}  ${metricCell('solo_tps', run.solo)}  ${oneNumber.word}${both.word}`,
      `${' '.repeat(8)}${metricCell('crowd_tps', run.crowd)}  ${oneNumber.note}${both.note}`,
      '',
    ];
  }

  function wideRules() {
    const heading = `${' '.repeat(RUN_COLUMN)}${dim('v2.0 · one number'.padEnd(ONE_NUMBER_COLUMN))}${green(bold('v2.2 · both'))}`;
    const rule = ` ${dim('─'.repeat(WIDE_COLS - 2))}`;
    return [heading, rule, ...RIVAL_RUNS.flatMap(wideRunRows), moralLine(' ')];
  }

  function compactRuling(label, runIndex, rule) {
    if (!isRuled(runIndex, rule)) return `  ${label}  ${dim('…')}`;
    const { verdict, note } = RIVAL_RUNS[runIndex][rule];
    return `  ${label}  ${paintedVerdict(runIndex, rule)(VERDICT_WORD[verdict])} ${dim(`· ${note}`)}`;
  }

  function compactRunRows(run, runIndex) {
    return [
      `${bright(run.name)}  ${metricCell('solo_tps', run.solo)}`,
      `${' '.repeat(7)}${metricCell('crowd_tps', run.crowd)}`,
      compactRuling(dim('v2.0'), runIndex, 'oneNumber'),
      compactRuling(green(bold('v2.2')), runIndex, 'both'),
      '',
    ];
  }

  const compactRules = () => [...RIVAL_RUNS.flatMap(compactRunRows), moralLine('')];

  const moralLine = (indent) => (rulesStep >= MORAL_STEP ? `${indent}${bright(MORAL)}` : '');

  function renderRules() {
    rulesScreen.innerHTML = (isCompact() ? compactRules() : wideRules()).join('\n');
  }

  function showRulesStep(step) {
    rulesStep = step;
    renderRules();
  }

  function playRules() {
    rulesTimers.forEach(clearTimeout);
    if (reduced) {
      showRulesStep(MORAL_STEP);
      return;
    }
    rulesTimers = RULING_BEATS_MS.map((delay, step) => setTimeout(() => showRulesStep(step), delay));
  }

  // ---------------------------------------------------------------------------
  // What experiment_run returns under the default best-on-balance rule
  // ---------------------------------------------------------------------------

  const RUN_LOG = '📄 Full run log: /tmp/pi-autoresearch-3fa9c2e1-last-run.log';
  const PICK_ROWS = { wide: 14, compact: 12 };

  const PICKS = {
    trade: {
      title: 'experiment_run — keep',
      aside: 'code committed',
      contextUsed: '38.4%',
      wide: [
        `${green(bold('✅ KEEP #2'))}: Batch decode steps`,
        `${dim('Baseline solo_tps: 400 | this:')} ${yellow('380 (-5.0% vs best, -5.0% vs baseline)')}`,
        bright('⏱ Loop 6m 40s · run 3m 12s · checks 10s · longest: agent/other 3m 18s'),
        `${dim('Secondary: crowd_tps:')} ${green('600 (+76.5%)')}`,
        dim('📝 Git: committed — [autoresearch/serve-speed 4f2a9c1] Batch decode steps'),
        dim(RUN_LOG),
        `${green('🎯 Knee (geomean): +29.5% vs baseline')} ${dim('(solo_tps -5.0%, crowd_tps +76.5%)')}`,
      ],
      compact: [
        `${green(bold('✅ KEEP #2'))}: Batch decode steps`,
        `${dim('Baseline: 400 | this:')} ${yellow('380 (-5.0%)')}`,
        `${dim('crowd_tps:')} ${green('600 (+76.5%)')}`,
        bright('⏱ Loop 6m 40s · run 3m 12s'),
        dim('📝 Git: committed 4f2a9c1'),
        green('🎯 Knee (geomean): +29.5% vs baseline'),
      ],
    },
    cliff: {
      title: 'experiment_run — discard',
      aside: 'reverted · attempt saved under a git ref',
      contextUsed: '39.8%',
      wide: [
        `${yellow(bold('– DISCARD #2'))}: Pin the first stream to the fast path`,
        `${dim('Baseline solo_tps: 400 | this:')} ${green('412 (+3.0% vs best, +3.0% vs baseline)')}`,
        bright('⏱ Loop 7m 31s · run 3m 9s · checks 10s · longest: agent/other 4m 12s'),
        `${dim('Secondary: crowd_tps:')} ${red('170 (-50.0%)')}`,
        `${dim('📝 Git:')} ${yellow('reverted to the last kept code (discard)')}${dim('. Attempt saved:')}`,
        `   ${bright('`git cherry-pick -n 7c1e9a4`')} ${dim('brings it back.')}`,
        dim(RUN_LOG),
        `${yellow('🎯 Knee (geomean): -28.2% vs baseline')} ${dim('(solo_tps +3.0%, crowd_tps -50.0%)')}`,
      ],
      compact: [
        `${yellow(bold('– DISCARD #2'))}: Pin stream to fast path`,
        `${dim('Baseline: 400 | this:')} ${green('412 (+3.0%)')}`,
        `${dim('crowd_tps:')} ${red('170 (-50.0%)')}`,
        bright('⏱ Loop 7m 31s · run 3m 9s'),
        dim('📝 Git: reverted · attempt saved'),
        yellow('🎯 Knee (geomean): -28.2% vs baseline'),
      ],
    },
    floor: {
      title: 'experiment_run — discard',
      aside: 'regression floor: max -10% per goal',
      contextUsed: '40.2%',
      wide: [
        `${yellow(bold('– DISCARD #2'))}: Share one KV pool across streams`,
        `${dim('Baseline solo_tps: 400 | this:')} ${red('352 (-12.0% vs best, -12.0% vs baseline)')}`,
        bright('⏱ Loop 8m 4s · run 3m 15s · checks 10s · longest: agent/other 4m 39s'),
        `${dim('Secondary: crowd_tps:')} ${green('700 (+105.9%)')}`,
        `${dim('📝 Git:')} ${yellow('reverted to the last kept code (discard)')}${dim('. Attempt saved:')}`,
        `   ${bright('`git cherry-pick -n 2b90d51`')} ${dim('brings it back.')}`,
        dim(RUN_LOG),
        `${green('🎯 Knee (geomean): +34.6% vs baseline')} ${dim('(solo_tps -12.0%, crowd_tps +105.9%)')}`,
      ],
      compact: [
        `${yellow(bold('– DISCARD #2'))}: Share one KV pool`,
        `${dim('Baseline: 400 | this:')} ${red('352 (-12.0%)')}`,
        `${dim('crowd_tps:')} ${green('700 (+105.9%)')}`,
        bright('⏱ Loop 8m 4s · run 3m 15s'),
        dim('📝 Git: reverted · attempt saved'),
        green('🎯 Knee (geomean): +34.6% vs baseline'),
      ],
    },
  };

  const pickScreen = document.getElementById('pick-screen');
  const pickTitle = document.getElementById('pick-title');
  const pickAside = document.getElementById('pick-aside');
  let activePick = 'trade';

  function drawPick() {
    const pick = PICKS[activePick];
    const size = isCompact() ? 'compact' : 'wide';
    pickTitle.textContent = pick.title;
    pickAside.textContent = pick.aside;
    pickScreen.innerHTML = piScreen(pick[size], pick.contextUsed, PICK_ROWS[size]);
  }

  function showPick(name) {
    activePick = name;
    redraw(pickScreen, drawPick, true);
  }

  // ---------------------------------------------------------------------------
  // The frontier: specialists get branches, then one run beats them both
  // ---------------------------------------------------------------------------

  const FRONTIER_TAGS = {
    wide: { 1: 'baseline', 2: 'best alone', 3: 'best in a crowd', 4: 'beats both' },
    compact: { 1: 'base', 2: 'solo', 3: 'crowd', 4: 'both' },
  };
  const FRONTIER_ROWS = { wide: 9, compact: 7 };
  const CROSS_STEP = 3;
  const FRONTIER_INTRO_BEATS_MS = [0, 900, 1800];
  const SPECIALISTS = { size: 2, solo: ['452', '+13.0%', 2], crowd: ['600', '+76.5%', 3] };

  const crossCommand = green;

  const FRONTIER_STEPS = [
    {
      marks: { 1: 'frontier' },
      champions: { size: 1, solo: ['400', '', 1], crowd: ['340', '', 1] },
      wide: [
        `${green(bold('✅ KEEP #1'))}: Baseline`,
        dim('🌿 Frontier branch: autoresearch/frontier/run-1'),
        dim('🧬 Pareto frontier (1): #1 (autoresearch/frontier/run-1)'),
      ],
      compact: [
        `${green(bold('✅ KEEP #1'))}: Baseline`,
        dim('🌿 autoresearch/frontier/run-1'),
        dim('🧬 Pareto frontier (1): #1'),
      ],
    },
    {
      marks: { 1: 'pruned', 2: 'frontier' },
      champions: { size: 1, solo: ['452', '+13.0%', 2], crowd: ['345', '+1.5%', 2] },
      wide: [
        `${green(bold('✅ KEEP #2'))}: Fuse the sampler into the decode kernel`,
        `${dim('🌿 Frontier branch: autoresearch/frontier/run-2')} ${yellow('(pruned dominated: #1)')}`,
        dim('🧬 Pareto frontier (1): #2 (autoresearch/frontier/run-2)'),
      ],
      compact: [
        `${green(bold('✅ KEEP #2'))}: Fuse sampler into decode`,
        dim('🌿 autoresearch/frontier/run-2'),
        `   ${yellow('(pruned dominated: #1)')}`,
        dim('🧬 Pareto frontier (1): #2'),
      ],
    },
    {
      marks: { 1: 'pruned', 2: 'frontier', 3: 'frontier' },
      champions: SPECIALISTS,
      wide: [
        `${green(bold('✅ KEEP #3'))}: Batch decode steps across streams`,
        dim('🌿 Frontier branch: autoresearch/frontier/run-3'),
        dim('🧬 Pareto frontier (2): #2 (autoresearch/frontier/run-2),'),
        dim('   #3 (autoresearch/frontier/run-3)'),
        `🧬 Pareto frontier specialists: ${yellow('#2')} (best solo_tps, branch`,
        `   \`autoresearch/frontier/run-2\`) &amp; ${yellow('#3')} (best crowd_tps, branch`,
        `   \`autoresearch/frontier/run-3\`) — run ${crossCommand('`git diff')}`,
        `   ${crossCommand('autoresearch/frontier/run-2..autoresearch/frontier/run-3`')}`,
        '   to combine both wins.',
      ],
      compact: [
        `${green(bold('✅ KEEP #3'))}: Batch decode steps`,
        dim('🌿 autoresearch/frontier/run-3'),
        dim('🧬 Pareto frontier (2): #2, #3'),
        `🧬 Specialists: ${yellow('#2')} (best solo_tps)`,
        `   &amp; ${yellow('#3')} (best crowd_tps). Run`,
        `   ${crossCommand('git diff …/run-2..…/run-3')}`,
        '   to combine both wins.',
      ],
    },
    {
      marks: { 1: 'pruned', 2: 'pruned', 3: 'pruned', 4: 'frontier' },
      champions: { size: 1, solo: ['460', '+15.0%', 4], crowd: ['612', '+80.0%', 4] },
      wide: [
        `${green(bold('✅ KEEP #4'))}: Combine #2's fused sampler with #3's batching`,
        `${dim('🌿 Frontier branch: autoresearch/frontier/run-4')} ${yellow('(pruned dominated: #2, #3)')}`,
        dim('🧬 Pareto frontier (1): #4 (autoresearch/frontier/run-4)'),
      ],
      compact: [
        `${green(bold('✅ KEEP #4'))}: Combine #2 with #3`,
        dim('🌿 autoresearch/frontier/run-4'),
        `   ${yellow('(pruned dominated: #2, #3)')}`,
        dim('🧬 Pareto frontier (1): #4'),
      ],
    },
  ];

  const frontierFigure = document.getElementById('frontier-figure');
  const frontierScreen = document.getElementById('frontier-screen');
  const frontierTitle = document.getElementById('frontier-title');
  const frontierNext = document.getElementById('frontier-next');
  let frontierStep = reduced ? CROSS_STEP - 1 : 0;
  let frontierTimers = [];

  const axis = (gaps) => gaps.map((length) => '─'.repeat(length)).join('┴');

  function plotMark(run, marks, tags, gap) {
    if (marks[run] === 'frontier') return `${yellow(bold('★'))} ${bright(`#${run}`)}${dim(`${gap}${tags[run]}`)}`;
    if (marks[run] === 'pruned') return dim(`· #${run}${gap}pruned`);
    return '';
  }

  function widePlot(marks) {
    const mark = (run) => plotMark(run, marks, FRONTIER_TAGS.wide, '  ');
    return [
      ` ${dim('crowd_tps')}`,
      `${dim('      612 ┤')}${' '.repeat(36)}${mark(4)}`,
      `${dim('      600 ┤')}${' '.repeat(3)}${mark(3)}`,
      dim('          │'),
      `${dim('      345 ┤')}${' '.repeat(25)}${mark(2)}`,
      `${dim('      340 ┤')}${' '.repeat(8)}${mark(1)}`,
      dim(`${' '.repeat(10)}└${axis([3, 4, 16, 10, 3])}▶ solo_tps`),
      dim(`${' '.repeat(13)}380  400${' '.repeat(14)}452${' '.repeat(8)}460`),
    ];
  }

  function compactPlot(marks) {
    const mark = (run) => plotMark(run, marks, FRONTIER_TAGS.compact, ' ');
    return [
      dim('crowd_tps'),
      `${dim(' 612 ┤')}${' '.repeat(21)}${mark(4)}`,
      `${dim(' 600 ┤')}${' '.repeat(2)}${mark(3)}`,
      dim('     │'),
      `${dim(' 345 ┤')}${' '.repeat(15)}${mark(2)}`,
      `${dim(' 340 ┤')}${' '.repeat(7)}${mark(1)}`,
      dim(`${' '.repeat(5)}└${axis([2, 4, 7, 5, 1])}▶ solo_tps`),
      dim(`${' '.repeat(7)}380  400${' '.repeat(5)}452${' '.repeat(3)}460`),
    ];
  }

  const isLastFrontierStep = () => frontierStep === FRONTIER_STEPS.length - 1;

  function frontierNextLabel() {
    if (isLastFrontierStep()) return '↻ Replay';
    return frontierStep === CROSS_STEP - 1 ? 'Run the cross ▸' : 'Next run ▸';
  }

  function drawFrontier() {
    const step = FRONTIER_STEPS[frontierStep];
    const size = isCompact() ? 'compact' : 'wide';
    const plot = isCompact() ? compactPlot(step.marks) : widePlot(step.marks);
    frontierTitle.textContent = `pi — the frontier after run #${frontierStep + 1}`;
    frontierNext.textContent = frontierNextLabel();
    frontierNext.classList.toggle('is-inviting', frontierStep === CROSS_STEP - 1);
    const output = padToRows(step[size], FRONTIER_ROWS[size]);
    const widget = [widgetTitle(), runsLine(frontierStep + 1), ...frontierLines(step.champions)];
    frontierScreen.innerHTML = [...plot, '', ...output, '', ...widget].join('\n');
  }

  function showFrontierStep(step, animate) {
    frontierStep = step;
    redraw(frontierScreen, drawFrontier, animate);
  }

  function stopFrontierIntro() {
    frontierTimers.forEach(clearTimeout);
    frontierTimers = [];
  }

  // Stops one run short of the cross, so the reader is the one who runs it.
  function playFrontierIntro() {
    stopFrontierIntro();
    frontierTimers = FRONTIER_INTRO_BEATS_MS.map((delay, step) => setTimeout(() => showFrontierStep(step, step > 0), delay));
  }

  function advanceFrontier() {
    stopFrontierIntro();
    if (isLastFrontierStep() && !reduced) {
      playFrontierIntro();
      return;
    }
    showFrontierStep(isLastFrontierStep() ? 0 : frontierStep + 1, true);
  }

  // ---------------------------------------------------------------------------
  // /autoresearch config: the same kept runs under a different balance
  // ---------------------------------------------------------------------------

  const STRATEGY_LABEL = {
    wide: { geomean: 'geomean (weighted Pareto knee)', pareto: 'pareto (full non-dominated frontier)' },
    compact: { geomean: 'geomean (Pareto knee)', pareto: 'pareto (full frontier)' },
  };
  const KEPT_RUNS = 3;
  const LAST_RUN = 'last #3 keep — Batch decode steps';
  const star = yellow('★');
  const historyLabel = dim('History:');

  const CONFIG_PRESETS = {
    equal: {
      strategy: 'geomean',
      soloWeight: 1,
      cursor: 'strategy',
      knee: {
        wide: [`  ${dim('Knee')} ${green(bold('+29.5%'))}${dim(' #3:')} solo_tps 380${red(' (-5.0%)')}${dim(' · ')}crowd_tps 600${green(' (+76.5%)')}`],
        compact: [
          `  ${dim('Knee')} ${green(bold('+29.5%'))}${dim(' #3:')} solo_tps 380${red(' (-5.0%)')}`,
          `  ${dim('·')} crowd_tps 600${green(' (+76.5%)')}`,
        ],
      },
      history: {
        wide: `  ${historyLabel}  ${star}${dim('#3')} ${green('+29.5%')} ${dim('#2')} ${green('+7.1%')} ${dim('#1')} ${green('+0.0%')}  ${dim(LAST_RUN)}`,
        compact: `  ${historyLabel}  ${star}${dim('#3')} ${green('+29.5%')} ${dim('#2')} ${green('+7.1%')} ${dim('#1')} ${green('+0.0%')}`,
      },
    },
    solo: {
      strategy: 'geomean',
      soloWeight: 4,
      cursor: 'solo',
      knee: {
        wide: [`  ${dim('Knee')} ${green(bold('+10.6%'))}${dim(' #2: 4×')}solo_tps 452${green(' (+13.0%)')}${dim(' · ')}crowd_tps 345${green(' (+1.5%)')}`],
        compact: [
          `  ${dim('Knee')} ${green(bold('+10.6%'))}${dim(' #2: 4×')}solo_tps 452`,
          `  ${green('(+13.0%)')}${dim(' · ')}crowd_tps 345${green(' (+1.5%)')}`,
        ],
      },
      history: {
        wide: `  ${historyLabel}  ${dim('#3')} ${green('+7.5%')} ${star}${dim('#2')} ${green('+10.6%')} ${dim('#1')} ${green('+0.0%')}  ${dim(LAST_RUN)}`,
        compact: `  ${historyLabel}  ${dim('#3')} ${green('+7.5%')} ${star}${dim('#2')} ${green('+10.6%')} ${dim('#1')} ${green('+0.0%')}`,
      },
    },
    frontier: {
      strategy: 'pareto',
      soloWeight: 1,
      cursor: 'strategy',
      champions: SPECIALISTS,
      history: {
        wide: `  ${historyLabel}  ${star}${dim('#3')} ${green('crowd +76.5%')} ${star}${dim('#2')} ${green('solo +13.0%')} ${dim('#1')} ${green('+0.0%')}  ${dim('last #3 keep — Bat...')}`,
        compact: `  ${historyLabel}  ${star}${dim('#3')} ${green('crowd +76.5%')} ${star}${dim('#2')} ${green('solo +1...')}`,
      },
    },
  };

  const configScreen = document.getElementById('config-screen');
  let activePreset = 'equal';

  const weightBadge = (weight) => green(`★ ${weight}×`.padEnd(6));

  function wideConfigRows({ strategy, soloWeight, cursor }) {
    const pointer = (row) => (cursor === row ? blue('▸ ') : '  ');
    return [
      ` ${blue('⚙ autoresearch config (applies immediately)')}`,
      `${pointer('strategy')}${dim('Strategy:          ')}${STRATEGY_LABEL.wide[strategy]}`,
      `  ${dim('Regression floor:  ')}off`,
      `  ${dim('Time goal:         ')}5m (300s)`,
      dim('  ── Metrics (←/→ or +/- weight, d flip direction) ──'),
      `${pointer('solo')}${weightBadge(soloWeight)} ${'solo_tps'.padEnd(24)} ${blue('↑ higher')}`,
      `  ${weightBadge(1)} ${'crowd_tps'.padEnd(24)} ${blue('↑ higher')}`,
      dim(' ↑↓ move • ←/→ or +/- change • d direction • esc done'),
    ];
  }

  function compactConfigRows({ strategy, soloWeight, cursor }) {
    const pointer = (row) => (cursor === row ? blue('▸ ') : '  ');
    return [
      ` ${blue('⚙ autoresearch config')}`,
      `${pointer('strategy')}${dim('Strategy:  ')}${STRATEGY_LABEL.compact[strategy]}`,
      `  ${dim('Floor:     ')}off`,
      dim('  ── Metrics (←/→ weight) ──'),
      `${pointer('solo')}${weightBadge(soloWeight)}${'solo_tps'.padEnd(12)} ${blue('↑ higher')}`,
      `  ${weightBadge(1)}${'crowd_tps'.padEnd(12)} ${blue('↑ higher')}`,
    ];
  }

  function presetSummary(preset) {
    const size = isCompact() ? 'compact' : 'wide';
    const standing = preset.champions ? frontierLines(preset.champions) : preset.knee[size];
    return [...standing, preset.history[size]];
  }

  function drawConfig() {
    const preset = CONFIG_PRESETS[activePreset];
    const rows = isCompact() ? compactConfigRows(preset) : wideConfigRows(preset);
    const widget = [widgetTitle(), runsLine(KEPT_RUNS), ...presetSummary(preset)];
    configScreen.innerHTML = `<span class="tui-box">${rows.join('\n')}</span>${widget.join('\n')}`;
  }

  function showPreset(name) {
    activePreset = name;
    redraw(configScreen, drawConfig, true);
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  function redrawEverything() {
    renderRules();
    drawPick();
    drawFrontier();
    drawConfig();
  }

  trackReadingProgress();
  revealOnScroll();
  document.querySelectorAll('[data-copy]').forEach(wireCopyButton);

  document.getElementById('replay-rules').addEventListener('click', playRules);
  wireChoices(document.getElementById('pick-lab'), 'pick', showPick);
  frontierNext.addEventListener('click', advanceFrontier);
  wireChoices(document.getElementById('config-lab'), 'preset', showPreset);
  mobileQuery.addEventListener('change', redrawEverything);

  redrawEverything();
  if (!reduced) {
    onFirstSight(rulesFigure, () => setTimeout(playRules, 260));
    onFirstSight(frontierFigure, playFrontierIntro);
  }
})();
