/* analysis.js — Indoor CO₂ Map data analysis page */

// Unregister chartjs-plugin-datalabels from global scope; used locally per chart
if (typeof ChartDataLabels !== 'undefined') {
  Chart.unregister(ChartDataLabels);
}

const DATA_URL = 'https://www.indoorco2map.com/chartdata/IndoorCO2MapData.json';

const SLOT_COLORS = ['#3B82F6', '#EF4444', '#10B981', '#F59E0B', '#8B5CF6'];

const CO2_OUTDOOR = 420;
const CO2_EXHALED = 38000;
const toRebreathed = ppm => Math.max(0, (ppm - CO2_OUTDOOR) / (CO2_EXHALED - CO2_OUTDOOR) * 100);

// ─── State ──────────────────────────────────────────────────────────────────

let allRecords = [];
let mainChart = null;
let histChart = null;
let comparisonChart = null;
let activityChart = null;
let lastFiltered = [];
let lastGroups = [];
let slots = [];  // [{country,locType,brand,name,color}]
let globalDateMin = 0, globalDateMax = Infinity;

let countryMS = null, locTypeMS = null, brandMS = null;

const state = {
  countries: [],
  countryExclude: false,
  locTypes: [],
  locTypeExclude: false,
  brands: [],
  brandExclude: false,
  dateMin: 0,
  dateMax: Infinity,
  splitBy: 'type',
  timePeriod: 'month',
  limitN: 10,
  limitType: 'count',      // criterion for selecting which N make the cut
  displayOrder: 'lowest',  // how to order those N in the chart
  minEntries: 1,           // hide categories with fewer than this many locations
  minMeasPerLoc: 1,        // hide locations with fewer than this many measurements
  pointMode: 'outliers',  // 'none' | 'outliers' | 'all'
  showMedian: true,
  matchLocations: false,
  hours: null,     // null = all; Set of hours (0-23) otherwise
  months: null,    // null = all; Set of months (0=Jan…11=Dec) otherwise
  weekdays: null,  // null = all; Set of weekdays (0=Sun…6=Sat) otherwise
  localTime: true,  // use location's local timezone for hour/weekday/month
  yAxisMode: 'co2',  // 'co2' | 'rebreathed' | 'both'
  mainChartType: 'stacked',
  iaqsGranularity: 'zone',
  histBinSize: 200,
  histPct: true,
  histSplit: false,
  histMode: 'ppm',
  activityResolution: 30,
  activityChartType: 'bar',
  activityStackBy: 'type',
  activityTopN: 5,
  activityPercent: false,
};

// ─── Local timezone helpers ──────────────────────────────────────────────────

const _tzFmtCache = new Map();
function getLocalDateParts(ts, tz) {
  let fmt = _tzFmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en', {
      timeZone: tz, year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', hour12: false
    });
    _tzFmtCache.set(tz, fmt);
  }
  const parts = fmt.formatToParts(new Date(ts));
  const get = t => parseInt(parts.find(p => p.type === t).value);
  const year = get('year'), month = get('month') - 1, day = get('day');
  const hour = get('hour') % 24; // guard against rare '24' from some Intl impls
  return { hour, day: new Date(year, month, day).getDay(), month };
}

// ─── Data loading ────────────────────────────────────────────────────────────

async function fetchData(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === retries - 1) throw e;
      await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function normKey(s) { return (s || '').trim().toLowerCase(); }

function getMean(arr) {
  if (!arr || !arr.length) return 0;
  return arr.reduce((s, v) => s + v, 0) / arr.length;
}

// ─── Filtering ───────────────────────────────────────────────────────────────

function filterRecords(records, opts = {}) {
  const {
    countries = [], countryExclude = false,
    locTypes = [], locTypeExclude = false,
    dateMin = 0, dateMax = Infinity,
    brands = [], brandExclude = false,
    locationName = '',
    nwrType = '', nwrId = '',
    hours    = state.hours,
    months   = state.months,
    weekdays = state.weekdays
  } = opts;
  return records.filter(r => {
    if (countries.length) {
      const m = countries.includes(r.countryName);
      if (countryExclude ? m : !m) return false;
    }
    if (locTypes.length) {
      const m = locTypes.includes(r.osmTag);
      if (locTypeExclude ? m : !m) return false;
    }
    const t = r._ts;
    if (t < dateMin || t > dateMax) return false;
    if (brands.length) {
      const rNorm = normKey(r.brand);
      const m = brands.includes(rNorm);
      if (brandExclude ? m : !m) return false;
    }
    if (locationName) {
      const n = (r.name || '').toLowerCase();
      if (!n.includes(locationName.toLowerCase())) return false;
    }
    if (nwrType && nwrId) {
      const NWR_NORM = { n: 'node', w: 'way', r: 'relation' };
      const rType = NWR_NORM[(r.nwrtype || '').toLowerCase()] || (r.nwrtype || '').toLowerCase();
      if (rType !== nwrType || String(r.nwrID) !== nwrId) return false;
    }
    const lt = state.localTime;
    if (hours    && !hours.has(   lt && r._localHour  != null ? r._localHour  : new Date(r._ts).getUTCHours()))  return false;
    if (months   && !months.has(  lt && r._localMonth != null ? r._localMonth : new Date(r._ts).getUTCMonth()))  return false;
    if (weekdays && !weekdays.has(lt && r._localDay   != null ? r._localDay   : new Date(r._ts).getUTCDay()))    return false;
    return true;
  });
}

// ─── Aggregation ─────────────────────────────────────────────────────────────

function aggregateByLocation(records) {
  const map = new Map();
  for (const r of records) {
    const key = `${r.nwrtype}-${r.nwrID}`;
    if (!map.has(key)) {
      map.set(key, {
        key,
        nwrtype: r.nwrtype,
        nwrID: r.nwrID,
        name: r.name || key,
        brand: r.brand || '',
        country: r.countryName,
        locType: r.osmTag,
        visits: []
      });
    }
    if (typeof r.co2readingsAvg === 'number' && !isNaN(r.co2readingsAvg)) {
      map.get(key).visits.push(r.co2readingsAvg);
    }
  }
  for (const loc of map.values()) {
    if (loc.visits.length > 0) {
      loc.avgCO2 = loc.visits.reduce((s, v) => s + v, 0) / loc.visits.length;
    } else {
      loc.avgCO2 = NaN;
    }
  }
  if (state.minMeasPerLoc > 1) {
    for (const [key, loc] of [...map]) {
      if (loc.visits.length < state.minMeasPerLoc) map.delete(key);
    }
  }
  return map;
}

function buildGroups(records, splitBy) {
  if (splitBy === 'none') {
    const locs = aggregateByLocation(records);
    const values = [...locs.values()].map(l => l.avgCO2).filter(v => !isNaN(v));
    const visitCount = records.filter(r => typeof r.co2readingsAvg === 'number').length;
    return [{ label: 'All Filtered Data', values, count: locs.size, visitCount }];
  }

  if (splitBy === 'location') {
    const locs = aggregateByLocation(records);
    return [...locs.values()]
      .map(l => ({
        label: l.name,
        values: l.visits,
        count: l.visits.length,
        visitCount: l.visits.length,
        meta: { osmId: `${l.nwrtype}/${l.nwrID}`, country: l.country, locType: l.locType, brand: l.brand }
      }))
      .filter(g => g.values.length > 0);
  }

  if (splitBy === 'time') {
    const tp = state.timePeriod;
    const pad = n => String(n).padStart(2, '0');
    const GROUP_DEFS = {
      month:        MONTH_LABELS.map((l, i) => ({ key: i, label: l })),
      weekday:      ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map((l, i) => ({ key: i, label: l })),
      'weekday-2a': [{ key: 0, label: 'Weekdays (Mon–Fri)' }, { key: 1, label: 'Saturday' }],
      'weekday-2b': [{ key: 0, label: 'Weekdays (Mon–Fri)' }, { key: 1, label: 'Weekend (Sat–Sun)' }],
      'weekday-2c': [{ key: 0, label: 'Mon–Sat' },           { key: 1, label: 'Sunday' }],
      hour:         Array.from({length:24}, (_, i) => ({ key: i, label: pad(i) + ':00' })),
      hour4:        [0,1,2,3,4,5].map(i => ({ key: i, label: `${pad(i*4)}–${pad(i*4+3)}` })),
    };

    function getKey(r) {
      const d = new Date(r._ts);
      const lt = state.localTime;
      const day   = lt && r._localDay   != null ? r._localDay   : d.getUTCDay();
      const hour  = lt && r._localHour  != null ? r._localHour  : d.getUTCHours();
      const month = lt && r._localMonth != null ? r._localMonth : d.getUTCMonth();
      switch (tp) {
        case 'month':       return month;
        case 'weekday':     return day === 0 ? 6 : day - 1; // 0=Mon…6=Sun
        case 'weekday-2a':  return day >= 1 && day <= 5 ? 0 : (day === 6 ? 1 : null);
        case 'weekday-2b':  return day >= 1 && day <= 5 ? 0 : 1;
        case 'weekday-2c':  return day === 0 ? 1 : 0;
        case 'hour':        return hour;
        case 'hour4':       return Math.floor(hour / 4);
      }
      return null;
    }

    const groups = new Map();
    for (const def of GROUP_DEFS[tp]) groups.set(def.key, { label: def.label, values: [], locs: new Set() });

    let timeRecords = records;
    if (state.minMeasPerLoc > 1) {
      const locCounts = new Map();
      for (const r of records) {
        const k = `${r.nwrtype}-${r.nwrID}`;
        locCounts.set(k, (locCounts.get(k) || 0) + 1);
      }
      timeRecords = records.filter(r => (locCounts.get(`${r.nwrtype}-${r.nwrID}`) || 0) >= state.minMeasPerLoc);
    }

    for (const r of timeRecords) {
      if (typeof r.co2readingsAvg !== 'number' || isNaN(r.co2readingsAvg)) continue;
      const key = getKey(r);
      if (key === null || !groups.has(key)) continue;
      const g = groups.get(key);
      g.values.push(r.co2readingsAvg);
      g.locs.add(`${r.nwrtype}-${r.nwrID}`);
    }

    return [...groups.values()]
      .filter(g => g.values.length > 0)
      .map(g => ({ ...g, count: g.locs.size }));
  }

  // country / type / brand: group by location average first, then by category
  const locs = aggregateByLocation(records);
  const groups = new Map();

  for (const loc of locs.values()) {
    if (isNaN(loc.avgCO2)) continue;
    const rawLabel = splitBy === 'country' ? (loc.country  || 'Unknown')
                   : splitBy === 'type'    ? (loc.locType  || 'Other')
                   :                         (loc.brand    || 'Unknown / Independent');
    const key = normKey(rawLabel); // case-insensitive grouping key
    if (!groups.has(key)) groups.set(key, { label: rawLabel, values: [], visitCount: 0 });
    groups.get(key).values.push(loc.avgCO2);
    groups.get(key).visitCount += loc.visits.length;
  }

  return [...groups.values()]
    .map(g => ({ ...g, count: g.values.length }))
    .filter(g => g.values.length > 0);
}

// Median, and the share of values in the GO IAQS Good (<800 ppm) and
// Unhealthy (>1400 ppm) zones, counted the same way as the stacked bar chart
function groupSortStats(g) {
  const total = g.values.length || 1;
  let good = 0, bad = 0;
  for (const v of g.values) {
    const s = co2ToScore(v);
    if (s === null) continue;
    if (s >= 8) good++;
    else if (s < 4) bad++;
  }
  return { median: getMedian(g.values), good: good / total, bad: bad / total };
}

// Ties are broken by the median (or count), then by name, so which groups make
// the cut and their order never depend on the order the data happened to arrive in.
function sortByMetric(a, b, metric, stats) {
  const A = stats.get(a), B = stats.get(b);
  const byCount  = b.count - a.count;
  const byMedian = A.median - B.median;
  const d = metric === 'count'   ? byCount || byMedian
          : metric === 'highest' ? -byMedian || byCount
          : metric === 'good'    ? (B.good - A.good) || byMedian || byCount
          : metric === 'bad'     ? (B.bad - A.bad) || -byMedian || byCount
          :                        byMedian || byCount;   // 'lowest'
  return d || String(a.label).localeCompare(String(b.label));
}

function applyLimit(groups, n, limitType, displayOrder) {
  const stats = new Map(groups.map(g => [g, groupSortStats(g)]));
  // Step 1: rank all groups by limitType, keep the top N
  const ranked = [...groups].sort((a, b) => sortByMetric(a, b, limitType, stats));
  const selected = ranked.slice(0, n);
  // Step 2: re-order those N by displayOrder for chart presentation
  selected.sort((a, b) => sortByMetric(a, b, displayOrder, stats));
  return selected;
}

// ─── Stats helpers ────────────────────────────────────────────────────────────

function getMedian(arr) {
  if (!arr || !arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function pct(sorted, p) {
  const n = sorted.length;
  if (!n) return 0;
  const idx = (p / 100) * (n - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (idx - lo) * (sorted[hi] - sorted[lo]);
}

function calcBoxStats(vals) {
  const sorted = [...vals].filter(v => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const n = sorted.length;
  const median = n % 2 === 0 ? (sorted[n/2-1] + sorted[n/2]) / 2 : sorted[Math.floor(n/2)];
  const q1 = pct(sorted, 25), q3 = pct(sorted, 75);
  const iqr = q3 - q1;
  const lw = sorted.find(v => v >= q1 - 1.5 * iqr) ?? sorted[0];
  const uw = [...sorted].reverse().find(v => v <= q3 + 1.5 * iqr) ?? sorted[n - 1];
  const outliers = sorted.filter(v => v < q1 - 1.5 * iqr || v > q3 + 1.5 * iqr);
  return { n, median, q1, q3, iqr, lw, uw, outliers, min: sorted[0], max: sorted[n - 1] };
}

function getDataMax(groups) {
  let max = -Infinity;
  for (const g of groups) {
    if (g.values?.length) max = Math.max(max, ...g.values);
  }
  return isFinite(max) ? max : null;
}

function getWhiskerMax(groups) {
  let max = -Infinity;
  for (const g of groups) {
    if (!g.values?.length) continue;
    const sorted = [...g.values].sort((a, b) => a - b);
    const q1 = pct(sorted, 25), q3 = pct(sorted, 75);
    const wMax = [...sorted].reverse().find(v => v <= q3 + 1.5 * (q3 - q1)) ?? sorted[sorted.length - 1];
    if (wMax > max) max = wMax;
  }
  return isFinite(max) ? max : null;
}

// ─── Chart rendering ─────────────────────────────────────────────────────────

// The box plots are horizontal (indexAxis 'y'): values run along x, groups down y.
const medianLinePlugin = {
  id: 'medianLine',
  afterDatasetsDraw(chart) {
    if (state.pointMode !== 'all') return;
    const { ctx, scales } = chart;
    chart.data.datasets.forEach((dataset, di) => {
      const meta = chart.getDatasetMeta(di);
      dataset.data.forEach((vals, i) => {
        if (!Array.isArray(vals) || !vals.length) return;
        const el = meta.data[i];
        if (!el) return;
        const sorted = [...vals].filter(v => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b);
        if (!sorted.length) return;
        const n = sorted.length;
        const median = n % 2 === 0 ? (sorted[n/2-1] + sorted[n/2]) / 2 : sorted[Math.floor(n/2)];
        const xPx = scales.x.getPixelForValue(median);
        const halfH = (el.height ?? 20) / 2;
        const color = Array.isArray(dataset.borderColor) ? dataset.borderColor[i] : 'rgba(29,78,216,1)';
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(xPx, el.y - halfH);
        ctx.lineTo(xPx, el.y + halfH);
        ctx.stroke();
        ctx.restore();
      });
    });
  }
};

const medianLabelPlugin = {
  id: 'medianLabels',
  afterDatasetsDraw(chart) {
    if (!state.showMedian) return;
    const { ctx, scales } = chart;
    const fontSize = chart.options.plugins?.medianLabels?.fontSize ?? 11;
    const showBg = state.pointMode === 'all';
    chart.data.datasets.forEach((dataset, di) => {
      const meta = chart.getDatasetMeta(di);
      dataset.data.forEach((vals, i) => {
        if (!Array.isArray(vals) || vals.length === 0) return;
        const el = meta.data[i];
        if (!el) return;
        const sorted = [...vals].filter(v => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b);
        if (!sorted.length) return;
        const n = sorted.length;
        const median = n % 2 === 0 ? (sorted[n / 2 - 1] + sorted[n / 2]) / 2 : sorted[Math.floor(n / 2)];
        const tx = scales.x.getPixelForValue(median) + 4;
        const text = state.yAxisMode === 'rebreathed'
          ? median.toFixed(1) + '%'
          : String(Math.round(median));
        ctx.save();
        ctx.font = `bold ${fontSize}px sans-serif`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        if (showBg) {
          const tw = ctx.measureText(text).width;
          const pad = 2;
          ctx.fillStyle = 'rgba(255,255,255,0.88)';
          ctx.fillRect(tx - pad, el.y - fontSize / 2 - pad, tw + pad * 2, fontSize + pad * 2);
        }
        ctx.fillStyle = 'rgba(20,20,20,0.85)';
        ctx.fillText(text, tx, el.y);
        ctx.restore();
      });
    });
  }
};

function renderMainChart(groups) {
  // Show/hide chart-type-specific UI
  const isBoxplot = state.mainChartType === 'boxplot';
  const showGranularity = state.mainChartType === 'stacked';
  const legend = document.getElementById('boxplot-legend');
  const granLabel = document.getElementById('iaqs-granularity-label');
  const granGroup = document.getElementById('iaqs-granularity-group');
  if (legend)     legend.style.display     = isBoxplot ? '' : 'none';
  if (granLabel)  granLabel.style.display  = showGranularity ? '' : 'none';
  if (granGroup)  granGroup.style.display  = showGranularity ? '' : 'none';
  const bpOpts = document.getElementById('boxplot-options');
  if (bpOpts)     bpOpts.style.display     = isBoxplot ? '' : 'none';
  const nNote = document.getElementById('chart-n-note');
  if (nNote)      nNote.style.display      = isBoxplot ? 'none' : '';

  if (state.mainChartType === 'strip')   return renderStripChart(groups);
  if (state.mainChartType === 'stacked') return renderStackedZoneChart(groups);

  const wrap = document.getElementById('main-chart-wrap');
  const canvas = document.getElementById('main-chart');

  if (!groups || groups.length === 0) {
    wrap.innerHTML = '<div class="no-data-msg">No data matches the current filters.</div>';
    if (mainChart) { mainChart.destroy(); mainChart = null; }
    return;
  }

  if (!canvas.parentElement) {
    wrap.innerHTML = '';
    wrap.appendChild(canvas);
  }

  const height = Math.max(220, 70 + groups.length * 36) + (state.yAxisMode === 'both' ? 30 : 0);
  wrap.style.height = height + 'px';
  canvas.style.height = height + 'px';

  if (mainChart) { mainChart.destroy(); mainChart = null; }

  const itemRadius    = state.pointMode === 'all' ? 3 : 0;
  const outlierRadius = state.pointMode !== 'none' ? 4 : 0;

  const chartVals = state.yAxisMode === 'rebreathed'
    ? groups.map(g => g.values.map(toRebreathed))
    : groups.map(g => g.values);

  mainChart = new Chart(canvas, {
    type: 'boxplot',
    data: {
      labels: groups.map(g => `${g.label} (n=${g.count})`),
      datasets: [{
        label: state.yAxisMode === 'rebreathed' ? 'Rebreathed air %' : 'CO₂ ppm',
        data: chartVals,
        backgroundColor: 'rgba(59,130,246,0.25)',
        borderColor: 'rgba(59,130,246,0.85)',
        borderWidth: 1.5,
        maxBarThickness: 48,
        itemRadius,
        itemStyle: 'circle',
        itemBackgroundColor: 'rgba(59,130,246,0.45)',
        itemBorderWidth: 0,
        outlierRadius,
        outlierBackgroundColor: 'rgba(239,68,68,0.6)',
        meanBackgroundColor: 'rgba(0,0,0,0)',
        meanBorderColor:     'rgba(0,0,0,0)'
      }]
    },
    options: buildChartOptions(state.pointMode === 'none' ? getWhiskerMax(groups) : getDataMax(groups), state.splitBy === 'location' ? groups.map(g => g.meta || null) : null),
    plugins: [medianLinePlugin, medianLabelPlugin]
  });
}

function renderStripChart(groups) {
  const wrap = document.getElementById('main-chart-wrap');
  let canvas = document.getElementById('main-chart');
  if (!canvas) { canvas = document.createElement('canvas'); canvas.id = 'main-chart'; }
  if (!canvas.parentElement) { wrap.innerHTML = ''; wrap.appendChild(canvas); }
  if (mainChart) { mainChart.destroy(); mainChart = null; }

  if (!groups || groups.length === 0) {
    wrap.innerHTML = '<div class="no-data-msg">No data matches the current filters.</div>';
    return;
  }

  const height = Math.max(300, groups.length * 55);
  wrap.style.height = height + 'px';
  canvas.style.height = height + 'px';

  const defs = [
    { label: 'Good (<800 ppm)',         color: '#648eff' },
    { label: 'Moderate (800–1400 ppm)', color: '#ffb000' },
    { label: 'Unhealthy (>1400 ppm)',   color: '#ff190c' },
  ];
  const pts = defs.map(() => []);

  groups.forEach((g, gi) => {
    g.values.forEach((v, vi) => {
      const s = co2ToScore(v);
      const jitter = Math.sin(vi * 7.3 + gi * 3.1) * 0.38;
      const dsIdx = s === null ? 2 : s >= 8 ? 0 : s >= 4 ? 1 : 2;
      pts[dsIdx].push({ x: v, y: gi + jitter });
    });
  });

  const medianPlugin = {
    id: 'stripMedian',
    afterDraw(chart) {
      const { ctx, scales: { x, y } } = chart;
      ctx.save();
      ctx.strokeStyle = '#374151';
      ctx.lineWidth = 2;
      ctx.fillStyle = '#374151';
      ctx.font = 'bold 11px Titillium Web, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      groups.forEach((g, gi) => {
        const med = median(g.values);
        if (!isFinite(med)) return;
        const px = x.getPixelForValue(med);
        const py = y.getPixelForValue(gi);
        ctx.beginPath();
        ctx.moveTo(px, py - 14);
        ctx.lineTo(px, py + 14);
        ctx.stroke();
        ctx.fillText(Math.round(med), px + 6, py);
      });
      ctx.restore();
    },
  };

  mainChart = new Chart(canvas.getContext('2d'), {
    type: 'scatter',
    data: {
      datasets: defs.map((d, di) => ({
        label: d.label,
        data: pts[di],
        backgroundColor: d.color + 'aa',
        borderWidth: 0,
        pointRadius: 3.5,
        pointHoverRadius: 5,
      })),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: {
        legend: {
          position: 'top',
          labels: {
            boxWidth: 12,
            font: { size: 12 },
            generateLabels(chart) {
              const items = Chart.defaults.plugins.legend.labels.generateLabels(chart);
              items.push({
                text: '| = Median',
                fillStyle: 'transparent',
                strokeStyle: '#374151',
                lineWidth: 2,
                pointStyle: 'line',
                hidden: false,
                datasetIndex: -1,
              });
              return items;
            },
          },
          onClick(e, item) {
            if (item.datasetIndex >= 0)
              Chart.defaults.plugins.legend.onClick.call(this, e, item, this);
          },
        },
        tooltip: {
          callbacks: {
            label: item => `${item.raw.x.toFixed(0)} ppm — ${groups[Math.round(item.raw.y)]?.label ?? ''}`,
          },
        },
      },
      scales: {
        x: {
          min: 400,
          title: { display: true, text: 'CO₂ (ppm)' },
          grid: { color: 'rgba(0,0,0,0.06)' },
        },
        y: {
          reverse: true,
          min: -0.5,
          max: groups.length - 0.5,
          afterBuildTicks(scale) {
            scale.ticks = groups.map((_, i) => ({ value: i }));
          },
          ticks: {
            callback: v => groups[v] ? `${groups[v].label}  (n=${groups[v].count})` : '',
          },
          grid: { color: 'rgba(0,0,0,0.06)' },
        },
      },
    },
    plugins: [medianPlugin],
  });
}

function renderStackedZoneChart(groups) {
  const wrap = document.getElementById('main-chart-wrap');
  let canvas = document.getElementById('main-chart');
  if (!canvas) { canvas = document.createElement('canvas'); canvas.id = 'main-chart'; }
  if (!canvas.parentElement) { wrap.innerHTML = ''; wrap.appendChild(canvas); }
  if (mainChart) { mainChart.destroy(); mainChart = null; }

  if (!groups || groups.length === 0) {
    wrap.innerHTML = '<div class="no-data-msg">No data matches the current filters.</div>';
    return;
  }

  const scoreMode = state.iaqsGranularity === 'score';
  const SCORES = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0];

  // Same order as the other chart types: the display order chosen above, or
  // calendar order for time periods
  const sorted = groups;

  const height = Math.max(300, sorted.length * 44);
  wrap.style.height = height + 'px';
  canvas.style.height = height + 'px';

  const groupLabels = sorted.map(g => [g.label, `n=${g.count}`]);

  const catDefs = scoreMode
    ? SCORES.map(s => ({ label: `Score ${s}`, color: scoreColor(s), test: v => co2ToScore(v) === s }))
    : [
        { label: 'Good (<800 ppm)',         color: '#648eff', test: v => (co2ToScore(v) ?? -1) >= 8 },
        { label: 'Moderate (800–1400 ppm)', color: '#ffb000', test: v => { const s = co2ToScore(v); return s !== null && s >= 4 && s < 8; } },
        { label: 'Unhealthy (>1400 ppm)',   color: '#ff190c', test: v => (co2ToScore(v) ?? 99) < 4 },
      ];

  const datasets = catDefs.map(cat => ({
    label: cat.label,
    backgroundColor: cat.color,
    borderColor: '#fff',
    borderWidth: 0.5,
    data: sorted.map(g => {
      const total = g.values.length || 1;
      const cnt = g.values.filter(cat.test).length;
      return Math.round(cnt / total * 1000) / 10;
    }),
    datalabels: {
      display: ctx => ctx.dataset.data[ctx.dataIndex] >= 5,
      color: '#fff',
      font: { size: 13, weight: 'bold' },
      formatter: v => Math.round(v) + '%',
      anchor: 'center',
      align: 'center',
    },
  }));

  mainChart = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: { labels: groupLabels, datasets },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: {
        legend: { position: 'top', labels: { boxWidth: 12, font: { size: 12 } } },
        tooltip: {
          callbacks: {
            label: item => ` ${item.dataset.label}: ${item.raw}%`,
          },
        },
        datalabels: {}, // handled per-dataset above
      },
      scales: {
        x: { stacked: true, max: 100, title: { display: true, text: '% of locations' }, grid: { display: false } },
        y: { stacked: true },
      },
    },
    plugins: [ChartDataLabels],
  });
}

function renderComparisonChart(slotData) {
  const wrap = document.getElementById('comparison-chart-wrap');
  const canvas = document.getElementById('comparison-chart');

  if (!slotData || slotData.length === 0) {
    wrap.innerHTML = '<div class="no-data-msg">Add at least one filter set to see the comparison.</div>';
    if (comparisonChart) { comparisonChart.destroy(); comparisonChart = null; }
    return;
  }

  if (!canvas.parentElement) {
    wrap.innerHTML = '';
    wrap.appendChild(canvas);
  }

  // Slot labels break into one line per filter (see buildChartOptions), so give each row room for them
  const maxLines = Math.max(1, ...slotData.map(s => (s.label.match(/ · /g) || []).length + 1));
  const cmpHeight = Math.max(220, 70 + slotData.length * Math.max(56, 16 * maxLines + 20)) + (state.yAxisMode === 'both' ? 30 : 0);
  wrap.style.height = cmpHeight + 'px';
  canvas.style.height = cmpHeight + 'px';

  if (comparisonChart) { comparisonChart.destroy(); comparisonChart = null; }

  const itemRadius    = state.pointMode === 'all' ? 3 : 0;
  const outlierRadius = state.pointMode !== 'none' ? 4 : 0;

  const cmpVals = state.yAxisMode === 'rebreathed'
    ? slotData.map(s => s.values.map(toRebreathed))
    : slotData.map(s => s.values);

  comparisonChart = new Chart(canvas, {
    type: 'boxplot',
    data: {
      labels: slotData.map(s => s.label + (s.values.length ? ` (n=${s.count})` : ' (no data)')),
      datasets: [{
        label: 'Comparison',
        data: cmpVals,
        backgroundColor: slotData.map(s => s.color + '40'),
        borderColor: slotData.map(s => s.color),
        borderWidth: 1.5,
        maxBarThickness: 48,
        itemRadius,
        itemStyle: 'circle',
        itemBackgroundColor: slotData.map(s => s.color + '80'),
        itemBorderWidth: 0,
        outlierRadius,
        outlierBackgroundColor: slotData.map(s => s.color + 'AA'),
        meanBackgroundColor: slotData.map(() => 'rgba(0,0,0,0)'),
        meanBorderColor:     slotData.map(() => 'rgba(0,0,0,0)')
      }]
    },
    options: buildChartOptions(state.pointMode === 'none' ? getWhiskerMax(slotData) : getDataMax(slotData)),
    plugins: [medianLinePlugin, medianLabelPlugin]
  });
}

// Horizontal box plots: the value scale is x (with a second one on top for "Both"),
// the groups are listed down y. state.yAxisMode keeps its old name for saved links.
function buildChartOptions(dataMax = null, locMeta = null) {
  const isReb = state.yAxisMode === 'rebreathed';
  const isBoth = state.yAxisMode === 'both';
  const valTitle = isReb ? 'Rebreathed air (%)' : 'CO₂ (ppm)';
  const valScale = { title: { display: true, text: valTitle, font: { size: 12 } }, ticks: { font: { size: 11 } } };
  valScale.min = isReb ? 0 : 400;
  if (dataMax != null) valScale.max = isReb ? Math.ceil(toRebreathed(dataMax)) : Math.ceil(dataMax / 100) * 100;
  if (isReb) valScale.ticks.callback = v => v.toFixed(1) + '%';
  return {
    indexAxis: 'y',
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { display: false },
      title: {
        display: false
      },
      tooltip: {
        callbacks: {
          title: (items) => {
            const label = items[0]?.label || '';
            if (!locMeta) return label;
            const m = locMeta[items[0]?.dataIndex];
            if (!m) return label;
            const lines = [label];
            if (m.osmId)   lines.push(`OSM: ${m.osmId}`);
            if (m.country) lines.push(`Country: ${m.country}`);
            if (m.locType) lines.push(`Type: ${LOC_TYPE_LABELS[m.locType] || m.locType}`);
            if (m.brand)   lines.push(`Brand: ${m.brand}`);
            return lines;
          },
          label: (ctx) => {
            // ctx.raw is the original array we passed; compute stats from it
            const raw = ctx.raw;
            let values;
            if (Array.isArray(raw)) {
              values = raw.filter(v => typeof v === 'number' && !isNaN(v));
            } else if (raw && Array.isArray(raw.items)) {
              values = raw.items;
            } else if (raw && typeof raw.median === 'number') {
              // pre-computed stats object (passed as {min,q1,median,q3,max})
              const fmt = isReb
                ? v => v != null ? v.toFixed(1) + ' %' : '—'
                : v => v != null ? Math.round(v) + ' ppm' : '—';
              return [
                `Median:    ${fmt(raw.median)}`,
                `Mean:      ${raw.mean != null ? fmt(raw.mean) : '—'}`,
                `Q1 (25%):  ${fmt(raw.q1)}`,
                `Q3 (75%):  ${fmt(raw.q3)}`,
                `Min:       ${fmt(raw.min)}`,
                `Max:       ${fmt(raw.max)}`
              ];
            } else {
              return '';
            }
            if (!values.length) return 'No data';

            const sorted = [...values].sort((a, b) => a - b);
            const n = sorted.length;
            const pct = p => {
              const idx = (p / 100) * (n - 1);
              const lo = Math.floor(idx), hi = Math.ceil(idx);
              return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
            };
            const mean = values.reduce((s, v) => s + v, 0) / n;

            const fmtV = isReb
              ? v => v.toFixed(1) + ' %'
              : v => Math.round(v) + ' ppm';
            return [
              `Median:    ${fmtV(pct(50))}`,
              `Mean:      ${fmtV(mean)}`,
              `Q1 (25%):  ${fmtV(pct(25))}`,
              `Q3 (75%):  ${fmtV(pct(75))}`,
              `Min:       ${fmtV(sorted[0])}`,
              `Max:       ${fmtV(sorted[n - 1])}`,
              `n:         ${n}`
            ];
          }
        }
      }
    },
    scales: {
      x: valScale,
      ...(isBoth ? { x2: {
        position: 'top',
        min: valScale.min,
        max: valScale.max,
        grid: { drawOnChartArea: false },
        title: { display: true, text: 'Rebreathed air (%)', font: { size: 12 } },
        ticks: { font: { size: 11 }, callback: v => toRebreathed(v).toFixed(1) + '%' }
      }} : {}),
      y: {
        ticks: {
          autoSkip: false,
          font: { size: 11 },
          callback: function(val) {
            const lbl = this.getLabelForValue(val);
            if (!lbl) return '';
            // Split on the · separator used in comparison slot labels → multiline
            if (lbl.includes(' · ')) return lbl.split(' · ');
            return lbl;
          }
        }
      }
    }
  };
}

// ─── Update cycle ────────────────────────────────────────────────────────────

function update() {
  const filtered = filterRecords(allRecords, {
    countries: state.countries,
    countryExclude: state.countryExclude,
    locTypes: state.locTypes,
    locTypeExclude: state.locTypeExclude,
    brands: state.brands,
    brandExclude: state.brandExclude,
    dateMin: state.dateMin,
    dateMax: state.dateMax
  });

  let groups = buildGroups(filtered, state.splitBy);
  if (state.splitBy !== 'none') {
    if (state.minEntries > 1) groups = groups.filter(g => g.count >= state.minEntries);
    if (state.splitBy !== 'time') groups = applyLimit(groups, state.limitN, state.limitType, state.displayOrder);
  }

  lastFiltered = filtered;
  lastGroups = groups;
  renderMainChart(groups);
  updateSummary(filtered, groups);
  updateLimitVisibility();
  renderHistChart(filtered, groups);
  updateHistSummary(filtered, groups);
  if (!document.getElementById('activity-panel')?.classList.contains('collapsed'))
    renderActivityChart(filtered);

  if (slots.length > 0) updateComparisonChart();
  scheduleURLUpdate();
}

// ─── Histogram / Distribution ─────────────────────────────────────────────────

function co2ToScore(ppm) {
  if (typeof ppm !== 'number' || isNaN(ppm)) return null;
  if (ppm <= 537)  return 10;
  if (ppm <= 712)  return 9;
  if (ppm <= 800)  return 8;
  if (ppm <= 900)  return 7;
  if (ppm <= 1100) return 6;
  if (ppm <= 1300) return 5;
  if (ppm <= 1400) return 4;
  if (ppm <= 2000) return 3;
  if (ppm <= 3200) return 2;
  if (ppm <= 4400) return 1;
  return 0;
}

const SCORE_PPM_LABEL = {
  10: '<537 ppm', 9: '537–712 ppm', 8: '713–800 ppm', 7: '801–900 ppm',
  6: '901–1100 ppm', 5: '1101–1300 ppm', 4: '1301–1400 ppm',
  3: '1401–2000 ppm', 2: '2001–3200 ppm', 1: '3201–4400 ppm', 0: '≥4401 ppm',
};

function scoreZoneColor(score) {
  if (score >= 8) return '#648eff';   // Good (≤800 ppm)
  if (score >= 4) return '#ffb000';   // Moderate (801–1400 ppm)
  return '#ff190c';                   // Unhealthy (>1400 ppm)
}

function makeHatchPattern(color, rank) {
  // rank 0 = solid; 1/2/3 = progressively denser white diagonal stripes
  const sz = 10;
  const c = Object.assign(document.createElement('canvas'), { width: sz, height: sz });
  const ctx = c.getContext('2d');
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, sz, sz);
  if (rank > 0) {
    const cfgs = [null,
      { opacity: 0.25, lineWidth: 1,   spacing: 8 },
      { opacity: 0.35, lineWidth: 1.5, spacing: 5 },
      { opacity: 0.45, lineWidth: 2,   spacing: 3 },
    ];
    const cfg = cfgs[rank];
    ctx.strokeStyle = `rgba(255,255,255,${cfg.opacity})`;
    ctx.lineWidth = cfg.lineWidth;
    ctx.beginPath();
    for (let i = -sz; i < sz * 2; i += cfg.spacing) {
      ctx.moveTo(i, 0);
      ctx.lineTo(i + sz, sz);
    }
    ctx.stroke();
  }
  return ctx.createPattern(c, 'repeat');
}

function scoreColor(score) {
  const base = scoreZoneColor(score);
  // rank = position within zone (0 = best/highest score, increases downward)
  const rank = score >= 8 ? (10 - score)   // Good: 10→0, 9→1, 8→2
             : score >= 4 ? (7 - score)    // Moderate: 7→0, 6→1, 5→2, 4→3
             :              (3 - score);   // Unhealthy: 3→0, 2→1, 1→2, 0→3
  return makeHatchPattern(base, rank);
}

function median(arr) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const HIST_PALETTE = [
  ['rgba(59,130,246,0.6)',  'rgba(59,130,246,1)'],
  ['rgba(249,115,22,0.6)',  'rgba(249,115,22,1)'],
  ['rgba(34,197,94,0.6)',   'rgba(34,197,94,1)'],
  ['rgba(168,85,247,0.6)',  'rgba(168,85,247,1)'],
  ['rgba(236,72,153,0.6)',  'rgba(236,72,153,1)'],
];

function histZoneColor(lo) {
  if (lo >= 1400) return ['#ff190c', '#ff190c'];
  if (lo >= 800)  return ['#ffb000', '#ffb000'];
  return           ['#648eff', '#648eff'];
}

function getHistBinDefs(binSize) {
  const FIRST = 400, LAST = 3000;
  const defs = [];
  for (let lo = FIRST; lo < LAST; lo += binSize) defs.push({ lo, hi: lo + binSize });
  defs.push({ lo: LAST, hi: Infinity });
  return defs;
}

function countIntoBins(values, defs) {
  const step = defs.length > 1 ? defs[1].lo - defs[0].lo : 200;
  const counts = new Array(defs.length).fill(0);
  for (const v of values) {
    if (!isFinite(v) || v < defs[0].lo) continue;
    if (v >= defs[defs.length - 1].lo) { counts[counts.length - 1]++; continue; }
    const i = Math.floor((v - defs[0].lo) / step);
    if (i >= 0 && i < counts.length - 1) counts[i]++;
  }
  return counts;
}

function renderHistChart(filteredRecords, groups) {
  const { histBinSize: binSize, histPct: showPct, histSplit, splitBy, histMode } = state;
  const MAX_SPLIT = 5;
  const noteEl = document.getElementById('hist-note');
  const zoneLegendEl = document.getElementById('hist-zone-legend');

  // Build group data (shared between ppm and score modes)
  let histGroups, tooMany = false;
  if (histSplit && splitBy !== 'none' && groups.length > 0) {
    if (groups.length <= MAX_SPLIT) {
      histGroups = groups.map(g => ({ label: g.label, values: g.values.filter(v => isFinite(v)) }));
    } else {
      tooMany = true;
      const values = groups.flatMap(g => g.values.filter(v => isFinite(v)));
      histGroups = [{ label: 'All', values }];
    }
  } else {
    const values = [...aggregateByLocation(filteredRecords).values()].map(l => l.avgCO2).filter(v => isFinite(v));
    histGroups = [{ label: 'All', values }];
  }

  if (noteEl) noteEl.textContent = tooMany
    ? `Split view disabled (${groups.length} groups exceed the 5-group limit) — showing combined`
    : '';
  const isSingle = histGroups.length === 1;

  let labels, datasets, xTitle, tooltipTitle;

  if (histMode === 'score') {
    // ── Score mode: x-axis = GO IAQS Score 10 → 0 ──────────────────────────
    const SCORES = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0];
    labels = SCORES.map(s => [String(s), SCORE_PPM_LABEL[s]]);
    xTitle = 'GO IAQS Score';
    tooltipTitle = items => { const s = +items[0].label[0]; return `Score ${s}  (${SCORE_PPM_LABEL[s]})`; };
    if (zoneLegendEl) zoneLegendEl.style.display = 'none';

    datasets = histGroups.map((g, gi) => {
      const scoreCounts = new Array(11).fill(0);
      for (const v of g.values) {
        const s = co2ToScore(v);
        if (s !== null) scoreCounts[10 - s]++;
      }
      const total = g.values.length || 1;
      const data = showPct ? scoreCounts.map(c => Math.round(c / total * 1000) / 10) : scoreCounts;
      const [bg, border] = isSingle
        ? [SCORES.map(s => scoreZoneColor(s)), SCORES.map(s => scoreZoneColor(s))]
        : HIST_PALETTE[gi % HIST_PALETTE.length];
      return { label: g.label, data, backgroundColor: bg, borderColor: border,
               borderWidth: 1.2, barPercentage: isSingle ? 0.9 : 0.75, categoryPercentage: 0.8 };
    });
  } else {
    // ── ppm mode: existing behavior ─────────────────────────────────────────
    const defs = getHistBinDefs(binSize);
    labels = defs.map(d => d.hi === Infinity ? `${d.lo}+` : `${d.lo}–${d.hi}`);
    xTitle = 'CO₂ (ppm)';
    tooltipTitle = items => `${items[0].label} ppm`;
    if (zoneLegendEl) zoneLegendEl.style.display = isSingle ? '' : 'none';

    datasets = histGroups.map((g, gi) => {
      const rawCounts = countIntoBins(g.values, defs);
      const total = g.values.length || 1;
      const data = showPct ? rawCounts.map(c => Math.round(c / total * 1000) / 10) : rawCounts;
      const [bg, border] = isSingle
        ? [defs.map(d => histZoneColor(d.lo)[0]), defs.map(d => histZoneColor(d.lo)[1])]
        : HIST_PALETTE[gi % HIST_PALETTE.length];
      return { label: g.label, data, backgroundColor: bg, borderColor: border,
               borderWidth: 1.2, barPercentage: isSingle ? 0.9 : 0.75, categoryPercentage: 0.8 };
    });
  }

  if (histChart) { histChart.destroy(); histChart = null; }
  const canvas = document.getElementById('hist-chart');
  if (!canvas) return;

  histChart = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: !isSingle, position: 'top', labels: { boxWidth: 12, font: { size: 12 } } },
        tooltip: {
          callbacks: {
            title: tooltipTitle,
            label: item => ` ${item.dataset.label}: ${item.raw}${showPct ? '%' : ''}`,
          }
        }
      },
      scales: {
        x: { title: { display: true, text: xTitle }, grid: { display: false } },
        y: {
          beginAtZero: true,
          title: { display: true, text: showPct ? 'Percent of locations' : 'Locations' },
        }
      }
    }
  });
}

function rangeStr(sortedVals, fmt) {
  if (!sortedVals.length) return '';
  const segs = [];
  let s = sortedVals[0], p = s;
  for (let i = 1; i < sortedVals.length; i++) {
    if (sortedVals[i] === p + 1) { p = sortedVals[i]; }
    else { segs.push(s === p ? fmt(s) : `${fmt(s)}–${fmt(p)}`); s = p = sortedVals[i]; }
  }
  segs.push(s === p ? fmt(s) : `${fmt(s)}–${fmt(p)}`);
  return segs.join(', ');
}

function buildFilterParts() {
  const parts = [];
  if (state.countries.length)
    parts.push((state.countryExclude ? '≠ ' : '') + state.countries.join(', '));
  if (state.locTypes.length)
    parts.push((state.locTypeExclude ? '≠ ' : '') + state.locTypes.join(', '));
  if (state.brands.length) {
    const names = state.brands.map(v => brandMS?.getLabel(v) ?? v).join(', ');
    parts.push((state.brandExclude ? '≠ ' : '') + names);
  }
  const fmtDate = ts => new Date(ts).toLocaleDateString('en-CA');
  if (state.dateMin > globalDateMin || state.dateMax < globalDateMax)
    parts.push(`${fmtDate(state.dateMin)} – ${fmtDate(state.dateMax)}`);
  if (state.months) {
    const MO = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    parts.push('Months: ' + rangeStr([...state.months].sort((a,b)=>a-b), m => MO[m]));
  }
  if (state.weekdays) {
    const ORDER = [1,2,3,4,5,6,0];
    const DNAME = {0:'Sun',1:'Mon',2:'Tue',3:'Wed',4:'Thu',5:'Fri',6:'Sat'};
    parts.push('Days: ' + ORDER.filter(d => state.weekdays.has(d)).map(d => DNAME[d]).join(', '));
  }
  if (state.hours)
    parts.push('Hours: ' + rangeStr([...state.hours].sort((a,b)=>a-b), h => String(h).padStart(2,'0')));
  if (state.minEntries > 1)    parts.push(`≥${state.minEntries} locations/category`);
  if (state.minMeasPerLoc > 1) parts.push(`≥${state.minMeasPerLoc} measurements/location`);
  return parts;
}

function updateSummary(filtered, groups) {
  const el = document.getElementById('chart-summary');
  const locCount = groups.reduce((sum, g) => sum + g.count, 0);
  const visitCount = groups.reduce((sum, g) => sum + (g.visitCount ?? g.values.length), 0);
  const catCount = groups.length;
  const LIMIT_QUALIFIER = { count: 'most frequently measured', highest: 'highest median CO₂', lowest: 'lowest median CO₂', good: 'highest % Good', bad: 'highest % Unhealthy' };
  const catSuffix = state.splitBy === 'time'    ? ` · ${catCount} periods`
                  : state.splitBy === 'none'    ? ''
                  : (() => {
                      const noun = state.splitBy === 'country'  ? 'countries'
                                 : state.splitBy === 'type'     ? 'location types'
                                 : state.splitBy === 'brand'    ? 'brands'
                                 : 'locations';
                      const q = LIMIT_QUALIFIER[state.limitType];
                      return ` · ${catCount} ${noun}${q ? ` (${q})` : ''}`;
                    })();
  const parts = buildFilterParts();
  el.innerHTML = '';
  const line1 = document.createElement('span');
  const outlierNote = state.pointMode === 'none' ? ' · outliers not shown' : '';
  line1.textContent = `${locCount.toLocaleString()} locations · ${visitCount.toLocaleString()} visits shown${catSuffix}${outlierNote}`;
  el.appendChild(line1);
  if (parts.length) {
    el.appendChild(document.createElement('br'));
    const line2 = document.createElement('span');
    line2.className = 'summary-filters';
    line2.textContent = parts.join(' · ');
    el.appendChild(line2);
  }
}

function updateHistSummary(filteredRecords, groups) {
  const el = document.getElementById('hist-summary');
  if (!el) return;
  let locCount, visitCount, catSuffix = '';
  if (state.histSplit && state.splitBy !== 'none' && groups && groups.length > 0) {
    locCount  = groups.reduce((s, g) => s + g.count, 0);
    visitCount = groups.reduce((s, g) => s + (g.visitCount ?? g.values.length), 0);
    const LIMIT_QUALIFIER = { count: 'most frequently measured', highest: 'highest median CO₂', lowest: 'lowest median CO₂', good: 'highest % Good', bad: 'highest % Unhealthy' };
    const noun = state.splitBy === 'country' ? 'countries'
               : state.splitBy === 'type'    ? 'location types'
               : state.splitBy === 'brand'   ? 'brands'
               : 'locations';
    const q = LIMIT_QUALIFIER[state.limitType];
    catSuffix = ` · ${groups.length} ${noun}${q ? ` (${q})` : ''}`;
  } else {
    const locs = aggregateByLocation(filteredRecords);
    locCount  = locs.size;
    visitCount = [...locs.values()].reduce((s, l) => s + l.visits.length, 0);
  }
  const parts = buildFilterParts();
  el.innerHTML = '';
  const line1 = document.createElement('span');
  line1.textContent = `${locCount.toLocaleString()} locations · ${visitCount.toLocaleString()} visits${catSuffix}`;
  el.appendChild(line1);
  if (parts.length) {
    el.appendChild(document.createElement('br'));
    const line2 = document.createElement('span');
    line2.className = 'summary-filters';
    line2.textContent = parts.join(' · ');
    el.appendChild(line2);
  }
  if (state.histSplit && state.splitBy !== 'none' && groups && groups.length > 0 && groups.length <= 10) {
    el.appendChild(document.createElement('br'));
    const line3 = document.createElement('span');
    line3.className = 'summary-filters';
    line3.textContent = groups.map(g => g.label).join(' · ');
    el.appendChild(line3);
  }
}

// ─── Activity / Measurements over Time ───────────────────────────────────────

const ACTIVITY_PALETTE = [
  '#3b82f6','#f59e0b','#10b981','#ef4444','#8b5cf6',
  '#06b6d4','#f97316','#84cc16','#ec4899','#6366f1',
];

function buildDailyActivity(records, stackBy, topN) {
  // Count records per (date, group)
  const dateGroupMap = new Map(); // date → Map(group → count)
  const groupTotals  = new Map(); // group → total count

  for (const r of records) {
    const date  = new Date(r._ts).toISOString().slice(0, 10);
    const group = stackBy === 'country' ? (r.countryName || 'Unknown')
                                        : (locTypeMS?.getLabel(r.osmTag) ?? r.osmTag ?? 'Unknown');
    if (!dateGroupMap.has(date)) dateGroupMap.set(date, new Map());
    const dm = dateGroupMap.get(date);
    dm.set(group, (dm.get(group) || 0) + 1);
    groupTotals.set(group, (groupTotals.get(group) || 0) + 1);
  }

  if (!dateGroupMap.size) return { dates: [], series: [] };

  // Sort dates
  const dates = [...dateGroupMap.keys()].sort();

  // Fill gaps — span from first to last date
  const allDates = [];
  const d = new Date(dates[0]);
  const last = new Date(dates[dates.length - 1]);
  while (d <= last) {
    allDates.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }

  // Rank groups; keep top N, merge rest → "Other"
  const ranked = [...groupTotals.entries()].sort((a, b) => b[1] - a[1]);
  const topGroups = new Set(ranked.slice(0, topN).map(([g]) => g));
  const allGroups = [...topGroups, ...(ranked.length > topN ? ['Other'] : [])];

  const series = allGroups.map(label => ({
    label,
    data: allDates.map(date => {
      const dm = dateGroupMap.get(date);
      if (!dm) return 0;
      if (label === 'Other') {
        let sum = 0;
        dm.forEach((v, g) => { if (!topGroups.has(g)) sum += v; });
        return sum;
      }
      return dm.get(label) || 0;
    }),
  }));

  return { dates: allDates, series };
}

function applySmoothing(series, dates, windowDays) {
  if (windowDays <= 1) return { dates, series };
  const trim = windowDays - 1;
  const smoothedSeries = series.map(ds => ({
    ...ds,
    data: ds.data.map((_, i) => {
      const lo = Math.max(0, i - trim);
      let sum = 0;
      for (let j = lo; j <= i; j++) sum += ds.data[j];
      return Math.round((sum / (i - lo + 1)) * 10) / 10;
    }).slice(trim),
  }));
  return { dates: dates.slice(trim), series: smoothedSeries };
}

function renderActivityChart(filteredRecords) {
  const panel = document.getElementById('activity-panel');
  if (panel?.classList.contains('collapsed')) return;

  const { activityResolution: res, activityChartType: chartType,
          activityStackBy: stackBy, activityTopN: topN, activityPercent: showPct } = state;

  // Hide/show top-N label based on stackBy mode
  const topNLabel = document.getElementById('act-top-n-label');
  if (topNLabel) topNLabel.style.display = stackBy === 'none' ? 'none' : '';

  // Build data — 'none' = single total series
  const { dates, series: rawSeries } = stackBy === 'none'
    ? (() => {
        const tmp = buildDailyActivity(filteredRecords, 'type', 9999);
        if (!tmp.dates.length) return { dates: [], series: [] };
        const totals = tmp.dates.map((_, i) => tmp.series.reduce((s, ds) => s + ds.data[i], 0));
        return { dates: tmp.dates, series: [{ label: 'All measurements', data: totals }] };
      })()
    : buildDailyActivity(filteredRecords, stackBy, topN);

  // Normalize to 100% if requested (only meaningful when stacking)
  const series = (showPct && stackBy !== 'none')
    ? rawSeries.map(ds => ({
        ...ds,
        data: ds.data.map((v, i) => {
          const total = rawSeries.reduce((s, d) => s + d.data[i], 0);
          return total > 0 ? Math.round(v / total * 1000) / 10 : 0;
        }),
      }))
    : rawSeries;

  const { dates: displayDates, series: smoothed } = applySmoothing(series, dates, res);

  if (activityChart) { activityChart.destroy(); activityChart = null; }
  const canvas = document.getElementById('activity-chart');
  if (!canvas || !displayDates.length) return;

  const quarterMonths = new Set([0, 3, 6, 9]); // Jan, Apr, Jul, Oct
  const fmtDate = iso => {
    const d = new Date(iso);
    return d.toLocaleDateString('en', { month: 'short', year: '2-digit' });
  };

  // Indices of first occurrence of each quarter month in displayDates
  const quarterTickIndices = displayDates.reduce((acc, iso, i) => {
    const d = new Date(iso);
    if (!quarterMonths.has(d.getUTCMonth())) return acc;
    const prev = displayDates[i - 1] ? new Date(displayDates[i - 1]) : null;
    if (!prev || prev.getUTCMonth() !== d.getUTCMonth()) acc.push(i);
    return acc;
  }, []);

  // Draw quarterly tick marks + labels below chart area
  const quarterlyAxisPlugin = {
    id: 'quarterlyAxis',
    afterDraw(chart) {
      const { ctx, scales: { x }, chartArea: { bottom } } = chart;
      if (!x) return;
      ctx.save();
      ctx.strokeStyle = '#9ca3af';
      ctx.lineWidth = 1;
      ctx.fillStyle = '#374151';
      ctx.font = '11px Titillium Web, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      quarterTickIndices.forEach(i => {
        const px = x.getPixelForValue(i);
        ctx.beginPath();
        ctx.moveTo(px, bottom + 1);
        ctx.lineTo(px, bottom + 7);
        ctx.stroke();
        ctx.fillText(fmtDate(displayDates[i]), px, bottom + 9);
      });
      ctx.restore();
    },
  };

  const isArea = chartType === 'area';
  const isStacked = stackBy !== 'none';

  activityChart = new Chart(canvas.getContext('2d'), {
    type: isArea ? 'line' : 'bar',
    data: {
      labels: displayDates,
      datasets: smoothed.map((ds, i) => ({
        label: ds.label,
        data: ds.data,
        backgroundColor: ds.label === 'Other'
          ? 'rgba(209,213,219,0.8)'
          : ACTIVITY_PALETTE[i % ACTIVITY_PALETTE.length] + (isArea ? '99' : 'cc'),
        borderColor: ds.label === 'Other'
          ? '#9ca3af'
          : ACTIVITY_PALETTE[i % ACTIVITY_PALETTE.length],
        borderWidth: isArea ? 1.5 : 0,
        fill: isArea,
        tension: isArea ? 0.3 : 0,
        pointRadius: 0,
      })),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: {
        legend: { display: isStacked, position: 'top', labels: { boxWidth: 12, font: { size: 12 } } },
        tooltip: {
          mode: 'index',
          callbacks: {
            title: items => items[0]?.label || '',
            label: item => ` ${item.dataset.label}: ${item.raw}${showPct && isStacked ? '%' : ''}`,
          },
        },
      },
      layout: { padding: { bottom: 24 } },
      scales: {
        x: {
          stacked: isStacked,
          ticks: { display: false },
          grid: { display: false },
        },
        y: {
          stacked: isStacked,
          beginAtZero: true,
          ...(showPct && isStacked ? { max: 100 } : {}),
          title: { display: true, text: showPct && isStacked ? '% of measurements' : 'Measurements' },
          ticks: {
            font: { size: 11 },
            ...(showPct && isStacked ? { callback: v => v + '%' } : {}),
          },
        },
      },
    },
    plugins: [quarterlyAxisPlugin],
  });
}

function updateLimitVisibility() {
  const wrap = document.getElementById('limit-row');
  wrap.style.display = (state.splitBy === 'none' || state.splitBy === 'time') ? 'none' : 'flex';
}

function updateComparisonChart() {
  // Pass 1: per-slot filtered records
  const slotFiltered = slots.map(slot => filterRecords(allRecords, {
    countries: slot.countries || [],
    countryExclude: slot.countryExclude || false,
    locTypes: slot.locTypes || [],
    locTypeExclude: slot.locTypeExclude || false,
    brands: slot.brands || [],
    brandExclude: slot.brandExclude || false,
    nwrType: slot.nwrType || '',
    nwrId:   slot.nwrId   || '',
    dateMin: state.dateMin,
    dateMax: state.dateMax,
    hours:    slot.overrideTime ? slot.hours    : state.hours,
    months:   slot.overrideTime ? slot.months   : state.months,
    weekdays: slot.overrideTime ? slot.weekdays : state.weekdays
  }));

  // Pass 2: intersect location keys across all slots when matchLocations is on
  let matchedKeys = null;
  if (state.matchLocations && slots.length > 1) {
    const sets = slotFiltered.map(recs => new Set(recs.map(r => `${r.nwrtype}-${r.nwrID}`)));
    matchedKeys = sets.reduce((a, b) => new Set([...a].filter(k => b.has(k))));
  }

  // Pass 3: aggregate
  const slotData = slots.map((slot, i) => {
    const records = matchedKeys
      ? slotFiltered[i].filter(r => matchedKeys.has(`${r.nwrtype}-${r.nwrID}`))
      : slotFiltered[i];

    // Single location selected → one boxplot, one value per measurement session
    if (slot.nwrId) {
      const values = records.map(r => r.co2readingsAvg).filter(v => typeof v === 'number' && !isNaN(v));
      const suffix = slotFilterSuffix(slot);
      const label  = suffix.length ? slot.label + ' · ' + suffix.join(' · ') : slot.label;
      return { label, values, count: values.length, color: slot.color };
    }

    const locs   = aggregateByLocation(records);
    const values = [...locs.values()].map(l => l.avgCO2).filter(v => !isNaN(v));
    const suffix = slotFilterSuffix(slot);
    const label  = suffix.length ? slot.label + ' · ' + suffix.join(' · ') : slot.label;
    return { label, values, count: locs.size, color: slot.color };
  });

  renderComparisonChart(slotData);
  scheduleURLUpdate();
}

// ─── Dropdowns ───────────────────────────────────────────────────────────────

function countByLocationKey(records, keyFn) {
  const locSets = new Map();
  for (const r of records) {
    const cat = keyFn(r);
    if (!cat) continue;
    if (!locSets.has(cat)) locSets.set(cat, new Set());
    locSets.get(cat).add(`${r.nwrtype}-${r.nwrID}`);
  }
  return locSets;
}

function buildCountryOpts(records) {
  const locSets = countByLocationKey(records || allRecords, r => r.countryName);
  return [...locSets.entries()]
    .sort((a, b) => b[1].size - a[1].size)
    .map(([country, locs]) => ({ value: country, label: `${country} (${locs.size})` }));
}

function buildLocTypeOpts(records) {
  const locSets = countByLocationKey(records || allRecords, r => r.osmTag);
  return [...locSets.entries()]
    .sort((a, b) => b[1].size - a[1].size)
    .map(([tag, locs]) => {
      const displayLabel = LOC_TYPE_LABELS[tag] || tag;
      return { value: tag, label: `${displayLabel} (${locs.size})`, displayLabel };
    });
}

function buildBrandOpts(records) {
  const brandMap = new Map();
  for (const r of (records || allRecords)) {
    const raw = (r.brand || '').trim();
    if (!raw) continue;
    const key = normKey(raw);
    if (!brandMap.has(key)) brandMap.set(key, { label: raw, locs: new Set() });
    brandMap.get(key).locs.add(`${r.nwrtype}-${r.nwrID}`);
  }
  return [...brandMap.entries()]
    .sort((a, b) => b[1].locs.size - a[1].locs.size)
    .map(([key, { label, locs }]) => ({ value: key, label: `${label} (${locs.size})`, displayLabel: label }));
}

function populateCountryDropdown(records) {
  if (!countryMS) return;
  countryMS.repopulate(buildCountryOpts(records));
  countryMS.setValues(state.countries);
}

function populateLocTypeDropdown(records) {
  if (!locTypeMS) return;
  locTypeMS.repopulate(buildLocTypeOpts(records));
  locTypeMS.setValues(state.locTypes);
}

function populateMainBrandDropdown(records) {
  if (!brandMS) return;
  brandMS.repopulate(buildBrandOpts(records));
  brandMS.setValues(state.brands);
}

// ─── Date slider ─────────────────────────────────────────────────────────────

function initDateSlider() {
  const timestamps = allRecords.map(r => r._ts).filter(t => isFinite(t));
  if (!timestamps.length) return;

  const tMin = Math.min(...timestamps);
  const tMax = Math.max(...timestamps);

  state.dateMin = tMin;
  state.dateMax = tMax;
  globalDateMin = tMin;
  globalDateMax = tMax;

  const sMin = document.getElementById('date-slider-min');
  const sMax = document.getElementById('date-slider-max');

  sMin.min = sMax.min = tMin;
  sMin.max = sMax.max = tMax;
  sMin.value = tMin;
  sMax.value = tMax;

  updateDateLabels();
  updateDateTrack();

  sMin.addEventListener('input', () => {
    if (+sMin.value > +sMax.value) sMin.value = sMax.value;
    state.dateMin = +sMin.value;
    updateDateLabels();
    updateDateTrack();
    refreshMainDropdowns();
    update();
  });

  sMax.addEventListener('input', () => {
    if (+sMax.value < +sMin.value) sMax.value = sMin.value;
    state.dateMax = +sMax.value;
    updateDateLabels();
    updateDateTrack();
    refreshMainDropdowns();
    update();
  });

  // Preset buttons
  document.getElementById('preset-all').addEventListener('click', () => setDateRange(tMin, tMax));
  document.getElementById('preset-12m').addEventListener('click', () => {
    setDateRange(tMax - 365 * 24 * 60 * 60 * 1000, tMax);
  });
  document.getElementById('preset-6m').addEventListener('click', () => {
    setDateRange(tMax - 183 * 24 * 60 * 60 * 1000, tMax);
  });
}

function setDateRange(min, max) {
  const sMin = document.getElementById('date-slider-min');
  const sMax = document.getElementById('date-slider-max');
  sMin.value = Math.max(min, +sMin.min);
  sMax.value = Math.min(max, +sMax.max);
  state.dateMin = +sMin.value;
  state.dateMax = +sMax.value;
  updateDateLabels();
  updateDateTrack();
  refreshMainDropdowns();
  update();
}

function updateDateLabels() {
  const fmt = ts => new Date(ts).toLocaleDateString('en-CA');
  document.getElementById('date-label-min').textContent = fmt(state.dateMin);
  document.getElementById('date-label-max').textContent = fmt(state.dateMax);
}

function updateDateTrack() {
  const sMin = document.getElementById('date-slider-min');
  const sMax = document.getElementById('date-slider-max');
  const track = document.getElementById('date-track');
  const lo = +sMin.min, hi = +sMin.max;
  const span = hi - lo || 1;
  const pMin = ((+sMin.value - lo) / span * 100).toFixed(1);
  const pMax = ((+sMax.value - lo) / span * 100).toFixed(1);
  track.style.background =
    `linear-gradient(to right, #ddd ${pMin}%, #3b82f6 ${pMin}%, #3b82f6 ${pMax}%, #ddd ${pMax}%)`;
}

// ─── Multi-select component ───────────────────────────────────────────────────

function makeMultiSelect({ placeholder, withSearch, onChange }) {
  let options = [];
  let selected = new Set();
  const labelRegistry = new Map(); // value → display label (persists across repopulates)

  const wrap = document.createElement('div');
  wrap.className = 'ms-wrap';

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ms-trigger';
  trigger.textContent = placeholder;
  wrap.appendChild(trigger);

  const panel = document.createElement('div');
  panel.className = 'ms-panel';
  panel.style.display = 'none';

  let searchEl = null;
  if (withSearch) {
    searchEl = document.createElement('input');
    searchEl.type = 'text';
    searchEl.placeholder = 'Search…';
    searchEl.className = 'ms-search';
    searchEl.addEventListener('input', () => {
      const q = searchEl.value.toLowerCase();
      list.querySelectorAll('.ms-item').forEach(item => {
        item.style.display = !q || item.dataset.label.toLowerCase().includes(q) ? '' : 'none';
      });
    });
    panel.appendChild(searchEl);
  }

  const list = document.createElement('div');
  list.className = 'ms-list';
  panel.appendChild(list);
  wrap.appendChild(panel);

  function updateTrigger() {
    if (selected.size === 0) {
      trigger.textContent = placeholder;
      trigger.title = '';
    } else {
      const labels = [...selected].map(v => labelRegistry.get(v) || v);
      const text = labels.length <= 2 ? labels.join(', ') : `${labels.length} selected`;
      trigger.textContent = text;
      trigger.title = labels.join(', ');
    }
  }

  function repopulate(opts) {
    options = opts;
    for (const o of opts) labelRegistry.set(o.value, o.displayLabel || o.label.replace(/ \(\d+\)$/, ''));
    list.innerHTML = '';
    for (const opt of opts) {
      const lbl = document.createElement('label');
      lbl.className = 'ms-item';
      lbl.dataset.label = opt.label;
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = opt.value;
      cb.checked = selected.has(opt.value);
      cb.addEventListener('change', () => {
        if (cb.checked) selected.add(opt.value);
        else selected.delete(opt.value);
        updateTrigger();
        onChange([...selected]);
      });
      lbl.appendChild(cb);
      lbl.appendChild(document.createTextNode(' ' + opt.label));
      list.appendChild(lbl);
    }
    updateTrigger();
    if (searchEl) { searchEl.value = ''; list.querySelectorAll('.ms-item').forEach(i => i.style.display = ''); }
  }

  function getValues() { return [...selected]; }

  function setValues(vals) {
    selected = new Set(vals);
    list.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = selected.has(cb.value); });
    updateTrigger();
  }

  trigger.addEventListener('click', e => {
    e.stopPropagation();
    const isOpen = panel.style.display !== 'none';
    document.querySelectorAll('.ms-panel').forEach(p => { p.style.display = 'none'; });
    if (!isOpen) {
      panel.style.display = 'block';
      if (searchEl) { searchEl.value = ''; list.querySelectorAll('.ms-item').forEach(i => i.style.display = ''); searchEl.focus(); }
    }
  });

  document.addEventListener('click', e => {
    if (!wrap.contains(e.target)) panel.style.display = 'none';
  });

  function getLabel(v) { return labelRegistry.get(v) || v; }

  return { el: wrap, getValues, setValues, repopulate, getLabel };
}

function makeExcludeToggleMS(ms, initialExclude, onChange) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.title = 'Toggle include / exclude';

  function syncDisabled() {
    const empty = ms.getValues().length === 0;
    btn.disabled = empty;
    if (empty && btn.classList.contains('exclude')) {
      btn.classList.remove('exclude');
      ms.el.classList.remove('exclude-mode');
      btn.textContent = '=';
      onChange(false);
    }
  }

  const startExclude = initialExclude && ms.getValues().length > 0;
  btn.className = 'filter-mode-btn' + (startExclude ? ' exclude' : '');
  btn.textContent = startExclude ? '≠' : '=';
  ms.el.classList.toggle('exclude-mode', startExclude);
  btn.disabled = ms.getValues().length === 0;

  btn.addEventListener('click', () => {
    const nowExclude = !btn.classList.contains('exclude');
    btn.classList.toggle('exclude', nowExclude);
    btn.textContent = nowExclude ? '≠' : '=';
    ms.el.classList.toggle('exclude-mode', nowExclude);
    onChange(nowExclude);
  });

  btn._sync = syncDisabled;
  return btn;
}

// ─── Collapsible panels ──────────────────────────────────────────────────────

function initCollapsiblePanels() {
  document.querySelectorAll('.an-panel-title').forEach(title => {
    title.addEventListener('click', e => {
      if (e.target.closest('button')) return;
      const panel = title.closest('.an-panel');
      panel.classList.toggle('collapsed');
      if (!panel.classList.contains('collapsed')) {
        setTimeout(() => { mainChart?.resize(); comparisonChart?.resize(); }, 50);
      }
    });
  });
}

function wireExcludeBtn(btnId, ms, stateKey) {
  const btn = document.getElementById(btnId);

  function sync() {
    const empty = ms.getValues().length === 0;
    btn.disabled = empty;
    if (empty && btn.classList.contains('exclude')) {
      btn.classList.remove('exclude');
      btn.textContent = '=';
      ms.el.classList.remove('exclude-mode');
      state[stateKey] = false;
      update();
    }
  }

  btn.addEventListener('click', () => {
    const nowExclude = !btn.classList.contains('exclude');
    btn.classList.toggle('exclude', nowExclude);
    btn.textContent = nowExclude ? '≠' : '=';
    ms.el.classList.toggle('exclude-mode', nowExclude);
    state[stateKey] = nowExclude;
    update();
  });

  btn._sync = sync;
  sync();
}

function initMainFilters() {
  countryMS = makeMultiSelect({
    placeholder: 'All Countries', withSearch: false,
    onChange: vals => {
      state.countries = vals;
      document.getElementById('country-mode')._sync?.();
      refreshMainDropdowns();
      update();
    }
  });
  document.getElementById('country-mode').after(countryMS.el);
  wireExcludeBtn('country-mode', countryMS, 'countryExclude');

  locTypeMS = makeMultiSelect({
    placeholder: 'All Location Types', withSearch: false,
    onChange: vals => {
      state.locTypes = vals;
      document.getElementById('loctype-mode')._sync?.();
      const allTime = applyTimeFilterForCounts(allRecords);
      const cf = state.countries.length ? allTime.filter(r => state.countries.includes(r.countryName)) : allTime;
      const tf = vals.length ? cf.filter(r => vals.includes(r.osmTag)) : cf;
      populateMainBrandDropdown(tf);
      document.getElementById('brand-mode')._sync?.();
      update();
    }
  });
  document.getElementById('loctype-mode').after(locTypeMS.el);
  wireExcludeBtn('loctype-mode', locTypeMS, 'locTypeExclude');

  brandMS = makeMultiSelect({
    placeholder: 'Any Brand', withSearch: true,
    onChange: vals => {
      state.brands = vals;
      document.getElementById('brand-mode')._sync?.();
      update();
    }
  });
  document.getElementById('brand-mode').after(brandMS.el);
  wireExcludeBtn('brand-mode', brandMS, 'brandExclude');
}

// ─── Comparison slots ────────────────────────────────────────────────────────

function slotLabel(slot) {
  const parts = [];
  if (slot.countries?.length) parts.push((slot.countryExclude  ? 'All except ' : '') + slot.countries.join(', '));
  if (slot.locTypes?.length)  parts.push((slot.locTypeExclude  ? 'All except ' : '') + slot.locTypes.join(', '));
  if (slot.brands?.length) {
    const names = slot.brands.map(v => slot.brandDisplayMap?.[v] || v).join(', ');
    parts.push((slot.brandExclude ? 'All except ' : '') + names);
  }
  if (slot.nwrType && slot.nwrId) parts.push(`${slot.nwrType}/${slot.nwrId}`);
  return parts.length ? parts.join(' · ') : 'All Data';
}

function slotFilterSuffix(slot) {
  const MO    = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const DNAME = {0:'Sun',1:'Mon',2:'Tue',3:'Wed',4:'Thu',5:'Fri',6:'Sat'};
  const ORDER = [1,2,3,4,5,6,0];
  const fmtH  = h => String(h).padStart(2,'0');
  const fmtD  = ts => new Date(ts).toLocaleDateString('en-CA');

  const hours    = slot.overrideTime ? slot.hours    : state.hours;
  const months   = slot.overrideTime ? slot.months   : state.months;
  const weekdays = slot.overrideTime ? slot.weekdays : state.weekdays;

  const parts = [];
  if (state.dateMin > globalDateMin || state.dateMax < globalDateMax)
    parts.push(`${fmtD(state.dateMin)}–${fmtD(state.dateMax)}`);
  if (months)
    parts.push(rangeStr([...months].sort((a,b)=>a-b), m => MO[m]));
  if (weekdays)
    parts.push(ORDER.filter(d => weekdays.has(d)).map(d => DNAME[d]).join(', '));
  if (hours)
    parts.push(rangeStr([...hours].sort((a,b)=>a-b), fmtH));
  return parts;
}

function makeSlotTimePanel(slot) {
  const panel = document.createElement('div');
  panel.className = 'slot-time-panel';
  panel.style.borderLeftColor = slot.color;
  if (!slot.overrideTime) panel.style.display = 'none';

  function addGroup(label, items, groupKey, totalCount) {
    const wrap = document.createElement('div');
    wrap.className = 'time-filter-group';

    const labelEl = document.createElement('div');
    labelEl.className = 'time-filter-label';
    labelEl.textContent = label + ' ';

    const allBtn = document.createElement('button');
    allBtn.type = 'button'; allBtn.className = 'chip-ctrl'; allBtn.textContent = 'All';
    const noneBtn = document.createElement('button');
    noneBtn.type = 'button'; noneBtn.className = 'chip-ctrl'; noneBtn.textContent = 'None';
    labelEl.appendChild(allBtn);
    labelEl.appendChild(noneBtn);

    const chipGroup = document.createElement('div');
    chipGroup.className = 'chip-group';

    items.forEach(({l, v}) => {
      const chip = document.createElement('span');
      chip.className = 'chip' + (!slot[groupKey] || slot[groupKey].has(v) ? ' active' : '');
      chip.textContent = l;
      chip.dataset.value = v;
      chip.addEventListener('click', () => {
        chip.classList.toggle('active');
        const active = [...chipGroup.querySelectorAll('.chip.active')].map(c => +c.dataset.value);
        slot[groupKey] = active.length === totalCount ? null : new Set(active);
        updateComparisonChart();
      });
      chipGroup.appendChild(chip);
    });

    allBtn.addEventListener('click', () => {
      chipGroup.querySelectorAll('.chip').forEach(c => c.classList.add('active'));
      slot[groupKey] = null;
      updateComparisonChart();
    });
    noneBtn.addEventListener('click', () => {
      chipGroup.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
      slot[groupKey] = new Set();
      updateComparisonChart();
    });

    wrap.appendChild(labelEl);
    wrap.appendChild(chipGroup);
    panel.appendChild(wrap);
  }

  addGroup('Months',     MONTH_LABELS.map((l, i) => ({l, v: i})),                                    'months',   12);
  addGroup('Days',       WEEKDAY_ITEMS,                                                               'weekdays',  7);
  addGroup('Hours UTC',  Array.from({length:24}, (_, i) => ({l: String(i).padStart(2,'0'), v: i})), 'hours',    24);

  return panel;
}

function renderSlots() {
  const container = document.getElementById('slots-container');
  container.innerHTML = '';

  slots.forEach((slot, slotIdx) => {
    const slotWrap = document.createElement('div');
    slotWrap.className = 'slot-wrap';

    const row = document.createElement('div');
    row.className = 'slot-row' + (slot.overrideTime ? ' has-time-panel' : '');
    row.style.borderLeftColor = slot.color;

    const labelEl = document.createElement('div');
    labelEl.className = 'slot-label';
    labelEl.textContent = slotLabel(slot);

    function cfForSlot() {
      return slot.countries.length ? allRecords.filter(r => slot.countries.includes(r.countryName)) : allRecords;
    }
    function tfForSlot(cf) {
      return slot.locTypes.length ? cf.filter(r => slot.locTypes.includes(r.osmTag)) : cf;
    }

    function repopulateLocType() {
      const opts = buildLocTypeOpts(cfForSlot());
      tMS.repopulate(opts);
      tMS.setValues(slot.locTypes);
      tToggle._sync();
    }
    function repopulateBrand() {
      const opts = buildBrandOpts(tfForSlot(cfForSlot()));
      opts.forEach(o => { slot.brandDisplayMap[o.value] = o.displayLabel; });
      bMS.repopulate(opts);
      bMS.setValues(slot.brands);
      bToggle._sync();
    }

    // Country MS
    const cMS = makeMultiSelect({
      placeholder: 'All Countries', withSearch: false,
      onChange: vals => {
        slot.countries = vals;
        cToggle._sync();
        repopulateLocType();
        repopulateBrand();
        slot.label = slotLabel(slot); labelEl.textContent = slot.label;
        updateComparisonChart();
      }
    });
    cMS.repopulate(buildCountryOpts());
    cMS.setValues(slot.countries);
    const cToggle = makeExcludeToggleMS(cMS, slot.countryExclude, v => {
      slot.countryExclude = v; slot.label = slotLabel(slot); labelEl.textContent = slot.label; updateComparisonChart();
    });

    // LocType MS
    const tMS = makeMultiSelect({
      placeholder: 'All Types', withSearch: false,
      onChange: vals => {
        slot.locTypes = vals;
        tToggle._sync();
        repopulateBrand();
        slot.label = slotLabel(slot); labelEl.textContent = slot.label;
        updateComparisonChart();
      }
    });
    tMS.repopulate(buildLocTypeOpts(cfForSlot()));
    tMS.setValues(slot.locTypes);
    const tToggle = makeExcludeToggleMS(tMS, slot.locTypeExclude, v => {
      slot.locTypeExclude = v; slot.label = slotLabel(slot); labelEl.textContent = slot.label; updateComparisonChart();
    });

    // Brand MS
    const bMS = makeMultiSelect({
      placeholder: 'Any Brand', withSearch: true,
      onChange: vals => {
        slot.brands = vals;
        bToggle._sync();
        slot.label = slotLabel(slot); labelEl.textContent = slot.label;
        updateComparisonChart();
      }
    });
    const initBrandOpts = buildBrandOpts(tfForSlot(cfForSlot()));
    initBrandOpts.forEach(o => { slot.brandDisplayMap[o.value] = o.displayLabel; });
    bMS.repopulate(initBrandOpts);
    bMS.setValues(slot.brands);
    const bToggle = makeExcludeToggleMS(bMS, slot.brandExclude, v => {
      slot.brandExclude = v; slot.label = slotLabel(slot); labelEl.textContent = slot.label; updateComparisonChart();
    });

    // OSM element filter (nwrType + nwrId)
    const nwrSel = document.createElement('select');
    nwrSel.style.width = '88px';
    nwrSel.innerHTML = '<option value="">OSM type…</option><option value="node">Node</option><option value="way">Way</option><option value="relation">Relation</option>';
    nwrSel.value = slot.nwrType || '';
    const nwrInp = document.createElement('input');
    nwrInp.type = 'text';
    nwrInp.placeholder = 'OSM ID…';
    nwrInp.value = slot.nwrId || '';
    nwrInp.style.width = '80px';
    nwrInp.pattern = '[0-9]*';
    function onNwrChange() {
      slot.nwrType = nwrSel.value;
      slot.nwrId   = nwrInp.value.trim();
      slot.label   = slotLabel(slot); labelEl.textContent = slot.label;
      updateComparisonChart();
    }
    nwrSel.addEventListener('change', onNwrChange);
    nwrInp.addEventListener('input',  onNwrChange);

    // Color dot
    const dot = document.createElement('span');
    dot.className = 'slot-color-dot';
    dot.style.background = slot.color;

    // Move up/down buttons
    const moveWrap = document.createElement('div');
    moveWrap.className = 'slot-move-wrap';
    const upBtn = document.createElement('button');
    upBtn.type = 'button'; upBtn.className = 'slot-move'; upBtn.title = 'Move up'; upBtn.textContent = '▲';
    upBtn.disabled = slotIdx === 0;
    upBtn.addEventListener('click', () => {
      [slots[slotIdx - 1], slots[slotIdx]] = [slots[slotIdx], slots[slotIdx - 1]];
      renderSlots(); updateComparisonChart();
    });
    const downBtn = document.createElement('button');
    downBtn.type = 'button'; downBtn.className = 'slot-move'; downBtn.title = 'Move down'; downBtn.textContent = '▼';
    downBtn.disabled = slotIdx === slots.length - 1;
    downBtn.addEventListener('click', () => {
      [slots[slotIdx + 1], slots[slotIdx]] = [slots[slotIdx], slots[slotIdx + 1]];
      renderSlots(); updateComparisonChart();
    });
    moveWrap.appendChild(upBtn);
    moveWrap.appendChild(downBtn);

    // Time override toggle
    const timePanel = makeSlotTimePanel(slot);
    const timeToggleBtn = document.createElement('button');
    timeToggleBtn.type = 'button';
    timeToggleBtn.className = 'slot-time-toggle' + (slot.overrideTime ? ' active' : '');
    timeToggleBtn.title = 'Override time filters for this slot';
    timeToggleBtn.textContent = '⏱';
    timeToggleBtn.addEventListener('click', () => {
      slot.overrideTime = !slot.overrideTime;
      timeToggleBtn.classList.toggle('active', slot.overrideTime);
      timePanel.style.display = slot.overrideTime ? 'block' : 'none';
      row.classList.toggle('has-time-panel', slot.overrideTime);
      updateComparisonChart();
    });

    // Remove button
    const removeBtn = document.createElement('button');
    removeBtn.className = 'slot-remove';
    removeBtn.title = 'Remove';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => { slots.splice(slotIdx, 1); renderSlots(); updateAddSlotBtn(); updateComparisonChart(); });

    row.appendChild(dot);
    row.appendChild(moveWrap);
    row.appendChild(cToggle); row.appendChild(cMS.el);
    row.appendChild(tToggle); row.appendChild(tMS.el);
    row.appendChild(bToggle); row.appendChild(bMS.el);
    row.appendChild(nwrSel);
    row.appendChild(nwrInp);
    row.appendChild(timeToggleBtn);
    row.appendChild(removeBtn);
    row.appendChild(labelEl);
    slotWrap.appendChild(row);
    slotWrap.appendChild(timePanel);
    container.appendChild(slotWrap);
  });

  const wrap = document.getElementById('comparison-chart-wrap');
  if (!document.getElementById('comparison-chart')) {
    const c = document.createElement('canvas');
    c.id = 'comparison-chart';
    wrap.appendChild(c);
  }
}

function addSlot() {
  if (slots.length >= 5) return;
  slots.push({
    countries: [], countryExclude: false,
    locTypes: [],  locTypeExclude: false,
    brands: [],    brandExclude: false,
    brandDisplayMap: {},
    nwrType: '', nwrId: '',
    overrideTime: false,
    hours: null, months: null, weekdays: null,
    color: SLOT_COLORS[slots.length],
    label: 'All Data'
  });
  renderSlots();
  updateAddSlotBtn();
  updateComparisonChart();
}

function duplicateLastSlot() {
  if (slots.length === 0 || slots.length >= 5) return;
  const src = slots[slots.length - 1];
  slots.push({
    countries:       [...src.countries],
    countryExclude:  src.countryExclude,
    locTypes:        [...src.locTypes],
    locTypeExclude:  src.locTypeExclude,
    brands:          [...src.brands],
    brandExclude:    src.brandExclude,
    brandDisplayMap: { ...src.brandDisplayMap },
    nwrType:         src.nwrType,
    nwrId:           src.nwrId,
    overrideTime:    src.overrideTime,
    hours:           src.hours    ? new Set(src.hours)    : null,
    months:          src.months   ? new Set(src.months)   : null,
    weekdays:        src.weekdays ? new Set(src.weekdays) : null,
    dateMin:         src.dateMin,
    dateMax:         src.dateMax,
    color:           SLOT_COLORS[slots.length],
    label:           src.label,
  });
  renderSlots();
  updateAddSlotBtn();
  updateComparisonChart();
}

function updateAddSlotBtn() {
  document.getElementById('add-slot-btn').disabled = slots.length >= 5;
  document.getElementById('duplicate-slot-btn').disabled = slots.length === 0 || slots.length >= 5;
}

// ─── Time filters ────────────────────────────────────────────────────────────

const MONTH_LABELS   = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const WEEKDAY_ITEMS  = [{l:'Mon',v:1},{l:'Tue',v:2},{l:'Wed',v:3},{l:'Thu',v:4},{l:'Fri',v:5},{l:'Sat',v:6},{l:'Sun',v:0}];

function buildChipGroup(containerId, items, groupKey, totalCount) {
  const container = document.getElementById(containerId);
  items.forEach(({l, v}) => {
    const chip = document.createElement('span');
    chip.className = 'chip active';
    chip.textContent = l;
    chip.dataset.value = v;
    chip.addEventListener('click', () => {
      chip.classList.toggle('active');
      syncTimeState(groupKey, containerId, totalCount);
      refreshMainDropdowns();
      update();
    });
    container.appendChild(chip);
  });
}

function syncTimeState(groupKey, containerId, totalCount) {
  const chips = [...document.querySelectorAll(`#${containerId} .chip`)];
  const active = chips.filter(c => c.classList.contains('active')).map(c => +c.dataset.value);
  state[groupKey] = active.length === totalCount ? null : new Set(active);
}

function setChipGroup(containerId, groupKey, totalCount, active) {
  document.querySelectorAll(`#${containerId} .chip`).forEach(c => {
    c.classList.toggle('active', active);
  });
  syncTimeState(groupKey, containerId, totalCount);
}

function initTimeFilters() {
  buildChipGroup('month-chips',   MONTH_LABELS.map((l, i) => ({l, v: i})),  'months',   12);
  buildChipGroup('weekday-chips', WEEKDAY_ITEMS,                              'weekdays',  7);
  buildChipGroup('hour-chips',    Array.from({length:24}, (_, i) => ({l: String(i).padStart(2,'0'), v: i})), 'hours', 24);

  document.querySelectorAll('.chip-ctrl').forEach(btn => {
    btn.addEventListener('click', () => {
      const group   = btn.dataset.group;
      const action  = btn.dataset.action;
      const idMap   = {months:'month-chips', weekdays:'weekday-chips', hours:'hour-chips'};
      const totals  = {months:12, weekdays:7, hours:24};
      setChipGroup(idMap[group], group, totals[group], action === 'all');
      refreshMainDropdowns();
      update();
      if (slots.length > 0) updateComparisonChart();
    });
  });
}

function applyTimeFilter(records) {
  return records.filter(r => {
    if (r._ts < state.dateMin || r._ts > state.dateMax) return false;
    const lt = state.localTime;
    if (state.hours    && !state.hours.has(   lt && r._localHour  != null ? r._localHour  : new Date(r._ts).getUTCHours()))  return false;
    if (state.months   && !state.months.has(  lt && r._localMonth != null ? r._localMonth : new Date(r._ts).getUTCMonth()))  return false;
    if (state.weekdays && !state.weekdays.has(lt && r._localDay   != null ? r._localDay   : new Date(r._ts).getUTCDay()))    return false;
    return true;
  });
}

function applyTimeFilterForCounts(records) {
  return records.filter(r => {
    if (r._ts < state.dateMin || r._ts > state.dateMax) return false;
    const lt = state.localTime;
    if (state.hours?.size    && !state.hours.has(   lt && r._localHour  != null ? r._localHour  : new Date(r._ts).getUTCHours()))  return false;
    if (state.months?.size   && !state.months.has(  lt && r._localMonth != null ? r._localMonth : new Date(r._ts).getUTCMonth()))  return false;
    if (state.weekdays?.size && !state.weekdays.has(lt && r._localDay   != null ? r._localDay   : new Date(r._ts).getUTCDay()))    return false;
    return true;
  });
}

function refreshMainDropdowns() {
  const allTime = applyTimeFilterForCounts(allRecords);
  populateCountryDropdown(allTime);
  document.getElementById('country-mode')._sync?.();

  const cf = state.countries.length ? allTime.filter(r => state.countries.includes(r.countryName)) : allTime;
  populateLocTypeDropdown(cf);
  document.getElementById('loctype-mode')._sync?.();

  const tf = state.locTypes.length ? cf.filter(r => state.locTypes.includes(r.osmTag)) : cf;
  populateMainBrandDropdown(tf);
  document.getElementById('brand-mode')._sync?.();
}

// ─── Social media export ──────────────────────────────────────────────────────

let _logoPromise = null;
function loadCardLogo() {
  if (!_logoPromise) {
    _logoPromise = fetch('images/icon512_512.png')
      .then(r => r.blob())
      .then(blob => new Promise(r => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(url);
          // Sample corner pixel to extract the logo's exact background color
          try {
            const tmp = document.createElement('canvas');
            tmp.width = tmp.height = 8;
            tmp.getContext('2d').drawImage(img, 0, 0, 8, 8);
            const [rv, gv, bv] = tmp.getContext('2d').getImageData(1, 1, 1, 1).data;
            r({ img, bgColor: `rgb(${rv},${gv},${bv})` });
          } catch(e) {
            r({ img, bgColor: '#1e40af' });
          }
        };
        img.onerror = () => { URL.revokeObjectURL(url); r(null); };
        img.src = url;
      }))
      .catch(() => null);
  }
  return _logoPromise;
}

function drawExportMedianLines(canvas, chart) {
  if (state.pointMode !== 'all') return;
  const ctx2d = canvas.getContext('2d');
  const { scales, chartArea } = chart;
  chart.data.datasets.forEach((dataset, di) => {
    const meta = chart.getDatasetMeta(di);
    const nRows = dataset.data.length;
    const rowH = (chartArea.bottom - chartArea.top) / Math.max(nRows, 1);
    dataset.data.forEach((vals, i) => {
      if (!Array.isArray(vals) || !vals.length) return;
      const sorted = [...vals].filter(v => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b);
      if (!sorted.length) return;
      const n = sorted.length;
      const median = n % 2 === 0 ? (sorted[n/2-1] + sorted[n/2]) / 2 : sorted[Math.floor(n/2)];
      const xPx = scales.x.getPixelForValue(median);
      const el = meta.data[i];
      const rowY = (el && typeof el.y === 'number') ? el.y : scales.y.getPixelForValue(i);
      const halfH = (el && el.height > 0) ? el.height / 2 : rowH * 0.36;
      const color = Array.isArray(dataset.borderColor) ? dataset.borderColor[i] : 'rgba(29,78,216,1)';
      ctx2d.save();
      ctx2d.strokeStyle = color;
      ctx2d.lineWidth = 3;
      ctx2d.beginPath();
      ctx2d.moveTo(xPx, rowY - halfH);
      ctx2d.lineTo(xPx, rowY + halfH);
      ctx2d.stroke();
      ctx2d.restore();
    });
  });
}

async function renderExportChartImage(W, H) {
  const srcDs = mainChart.data.datasets[0];
  const xMin  = mainChart.scales?.x?.min ?? 400;
  const xMax  = mainChart.scales?.x?.max;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  cv.style.cssText = 'position:fixed;left:-9999px;visibility:hidden';
  document.body.appendChild(cv);

  const FONT = Math.max(12, Math.round(18 * W / 1200));
  // Group names sit down the y-axis; shrink them if the rows are tight
  const nGroups = mainChart.data.labels?.length || 1;
  const FONT_Y = Math.min(FONT, Math.max(10, Math.floor(H / nGroups / 2.2)));
  const isRebExp = state.yAxisMode === 'rebreathed';
  const isBothExp = state.yAxisMode === 'both';
  const xScale = {
    title: { display: true, text: isRebExp ? 'Rebreathed air (%)' : 'CO₂ (ppm)', font: { size: FONT } },
    ticks: { font: { size: FONT }, ...(isRebExp ? { callback: v => v.toFixed(1) + '%' } : {}) },
    min: xMin
  };
  if (xMax != null) xScale.max = xMax;

  const chart = new Chart(cv, {
    type: 'boxplot',
    data: {
      labels: mainChart.data.labels,
      datasets: [{ ...srcDs }]
    },
    options: {
      indexAxis: 'y',
      responsive: false,
      maintainAspectRatio: false,
      animation: false,
      devicePixelRatio: 1,
      plugins: { legend: { display: false }, title: { display: false }, tooltip: { enabled: false }, medianLabels: { fontSize: FONT } },
      scales: {
        x: xScale,
        ...(isBothExp ? { x2: {
          position: 'top',
          min: xScale.min, max: xScale.max,
          grid: { drawOnChartArea: false },
          title: { display: true, text: 'Rebreathed air (%)', font: { size: FONT } },
          ticks: { font: { size: FONT }, callback: v => toRebreathed(v).toFixed(1) + '%' }
        }} : {}),
        y: {
          ticks: {
            font: { size: FONT_Y },
            autoSkip: false,
            callback: function(val) {
              const lbl = this.getLabelForValue(val);
              if (!lbl) return '';
              if (lbl.includes(' · ')) return lbl.split(' · ');
              return lbl;
            }
          }
        }
      }
    },
    plugins: [medianLabelPlugin]
  });

  drawExportMedianLines(cv, chart);
  const dataUrl = chart.toBase64Image('image/png', 1);
  chart.destroy();
  document.body.removeChild(cv);
  return dataUrl;
}

function drawLegendLine(ctx, text, x, y, fontSize) {
  const LABEL_COLOR = '#1f2937';
  const TEXT_COLOR  = '#374151';
  const segments = text.split(' · ');
  let curX = x;
  segments.forEach((seg, si) => {
    if (si > 0) {
      ctx.font = `${fontSize}px "Titillium Web", system-ui, sans-serif`;
      ctx.fillStyle = TEXT_COLOR;
      ctx.fillText(' · ', curX, y);
      curX += ctx.measureText(' · ').width;
    }
    const colonPos = seg.indexOf(': ');
    const equalsPos = seg.indexOf(' = ');
    if (colonPos !== -1 || equalsPos !== -1) {
      const useColon = colonPos !== -1 && (equalsPos === -1 || colonPos < equalsPos);
      const boldPart   = useColon ? seg.slice(0, colonPos + 1) : seg.slice(0, equalsPos + 2);
      const normalPart = useColon ? seg.slice(colonPos + 1)    : seg.slice(equalsPos + 2);
      ctx.font = `bold ${fontSize}px "Titillium Web", system-ui, sans-serif`;
      ctx.fillStyle = LABEL_COLOR;
      ctx.fillText(boldPart, curX, y);
      curX += ctx.measureText(boldPart).width;
      ctx.font = `${fontSize}px "Titillium Web", system-ui, sans-serif`;
      ctx.fillStyle = TEXT_COLOR;
      ctx.fillText(normalPart, curX, y);
      curX += ctx.measureText(normalPart).width;
    } else {
      ctx.font = `${fontSize}px "Titillium Web", system-ui, sans-serif`;
      ctx.fillStyle = TEXT_COLOR;
      ctx.fillText(seg, curX, y);
      curX += ctx.measureText(seg).width;
    }
  });
}

async function generateSocialCard(preset = 'landscape') {
  if (!mainChart) return null;
  await document.fonts.ready;
  const logoData = await loadCardLogo();
  const logo = logoData?.img ?? null;
  const headerColor = logoData?.bgColor ?? '#1e40af';

  const PRESETS = {
    landscape: { W: 1200, targetH: 627 },
    square:    { W: 1080, targetH: 1080 },
    portrait:  { W:  627, targetH: 1200 },
  };
  const { W, targetH } = PRESETS[preset] ?? PRESETS.landscape;
  const HEADER_H = 70;
  const TITLE_H  = 155;
  const sc = W / 1200;
  const hBrandFont = Math.max(15, Math.round(22 * sc));
  const hDateFont  = Math.max(12, Math.round(18 * sc));
  const titleFont  = Math.max(26, Math.round(40 * sc));
  const subFont    = Math.max(13, Math.round(24 * sc));
  const statsFont  = Math.max(12, Math.round(20 * sc));
  const padX       = Math.max(18, Math.round(32 * sc));

  // ── Pre-compute legend lines to size the canvas correctly ──
  const nLabel = state.splitBy === 'location' ? 'number of visits' : 'number of locations';
  const legendBase = `Box: 25th–75th percentile · Center line: median · Whiskers: most extreme value within 1.5× IQR (box width) · Dots beyond whiskers: outliers · n = ${nLabel}`;
  const dotsNote = state.pointMode === 'all'
    ? "Individual dots: each dot is one location's avg CO₂, scattered vertically; dots beyond whiskers are outliers on the box's centre line."
    : state.pointMode === 'outliers'
    ? 'Outlier dots: individual location averages that fall outside the whiskers, shown at their value on the x-axis.'
    : null;
  const _mCtx = document.createElement('canvas').getContext('2d');
  _mCtx.font = '13px "Titillium Web", system-ui, sans-serif';
  const _lParts = legendBase.split(' · ');
  const _lMid = Math.ceil(_lParts.length / 2);
  const legendLines = _mCtx.measureText(legendBase).width > W - 64
    ? [_lParts.slice(0, _lMid).join(' · '), _lParts.slice(_lMid).join(' · ')]
    : [legendBase];
  const LEGEND_H = (legendLines.length + (dotsNote ? 1 : 0)) * 17 + 20;

  const chartDispH = Math.max(250, targetH - HEADER_H - TITLE_H - LEGEND_H);
  const H = HEADER_H + TITLE_H + chartDispH + LEGEND_H;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');

  // Background
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // ── Header bar ──────────────────────────────────────────
  ctx.fillStyle = headerColor;
  ctx.fillRect(0, 0, W, HEADER_H);

  const LOGO_SIZE = 62;
  const logoX = 7;
  if (logo) {
    ctx.fillStyle = headerColor;
    ctx.fillRect(logoX, (HEADER_H - LOGO_SIZE) / 2, LOGO_SIZE, LOGO_SIZE);
    ctx.drawImage(logo, logoX, (HEADER_H - LOGO_SIZE) / 2, LOGO_SIZE, LOGO_SIZE);
  }
  const textX = logo ? logoX + LOGO_SIZE + 10 : padX;

  ctx.font = `bold ${hBrandFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText('indoorco2map.com', textX, HEADER_H / 2);

  const dateStr = new Date().toLocaleDateString('en', { month: 'long', day: 'numeric', year: 'numeric' });
  ctx.font = `${hDateFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = 'rgba(255,255,255,0.72)';
  ctx.textAlign = 'right';
  ctx.fillText(dateStr, W - padX, HEADER_H / 2);
  ctx.textAlign = 'left';

  // ── Title + stats + filter description ──────────────────
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  const splitSuffix = {
    none: '', country: ' by Country', type: ' by Location Type',
    brand: ' by Brand', location: ' — Individual Locations', time: ' by Time Period',
  };
  let titleContext = '';
  if (state.splitBy !== 'type' && state.locTypes.length === 1 && !state.locTypeExclude)
    titleContext = ' in ' + cap(locTypeMS?.getLabel(state.locTypes[0]) || state.locTypes[0]);
  else if (state.splitBy !== 'country' && state.countries.length === 1 && !state.countryExclude)
    titleContext = ' in ' + cap(countryMS?.getLabel(state.countries[0]) || state.countries[0]);
  const cardTitle = 'Indoor CO₂ Levels' + titleContext + (splitSuffix[state.splitBy] ?? '');

  const summaryEl = document.getElementById('chart-summary');
  const statsLine = (summaryEl.innerText || '').trim().split('\n').map(s => s.trim()).filter(Boolean)[0] || '';

  const fmtTs = ts => new Date(ts).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
  const countryDesc = state.countries.length === 0 ? 'All countries'
    : (state.countryExclude ? 'Excl. ' : '') + state.countries.map(v => countryMS?.getLabel(v) || v).join(', ');
  const typeDesc = state.locTypes.length === 0 ? 'All location types'
    : (state.locTypeExclude ? 'Excl. ' : '') + state.locTypes.map(v => locTypeMS?.getLabel(v) || v).join(', ');
  const brandDesc = state.brands.length > 0
    ? (state.brandExclude ? 'Excl. ' : '') + state.brands.map(v => brandMS?.getLabel(v) || v).join(', ')
    : null;
  const dateDesc = fmtTs(Math.max(state.dateMin, globalDateMin)) + '–' + fmtTs(Math.min(state.dateMax, globalDateMax));
  const minEntriesDesc = state.minEntries    > 1 ? `≥${state.minEntries} locations/category`       : null;
  const minMeasDesc    = state.minMeasPerLoc > 1 ? `≥${state.minMeasPerLoc} measurements/location` : null;
  const filterDesc = [countryDesc, typeDesc, brandDesc, dateDesc, minEntriesDesc, minMeasDesc].filter(Boolean).join(' · ');

  ctx.textBaseline = 'top';

  ctx.font = `bold ${titleFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#111827';
  ctx.fillText(cardTitle, padX, HEADER_H + 16);

  ctx.font = `${subFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#6b7280';
  ctx.fillText(filterDesc.slice(0, 130), padX, HEADER_H + 16 + 46);

  ctx.font = `${statsFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#9ca3af';
  ctx.fillText(statsLine.slice(0, 100), padX, HEADER_H + 16 + 46 + 30);

  // ── Chart — rendered fresh at export size with large fonts ──
  const chartDataUrl = await renderExportChartImage(W, chartDispH);
  const chartImg = new Image();
  await new Promise(resolve => { chartImg.onload = resolve; chartImg.src = chartDataUrl; });

  const chartY = HEADER_H + TITLE_H;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, chartY, W, chartDispH);
  ctx.drawImage(chartImg, 0, chartY, W, chartDispH);

  // ── Legend below chart ───────────────────────────────────
  const legendY = chartY + chartDispH + 10;
  legendLines.forEach((line, i) => drawLegendLine(ctx, line, padX, legendY + i * 17, 13));
  if (dotsNote) drawLegendLine(ctx, dotsNote, padX, legendY + legendLines.length * 17, 13);

  return cv;
}

async function renderExportComparisonChartImage(W, H) {
  const srcDs = comparisonChart.data.datasets[0];
  const xMin = comparisonChart.scales?.x?.min ?? 400;
  const xMax = comparisonChart.scales?.x?.max;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  cv.style.cssText = 'position:fixed;left:-9999px;visibility:hidden';
  document.body.appendChild(cv);

  const FONT = Math.max(12, Math.round(18 * W / 1200));
  const isRebCmp = state.yAxisMode === 'rebreathed';
  const isBothCmp = state.yAxisMode === 'both';
  const xScale = {
    title: { display: true, text: isRebCmp ? 'Rebreathed air (%)' : 'CO₂ (ppm)', font: { size: FONT } },
    ticks: { font: { size: FONT }, ...(isRebCmp ? { callback: v => v.toFixed(1) + '%' } : {}) },
    min: xMin
  };
  if (xMax != null) xScale.max = xMax;

  // Group labels go down the left side, one line per filter, wrapped to about
  // a third of the image width; shrink them if the rows are tight.
  const wrapLabel = (lbl, maxChars) => (lbl.includes(' · ') ? lbl.split(' · ') : [lbl]).flatMap(p => {
    if (p.length <= maxChars) return [p];
    const lines = [];
    let line = '';
    for (const w of p.split(' ')) {
      const test = line ? line + ' ' + w : w;
      if (test.length > maxChars && line) { lines.push(line); line = w; }
      else line = test;
    }
    if (line) lines.push(line);
    return lines;
  });
  const cmpLabels = comparisonChart.data.labels || [];
  const charsFor = f => Math.max(14, Math.floor(W * 0.32 / (f * 0.55)));
  const rowsFor = f => Math.max(1, ...cmpLabels.map(l => wrapLabel(l, charsFor(f)).length));
  let FONT_Y = FONT;
  while (FONT_Y > 10 && cmpLabels.length * rowsFor(FONT_Y) * FONT_Y * 1.25 > H * 0.8) FONT_Y--;

  const chart = new Chart(cv, {
    type: 'boxplot',
    data: { labels: comparisonChart.data.labels, datasets: [{ ...srcDs }] },
    options: {
      indexAxis: 'y',
      responsive: false, maintainAspectRatio: false, animation: false, devicePixelRatio: 1,
      plugins: { legend: { display: false }, title: { display: false }, tooltip: { enabled: false }, medianLabels: { fontSize: FONT } },
      scales: {
        x: xScale,
        ...(isBothCmp ? { x2: {
          position: 'top',
          min: xScale.min, max: xScale.max,
          grid: { drawOnChartArea: false },
          title: { display: true, text: 'Rebreathed air (%)', font: { size: FONT } },
          ticks: { font: { size: FONT }, callback: v => toRebreathed(v).toFixed(1) + '%' }
        }} : {}),
        y: {
          ticks: { font: { size: FONT_Y }, autoSkip: false,
            callback: function(val) {
              const lbl = this.getLabelForValue(val);
              return lbl ? wrapLabel(lbl, charsFor(FONT_Y)) : '';
            }
          }
        }
      }
    },
    plugins: [medianLabelPlugin]
  });

  drawExportMedianLines(cv, chart);
  const dataUrl = chart.toBase64Image('image/png', 1);
  chart.destroy();
  document.body.removeChild(cv);
  return dataUrl;
}

async function generateComparisonSocialCard(preset = 'landscape') {
  if (!comparisonChart) return null;
  await document.fonts.ready;
  const logoData = await loadCardLogo();
  const logo = logoData?.img ?? null;
  const headerColor = logoData?.bgColor ?? '#1e40af';

  const PRESETS = {
    landscape: { W: 1200, targetH: 627 },
    square:    { W: 1080, targetH: 1080 },
    portrait:  { W:  627, targetH: 1200 },
  };
  const { W, targetH } = PRESETS[preset] ?? PRESETS.landscape;
  const HEADER_H = 70;
  const TITLE_H  = 155;
  const sc = W / 1200;
  const hBrandFont = Math.max(15, Math.round(22 * sc));
  const hDateFont  = Math.max(12, Math.round(18 * sc));
  const titleFont  = Math.max(26, Math.round(40 * sc));
  const statsFont  = Math.max(12, Math.round(20 * sc));
  const padX       = Math.max(18, Math.round(32 * sc));

  // ── Pre-compute legend lines ──
  const legendBaseCmp = 'Box: 25th–75th percentile · Center line: median · Whiskers: most extreme value within 1.5× IQR (box width) · Dots beyond whiskers: outliers · n = number of locations';
  const dotsNoteCmp = state.pointMode === 'all'
    ? "Individual dots: each dot is one location's avg CO₂, scattered vertically; dots beyond whiskers are outliers on the box's centre line."
    : state.pointMode === 'outliers'
    ? 'Outlier dots: individual location averages that fall outside the whiskers, shown at their value on the x-axis.'
    : null;
  const _mCtxCmp = document.createElement('canvas').getContext('2d');
  _mCtxCmp.font = '13px "Titillium Web", system-ui, sans-serif';
  const _lPartsCmp = legendBaseCmp.split(' · ');
  const _lMidCmp = Math.ceil(_lPartsCmp.length / 2);
  const legendLinesCmp = _mCtxCmp.measureText(legendBaseCmp).width > W - 64
    ? [_lPartsCmp.slice(0, _lMidCmp).join(' · '), _lPartsCmp.slice(_lMidCmp).join(' · ')]
    : [legendBaseCmp];
  const LEGEND_H_CMP = (legendLinesCmp.length + (dotsNoteCmp ? 1 : 0)) * 17 + 20;

  const chartDispH = Math.max(250, targetH - HEADER_H - TITLE_H - LEGEND_H_CMP);
  const H = HEADER_H + TITLE_H + chartDispH + LEGEND_H_CMP;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // Header
  ctx.fillStyle = headerColor;
  ctx.fillRect(0, 0, W, HEADER_H);

  const LOGO_SIZE = 62;
  const logoX = 7;
  if (logo) {
    ctx.fillStyle = headerColor;
    ctx.fillRect(logoX, (HEADER_H - LOGO_SIZE) / 2, LOGO_SIZE, LOGO_SIZE);
    ctx.drawImage(logo, logoX, (HEADER_H - LOGO_SIZE) / 2, LOGO_SIZE, LOGO_SIZE);
  }
  const textX = logo ? logoX + LOGO_SIZE + 10 : padX;

  ctx.font = `bold ${hBrandFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText('indoorco2map.com', textX, HEADER_H / 2);

  const dateStr = new Date().toLocaleDateString('en', { month: 'long', day: 'numeric', year: 'numeric' });
  ctx.font = `${hDateFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = 'rgba(255,255,255,0.72)';
  ctx.textAlign = 'right';
  ctx.fillText(dateStr, W - padX, HEADER_H / 2);
  ctx.textAlign = 'left';

  // Title area — derive from common slot filters
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  const allSameLocType = slots.length > 0
    && slots[0].locTypes.length === 1 && !slots[0].locTypeExclude
    && slots.every(s => !s.locTypeExclude && s.locTypes.length === 1 && s.locTypes[0] === slots[0].locTypes[0]);
  const allSameCountry = slots.length > 0
    && slots[0].countries.length === 1 && !slots[0].countryExclude
    && slots.every(s => !s.countryExclude && s.countries.length === 1 && s.countries[0] === slots[0].countries[0]);

  let compTitle = 'Indoor CO₂ Levels';
  if (allSameLocType)
    compTitle += ' in ' + cap(locTypeMS?.getLabel(slots[0].locTypes[0]) || slots[0].locTypes[0]);
  else if (allSameCountry)
    compTitle += ' in ' + cap(countryMS?.getLabel(slots[0].countries[0]) || slots[0].countries[0]);
  else
    compTitle += ' — Comparison';

  const fmtTsCmp = ts => new Date(ts).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
  const dateDescCmp = fmtTsCmp(Math.max(state.dateMin, globalDateMin)) + ' – ' + fmtTsCmp(Math.min(state.dateMax, globalDateMax));
  const outlierNoteCmp = state.pointMode === 'none' ? ' · outliers not shown' : '';
  const statsLine = `${slots.length} comparison group${slots.length !== 1 ? 's' : ''} · ${dateDescCmp}${outlierNoteCmp}`;

  ctx.textBaseline = 'top';
  ctx.font = `bold ${titleFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#111827';
  ctx.fillText(compTitle, padX, HEADER_H + 16);

  ctx.font = `${statsFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#9ca3af';
  ctx.fillText(statsLine, padX, HEADER_H + 16 + 46);

  if (state.matchLocations) {
    const noteFont = Math.max(11, Math.round(15 * sc));
    ctx.font = `${noteFont}px "Titillium Web", system-ui, sans-serif`;
    ctx.fillStyle = '#6b7280';
    ctx.fillText('Only locations present in all groups are included.', padX, HEADER_H + 16 + 46 + statsFont + 8);
  }

  // Chart
  const chartDataUrl = await renderExportComparisonChartImage(W, chartDispH);
  const chartImg = new Image();
  await new Promise(resolve => { chartImg.onload = resolve; chartImg.src = chartDataUrl; });

  const chartY = HEADER_H + TITLE_H;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, chartY, W, chartDispH);
  ctx.drawImage(chartImg, 0, chartY, W, chartDispH);

  // ── Legend below chart ───────────────────────────────────
  const legendYCmp = chartY + chartDispH + 10;
  legendLinesCmp.forEach((line, i) => drawLegendLine(ctx, line, padX, legendYCmp + i * 17, 13));
  if (dotsNoteCmp) drawLegendLine(ctx, dotsNoteCmp, padX, legendYCmp + legendLinesCmp.length * 17, 13);

  return cv;
}

async function renderExportHistChartImage(W, H) {
  if (!histChart) return null;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  cv.style.cssText = 'position:fixed;left:-9999px;visibility:hidden';
  document.body.appendChild(cv);

  const FONT = Math.max(12, Math.round(18 * W / 1200));
  const showPct = state.histPct;
  const isSingle = histChart.data.datasets.length === 1;

  const chart = new Chart(cv, {
    type: 'bar',
    data: {
      labels: histChart.data.labels,
      datasets: histChart.data.datasets.map(ds => ({ ...ds })),
    },
    options: {
      responsive: false,
      maintainAspectRatio: false,
      animation: false,
      devicePixelRatio: 1,
      plugins: {
        legend: { display: !isSingle, position: 'top', labels: { boxWidth: 12, font: { size: FONT, family: '"Titillium Web", system-ui, sans-serif' } } },
        tooltip: { enabled: false },
      },
      scales: {
        x: {
          title: { display: true, text: state.histMode === 'score' ? 'GO IAQS Score' : 'CO₂ (ppm)', font: { size: FONT, family: '"Titillium Web", system-ui, sans-serif' } },
          grid: { display: false },
          ticks: { font: { size: FONT, family: '"Titillium Web", system-ui, sans-serif' } },
        },
        y: {
          beginAtZero: true,
          title: { display: true, text: showPct ? 'Percent of locations' : 'Locations', font: { size: FONT, family: '"Titillium Web", system-ui, sans-serif' } },
          ticks: { font: { size: FONT, family: '"Titillium Web", system-ui, sans-serif' } },
        },
      },
    },
  });

  const dataUrl = chart.toBase64Image('image/png', 1);
  chart.destroy();
  document.body.removeChild(cv);
  return dataUrl;
}

async function renderExportStripChartImage(W, H) {
  if (!mainChart || !lastGroups.length) return null;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  cv.style.cssText = 'position:fixed;left:-9999px;visibility:hidden';
  document.body.appendChild(cv);

  const FONT = Math.max(12, Math.round(18 * W / 1200));
  const FF = '"Titillium Web", system-ui, sans-serif';

  const groups = lastGroups;
  const medianPlugin = {
    id: 'exportStripMedian',
    afterDraw(chart) {
      const { ctx, scales: { x, y } } = chart;
      ctx.save();
      ctx.strokeStyle = '#374151';
      ctx.lineWidth = 2;
      ctx.fillStyle = '#374151';
      ctx.font = `bold ${FONT}px ${FF}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      groups.forEach((g, gi) => {
        const med = median(g.values);
        if (!isFinite(med)) return;
        const px = x.getPixelForValue(med);
        const py = y.getPixelForValue(gi);
        ctx.beginPath();
        ctx.moveTo(px, py - 14);
        ctx.lineTo(px, py + 14);
        ctx.stroke();
        ctx.fillText(Math.round(med), px + 6, py);
      });
      ctx.restore();
    },
  };

  const chart = new Chart(cv, {
    type: 'scatter',
    data: { datasets: mainChart.data.datasets.map(ds => ({ ...ds })) },
    options: {
      responsive: false,
      maintainAspectRatio: false,
      animation: false,
      devicePixelRatio: 1,
      plugins: {
        legend: { position: 'top', labels: { boxWidth: 12, font: { size: FONT, family: FF } } },
        tooltip: { enabled: false },
      },
      scales: {
        x: {
          min: 400,
          title: { display: true, text: 'CO₂ (ppm)', font: { size: FONT, family: FF } },
          ticks: { font: { size: FONT, family: FF } },
          grid: { color: 'rgba(0,0,0,0.06)' },
        },
        y: {
          reverse: true,
          min: -0.5,
          max: groups.length - 0.5,
          afterBuildTicks(scale) { scale.ticks = groups.map((_, i) => ({ value: i })); },
          ticks: {
            font: { size: FONT, family: FF },
            callback: v => groups[v] ? `${groups[v].label}  (n=${groups[v].count})` : '',
          },
          grid: { color: 'rgba(0,0,0,0.06)' },
        },
      },
    },
    plugins: [medianPlugin],
  });

  const dataUrl = chart.toBase64Image('image/png', 1);
  chart.destroy();
  document.body.removeChild(cv);
  return dataUrl;
}

async function renderExportStackedChartImage(W, H) {
  if (!mainChart) return null;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  cv.style.cssText = 'position:fixed;left:-9999px;visibility:hidden';
  document.body.appendChild(cv);

  const FONT = Math.max(12, Math.round(18 * W / 1200));
  const FF = '"Titillium Web", system-ui, sans-serif';
  // y-axis has two-line labels; scale font down if per-group height is tight
  const nGroups = mainChart.data.labels?.length || 1;
  const FONT_Y = Math.min(FONT, Math.max(10, Math.floor(H / nGroups / 2.5)));

  const chart = new Chart(cv, {
    type: 'bar',
    data: {
      labels: mainChart.data.labels,
      datasets: mainChart.data.datasets.map(ds => ({ ...ds, datalabels: { ...ds.datalabels, font: { size: FONT, weight: 'bold' } } })),
    },
    options: {
      indexAxis: 'y',
      responsive: false,
      maintainAspectRatio: false,
      animation: false,
      devicePixelRatio: 1,
      plugins: {
        legend: { position: 'top', labels: { boxWidth: 12, font: { size: FONT, family: FF } } },
        tooltip: { enabled: false },
        datalabels: {},
      },
      scales: {
        x: {
          stacked: true,
          max: 100,
          title: { display: true, text: '% of locations', font: { size: FONT, family: FF } },
          grid: { display: false },
          ticks: { font: { size: FONT, family: FF } },
        },
        y: {
          stacked: true,
          ticks: { font: { size: FONT_Y, family: FF }, autoSkip: false },
        },
      },
    },
    plugins: [ChartDataLabels],
  });

  const dataUrl = chart.toBase64Image('image/png', 1);
  chart.destroy();
  document.body.removeChild(cv);
  return dataUrl;
}

async function generateHistSocialCard(preset = 'landscape') {
  if (!histChart) return null;
  await document.fonts.ready;
  const logoData = await loadCardLogo();
  const logo = logoData?.img ?? null;
  const headerColor = logoData?.bgColor ?? '#1e40af';

  const PRESETS = {
    landscape: { W: 1200, targetH: 627 },
    square:    { W: 1080, targetH: 1080 },
    portrait:  { W:  627, targetH: 1200 },
  };
  const { W, targetH } = PRESETS[preset] ?? PRESETS.landscape;
  const HEADER_H = 70;
  const sc = W / 1200;
  const hBrandFont = Math.max(15, Math.round(22 * sc));
  const hDateFont  = Math.max(12, Math.round(18 * sc));
  const titleFont  = Math.max(26, Math.round(40 * sc));
  const subFont    = Math.max(13, Math.round(24 * sc));
  const statsFont  = Math.max(12, Math.round(20 * sc));
  const padX       = Math.max(18, Math.round(32 * sc));

  const isSingle = histChart.data.datasets.length === 1;
  const summaryLines = (document.getElementById('hist-summary')?.innerText || '').trim().split('\n').map(s => s.trim()).filter(Boolean);
  const namesLine = summaryLines.length >= 3 ? summaryLines[2] : null;
  const TITLE_H = namesLine ? 152 : 130;
  const ZONE_LEGEND_H = isSingle ? 32 : 0;
  const chartDispH = Math.max(220, targetH - HEADER_H - TITLE_H - ZONE_LEGEND_H);
  const H = HEADER_H + TITLE_H + chartDispH + ZONE_LEGEND_H;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // ── Header ──
  ctx.fillStyle = headerColor;
  ctx.fillRect(0, 0, W, HEADER_H);
  const LOGO_SIZE = 62;
  const logoX = 7;
  if (logo) {
    ctx.fillStyle = headerColor;
    ctx.fillRect(logoX, (HEADER_H - LOGO_SIZE) / 2, LOGO_SIZE, LOGO_SIZE);
    ctx.drawImage(logo, logoX, (HEADER_H - LOGO_SIZE) / 2, LOGO_SIZE, LOGO_SIZE);
  }
  const textX = logo ? logoX + LOGO_SIZE + 10 : padX;
  ctx.font = `bold ${hBrandFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText('indoorco2map.com', textX, HEADER_H / 2);
  const dateStr = new Date().toLocaleDateString('en', { month: 'long', day: 'numeric', year: 'numeric' });
  ctx.font = `${hDateFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = 'rgba(255,255,255,0.72)';
  ctx.textAlign = 'right';
  ctx.fillText(dateStr, W - padX, HEADER_H / 2);
  ctx.textAlign = 'left';

  // ── Title + filter + stats ──
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  let titleContext = '';
  if (state.locTypes.length === 1 && !state.locTypeExclude)
    titleContext = ' in ' + cap(locTypeMS?.getLabel(state.locTypes[0]) || state.locTypes[0]);
  else if (state.countries.length === 1 && !state.countryExclude)
    titleContext = ' in ' + cap(countryMS?.getLabel(state.countries[0]) || state.countries[0]);
  const cardTitle = (state.histMode === 'score' ? 'GO IAQS Score (CO₂) Distribution' : 'Indoor CO₂ Distribution') + titleContext;

  const fmtTs = ts => new Date(ts).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
  const countryDesc = state.countries.length === 0 ? 'All countries'
    : (state.countryExclude ? 'Excl. ' : '') + state.countries.map(v => countryMS?.getLabel(v) || v).join(', ');
  const typeDesc = state.locTypes.length === 0 ? 'All location types'
    : (state.locTypeExclude ? 'Excl. ' : '') + state.locTypes.map(v => locTypeMS?.getLabel(v) || v).join(', ');
  const brandDesc = state.brands.length > 0
    ? (state.brandExclude ? 'Excl. ' : '') + state.brands.map(v => brandMS?.getLabel(v) || v).join(', ')
    : null;
  const dateDesc = fmtTs(Math.max(state.dateMin, globalDateMin)) + '–' + fmtTs(Math.min(state.dateMax, globalDateMax));
  const minEntriesDesc = state.minEntries    > 1 ? `≥${state.minEntries} locations/category`       : null;
  const minMeasDesc    = state.minMeasPerLoc > 1 ? `≥${state.minMeasPerLoc} measurements/location` : null;
  const filterDesc = [countryDesc, typeDesc, brandDesc, dateDesc, minEntriesDesc, minMeasDesc].filter(Boolean).join(' · ');

  const statsLine = summaryLines[0] || '';

  ctx.textBaseline = 'top';
  ctx.font = `bold ${titleFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#111827';
  ctx.fillText(cardTitle, padX, HEADER_H + 14);
  ctx.font = `${subFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#6b7280';
  ctx.fillText(filterDesc.slice(0, 130), padX, HEADER_H + 14 + 44);
  ctx.font = `${statsFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#9ca3af';
  ctx.fillText(statsLine.slice(0, 100), padX, HEADER_H + 14 + 44 + 28);
  if (namesLine) {
    ctx.fillText(namesLine, padX, HEADER_H + 14 + 44 + 28 + 22);
  }

  // ── Chart ──
  const chartDataUrl = await renderExportHistChartImage(W, chartDispH);
  const chartImg = new Image();
  await new Promise(resolve => { chartImg.onload = resolve; chartImg.src = chartDataUrl; });
  const chartY = HEADER_H + TITLE_H;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, chartY, W, chartDispH);
  ctx.drawImage(chartImg, 0, chartY, W, chartDispH);

  // ── Zone colour legend (single/combined only) ──
  if (isSingle) {
    const legendY = chartY + chartDispH + 8;
    const swatchSize = 13;
    const zones = state.histMode === 'score'
      ? [
          { color: '#648eff', label: 'Good (Score 8–10)' },
          { color: '#ffb000', label: 'Moderate (Score 4–7)' },
          { color: '#ff190c', label: 'Unhealthy (Score 0–3)' },
        ]
      : [
          { color: '#648eff', label: 'Good (<800 ppm)' },
          { color: '#ffb000', label: 'Moderate (800–1400 ppm)' },
          { color: '#ff190c', label: 'Unhealthy (>1400 ppm)' },
        ];
    ctx.font = `15px "Titillium Web", system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    let cx = padX;
    const prefix = 'Bar colour by GO IAQS air quality category:  ';
    ctx.fillStyle = '#374151';
    ctx.fillText(prefix, cx, legendY + swatchSize / 2);
    cx += ctx.measureText(prefix).width;
    zones.forEach((z, i) => {
      if (i > 0) {
        ctx.fillStyle = '#374151';
        ctx.fillText('   ', cx, legendY + swatchSize / 2);
        cx += ctx.measureText('   ').width;
      }
      ctx.fillStyle = z.color;
      ctx.fillRect(cx, legendY, swatchSize, swatchSize);
      cx += swatchSize + 4;
      ctx.fillStyle = '#374151';
      ctx.fillText(z.label, cx, legendY + swatchSize / 2);
      cx += ctx.measureText(z.label).width;
    });
  }

  return cv;
}

async function generateStripSocialCard(preset = 'landscape') {
  if (!mainChart || !lastGroups.length) return null;
  await document.fonts.ready;
  const logoData = await loadCardLogo();
  const logo = logoData?.img ?? null;
  const headerColor = logoData?.bgColor ?? '#1e40af';

  const PRESETS = { landscape:{W:1200,targetH:627}, square:{W:1080,targetH:1080}, portrait:{W:627,targetH:1200} };
  const { W, targetH } = PRESETS[preset] ?? PRESETS.landscape;
  const HEADER_H = 70;
  const TITLE_H  = 130;
  const LEGEND_H = 28;
  const sc = W / 1200;
  const hBrandFont = Math.max(15, Math.round(22 * sc));
  const hDateFont  = Math.max(12, Math.round(18 * sc));
  const titleFont  = Math.max(26, Math.round(40 * sc));
  const subFont    = Math.max(13, Math.round(24 * sc));
  const statsFont  = Math.max(12, Math.round(20 * sc));
  const padX       = Math.max(18, Math.round(32 * sc));

  const chartDispH = Math.max(300, lastGroups.length * 40, targetH - HEADER_H - TITLE_H - LEGEND_H);
  const H = HEADER_H + TITLE_H + chartDispH + LEGEND_H;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // Header
  ctx.fillStyle = headerColor;
  ctx.fillRect(0, 0, W, HEADER_H);
  const LOGO_SIZE = 62;
  const logoX = 7;
  if (logo) {
    ctx.fillStyle = headerColor;
    ctx.fillRect(logoX, (HEADER_H - LOGO_SIZE) / 2, LOGO_SIZE, LOGO_SIZE);
    ctx.drawImage(logo, logoX, (HEADER_H - LOGO_SIZE) / 2, LOGO_SIZE, LOGO_SIZE);
  }
  const textX = logo ? logoX + LOGO_SIZE + 10 : padX;
  ctx.font = `bold ${hBrandFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText('indoorco2map.com', textX, HEADER_H / 2);
  const dateStr = new Date().toLocaleDateString('en', { month: 'long', day: 'numeric', year: 'numeric' });
  ctx.font = `${hDateFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = 'rgba(255,255,255,0.72)';
  ctx.textAlign = 'right';
  ctx.fillText(dateStr, W - padX, HEADER_H / 2);
  ctx.textAlign = 'left';

  // Title + filter + stats
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  const splitSuffix = { none:'', country:' by Country', type:' by Location Type', brand:' by Brand', location:' — Individual Locations', time:' by Time Period' };
  let titleContext = '';
  if (state.splitBy !== 'type' && state.locTypes.length === 1 && !state.locTypeExclude)
    titleContext = ' in ' + cap(locTypeMS?.getLabel(state.locTypes[0]) || state.locTypes[0]);
  else if (state.splitBy !== 'country' && state.countries.length === 1 && !state.countryExclude)
    titleContext = ' in ' + cap(countryMS?.getLabel(state.countries[0]) || state.countries[0]);
  const cardTitle = 'Indoor CO₂ Levels' + titleContext + (splitSuffix[state.splitBy] ?? '');

  const fmtTs = ts => new Date(ts).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
  const countryDesc = state.countries.length === 0 ? 'All countries'
    : (state.countryExclude ? 'Excl. ' : '') + state.countries.map(v => countryMS?.getLabel(v) || v).join(', ');
  const typeDesc = state.locTypes.length === 0 ? 'All location types'
    : (state.locTypeExclude ? 'Excl. ' : '') + state.locTypes.map(v => locTypeMS?.getLabel(v) || v).join(', ');
  const brandDesc = state.brands.length > 0
    ? (state.brandExclude ? 'Excl. ' : '') + state.brands.map(v => brandMS?.getLabel(v) || v).join(', ') : null;
  const dateDesc = fmtTs(Math.max(state.dateMin, globalDateMin)) + '–' + fmtTs(Math.min(state.dateMax, globalDateMax));
  const minEntriesDesc = state.minEntries    > 1 ? `≥${state.minEntries} locations/category`       : null;
  const minMeasDesc    = state.minMeasPerLoc > 1 ? `≥${state.minMeasPerLoc} measurements/location` : null;
  const filterDesc = [countryDesc, typeDesc, brandDesc, dateDesc, minEntriesDesc, minMeasDesc].filter(Boolean).join(' · ');
  const statsLine = (document.getElementById('chart-summary')?.innerText || '').trim().split('\n').map(s => s.trim()).filter(Boolean)[0] || '';

  ctx.textBaseline = 'top';
  ctx.font = `bold ${titleFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#111827';
  ctx.fillText(cardTitle, padX, HEADER_H + 14);
  ctx.font = `${subFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#6b7280';
  ctx.fillText(filterDesc.slice(0, 130), padX, HEADER_H + 14 + 44);
  ctx.font = `${statsFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#9ca3af';
  ctx.fillText(statsLine.slice(0, 100), padX, HEADER_H + 14 + 44 + 28);

  // Chart
  const chartDataUrl = await renderExportStripChartImage(W, chartDispH);
  const chartImg = new Image();
  await new Promise(resolve => { chartImg.onload = resolve; chartImg.src = chartDataUrl; });
  const chartY = HEADER_H + TITLE_H;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, chartY, W, chartDispH);
  ctx.drawImage(chartImg, 0, chartY, W, chartDispH);

  // Legend: 3 zone swatches + median marker
  const legendY = chartY + chartDispH + 8;
  const swatchSize = 13;
  const legendItems = [
    { color: '#648eff', label: 'Good (<800 ppm)' },
    { color: '#ffb000', label: 'Moderate (800–1400 ppm)' },
    { color: '#ff190c', label: 'Unhealthy (>1400 ppm)' },
    { color: null,      label: '| = Median value' },
  ];
  ctx.font = `15px "Titillium Web", system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  let cx = padX;
  legendItems.forEach((item, i) => {
    if (i > 0) { ctx.fillStyle = '#374151'; ctx.fillText('   ', cx, legendY + swatchSize / 2); cx += ctx.measureText('   ').width; }
    if (item.color) {
      ctx.fillStyle = item.color;
      ctx.fillRect(cx, legendY, swatchSize, swatchSize);
    } else {
      ctx.strokeStyle = '#374151';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx + swatchSize / 2, legendY);
      ctx.lineTo(cx + swatchSize / 2, legendY + swatchSize);
      ctx.stroke();
    }
    cx += swatchSize + 4;
    ctx.fillStyle = '#374151';
    ctx.fillText(item.label, cx, legendY + swatchSize / 2);
    cx += ctx.measureText(item.label).width;
  });

  return cv;
}

async function generateStackedSocialCard(preset = 'landscape') {
  if (!mainChart) return null;
  await document.fonts.ready;
  const logoData = await loadCardLogo();
  const logo = logoData?.img ?? null;
  const headerColor = logoData?.bgColor ?? '#1e40af';

  const PRESETS = { landscape:{W:1200,targetH:627}, square:{W:1080,targetH:1080}, portrait:{W:627,targetH:1200} };
  const { W, targetH } = PRESETS[preset] ?? PRESETS.landscape;
  const HEADER_H = 70;
  const TITLE_H  = 130;
  const LEGEND_H = 28;
  const sc = W / 1200;
  const hBrandFont = Math.max(15, Math.round(22 * sc));
  const hDateFont  = Math.max(12, Math.round(18 * sc));
  const titleFont  = Math.max(26, Math.round(40 * sc));
  const subFont    = Math.max(13, Math.round(24 * sc));
  const statsFont  = Math.max(12, Math.round(20 * sc));
  const padX       = Math.max(18, Math.round(32 * sc));

  const nGroups = mainChart?.data?.labels?.length ?? 5;
  const chartDispH = Math.max(300, nGroups * 55, targetH - HEADER_H - TITLE_H - LEGEND_H);
  const H = HEADER_H + TITLE_H + chartDispH + LEGEND_H;

  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // Header
  ctx.fillStyle = headerColor;
  ctx.fillRect(0, 0, W, HEADER_H);
  const LOGO_SIZE = 62;
  const logoX = 7;
  if (logo) {
    ctx.fillStyle = headerColor;
    ctx.fillRect(logoX, (HEADER_H - LOGO_SIZE) / 2, LOGO_SIZE, LOGO_SIZE);
    ctx.drawImage(logo, logoX, (HEADER_H - LOGO_SIZE) / 2, LOGO_SIZE, LOGO_SIZE);
  }
  const textX = logo ? logoX + LOGO_SIZE + 10 : padX;
  ctx.font = `bold ${hBrandFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText('indoorco2map.com', textX, HEADER_H / 2);
  const dateStr = new Date().toLocaleDateString('en', { month: 'long', day: 'numeric', year: 'numeric' });
  ctx.font = `${hDateFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = 'rgba(255,255,255,0.72)';
  ctx.textAlign = 'right';
  ctx.fillText(dateStr, W - padX, HEADER_H / 2);
  ctx.textAlign = 'left';

  // Title + filter + stats
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  const scoreMode = state.iaqsGranularity === 'score';
  let titleContext = '';
  if (state.locTypes.length === 1 && !state.locTypeExclude)
    titleContext = ' in ' + cap(locTypeMS?.getLabel(state.locTypes[0]) || state.locTypes[0]);
  else if (state.countries.length === 1 && !state.countryExclude)
    titleContext = ' in ' + cap(countryMS?.getLabel(state.countries[0]) || state.countries[0]);
  const splitSuffix = { none:'', country:' by Country', type:' by Location Type', brand:' by Brand', location:' — Individual Locations', time:' by Time Period' };
  const cardTitle = (scoreMode ? 'Indoor CO₂ Score Distribution (GO IAQS)' : 'Indoor CO₂ Category Distribution') + titleContext + (splitSuffix[state.splitBy] ?? '');

  const fmtTs = ts => new Date(ts).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
  const countryDesc = state.countries.length === 0 ? 'All countries'
    : (state.countryExclude ? 'Excl. ' : '') + state.countries.map(v => countryMS?.getLabel(v) || v).join(', ');
  const typeDesc = state.locTypes.length === 0 ? 'All location types'
    : (state.locTypeExclude ? 'Excl. ' : '') + state.locTypes.map(v => locTypeMS?.getLabel(v) || v).join(', ');
  const brandDesc = state.brands.length > 0
    ? (state.brandExclude ? 'Excl. ' : '') + state.brands.map(v => brandMS?.getLabel(v) || v).join(', ') : null;
  const dateDesc = fmtTs(Math.max(state.dateMin, globalDateMin)) + '–' + fmtTs(Math.min(state.dateMax, globalDateMax));
  const minEntriesDesc = state.minEntries    > 1 ? `≥${state.minEntries} locations/category`       : null;
  const minMeasDesc    = state.minMeasPerLoc > 1 ? `≥${state.minMeasPerLoc} measurements/location` : null;
  const filterDesc = [countryDesc, typeDesc, brandDesc, dateDesc, minEntriesDesc, minMeasDesc].filter(Boolean).join(' · ');
  const statsLine = (document.getElementById('chart-summary')?.innerText || '').trim().split('\n').map(s => s.trim()).filter(Boolean)[0] || '';

  ctx.textBaseline = 'top';
  ctx.font = `bold ${titleFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#111827';
  ctx.fillText(cardTitle, padX, HEADER_H + 14);
  ctx.font = `${subFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#6b7280';
  ctx.fillText(filterDesc.slice(0, 130), padX, HEADER_H + 14 + 44);
  ctx.font = `${statsFont}px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#9ca3af';
  ctx.fillText(statsLine.slice(0, 100), padX, HEADER_H + 14 + 44 + 28);

  // Chart
  const chartDataUrl = await renderExportStackedChartImage(W, chartDispH);
  const chartImg = new Image();
  await new Promise(resolve => { chartImg.onload = resolve; chartImg.src = chartDataUrl; });
  const chartY = HEADER_H + TITLE_H;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, chartY, W, chartDispH);
  ctx.drawImage(chartImg, 0, chartY, W, chartDispH);

  // Legend: 3 zone swatches
  const legendY = chartY + chartDispH + 8;
  const swatchSize = 13;
  const zones = [
    { color: '#648eff', label: scoreMode ? 'Good (Score 8–10)' : 'Good (<800 ppm)' },
    { color: '#ffb000', label: scoreMode ? 'Moderate (Score 4–7)' : 'Moderate (800–1400 ppm)' },
    { color: '#ff190c', label: scoreMode ? 'Unhealthy (Score 0–3)' : 'Unhealthy (>1400 ppm)' },
  ];
  ctx.font = `15px "Titillium Web", system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  let cx = padX;
  zones.forEach((z, i) => {
    if (i > 0) { ctx.fillStyle = '#374151'; ctx.fillText('   ', cx, legendY + swatchSize / 2); cx += ctx.measureText('   ').width; }
    ctx.fillStyle = z.color;
    ctx.fillRect(cx, legendY, swatchSize, swatchSize);
    cx += swatchSize + 4;
    ctx.fillStyle = '#374151';
    ctx.fillText(z.label, cx, legendY + swatchSize / 2);
    cx += ctx.measureText(z.label).width;
  });
  if (scoreMode) {
    const note = '  (stripe pattern = score within category)';
    ctx.fillStyle = '#9ca3af';
    ctx.fillText(note, cx, legendY + swatchSize / 2);
  }

  ctx.font = `13px "Titillium Web", system-ui, sans-serif`;
  ctx.fillStyle = '#9ca3af';
  ctx.textAlign = 'right';
  ctx.fillText('n = number of locations', W - padX, legendY + swatchSize / 2);
  ctx.textAlign = 'left';

  return cv;
}

function generateHistAltText() {
  if (!histChart) return '';
  const showPct = state.histPct;
  const labels = histChart.data.labels || [];
  const datasets = histChart.data.datasets || [];
  const isSingle = datasets.length === 1;
  const binSize = state.histBinSize;
  const statsLine = (document.getElementById('hist-summary')?.innerText || '').trim().split('\n')[0]?.trim() || '';
  const fmtTs = ts => new Date(ts).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
  const countryDesc = state.countries.length === 0 ? 'all countries'
    : (state.countryExclude ? 'excl. ' : '') + state.countries.map(v => countryMS?.getLabel(v) || v).join(', ');
  const typeDesc = state.locTypes.length === 0 ? 'all location types'
    : (state.locTypeExclude ? 'excl. ' : '') + state.locTypes.map(v => locTypeMS?.getLabel(v) || v).join(', ');
  const dateDesc = fmtTs(Math.max(state.dateMin, globalDateMin)) + '–' + fmtTs(Math.min(state.dateMax, globalDateMax));
  const filterStr = [countryDesc, typeDesc, dateDesc].filter(Boolean).join('; ');
  const unit = showPct ? '%' : ' locations';
  const fmtV = v => showPct ? `${v}%` : `${v} location${v !== 1 ? 's' : ''}`;

  // For 100 ppm bins, merge pairs into 200 ppm groups for readability
  const descDs = (ds) => {
    if (binSize === 100) {
      const merged = [];
      for (let i = 0; i < ds.data.length; i += 2) {
        const a = ds.data[i] ?? 0;
        const b = ds.data[i + 1] ?? 0;
        const labelA = labels[i] || '';
        const labelB = labels[i + 1];
        // parse the lower bound of labelA (e.g. "400–500" → 400, "3000+" → 3000)
        const lo = parseInt(labelA);
        const hi = labelB ? parseInt(labelB) + binSize : null;
        const rangeStr = hi ? `${lo}–${hi} ppm` : `${lo}+ ppm`;
        const combined = showPct ? Math.round((a + b) * 10) / 10 : a + b;
        merged.push(`${rangeStr}: ${fmtV(combined)}`);
      }
      return merged.join('; ') + '.';
    }
    // 200 or 400 ppm bins: describe each individually
    return ds.data.map((v, i) => {
      const lbl = labels[i] || '';
      const rangeStr = lbl.includes('+') ? `${lbl} ppm` : `${lbl} ppm`;
      return `${rangeStr}: ${fmtV(v)}`;
    }).join('; ') + '.';
  };

  const header = `Histogram of indoor CO₂ distribution (${showPct ? 'percentage of locations' : 'location count'} per CO₂ bin, bin size: ${binSize} ppm${binSize === 100 ? ', grouped in 200 ppm ranges below' : ''}).`;
  const filterLine = `Filters: ${filterStr}.`;
  const dataLine = statsLine ? `Data: ${statsLine}.` : '';
  const binLines = isSingle
    ? descDs(datasets[0])
    : datasets.map(ds => `${ds.label}: ${descDs(ds)}`).join(' ');

  return [header, filterLine, dataLine, binLines].filter(Boolean).join(' ');
}

function generateStripAltText() {
  if (!mainChart || !lastGroups.length) return '';
  const fmtTs = ts => new Date(ts).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
  const splitLabel = { none:'', country:' by country', type:' by location type', brand:' by brand', location:' for individual locations', time:' by time period' };
  const countryDesc = state.countries.length === 0 ? 'all countries'
    : (state.countryExclude ? 'excl. ' : '') + state.countries.map(v => countryMS?.getLabel(v) || v).join(', ');
  const typeDesc = state.locTypes.length === 0 ? 'all location types'
    : (state.locTypeExclude ? 'excl. ' : '') + state.locTypes.map(v => locTypeMS?.getLabel(v) || v).join(', ');
  const dateDesc = fmtTs(Math.max(state.dateMin, globalDateMin)) + '–' + fmtTs(Math.min(state.dateMax, globalDateMax));
  const filterStr = [countryDesc, typeDesc, dateDesc].filter(Boolean).join('; ');
  const statsLine = (document.getElementById('chart-summary')?.innerText || '').trim().split('\n')[0]?.trim() || '';
  const groupLines = lastGroups.map(g => {
    const med = median(g.values);
    return `${g.label} (n=${g.count}): median ${isFinite(med) ? Math.round(med) + ' ppm' : 'n/a'}`;
  }).join('. ');
  return [
    `Strip chart of indoor CO₂ levels${splitLabel[state.splitBy] ? ' ' + splitLabel[state.splitBy] : ''}. Each dot represents one measurement, coloured by GO IAQS air quality category (Good <800 ppm, Moderate 800–1400 ppm, Unhealthy >1400 ppm). Vertical bar marks median per group.`,
    statsLine ? `Data: ${statsLine}.` : '',
    `Filters: ${filterStr}.`,
    groupLines + '.',
  ].filter(Boolean).join(' ');
}

function stackedOrderText() {
  if (state.splitBy === 'time') return 'in time order';
  return { lowest: 'ordered from lowest to highest median CO₂', highest: 'ordered from highest to lowest median CO₂',
           count: 'ordered by number of locations measured',
           good: 'ordered from highest to lowest % Good', bad: 'ordered from highest to lowest % Unhealthy' }[state.displayOrder]
         || 'in the order shown';
}

function generateStackedAltText() {
  if (!mainChart) return '';
  const scoreMode = state.iaqsGranularity === 'score';
  const fmtTs = ts => new Date(ts).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
  const countryDesc = state.countries.length === 0 ? 'all countries'
    : (state.countryExclude ? 'excl. ' : '') + state.countries.map(v => countryMS?.getLabel(v) || v).join(', ');
  const typeDesc = state.locTypes.length === 0 ? 'all location types'
    : (state.locTypeExclude ? 'excl. ' : '') + state.locTypes.map(v => locTypeMS?.getLabel(v) || v).join(', ');
  const dateDesc = fmtTs(Math.max(state.dateMin, globalDateMin)) + '–' + fmtTs(Math.min(state.dateMax, globalDateMax));
  const filterStr = [countryDesc, typeDesc, dateDesc].filter(Boolean).join('; ');
  const statsLine = (document.getElementById('chart-summary')?.innerText || '').trim().split('\n')[0]?.trim() || '';
  const labels = mainChart.data.labels || [];
  const datasets = mainChart.data.datasets || [];
  const groupLines = labels.map((lbl, li) => {
    const name = Array.isArray(lbl) ? lbl[0] : lbl;
    if (scoreMode) {
      const goodPct  = datasets.filter((_, di) => di <= 2).reduce((s, ds) => s + (ds.data[li] || 0), 0).toFixed(1);
      const modPct   = datasets.filter((_, di) => di >= 3 && di <= 6).reduce((s, ds) => s + (ds.data[li] || 0), 0).toFixed(1);
      const unhlPct  = datasets.filter((_, di) => di >= 7).reduce((s, ds) => s + (ds.data[li] || 0), 0).toFixed(1);
      return `${name}: Good ${goodPct}%, Moderate ${modPct}%, Unhealthy ${unhlPct}%`;
    } else {
      return `${name}: Good ${(datasets[0]?.data[li] || 0).toFixed(1)}%, Moderate ${(datasets[1]?.data[li] || 0).toFixed(1)}%, Unhealthy ${(datasets[2]?.data[li] || 0).toFixed(1)}%`;
    }
  }).join('. ');
  return [
    `Stacked bar chart of indoor CO₂ distribution by GO IAQS ${scoreMode ? 'score (0–10)' : 'air quality category'}. Bars show % of locations in each category per group, ${stackedOrderText()}.`,
    statsLine ? `Data: ${statsLine}.` : '',
    `Filters: ${filterStr}.`,
    groupLines + '.',
  ].filter(Boolean).join(' ');
}

function generateMainAltText() {
  if (!mainChart) return '';
  const isReb = state.yAxisMode === 'rebreathed';
  const fmtV = isReb ? v => v.toFixed(1) + '%' : v => Math.round(v).toLocaleString('en') + ' ppm';
  const fmtTs = ts => new Date(ts).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  const metric = isReb ? 'rebreathed air (%)' : 'CO₂ levels (ppm)';
  const IQR_NOTE = 'The IQR (interquartile range) spans from Q1 (25th percentile) to Q3 (75th percentile), covering the middle 50% of values; a smaller IQR indicates a more consistent distribution.';

  const descGroup = (s, label) => {
    const outlierPart = s.outliers.length > 0
      ? `; ${s.outliers.length} outlier${s.outliers.length > 1 ? 's' : ''}, highest ${fmtV(s.max)}`
      : '; no outliers';
    return `${label} (n=${Math.round(s.n).toLocaleString('en')}): median ${fmtV(s.median)}, Q1 ${fmtV(s.q1)}, Q3 ${fmtV(s.q3)}, IQR ${fmtV(s.iqr)}; whiskers ${fmtV(s.lw)}–${fmtV(s.uw)}${outlierPart}.`;
  };

  let titleContext = '';
  if (state.splitBy !== 'type' && state.locTypes.length === 1 && !state.locTypeExclude)
    titleContext = ' in ' + cap(locTypeMS?.getLabel(state.locTypes[0]) || state.locTypes[0]);
  else if (state.splitBy !== 'country' && state.countries.length === 1 && !state.countryExclude)
    titleContext = ' in ' + cap(countryMS?.getLabel(state.countries[0]) || state.countries[0]);

  const splitLabel = { none: '', country: 'by country', type: 'by location type', brand: 'by brand', location: 'for individual locations', time: 'by time period' };
  const countryDesc = state.countries.length === 0 ? 'all countries'
    : (state.countryExclude ? 'excl. ' : '') + state.countries.map(v => countryMS?.getLabel(v) || v).join(', ');
  const typeDesc = state.locTypes.length === 0 ? 'all location types'
    : (state.locTypeExclude ? 'excl. ' : '') + state.locTypes.map(v => locTypeMS?.getLabel(v) || v).join(', ');
  const brandDesc = state.brands.length > 0
    ? (state.brandExclude ? 'excl. ' : '') + state.brands.map(v => brandMS?.getLabel(v) || v).join(', ')
    : null;
  const dateDesc = fmtTs(Math.max(state.dateMin, globalDateMin)) + '–' + fmtTs(Math.min(state.dateMax, globalDateMax));
  const filterStr = [countryDesc, typeDesc, brandDesc, dateDesc].filter(Boolean).join('; ');

  const statsLine = (document.getElementById('chart-summary')?.innerText || '').trim().split('\n')[0]?.trim() || '';
  const data = mainChart.data.datasets[0]?.data || [];
  const labels = mainChart.data.labels || [];

  const outlierNote = state.pointMode === 'none' ? ' Outlier dots are not shown on this chart.' : '';

  if (state.splitBy === 'none' && data.length === 1) {
    const s = calcBoxStats(data[0]);
    if (!s) return '';
    return [
      `Box plot of indoor ${metric}${titleContext}.${outlierNote}`,
      `Filters: ${filterStr}.`,
      statsLine ? `Data: ${statsLine}.` : '',
      descGroup(s, 'All data'),
      IQR_NOTE,
    ].filter(Boolean).join(' ');
  }

  const groups = data.map((vals, i) => {
    const s = calcBoxStats(vals);
    const label = (labels[i] || '').replace(/\s*\(n=\d+\)$/, '');
    return s ? { label, s } : null;
  }).filter(Boolean);
  if (!groups.length) return '';

  const dim = splitLabel[state.splitBy] || '';
  const header = [
    `Box plot comparing indoor ${metric} ${dim}${titleContext} — ${groups.length} group${groups.length > 1 ? 's' : ''}.${outlierNote}`,
    `Filters: ${filterStr}.`,
    statsLine ? `Data: ${statsLine}.` : '',
  ].filter(Boolean).join(' ');

  if (groups.length <= 6) {
    const groupLines = groups.map(g => descGroup(g.s, g.label));
    return [header, ...groupLines, IQR_NOTE].join(' ');
  }

  // > 6 groups: full detail for best 3 and worst 3 (by median), aggregate middle.
  // Ranked here, since the chart may be ordered by count or highest first.
  const byMedian = [...groups].sort((a, b) => a.s.median - b.s.median);
  const best3  = byMedian.slice(0, 3);
  const worst3 = byMedian.slice(-3);
  const middle = byMedian.slice(3, -3);

  const middleMedianMin = Math.min(...middle.map(g => g.s.median));
  const middleMedianMax = Math.max(...middle.map(g => g.s.median));
  const middleLW = Math.min(...middle.map(g => g.s.lw));
  const middleUW = Math.max(...middle.map(g => g.s.uw));
  const middleOutliers = middle.reduce((sum, g) => sum + g.s.outliers.length, 0);
  const middleNames = middle.map(g => g.label).join(', ');
  const middleSummary = `The ${middle.length} middle group${middle.length > 1 ? 's' : ''} — ${middleNames} — have medians between ${fmtV(middleMedianMin)} and ${fmtV(middleMedianMax)}; whiskers ${fmtV(middleLW)}–${fmtV(middleUW)}${middleOutliers > 0 ? `; ${middleOutliers} outliers combined` : ''}.`;

  return [
    header,
    isReb ? 'Groups with lowest rebreathed air:' : 'Groups with lowest CO₂:', ...best3.map(g => descGroup(g.s, g.label)),
    isReb ? 'Groups with highest rebreathed air:' : 'Groups with highest CO₂:', ...worst3.map(g => descGroup(g.s, g.label)),
    middleSummary,
    IQR_NOTE,
  ].join(' ');
}

function generateComparisonAltText() {
  if (!comparisonChart) return '';
  const isReb = state.yAxisMode === 'rebreathed';
  const fmtV = isReb ? v => v.toFixed(1) + '%' : v => Math.round(v).toLocaleString('en') + ' ppm';
  const metric = isReb ? 'rebreathed air (%)' : 'CO₂ levels (ppm)';
  const IQR_NOTE = 'The IQR (interquartile range) spans from Q1 (25th percentile) to Q3 (75th percentile), covering the middle 50% of values; a smaller IQR indicates a more consistent distribution.';
  const data = comparisonChart.data.datasets[0]?.data || [];
  const labels = comparisonChart.data.labels || [];
  const parts = data.map((vals, i) => {
    const s = calcBoxStats(vals);
    if (!s) return null;
    const label = labels[i] || `Group ${i + 1}`;
    const outlierPart = s.outliers.length > 0
      ? `; ${s.outliers.length} outlier${s.outliers.length > 1 ? 's' : ''}, highest ${fmtV(s.max)}`
      : '; no outliers';
    return `”${label}” (n=${Math.round(s.n).toLocaleString('en')}): median ${fmtV(s.median)}, Q1 ${fmtV(s.q1)}, Q3 ${fmtV(s.q3)}, IQR ${fmtV(s.iqr)}; whiskers ${fmtV(s.lw)}–${fmtV(s.uw)}${outlierPart}.`;
  }).filter(Boolean);
  if (!parts.length) return '';
  const matchNote = state.matchLocations ? ' Only locations with measurements in all groups are included (matched locations).' : '';
  const outlierNote = state.pointMode === 'none' ? ' Outlier dots are not shown on this chart.' : '';
  return `Side-by-side box plot comparing indoor ${metric} across ${parts.length} filter set${parts.length > 1 ? 's' : ''}.${matchNote}${outlierNote} ${parts.join(' ')} ${IQR_NOTE}`;
}

// ─── URL state sharing ────────────────────────────────────────────────────────

function serializeAppState() {
  const o = {};
  if (state.countries.length)          o.c   = state.countries;
  if (state.countryExclude)            o.cx  = 1;
  if (state.locTypes.length)           o.t   = state.locTypes;
  if (state.locTypeExclude)            o.tx  = 1;
  if (state.brands.length)             o.b   = state.brands;
  if (state.brandExclude)              o.bx  = 1;
  if (state.dateMin > globalDateMin)   o.d0  = state.dateMin;
  if (state.dateMax < globalDateMax)   o.d1  = state.dateMax;
  if (state.splitBy    !== 'type')     o.sp  = state.splitBy;
  if (state.timePeriod !== 'month')    o.tp  = state.timePeriod;
  if (state.limitN     !== 10)         o.ln  = state.limitN;
  if (state.limitType  !== 'count')    o.lt  = state.limitType;
  if (state.displayOrder !== 'lowest') o.lo  = state.displayOrder;
  if (state.minEntries   > 1)          o.me  = state.minEntries;
  if (state.minMeasPerLoc > 1)         o.mm  = state.minMeasPerLoc;
  if (state.mainChartType !== 'stacked') o.mc = state.mainChartType;
  if (state.iaqsGranularity !== 'zone')  o.ig = state.iaqsGranularity;
  if (state.pointMode  !== 'outliers') o.pm  = state.pointMode;
  if (!state.showMedian)               o.sm  = 0;
  if (state.matchLocations)            o.ml  = 1;
  if (!state.localTime)                o.llt = 0;
  if (state.yAxisMode  !== 'co2')      o.ym  = state.yAxisMode;
  if (state.hours)    o.hr = [...state.hours];
  if (state.months)   o.mo = [...state.months];
  if (state.weekdays) o.wd = [...state.weekdays];
  if (slots.length) o.sl = slots.map((s, i) => {
    const ss = {};
    if (s.countries.length)  ss.c  = s.countries;
    if (s.countryExclude)    ss.cx = 1;
    if (s.locTypes.length)   ss.t  = s.locTypes;
    if (s.locTypeExclude)    ss.tx = 1;
    if (s.brands.length)     ss.b  = s.brands;
    if (s.brandExclude)      ss.bx = 1;
    if (s.nwrType)           ss.nt = s.nwrType;
    if (s.nwrId)             ss.ni = s.nwrId;
    if (s.overrideTime)      ss.ot = 1;
    if (s.hours)             ss.hr = [...s.hours];
    if (s.months)            ss.mo = [...s.months];
    if (s.weekdays)          ss.wd = [...s.weekdays];
    if (s.color !== SLOT_COLORS[i % SLOT_COLORS.length]) ss.col = s.color;
    return ss;
  });
  try { return btoa(JSON.stringify(o)); } catch { return ''; }
}

function deserializeAppState(hash) {
  if (!hash || hash.length < 2) return null;
  try { return JSON.parse(atob(hash.slice(1))); } catch { return null; }
}

function updateDotsNote() {
  const el = document.getElementById('legend-dots-note');
  if (!el) return;
  if (state.pointMode === 'all') {
    el.textContent = 'Individual dots: each dot is one location\'s average CO₂, positioned on the x-axis at its value and scattered vertically within the box for readability. Dots beyond the whiskers are outliers and appear on the box\'s centre line, left or right of it.';
    el.style.display = '';
  } else if (state.pointMode === 'outliers') {
    el.textContent = 'Outlier dots: individual location averages that fall outside the whiskers, shown at their value on the x-axis.';
    el.style.display = '';
  } else {
    el.style.display = 'none';
  }
}

const POINT_MODE_SEL = 'input[name="point-mode"], input[name="point-mode-cmp"]';

function applyURLState(o) {
  // Main filter dropdowns + exclude mode
  function applyExclude(btnId, ms, stateKey, val) {
    state[stateKey] = !!val;
    const btn = document.getElementById(btnId);
    btn.classList.toggle('exclude', !!val);
    btn.textContent = val ? '≠' : '=';
    ms.el.classList.toggle('exclude-mode', !!val);
    btn._sync?.();
  }
  if (countryMS) { countryMS.setValues(o.c ?? []); applyExclude('country-mode', countryMS, 'countryExclude', o.cx); }
  if (locTypeMS) { locTypeMS.setValues(o.t ?? []); applyExclude('loctype-mode', locTypeMS, 'locTypeExclude', o.tx); }
  if (brandMS)   { brandMS.setValues(o.b ?? []);   applyExclude('brand-mode',   brandMS,   'brandExclude',   o.bx); }
  state.countries = o.c ?? [];
  state.locTypes  = o.t ?? [];
  state.brands    = o.b ?? [];

  // Date range (direct, without triggering update)
  if (o.d0 != null || o.d1 != null) {
    const sMin = document.getElementById('date-slider-min');
    const sMax = document.getElementById('date-slider-max');
    if (o.d0 != null) { sMin.value = Math.max(o.d0, +sMin.min); state.dateMin = +sMin.value; }
    if (o.d1 != null) { sMax.value = Math.min(o.d1, +sMax.max); state.dateMax = +sMax.value; }
    updateDateLabels();
    updateDateTrack();
  }

  // Split + display radios
  const splitVals = ['none','country','type','brand','location','time'];
  if (o.sp && splitVals.includes(o.sp)) {
    state.splitBy = o.sp;
    const r = document.querySelector(`input[name="split"][value="${o.sp}"]`);
    if (r) r.checked = true;
    document.getElementById('time-period-wrap').style.display = o.sp === 'time' ? 'flex' : 'none';
  }
  if (o.tp) {
    state.timePeriod = o.tp;
    const sel = document.getElementById('time-period-select');
    if (sel) sel.value = o.tp;
  }
  if (o.mc) {
    const validTypes = ['boxplot', 'strip', 'stacked'];
    if (validTypes.includes(o.mc)) {
      state.mainChartType = o.mc;
      const r = document.querySelector(`input[name="main-chart-type"][value="${o.mc}"]`);
      if (r) r.checked = true;
    }
  }
  if (o.ig) {
    const validGran = ['zone', 'score'];
    if (validGran.includes(o.ig)) {
      state.iaqsGranularity = o.ig;
      const r = document.querySelector(`input[name="iaqs-granularity"][value="${o.ig}"]`);
      if (r) r.checked = true;
    }
  }
  if (['none', 'outliers', 'all'].includes(o.pm)) {
    state.pointMode = o.pm;
    document.querySelectorAll(POINT_MODE_SEL).forEach(r => { r.checked = r.value === o.pm; });
    updateDotsNote();
  }
  if (o.ym) {
    state.yAxisMode = o.ym;
    const r = document.querySelector(`input[name="yaxis"][value="${o.ym}"]`);
    if (r) r.checked = true;
  }

  // Checkboxes
  if (o.sm === 0) { state.showMedian = false; document.getElementById('show-median').checked = false; document.getElementById('show-median-cmp').checked = false; }
  if (o.ml) { state.matchLocations = true; document.getElementById('match-locations').checked = true; }
  if (o.llt === 0) {
    state.localTime = false;
    document.getElementById('local-time-toggle').checked = false;
    document.getElementById('hours-label-text').textContent = 'Hours (UTC)';
    document.getElementById('opt-hour').textContent  = 'Hour (UTC)';
    document.getElementById('opt-hour4').textContent = '4-Hour Periods (UTC)';
  }

  // Number inputs
  if (o.ln) { state.limitN = o.ln; document.getElementById('limit-n').value = o.ln; }
  if (o.lt) { state.limitType = o.lt; document.getElementById('limit-type').value = o.lt; }
  if (o.lo) { state.displayOrder = o.lo; document.getElementById('display-order').value = o.lo; }
  if (o.me) { state.minEntries = o.me; document.getElementById('min-entries').value = o.me; }
  if (o.mm) { state.minMeasPerLoc = o.mm; document.getElementById('min-meas-per-loc').value = o.mm; }

  // Time chips (partial sets)
  function restoreChipGroup(containerId, stateKey, values) {
    const newSet = new Set(values);
    state[stateKey] = newSet;
    document.querySelectorAll(`#${containerId} .chip`).forEach(chip => {
      chip.classList.toggle('active', newSet.has(+chip.dataset.value));
    });
  }
  if (o.hr) restoreChipGroup('hour-chips',    'hours',    o.hr);
  if (o.mo) restoreChipGroup('month-chips',   'months',   o.mo);
  if (o.wd) restoreChipGroup('weekday-chips', 'weekdays', o.wd);

  // Slots
  if (o.sl && Array.isArray(o.sl)) {
    slots.length = 0;
    o.sl.forEach((ss, i) => {
      slots.push({
        countries:      ss.c  ?? [],
        countryExclude: !!ss.cx,
        locTypes:       ss.t  ?? [],
        locTypeExclude: !!ss.tx,
        brands:         ss.b  ?? [],
        brandExclude:   !!ss.bx,
        brandDisplayMap: {},
        nwrType: ss.nt ?? '',
        nwrId:   ss.ni ?? '',
        overrideTime: !!ss.ot,
        hours:    ss.hr ? new Set(ss.hr) : null,
        months:   ss.mo ? new Set(ss.mo) : null,
        weekdays: ss.wd ? new Set(ss.wd) : null,
        color: ss.col ?? SLOT_COLORS[i % SLOT_COLORS.length],
        label: 'All Data'
      });
      slots[i].label = slotLabel(slots[i]);
    });
    renderSlots();
    updateAddSlotBtn();
  }
}

let _urlUpdateTimer = null;
function scheduleURLUpdate() {
  clearTimeout(_urlUpdateTimer);
  _urlUpdateTimer = setTimeout(() => {
    const encoded = serializeAppState();
    history.replaceState(null, '', encoded ? '#' + encoded : location.pathname + location.search);
  }, 400);
}

function showExportModal(canvas, altText = '', generateFn = null) {
  document.getElementById('export-modal')?.remove();
  let currentCanvas = canvas;
  let activePreset = 'landscape';
  const safeAlt = altText.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

  const modal = document.createElement('div');
  modal.id = 'export-modal';
  modal.innerHTML = `
    <div id="export-modal-box">
      <div id="export-modal-head">
        <span id="export-modal-title">Social Media Card &mdash; ${currentCanvas.width} &times; ${currentCanvas.height} px</span>
        <button id="export-close-btn">✕</button>
      </div>
      ${generateFn ? `<div id="export-format-row">
        <button class="export-format-btn active" data-preset="landscape">Landscape<br><small>1200 × 627</small></button>
        <button class="export-format-btn" data-preset="square">Square<br><small>1080 × 1080</small></button>
        <button class="export-format-btn" data-preset="portrait">Portrait<br><small>627 × 1200</small></button>
      </div>` : ''}
      <div id="export-preview-area">
        <img id="export-preview-img" src="${currentCanvas.toDataURL('image/png')}" alt="${safeAlt || 'Social media card preview'}">
      </div>
      <div id="export-modal-foot">
        <button id="export-copy-btn" class="export-action-btn primary">Copy image</button>
        <button id="export-dl-btn" class="export-action-btn">Download PNG</button>
        ${altText ? '<button id="export-alt-btn" class="export-action-btn">Show alt text</button>' : ''}
        <span id="export-msg"></span>
      </div>
      ${altText ? `<div id="export-alt-area">
        <p id="export-alt-text">${safeAlt}</p>
        <button id="export-alt-copy" class="export-action-btn"><i class="fas fa-copy"></i> Copy alt text</button>
        <span id="export-alt-msg"></span>
      </div>` : ''}
    </div>`;
  document.body.appendChild(modal);

  const close = () => modal.remove();
  document.getElementById('export-close-btn').onclick = close;
  modal.addEventListener('click', e => { if (e.target === modal) close(); });

  if (generateFn) {
    modal.querySelectorAll('.export-format-btn').forEach(btn => {
      btn.onclick = async () => {
        modal.querySelectorAll('.export-format-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        activePreset = btn.dataset.preset;
        const previewImg = document.getElementById('export-preview-img');
        previewImg.style.opacity = '0.4';
        currentCanvas = await generateFn(activePreset);
        previewImg.src = currentCanvas.toDataURL('image/png');
        previewImg.style.opacity = '';
        document.getElementById('export-modal-title').textContent = `Social Media Card — ${currentCanvas.width} × ${currentCanvas.height} px`;
      };
    });
  }

  document.getElementById('export-copy-btn').onclick = async () => {
    const msg = document.getElementById('export-msg');
    const blobPromise = new Promise((res, rej) => currentCanvas.toBlob(b => b ? res(b) : rej(new Error('toBlob')), 'image/png'));

    // iOS 16.4+: pass Promise directly into ClipboardItem so the write starts
    // synchronously within the user gesture, then resolves when the blob is ready.
    if (navigator.clipboard?.write) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blobPromise })]);
        msg.textContent = '✓ Copied to clipboard';
        msg.style.color = '#16a34a';
        setTimeout(() => { msg.textContent = ''; }, 3000);
        return;
      } catch { /* fall through */ }
    }

    // Fallback: Web Share API — opens the native share sheet on iOS/Android.
    // "Copy Image" is available there, which is the expected workaround on older iOS.
    const blob = await blobPromise;
    if (navigator.share) {
      const file = new File([blob], 'indoor-co2-map.png', { type: 'image/png' });
      if (navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: 'Indoor CO₂ Levels — indoorco2map.com' });
          return;
        } catch (e) {
          if (e.name === 'AbortError') return;
        }
      }
    }

    msg.textContent = 'Copy not supported — use Download';
    msg.style.color = '#dc2626';
    setTimeout(() => { msg.textContent = ''; }, 3000);
  };

  document.getElementById('export-dl-btn').onclick = () => {
    const a = document.createElement('a');
    a.download = `indoor-co2-levels-${activePreset}-${Date.now()}.png`;
    a.href = currentCanvas.toDataURL('image/png');
    a.click();
  };

  if (altText) {
    document.getElementById('export-alt-btn').onclick = () => {
      const area = document.getElementById('export-alt-area');
      const btn = document.getElementById('export-alt-btn');
      const visible = area.style.display !== 'none' && area.style.display !== '';
      area.style.display = visible ? 'none' : 'block';
      btn.textContent = visible ? 'Show alt text' : 'Hide alt text';
    };

    document.getElementById('export-alt-copy').onclick = async () => {
      const msg = document.getElementById('export-alt-msg');
      try {
        await navigator.clipboard.writeText(altText);
        msg.textContent = '✓ Copied';
        msg.style.color = '#16a34a';
      } catch {
        msg.textContent = 'Copy failed';
        msg.style.color = '#dc2626';
      }
      setTimeout(() => { msg.textContent = ''; }, 2500);
    };
  }
}

// ─── Event wiring ────────────────────────────────────────────────────────────

function wireEvents() {
  // ── Activity chart controls ──
  document.querySelectorAll('input[name="act-res"]').forEach(r =>
    r.addEventListener('change', e => { state.activityResolution = +e.target.value; renderActivityChart(lastFiltered); }));
  document.querySelectorAll('input[name="act-type"]').forEach(r =>
    r.addEventListener('change', e => { state.activityChartType = e.target.value; renderActivityChart(lastFiltered); }));
  document.querySelectorAll('input[name="act-stack"]').forEach(r =>
    r.addEventListener('change', e => { state.activityStackBy = e.target.value; renderActivityChart(lastFiltered); }));
  document.getElementById('act-pct').addEventListener('change', e => {
    state.activityPercent = e.target.checked; renderActivityChart(lastFiltered);
  });
  document.getElementById('act-square').addEventListener('change', e => {
    const wrap = document.getElementById('activity-chart-wrap');
    wrap.style.height = e.target.checked ? Math.round(wrap.clientWidth / 2) + 'px' : '300px';
    renderActivityChart(lastFiltered);
  });
  document.getElementById('act-top-n').addEventListener('input', e => {
    const n = parseInt(e.target.value, 10);
    if (n >= 1) { state.activityTopN = n; renderActivityChart(lastFiltered); }
  });
  // Lazy render when panel is expanded (toggle already fired, so check absence of 'collapsed')
  document.getElementById('activity-panel')?.addEventListener('click', e => {
    if (e.target.closest('.an-panel-title')) {
      const panel = document.getElementById('activity-panel');
      if (!panel.classList.contains('collapsed'))
        setTimeout(() => renderActivityChart(lastFiltered), 0);
    }
  });

  document.getElementById('local-time-toggle').addEventListener('change', e => {
    state.localTime = e.target.checked;
    const suffix = state.localTime ? 'local time' : 'UTC';
    document.getElementById('hours-label-text').textContent = `Hours (${suffix})`;
    document.getElementById('opt-hour').textContent  = `Hour (${suffix})`;
    document.getElementById('opt-hour4').textContent = `4-Hour Periods (${suffix})`;
    update();
  });

  document.getElementById('export-social-btn').addEventListener('click', async () => {
    const btn = document.getElementById('export-social-btn');
    btn.disabled = true;
    btn.textContent = '…';
    try {
      let canvas, altText, genFn;
      if (state.mainChartType === 'strip') {
        canvas = await generateStripSocialCard('landscape');
        altText = generateStripAltText();
        genFn = p => generateStripSocialCard(p);
      } else if (state.mainChartType === 'stacked') {
        canvas = await generateStackedSocialCard('landscape');
        altText = generateStackedAltText();
        genFn = p => generateStackedSocialCard(p);
      } else {
        canvas = await generateSocialCard('landscape');
        altText = generateMainAltText();
        genFn = p => generateSocialCard(p);
      }
      if (canvas) showExportModal(canvas, altText, genFn);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Share';
    }
  });

  document.getElementById('export-hist-btn').addEventListener('click', async () => {
    const btn = document.getElementById('export-hist-btn');
    btn.disabled = true;
    btn.textContent = '…';
    try {
      const canvas = await generateHistSocialCard('landscape');
      if (canvas) showExportModal(canvas, generateHistAltText(), preset => generateHistSocialCard(preset));
    } finally {
      btn.disabled = false;
      btn.textContent = 'Share';
    }
  });

  document.getElementById('export-comparison-btn').addEventListener('click', async () => {
    const btn = document.getElementById('export-comparison-btn');
    btn.disabled = true;
    btn.textContent = '…';
    try {
      const canvas = await generateComparisonSocialCard('landscape');
      if (canvas) showExportModal(canvas, generateComparisonAltText(), preset => generateComparisonSocialCard(preset));
    } finally {
      btn.disabled = false;
      btn.textContent = 'Share';
    }
  });

  function updateLegendNText() {
    const el = document.getElementById('legend-n-text');
    if (el) el.textContent = state.splitBy === 'location' ? 'number of visits to that location' : 'number of locations';
  }

  document.querySelectorAll('input[name="split"]').forEach(radio => {
    radio.addEventListener('change', e => {
      state.splitBy = e.target.value;
      document.getElementById('time-period-wrap').style.display = state.splitBy === 'time' ? 'flex' : 'none';
      updateLegendNText();
      update();
    });
  });

  document.querySelectorAll('input[name="yaxis"]').forEach(radio => {
    radio.addEventListener('change', e => {
      state.yAxisMode = e.target.value;
      update();
      if (slots.length > 0) updateComparisonChart();
    });
  });

  document.getElementById('time-period-select').addEventListener('change', e => {
    state.timePeriod = e.target.value;
    update();
  });

  document.getElementById('limit-n').addEventListener('input', e => {
    const n = parseInt(e.target.value, 10);
    if (n > 0) { state.limitN = n; update(); }
  });

  document.getElementById('limit-type').addEventListener('change', e => {
    state.limitType = e.target.value;
    update();
  });

  document.getElementById('display-order').addEventListener('change', e => {
    state.displayOrder = e.target.value;
    update();
  });

  document.getElementById('min-entries').addEventListener('input', e => {
    const n = parseInt(e.target.value, 10);
    if (n >= 1) { state.minEntries = n; update(); }
  });

  document.getElementById('min-meas-per-loc').addEventListener('input', e => {
    const n = parseInt(e.target.value, 10);
    if (n >= 1) { state.minMeasPerLoc = n; update(); }
  });

  function applyPointMode(val) {
    state.pointMode = val;
    document.querySelectorAll(POINT_MODE_SEL).forEach(r => { r.checked = r.value === val; });
    updateDotsNote();
    update();
    if (slots.length > 0) updateComparisonChart();
  }
  document.querySelectorAll(POINT_MODE_SEL).forEach(r => {
    r.addEventListener('change', e => { if (e.target.checked) applyPointMode(e.target.value); });
  });

  function applyShowMedian(val) {
    state.showMedian = val;
    document.getElementById('show-median').checked = val;
    document.getElementById('show-median-cmp').checked = val;
    update();
    if (slots.length > 0) updateComparisonChart();
  }
  document.getElementById('show-median').addEventListener('change', e => applyShowMedian(e.target.checked));
  document.getElementById('show-median-cmp').addEventListener('change', e => applyShowMedian(e.target.checked));

  document.getElementById('match-locations').addEventListener('change', e => {
    state.matchLocations = e.target.checked;
    if (slots.length > 0) updateComparisonChart();
  });

  document.getElementById('toggle-comparison').addEventListener('click', () => {
    const body = document.getElementById('comparison-body');
    const btn = document.getElementById('toggle-comparison');
    body.classList.toggle('hidden');
    btn.textContent = body.classList.contains('hidden') ? 'Show' : 'Hide';
  });

  document.getElementById('add-slot-btn').addEventListener('click', addSlot);
  document.getElementById('duplicate-slot-btn').addEventListener('click', duplicateLastSlot);

  document.querySelectorAll('input[name="main-chart-type"]').forEach(r =>
    r.addEventListener('change', e => { state.mainChartType = e.target.value; update(); })
  );
  document.querySelectorAll('input[name="iaqs-granularity"]').forEach(r =>
    r.addEventListener('change', e => { state.iaqsGranularity = e.target.value; update(); })
  );
  document.querySelectorAll('input[name="hist-mode"]').forEach(r =>
    r.addEventListener('change', e => {
      state.histMode = e.target.value;
      const binRow = document.getElementById('hist-bin-row');
      if (binRow) binRow.style.display = e.target.value === 'score' ? 'none' : '';
      update();
    })
  );
  document.querySelectorAll('input[name="hist-bin"]').forEach(r =>
    r.addEventListener('change', e => { state.histBinSize = +e.target.value; update(); })
  );
  document.getElementById('hist-pct').addEventListener('change', e => {
    state.histPct = e.target.checked; update();
  });
  document.getElementById('hist-split').addEventListener('change', e => {
    state.histSplit = e.target.checked; update();
  });
  updateDotsNote();
}

// ─── Init ────────────────────────────────────────────────────────────────────

async function init() {
  const loading = document.getElementById('an-loading');
  const errorEl = document.getElementById('an-error');
  const retryBtn = document.getElementById('an-retry-btn');

  initCollapsiblePanels();

  async function load() {
    loading.style.display = 'flex';
    errorEl.style.display = 'none';
    retryBtn.style.display = 'none';

    try {
      const raw = await fetchData(DATA_URL);

      // Pre-compute timestamp and local time parts for each record
      allRecords = raw.map(r => {
        const _ts = new Date(r.startOfMeasurement).getTime();
        let _localHour = null, _localDay = null, _localMonth = null;
        try {
          let tz = null;
          if (typeof tzlookup === 'function' && r.latitude != null && r.longitude != null) {
            try { tz = tzlookup(r.latitude, r.longitude); } catch { }
          }
          if (!tz && typeof COUNTRY_TIMEZONES !== 'undefined') {
            tz = COUNTRY_TIMEZONES[r.countryName] ?? null;
          }
          if (tz) {
            const p = getLocalDateParts(_ts, tz);
            _localHour = p.hour; _localDay = p.day; _localMonth = p.month;
          }
        } catch { /* unsupported timezone */ }
        return { ...r, _ts, _localHour, _localDay, _localMonth };
      });

      loading.style.display = 'none';

      initMainFilters();
      populateCountryDropdown(allRecords);
      populateLocTypeDropdown(allRecords);
      populateMainBrandDropdown(allRecords);
      initDateSlider();
      initTimeFilters();
      wireEvents();
      const urlState = deserializeAppState(location.hash);
      if (!urlState?.sl) { addSlot(); addSlot(); }
      if (urlState) applyURLState(urlState);
      update();

    } catch (err) {
      console.error(err);
      errorEl.textContent = `Failed to load data: ${err.message}`;
      errorEl.style.display = 'block';
      retryBtn.style.display = 'inline-block';
    }
  }

  retryBtn.addEventListener('click', load);
  await load();
}

document.addEventListener('DOMContentLoaded', init);
