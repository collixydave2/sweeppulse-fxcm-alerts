import WebSocket from 'ws';

export const INSTRUMENTS = {
  XAUUSD: {
    key: 'XAUUSD',
    displayName: 'Gold Spot — FXCM (FX:XAUUSD)',
    tvSymbol: 'FX:XAUUSD',
    fallbackTvSymbol: 'OANDA:XAUUSD',
    tvChartUrl: 'https://www.tradingview.com/chart/?symbol=FX%3AXAUUSD&interval=1',
    twelveDataSymbol: 'XAU/USD',
    yahooSymbol: 'GC=F',
    decimals: 2,
  },
  NAS100: {
    key: 'NAS100',
    displayName: 'Nasdaq 100 — FXCM (FX:NAS100)',
    tvSymbol: 'FX:NAS100',
    fallbackTvSymbol: 'OANDA:NAS100USD',
    tvChartUrl: 'https://www.tradingview.com/chart/?symbol=FX%3ANAS100&interval=1',
    twelveDataSymbol: 'QQQ',
    yahooSymbol: 'NQ=F',
    decimals: 2,
  },
};

function packTv(method, params) {
  const payload = JSON.stringify({ m: method, p: params });
  return `~m~${payload.length}~m~${payload}`;
}

function parseTvFrames(raw) {
  const frames = [];
  let idx = 0;
  while (idx < raw.length && raw.startsWith('~m~', idx)) {
    const lenEnd = raw.indexOf('~m~', idx + 3);
    if (lenEnd === -1) break;
    const len = Number(raw.slice(idx + 3, lenEnd));
    if (!Number.isFinite(len) || len < 0) break;
    const start = lenEnd + 3;
    frames.push(raw.slice(start, start + len));
    idx = start + len;
  }
  return frames;
}

/**
 * Fetches live 1m & 5m OHLCV bars for requested instrument keys via TradingView's
 * public WebSocket in parallel chart sessions on a single socket connection.
 */
export async function fetchTradingViewBars(symbolKeys, { bars1mCount = 300, bars5mCount = 240, ltfTf = '1', htfTf = '5', timeoutMs = 9000 } = {}) {
  const jobs = [];
  for (const key of symbolKeys) {
    const inst = INSTRUMENTS[key];
    if (!inst) continue;
    jobs.push({ cs: `cs_${key}_1`, key, tf: String(ltfTf), count: bars1mCount, tvSymbol: inst.tvSymbol });
    jobs.push({ cs: `cs_${key}_5`, key, tf: String(htfTf), count: bars5mCount, tvSymbol: inst.tvSymbol });
  }
  if (jobs.length === 0) return {};

  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://data.tradingview.com/socket.io/websocket', {
      headers: {
        Origin: 'https://www.tradingview.com',
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
      },
    });

    const collected = new Map();
    const errors = [];
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (err && collected.size === 0) {
        reject(err);
        return;
      }
      const out = {};
      for (const key of symbolKeys) {
        const b1 = collected.get(`cs_${key}_1`) || [];
        const b5 = collected.get(`cs_${key}_5`) || [];
        if (b1.length > 0 && b5.length > 0) {
          out[key] = {
            source: 'TradingView Live (FXCM)',
            bars1m: b1,
            bars5m: b5,
          };
        }
      }
      if (Object.keys(out).length === 0 && errors.length > 0) {
        reject(new Error(errors.join('; ')));
      } else {
        resolve(out);
      }
    };

    const timer = setTimeout(() => finish(new Error('TradingView WebSocket timeout')), timeoutMs);

    ws.on('open', () => {
      ws.send(packTv('set_auth_token', ['unauthorized_user_token']));
      for (const job of jobs) {
        ws.send(packTv('chart_create_session', [job.cs, '']));
        ws.send(packTv('resolve_symbol', [job.cs, 'sym', `={"symbol":"${job.tvSymbol}","adjustment":"splits"}`]));
        ws.send(packTv('create_series', [job.cs, 'sds', 's1', 'sym', job.tf, job.count]));
      }
    });

    ws.on('message', (buf) => {
      const raw = buf.toString();
      for (const frame of parseTvFrames(raw)) {
        if (frame.startsWith('~h~')) {
          ws.send(`~m~${frame.length}~m~${frame}`);
          continue;
        }
        let msg;
        try {
          msg = JSON.parse(frame);
        } catch {
          continue;
        }

        if (msg.m === 'timescale_update' || msg.m === 'du') {
          const cs = msg.p?.[0];
          const sds = msg.p?.[1]?.sds;
          const rawBars = sds?.s;
          if (!cs || !Array.isArray(rawBars) || rawBars.length === 0) continue;

          const existing = collected.get(cs) || [];
          const byTime = new Map(existing.map((b) => [b.time, b]));
          for (const item of rawBars) {
            const v = item?.v;
            if (!Array.isArray(v) || v.length < 5) continue;
            const bar = {
              time: Number(v[0]),
              open: Number(v[1]),
              high: Number(v[2]),
              low: Number(v[3]),
              close: Number(v[4]),
              volume: Number(v[5] || 0),
            };
            if (Number.isFinite(bar.time) && Number.isFinite(bar.close)) {
              byTime.set(bar.time, bar);
            }
          }
          const merged = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
          collected.set(cs, merged);

          const allReady = jobs.every((j) => (collected.get(j.cs)?.length || 0) >= 20);
          if (allReady) {
            // Brief 120ms wait to capture any trailing `du` live tick update on current bar
            setTimeout(() => finish(null), 120);
          }
        } else if (msg.m === 'symbol_error' || msg.m === 'series_error' || msg.m === 'critical_error') {
          errors.push(`${msg.m}: ${JSON.stringify(msg.p)}`);
        }
      }
    });

    ws.on('error', (err) => finish(err));
  });
}

/**
 * Optional backup via Twelve Data REST API if user provides a free API key.
 */
async function fetchTwelveDataSeries(symbol, interval, apiKey, outputsize = 240) {
  const url = new URL('https://api.twelvedata.com/time_series');
  url.searchParams.set('symbol', symbol);
  url.searchParams.set('interval', interval);
  url.searchParams.set('outputsize', String(outputsize));
  url.searchParams.set('order', 'ASC');
  url.searchParams.set('timezone', 'UTC');
  url.searchParams.set('apikey', apiKey);

  const res = await fetch(url.toString(), { signal: AbortSignal.timeout(7000) });
  if (!res.ok) throw new Error(`TwelveData HTTP ${res.status}`);
  const data = await res.json();
  if (data.status === 'error' || !Array.isArray(data.values)) {
    throw new Error(data.message || 'TwelveData invalid response');
  }
  return data.values.map((v) => ({
    time: Math.floor(Date.parse(v.datetime.replace(' ', 'T') + 'Z') / 1000),
    open: Number(v.open),
    high: Number(v.high),
    low: Number(v.low),
    close: Number(v.close),
    volume: Number(v.volume || 0),
  }));
}

/**
 * Splits a sorted bar series into confirmed closed bars and the currently forming bar.
 */
export function splitClosedAndLiveBars(bars, tfSeconds, nowSec = Math.floor(Date.now() / 1000)) {
  if (!Array.isArray(bars) || bars.length === 0) {
    return { closedBars: [], liveBar: null };
  }
  const last = bars[bars.length - 1];
  const isLastClosed = last.time + tfSeconds <= nowSec;
  if (isLastClosed) {
    return { closedBars: bars, liveBar: last };
  }
  return {
    closedBars: bars.slice(0, -1),
    liveBar: last,
  };
}

/**
 * Main multi-source market data loader.
 */
export async function loadMarketData(symbolKeys, { twelveDataApiKey = '', ltfMinutes = 1, htfMinutes = 5 } = {}) {
  const validKeys = symbolKeys.filter((k) => Boolean(INSTRUMENTS[k]));
  const ltfTf = String(Math.max(1, Number(ltfMinutes) || 1));
  const htfTf = String(Math.max(Number(ltfTf), Number(htfMinutes) || 5));
  let tvResult = {};
  let tvError = null;

  try {
    tvResult = await fetchTradingViewBars(validKeys, { ltfTf, htfTf });
  } catch (err) {
    tvError = err.message;
  }

  const out = { ...tvResult };
  const missing = validKeys.filter((k) => !out[k]);

  if (missing.length > 0 && twelveDataApiKey.trim()) {
    const tdInterval = (mins) => (mins >= 60 && mins % 60 === 0 ? `${mins / 60}h` : `${mins}min`);
    for (const key of missing) {
      const inst = INSTRUMENTS[key];
      try {
        const [bars1m, bars5m] = await Promise.all([
          fetchTwelveDataSeries(inst.twelveDataSymbol, tdInterval(Number(ltfTf)), twelveDataApiKey.trim(), 240),
          fetchTwelveDataSeries(inst.twelveDataSymbol, tdInterval(Number(htfTf)), twelveDataApiKey.trim(), 200),
        ]);
        out[key] = {
          source: 'Twelve Data Backup',
          bars1m,
          bars5m,
        };
      } catch (err) {
        console.warn(`TwelveData fallback failed for ${key}:`, err.message);
      }
    }
  }

  return { data: out, tvError };
}
