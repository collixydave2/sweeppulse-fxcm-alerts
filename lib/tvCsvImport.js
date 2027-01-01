function parseCsvTimestamp(raw) {
  const s = String(raw || '').trim().replace(/^"|"$/g, '');
  if (!s) return null;
  if (/^\d{9,14}(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
  }
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const withTz = /(Z|[+-]\d{2}:?\d{2})$/i.test(normalized) ? normalized : `${normalized}Z`;
  const ms = Date.parse(withTz);
  if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  const msRaw = Date.parse(s);
  return Number.isFinite(msRaw) ? Math.floor(msRaw / 1000) : null;
}

function splitCsvLine(line, delimiter) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function parseOhlcvCsv(csvText) {
  const lines = String(csvText || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    throw new Error('CSV must contain a header row and at least one OHLC candle row.');
  }

  const headerLine = lines[0];
  const delimiter = (headerLine.match(/\t/g)?.length || 0) > (headerLine.match(/,/g)?.length || 0)
    ? '\t'
    : ((headerLine.match(/;/g)?.length || 0) > (headerLine.match(/,/g)?.length || 0) ? ';' : ',');

  const headers = splitCsvLine(headerLine, delimiter).map((h) => h.replace(/^"|"$/g, '').trim().toLowerCase());
  const findCol = (names) => headers.findIndex((h) => names.some((n) => h === n || h.startsWith(`${n} `)));

  const timeIdx = findCol(['time', 'timestamp', 'datetime', 'unix']);
  const dateIdx = findCol(['date', '<date>']);
  const clockIdx = findCol(['time', '<time>']);
  const openIdx = findCol(['open', '<open>']);
  const highIdx = findCol(['high', '<high>']);
  const lowIdx = findCol(['low', '<low>']);
  const closeIdx = findCol(['close', '<close>']);
  const volIdx = findCol(['volume', 'vol', 'tickvol', '<tickvol>', '<vol>']);

  if (openIdx < 0 || highIdx < 0 || lowIdx < 0 || closeIdx < 0) {
    throw new Error('Could not find open, high, low, close columns in CSV header.');
  }
  if (timeIdx < 0 && dateIdx < 0) {
    throw new Error('Could not find a time/timestamp/date column in CSV header.');
  }

  const byTime = new Map();
  for (let i = 1; i < lines.length; i += 1) {
    const cols = splitCsvLine(lines[i], delimiter);
    if (cols.length < 5) continue;

    let time = null;
    if (dateIdx >= 0 && clockIdx >= 0 && dateIdx !== clockIdx) {
      time = parseCsvTimestamp(`${cols[dateIdx]} ${cols[clockIdx]}`);
    } else if (timeIdx >= 0) {
      time = parseCsvTimestamp(cols[timeIdx]);
    } else {
      time = parseCsvTimestamp(cols[dateIdx]);
    }

    const open = Number(cols[openIdx]);
    const high = Number(cols[highIdx]);
    const low = Number(cols[lowIdx]);
    const close = Number(cols[closeIdx]);
    const volume = volIdx >= 0 && Number.isFinite(Number(cols[volIdx])) ? Number(cols[volIdx]) : 0;

    if (!Number.isFinite(time) || !Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
      continue;
    }

    byTime.set(time, { time, open, high, low, close, volume });
  }

  const bars = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  if (!bars.length) {
    throw new Error('No valid OHLC rows were parsed from CSV.');
  }

  const diffs = [];
  for (let i = 1; i < Math.min(bars.length, 250); i += 1) {
    const d = bars[i].time - bars[i - 1].time;
    if (d >= 60 && d <= 86400) diffs.push(d);
  }
  const minDiff = diffs.length ? Math.min(...diffs) : 60;
  const detectedTimeframeMinutes = Math.max(1, Math.round(minDiff / 60));

  return { bars, detectedTimeframeMinutes };
}

export function aggregateOhlcvBars(bars, targetMinutes) {
  const stepSec = Math.max(1, Number(targetMinutes) || 1) * 60;
  const buckets = new Map();

  for (const bar of bars) {
    const bucketTime = Math.floor(bar.time / stepSec) * stepSec;
    const prev = buckets.get(bucketTime);
    if (!prev) {
      buckets.set(bucketTime, {
        time: bucketTime,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: Number(bar.volume || 0),
      });
    } else {
      if (bar.high > prev.high) prev.high = bar.high;
      if (bar.low < prev.low) prev.low = bar.low;
      prev.close = bar.close;
      prev.volume += Number(bar.volume || 0);
    }
  }

  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

export function mergeOhlcvBars(baseBars = [], incomingBars = []) {
  const map = new Map();
  for (const b of baseBars) {
    if (b && Number.isFinite(b.time)) map.set(b.time, b);
  }
  for (const b of incomingBars) {
    if (b && Number.isFinite(b.time)) map.set(b.time, b);
  }
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

export function buildPairBarsFromCsv({ csvText, pair, liveBars1m = [], liveBars5m = [] }) {
  const { bars: csvBars, detectedTimeframeMinutes } = parseOhlcvCsv(csvText);
  const ltfMin = Math.max(1, Number(pair?.ltfMinutes) || 1);
  const htfMin = Math.max(ltfMin, Number(pair?.htfMinutes) || 5);
  if (detectedTimeframeMinutes > ltfMin) {
    throw new Error(
      `CSV uses ${detectedTimeframeMinutes}m candles, but ${pair?.symbol || 'this pair'} needs ${ltfMin}m (or 1m) candles to replay CHoCH/50% intrabars.`
    );
  }
  const csvLtf = detectedTimeframeMinutes === ltfMin ? csvBars : aggregateOhlcvBars(csvBars, ltfMin);
  const csvHtf = detectedTimeframeMinutes === htfMin ? csvBars : aggregateOhlcvBars(csvBars, htfMin);
  return {
    csvBarsCount: csvBars.length,
    detectedTimeframeMinutes,
    bars1m: mergeOhlcvBars(csvLtf, liveBars1m),
    bars5m: mergeOhlcvBars(csvHtf, liveBars5m),
  };
}

