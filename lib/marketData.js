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
    defaultPointValue: 100,
  },
  XAGUSD: {
    key: 'XAGUSD',
    displayName: 'Silver Spot — FXCM (FX:XAGUSD)',
    tvSymbol: 'FX:XAGUSD',
    fallbackTvSymbol: 'OANDA:XAGUSD',
    tvChartUrl: 'https://www.tradingview.com/chart/?symbol=FX%3AXAGUSD&interval=1',
    twelveDataSymbol: 'XAG/USD',
    yahooSymbol: 'SI=F',
    decimals: 3,
    defaultPointValue: 100,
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
    defaultPointValue: 10,
  },
  BTCUSD: {
    key: 'BTCUSD',
    displayName: 'Bitcoin — Coinbase (COINBASE:BTCUSD)',
    tvSymbol: 'COINBASE:BTCUSD',
    fallbackTvSymbol: 'BITSTAMP:BTCUSD',
    tvChartUrl: 'https://www.tradingview.com/chart/?symbol=COINBASE%3ABTCUSD&interval=30',
    twelveDataSymbol: 'BTC/USD',
    yahooSymbol: 'BTC-USD',
    decimals: 2,
    defaultPointValue: 1,
  },
};

function guessDecimals(shortSym) {
  if (/JPY/.test(shortSym)) return 3;
  if (/XAG/.test(shortSym)) return 3;
  if (/^(EUR|GBP|AUD|NZD|USD)(USD|CAD|CHF|NZD|AUD|GBP)/.test(shortSym)) return 5;
  return 2;
}

function guessPointValue(shortSym) {
  if (/XAU/.test(shortSym)) return 100;
  if (/NAS|US100|USTEC/.test(shortSym)) return 10;
  if (/BTC/.test(shortSym)) return 1;
  return 100;
}

export function resolveInstrument(symbolInput, { ltfMinutes = 1 } = {}) {
  const raw = String(symbolInput || 'XAUUSD').trim().toUpperCase();
  const stripped = raw.includes(':') ? raw.split(':')[1] : raw;
  const presetCandidate = INSTRUMENTS[raw] || INSTRUMENTS[stripped];
  const hasExplicitExchange = raw.includes(':');
  const isDefaultFxInstrument = presetCandidate && presetCandidate.tvSymbol.startsWith('FX:') && raw === `FX:${stripped}`;
  const preset = presetCandidate && (!hasExplicitExchange || presetCandidate.tvSymbol === raw || isDefaultFxInstrument)
    ? presetCandidate
    : null;
  const tvInterval = Math.max(1, Number(ltfMinutes) || 1);

  if (preset) {
    return {
      ...preset,
      tvChartUrl: `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(preset.tvSymbol)}&interval=${tvInterval}`,
    };
  }

  const tvSymbol = raw.includes(':') ? raw : `FX:${raw}`;
  const shortSym = tvSymbol.split(':')[1] || raw;
  const twelveDataSymbol = /^[A-Z]{6}$/.test(shortSym) ? `${shortSym.slice(0, 3)}/${shortSym.slice(3)}` : shortSym;
  const keepScopedKey = hasExplicitExchange && presetCandidate && presetCandidate.tvSymbol !== tvSymbol;

  return {
    key: keepScopedKey ? tvSymbol : (stripped || raw),
    displayName: `${shortSym} — (${tvSymbol})`,
    tvSymbol,
    fallbackTvSymbol: tvSymbol,
    tvChartUrl: `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tvSymbol)}&interval=${tvInterval}`,
    twelveDataSymbol,
    yahooSymbol: shortSym,
    decimals: guessDecimals(shortSym),
    defaultPointValue: guessPointValue(shortSym),
  };
}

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
 * Fetches live LTF & HTF OHLCV bars for ONE single instrument on its own dedicated
 * TradingView WebSocket connection so pairs never starve, time out, or truncate each other.
 */
async function fetchPairTradingViewBars(entry, { bars1mCount = 300, bars5mCount = 240, paginatePages = 0, timeoutMs = 15000 } = {}) {
  const jobs = [
    { cs: 'cs_ltf', tf: entry.ltfTf, count: bars1mCount, tvSymbol: entry.inst.tvSymbol },
    { cs: 'cs_htf', tf: entry.htfTf, count: bars5mCount, tvSymbol: entry.inst.tvSymbol },
  ];

  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://data.tradingview.com/socket.io/websocket', {
      headers: {
        Origin: 'https://www.tradingview.com',
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
      },
    });

    const collected = new Map();
    const pagesDone = new Map();
    const lastSizeAtPage = new Map();
    const completedJobs = new Set();
    const errors = [];
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      const b1 = collected.get('cs_ltf') || [];
      const b5 = collected.get('cs_htf') || [];
      if (err && (b1.length === 0 || b5.length === 0)) {
        reject(err);
        return;
      }
      if (b1.length === 0 || b5.length === 0) {
        reject(new Error(errors.length ? errors.join('; ') : `No bars returned for ${entry.inst.tvSymbol}`));
        return;
      }
      resolve({
        source: entry.inst.tvSymbol.startsWith('COINBASE:')
          ? 'TradingView Live (Coinbase)'
          : (entry.inst.tvSymbol.startsWith('FX:') ? 'TradingView Live (FXCM)' : `TradingView Live (${entry.inst.tvSymbol})`),
        bars1m: b1,
        bars5m: b5,
        instrument: entry.inst,
      });
    };

    const timer = setTimeout(() => finish(new Error(`TradingView WebSocket timeout for ${entry.inst.tvSymbol}`)), timeoutMs);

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
          collected.set(cs, Array.from(byTime.values()).sort((a, b) => a.time - b.time));
        } else if (msg.m === 'series_completed') {
          const cs = msg.p?.[0];
          if (!cs || completedJobs.has(cs)) continue;
          if (paginatePages > 0) {
            const curLen = collected.get(cs)?.length || 0;
            const prevLen = lastSizeAtPage.get(cs) ?? -1;
            const donePages = pagesDone.get(cs) || 0;
            if (donePages < paginatePages && curLen > prevLen) {
              lastSizeAtPage.set(cs, curLen);
              pagesDone.set(cs, donePages + 1);
              ws.send(packTv('request_more_data', [cs, 'sds', 5000]));
              continue;
            }
          }
          completedJobs.add(cs);
          if (jobs.every((j) => completedJobs.has(j.cs))) {
            setTimeout(() => finish(null), 100);
          }
        } else if (msg.m === 'symbol_error' || msg.m === 'series_error' || msg.m === 'critical_error') {
          const cs = msg.p?.[0];
          if (cs) completedJobs.add(cs);
          errors.push(`${msg.m}: ${JSON.stringify(msg.p)}`);
          if (cs && jobs.every((j) => completedJobs.has(j.cs))) {
            finish(new Error(errors.join('; ')));
          }
        }
      }
    });

    ws.on('error', (err) => finish(err));
  });
}

/**
 * Fetches live LTF & HTF OHLCV bars for requested instrument specs by running each
 * pair independently on its own isolated WebSocket before combining results.
 */
export async function fetchTradingViewBars(symbolOrJobs, { bars1mCount = 300, bars5mCount = 240, ltfTf = '1', htfTf = '5', paginatePages = 0, timeoutMs = 15000, sequential = false } = {}) {
  const entries = (Array.isArray(symbolOrJobs) ? symbolOrJobs : []).map((item) => {
    if (typeof item === 'string') {
      const inst = resolveInstrument(item, { ltfMinutes: Number(ltfTf) || 1 });
      return {
        resultKey: item,
        inst,
        ltfTf: String(ltfTf),
        htfTf: String(htfTf),
      };
    }
    const inst = resolveInstrument(item.tvSymbol || item.symbol, { ltfMinutes: Number(item.ltfMinutes || ltfTf) || 1 });
    const pairLtf = String(Math.max(1, Number(item.ltfMinutes || ltfTf) || 1));
    const pairHtf = String(Math.max(Number(pairLtf), Number(item.htfMinutes || htfTf) || 5));
    return {
      resultKey: item.id || item.symbol,
      inst,
      ltfTf: pairLtf,
      htfTf: pairHtf,
    };
  });

  if (entries.length === 0) return {};

  const out = {};
  const errors = [];

  if (sequential) {
    for (const entry of entries) {
      try {
        out[entry.resultKey] = await fetchPairTradingViewBars(entry, { bars1mCount, bars5mCount, paginatePages, timeoutMs });
      } catch (err) {
        errors.push(`${entry.inst.tvSymbol}: ${err.message}`);
      }
    }
  } else {
    const settled = await Promise.allSettled(
      entries.map((entry) => fetchPairTradingViewBars(entry, { bars1mCount, bars5mCount, paginatePages, timeoutMs }))
    );
    settled.forEach((res, idx) => {
      const entry = entries[idx];
      if (res.status === 'fulfilled') {
        out[entry.resultKey] = res.value;
      } else {
        errors.push(`${entry.inst.tvSymbol}: ${res.reason?.message || res.reason}`);
      }
    });
  }

  if (Object.keys(out).length === 0 && errors.length > 0) {
    throw new Error(errors.join('; '));
  }
  return out;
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
export async function loadMarketData(
  symbolOrJobs,
  { twelveDataApiKey = '', ltfMinutes = 1, htfMinutes = 5, bars1mCount = 300, bars5mCount = 240, paginatePages = 0, timeoutMs = 15000, sequential = false } = {}
) {
  const specs = (Array.isArray(symbolOrJobs) ? symbolOrJobs : []).map((item) => {
    if (typeof item === 'string') {
      const ltfM = Math.max(1, Number(ltfMinutes) || 1);
      const htfM = Math.max(ltfM, Number(htfMinutes) || 5);
      return {
        resultKey: item,
        symbol: item,
        tvSymbol: resolveInstrument(item, { ltfMinutes: ltfM }).tvSymbol,
        ltfMinutes: ltfM,
        htfMinutes: htfM,
        inst: resolveInstrument(item, { ltfMinutes: ltfM }),
      };
    }
    const ltfM = Math.max(1, Number(item.ltfMinutes ?? ltfMinutes) || 1);
    const htfM = Math.max(ltfM, Number(item.htfMinutes ?? htfMinutes) || 5);
    const inst = resolveInstrument(item.tvSymbol || item.symbol, { ltfMinutes: ltfM });
    return {
      resultKey: item.id || item.symbol,
      id: item.id,
      symbol: item.symbol,
      tvSymbol: inst.tvSymbol,
      ltfMinutes: ltfM,
      htfMinutes: htfM,
      inst,
    };
  });

  let tvResult = {};
  let tvError = null;

  try {
    tvResult = await fetchTradingViewBars(specs, {
      bars1mCount,
      bars5mCount,
      paginatePages,
      timeoutMs,
      sequential,
      ltfTf: String(Math.max(1, Number(ltfMinutes) || 1)),
      htfTf: String(Math.max(1, Number(htfMinutes) || 5)),
    });
  } catch (err) {
    tvError = err.message;
  }

  const out = { ...tvResult };
  const missing = specs.filter((s) => !out[s.resultKey]);

  if (missing.length > 0 && twelveDataApiKey.trim()) {
    const tdInterval = (mins) => (mins >= 60 && mins % 60 === 0 ? `${mins / 60}h` : `${mins}min`);
    for (const s of missing) {
      try {
        const [bars1m, bars5m] = await Promise.all([
          fetchTwelveDataSeries(s.inst.twelveDataSymbol, tdInterval(s.ltfMinutes), twelveDataApiKey.trim(), 240),
          fetchTwelveDataSeries(s.inst.twelveDataSymbol, tdInterval(s.htfMinutes), twelveDataApiKey.trim(), 200),
        ]);
        out[s.resultKey] = {
          source: 'Twelve Data Backup',
          bars1m,
          bars5m,
          instrument: s.inst,
        };
      } catch (err) {
        console.warn(`TwelveData fallback failed for ${s.symbol}:`, err.message);
      }
    }
  }

  return { data: out, tvError };
}
