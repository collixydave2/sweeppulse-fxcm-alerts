import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { INSTRUMENTS, loadMarketData } from './lib/marketData.js';
import { evaluateSetup } from './lib/scanner.js';
import { dispatchAlert } from './lib/notifier.js';
import { calculateLotSize } from './lib/lotCalculator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function parseBool(val, fallback) {
  if (val == null || val === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(val).trim().toLowerCase());
}

function buildEnvConfig() {
  const rawSyms = (process.env.SYMBOLS || 'XAUUSD,NAS100')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => Boolean(INSTRUMENTS[s]));

  return {
    cronToken: (process.env.SCAN_SECRET || '').trim(),
    enabled: parseBool(process.env.SCANNER_ENABLED, true),
    symbols: rawSyms.length ? rawSyms : ['XAUUSD', 'NAS100'],
    htfMinutes: Math.max(1, Math.min(240, Number(process.env.HTF_MINUTES || 5))),
    ltfMinutes: Math.max(1, Math.min(60, Number(process.env.LTF_MINUTES || 1))),
    htfPivotLen: Number(process.env.HTF_PIVOT_LEN || 2),
    ltfPivotLen: Number(process.env.LTF_PIVOT_LEN || 6),
    maxChochWaitBars: Number(process.env.MAX_CHOCH_WAIT_BARS || 30),
    maxEntryWaitBars: Number(process.env.MAX_ENTRY_WAIT_BARS || 45),
    allowLongs: parseBool(process.env.ALLOW_LONGS, true),
    allowShorts: parseBool(process.env.ALLOW_SHORTS, true),
    singleActiveSetup: parseBool(process.env.SINGLE_ACTIVE_SETUP, true),
    requireSweepCandleClose: parseBool(process.env.REQUIRE_SWEEP_CANDLE_CLOSE, true),
    minSlAtrMult: Number(process.env.MIN_SL_ATR_MULT ?? 1.0),
    beTriggerR: Number(process.env.BE_TRIGGER_R ?? 1.5),
    targetRR: Number(process.env.TARGET_RR || 5.0),
    twelveDataApiKey: (process.env.TWELVE_DATA_API_KEY || '').trim(),
    riskUsd: Number(process.env.RISK_USD || 100),
    xauContractValue: Number(process.env.XAU_CONTRACT_VALUE || 100),
    nasContractValue: Number(process.env.NAS_CONTRACT_VALUE || 10),
    channels: {
      telegramEnabled: parseBool(process.env.TELEGRAM_ENABLED, false),
      telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
      telegramChatId: (process.env.TELEGRAM_CHAT_ID || '').trim(),
      discordEnabled: parseBool(process.env.DISCORD_ENABLED, false),
      discordWebhookUrl: (process.env.DISCORD_WEBHOOK_URL || '').trim(),
      ntfyEnabled: parseBool(process.env.NTFY_ENABLED, false),
      ntfyTopic: (process.env.NTFY_TOPIC || '').trim(),
      ntfyServer: (process.env.NTFY_SERVER || 'https://ntfy.sh').trim(),
      emailEnabled: parseBool(process.env.EMAIL_ENABLED, false),
      emailTo: (process.env.EMAIL_TO || '').trim(),
      resendApiKey: (process.env.RESEND_API_KEY || '').trim(),
      smtpHost: (process.env.SMTP_HOST || 'smtp.gmail.com').trim(),
      smtpPort: Number(process.env.SMTP_PORT || 465),
      smtpUser: (process.env.SMTP_USER || '').trim(),
      smtpPass: (process.env.SMTP_PASS || '').trim(),
    },
  };
}

function loadStore() {
  const envCfg = buildEnvConfig();
  let saved = {};
  try {
    if (fs.existsSync(STATE_FILE)) {
      saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch (err) {
    console.warn('Could not read state.json, starting fresh:', err.message);
  }

  const savedCfg = saved.config || {};
  const mergedChannels = { ...envCfg.channels };
  for (const [k, v] of Object.entries(savedCfg.channels || {})) {
    if (v !== undefined && v !== '') mergedChannels[k] = v;
  }

  const config = {
    ...envCfg,
    ...savedCfg,
    channels: mergedChannels,
  };
  if (!config.cronToken) {
    config.cronToken = crypto.randomBytes(20).toString('hex');
  }

  const store = {
    config,
    hasRuntimeSave: Boolean(saved.hasRuntimeSave),
    scannerStates: saved.scannerStates || {},
    alerts: Array.isArray(saved.alerts) ? saved.alerts : [],
  };
  saveStore(store);
  return store;
}

function saveStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(store, null, 2));
}

let store = loadStore();

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function checkDashboardPin(req) {
  const pin = (process.env.DASHBOARD_PIN || '').trim();
  if (!pin) return true;
  const supplied = req.headers['x-dashboard-pin'] || req.query.pin || '';
  return safeCompare(supplied, pin);
}

function sanitizeConfigForClient(cfg, unlocked) {
  if (unlocked) return cfg;
  return {
    ...cfg,
    cronToken: cfg.cronToken ? '********' : '',
    twelveDataApiKey: cfg.twelveDataApiKey ? '********' : '',
    channels: {
      ...cfg.channels,
      telegramBotToken: cfg.channels.telegramBotToken ? '********' : '',
      discordWebhookUrl: cfg.channels.discordWebhookUrl ? '********' : '',
      resendApiKey: cfg.channels.resendApiKey ? '********' : '',
      smtpPass: cfg.channels.smtpPass ? '********' : '',
    },
  };
}

function getRiskConfig(config = {}) {
  return {
    riskUsd: Number(config.riskUsd || 0),
    xauContractValue: Number(config.xauContractValue || 100),
    nasContractValue: Number(config.nasContractValue || 10),
    targetRR: Number(config.targetRR || 5.0),
  };
}

function computeAlertLotMeta(ev, riskConfig) {
  const slDist = ev.entry50 != null && ev.sweepExtreme != null
    ? Math.abs(Number(ev.entry50) - Number(ev.sweepExtreme))
    : null;
  const pointVal = ev.symbol === 'NAS100' ? riskConfig.nasContractValue : riskConfig.xauContractValue;
  const calc = riskConfig.riskUsd > 0 && slDist > 0
    ? calculateLotSize({ riskUsd: riskConfig.riskUsd, slDistance: slDist, usdPerPointPerLot: pointVal })
    : null;
  return {
    slDistance: slDist != null ? Number(slDist.toFixed(4)) : null,
    suggestedLots: calc ? calc.lots : null,
  };
}

async function runScanCycle() {
  const config = store.config;
  const symbols = Array.isArray(config.symbols) && config.symbols.length
    ? config.symbols.filter((s) => Boolean(INSTRUMENTS[s]))
    : ['XAUUSD', 'NAS100'];

  const { data: marketMap, tvError } = await loadMarketData(symbols, {
    twelveDataApiKey: config.twelveDataApiKey || '',
    ltfMinutes: config.ltfMinutes ?? 1,
    htfMinutes: config.htfMinutes ?? 5,
  });

  const riskConfig = getRiskConfig(config);
  const results = [];
  const emittedAlerts = [];

  for (const symbol of symbols) {
    const market = marketMap[symbol];
    const prevState = store.scannerStates[symbol] || null;

    if (!market) {
      results.push({ symbol, ok: false, error: tvError || 'Market data unavailable' });
      continue;
    }

    const { nextState, events } = evaluateSetup({
      symbol,
      bars1m: market.bars1m,
      bars5m: market.bars5m,
      prevState,
      settings: config,
    });

    const nowIso = new Date().toISOString();
    store.scannerStates[symbol] = {
      ...nextState,
      symbol,
      dataSource: market.source,
      updatedAt: nowIso,
    };

    for (const ev of events) {
      const delivery = await dispatchAlert(config.channels || {}, ev, riskConfig);
      const lotMeta = computeAlertLotMeta(ev, riskConfig);
      const alertDoc = {
        id: crypto.randomUUID(),
        symbol: ev.symbol,
        direction: ev.direction,
        eventType: ev.eventType,
        expireReason: ev.expireReason || null,
        entry50: ev.entry50,
        mssLine: ev.mssLine,
        sweepExtreme: ev.sweepExtreme,
        sweptLevel: ev.sweptLevel,
        currentPrice: ev.currentPrice,
        slDistance: lotMeta.slDistance,
        suggestedLots: ev.eventType === 'SETUP_EXPIRED' ? null : lotMeta.suggestedLots,
        delivery,
        createdAt: nowIso,
      };
      store.alerts.unshift(alertDoc);
      if (store.alerts.length > 50) store.alerts.length = 50;
      emittedAlerts.push(alertDoc);
    }

    results.push({
      symbol,
      ok: true,
      dataSource: market.source,
      lastPrice: nextState.lastPrice,
      statusLabel: nextState.statusLabel,
      active5mHigh: nextState.active5mHigh,
      active5mLow: nextState.active5mLow,
      bullWait50: nextState.bullWait50,
      bullEntry50: nextState.bullEntry50,
      bullStop50: nextState.bullStop50,
      bearWait50: nextState.bearWait50,
      bearEntry50: nextState.bearEntry50,
      bearStop50: nextState.bearStop50,
      eventsCount: events.length,
    });
  }

  saveStore(store);
  return { scannedAt: new Date().toISOString(), results, emittedAlerts };
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'SweepPulse', mode: 'standalone' });
});

app.get('/api/pinescript', (_req, res) => {
  const pinePath = path.join(__dirname, 'tradingview', 'SweepPulse_5m_1m.pine');
  res.type('text/plain').send(fs.readFileSync(pinePath, 'utf8'));
});

app.get('/api/state', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const requiresPin = Boolean((process.env.DASHBOARD_PIN || '').trim());
  const unlocked = checkDashboardPin(req);
  res.json({
    requiresPin,
    unlocked,
    hasRuntimeSave: Boolean(store.hasRuntimeSave),
    config: sanitizeConfigForClient(store.config, unlocked),
    scannerStates: Object.values(store.scannerStates),
    alerts: store.alerts,
  });
});

app.post('/api/config', (req, res) => {
  if (!checkDashboardPin(req)) {
    return res.status(403).json({ error: 'Invalid Dashboard PIN' });
  }
  const incoming = req.body || {};
  const prev = store.config;
  const keepIfMasked = (val, oldVal) => (val === '********' ? oldVal : String(val ?? oldVal ?? '').trim());

  const symbols = Array.isArray(incoming.symbols) && incoming.symbols.length
    ? incoming.symbols.filter((s) => Boolean(INSTRUMENTS[s]))
    : prev.symbols;

  const chIn = incoming.channels || {};
  const chPrev = prev.channels || {};

  store.config = {
    cronToken: incoming.cronToken && incoming.cronToken !== '********' ? String(incoming.cronToken).trim() : prev.cronToken,
    enabled: incoming.enabled !== undefined ? Boolean(incoming.enabled) : prev.enabled,
    symbols: symbols.length ? symbols : ['XAUUSD', 'NAS100'],
    htfMinutes: Math.max(1, Math.min(240, parseInt(incoming.htfMinutes ?? prev.htfMinutes, 10) || 5)),
    ltfMinutes: Math.max(
      1,
      Math.min(
        Math.max(1, Math.min(240, parseInt(incoming.htfMinutes ?? prev.htfMinutes, 10) || 5)),
        Math.min(60, parseInt(incoming.ltfMinutes ?? prev.ltfMinutes, 10) || 1)
      )
    ),
    htfPivotLen: Math.max(1, Math.min(15, parseInt(incoming.htfPivotLen ?? prev.htfPivotLen, 10) || 2)),
    ltfPivotLen: Math.max(1, Math.min(10, parseInt(incoming.ltfPivotLen ?? prev.ltfPivotLen, 10) || 6)),
    maxChochWaitBars: Math.max(5, Math.min(120, parseInt(incoming.maxChochWaitBars ?? prev.maxChochWaitBars, 10) || 30)),
    maxEntryWaitBars: Math.max(5, Math.min(240, parseInt(incoming.maxEntryWaitBars ?? prev.maxEntryWaitBars, 10) || 45)),
    allowLongs: incoming.allowLongs !== undefined ? Boolean(incoming.allowLongs) : prev.allowLongs,
    allowShorts: incoming.allowShorts !== undefined ? Boolean(incoming.allowShorts) : prev.allowShorts,
    singleActiveSetup: incoming.singleActiveSetup !== undefined ? Boolean(incoming.singleActiveSetup) : prev.singleActiveSetup,
    requireSweepCandleClose: incoming.requireSweepCandleClose !== undefined ? Boolean(incoming.requireSweepCandleClose) : prev.requireSweepCandleClose,
    minSlAtrMult: Math.max(0, Math.min(5, Number(incoming.minSlAtrMult ?? prev.minSlAtrMult ?? 1.0))),
    beTriggerR: Math.max(0, Math.min(5, Number(incoming.beTriggerR ?? prev.beTriggerR ?? 1.5))),
    targetRR: Math.max(0.5, Math.min(50, Number(incoming.targetRR ?? prev.targetRR ?? 5.0))),
    twelveDataApiKey: keepIfMasked(incoming.twelveDataApiKey, prev.twelveDataApiKey),
    riskUsd: Math.max(0, Number(incoming.riskUsd ?? prev.riskUsd ?? 100)),
    xauContractValue: Math.max(0.01, Number(incoming.xauContractValue ?? prev.xauContractValue ?? 100)),
    nasContractValue: Math.max(0.01, Number(incoming.nasContractValue ?? prev.nasContractValue ?? 10)),
    channels: {
      telegramEnabled: chIn.telegramEnabled !== undefined ? Boolean(chIn.telegramEnabled) : chPrev.telegramEnabled,
      telegramBotToken: keepIfMasked(chIn.telegramBotToken, chPrev.telegramBotToken),
      telegramChatId: String(chIn.telegramChatId ?? chPrev.telegramChatId ?? '').trim(),
      discordEnabled: chIn.discordEnabled !== undefined ? Boolean(chIn.discordEnabled) : chPrev.discordEnabled,
      discordWebhookUrl: keepIfMasked(chIn.discordWebhookUrl, chPrev.discordWebhookUrl),
      ntfyEnabled: chIn.ntfyEnabled !== undefined ? Boolean(chIn.ntfyEnabled) : chPrev.ntfyEnabled,
      ntfyTopic: String(chIn.ntfyTopic ?? chPrev.ntfyTopic ?? '').trim(),
      ntfyServer: String(chIn.ntfyServer ?? chPrev.ntfyServer ?? 'https://ntfy.sh').trim() || 'https://ntfy.sh',
      emailEnabled: chIn.emailEnabled !== undefined ? Boolean(chIn.emailEnabled) : chPrev.emailEnabled,
      emailTo: String(chIn.emailTo ?? chPrev.emailTo ?? '').trim(),
      resendApiKey: keepIfMasked(chIn.resendApiKey, chPrev.resendApiKey),
      smtpHost: String(chIn.smtpHost ?? chPrev.smtpHost ?? 'smtp.gmail.com').trim(),
      smtpPort: Number(chIn.smtpPort ?? chPrev.smtpPort ?? 465),
      smtpUser: String(chIn.smtpUser ?? chPrev.smtpUser ?? '').trim(),
      smtpPass: keepIfMasked(chIn.smtpPass, chPrev.smtpPass),
    },
    updatedAt: new Date().toISOString(),
  };

  store.hasRuntimeSave = true;
  saveStore(store);
  return res.json({ ok: true, config: store.config });
});

app.post('/api/scan-now', async (req, res) => {
  if (!checkDashboardPin(req)) {
    return res.status(403).json({ error: 'Invalid Dashboard PIN' });
  }
  try {
    const summary = await runScanCycle();
    return res.json(summary);
  } catch (err) {
    console.error('/api/scan-now error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/test-alert', async (req, res) => {
  if (!checkDashboardPin(req)) {
    return res.status(403).json({ error: 'Invalid Dashboard PIN' });
  }
  try {
    const symbol = req.body?.symbol && INSTRUMENTS[req.body.symbol] ? req.body.symbol : 'XAUUSD';
    const channels = req.body?.channels ? { ...store.config.channels, ...req.body.channels } : store.config.channels;
    const riskConfig = getRiskConfig({
      riskUsd: req.body?.riskUsd ?? store.config.riskUsd ?? 100,
      xauContractValue: req.body?.xauContractValue ?? store.config.xauContractValue ?? 100,
      nasContractValue: req.body?.nasContractValue ?? store.config.nasContractValue ?? 1,
    });

    const testEvent = {
      symbol,
      direction: 'LONG',
      eventType: 'TEST',
      entry50: symbol === 'XAUUSD' ? 3558.50 : 27385.0,
      mssLine: symbol === 'XAUUSD' ? 3562.00 : 27410.0,
      sweepExtreme: symbol === 'XAUUSD' ? 3555.00 : 27360.0,
      sweptLevel: symbol === 'XAUUSD' ? 3556.20 : 27368.5,
      currentPrice: symbol === 'XAUUSD' ? 3562.40 : 27412.5,
    };

    const delivery = await dispatchAlert(channels, testEvent, riskConfig);
    const lotMeta = computeAlertLotMeta(testEvent, riskConfig);
    const alertDoc = {
      id: crypto.randomUUID(),
      ...testEvent,
      slDistance: lotMeta.slDistance,
      suggestedLots: lotMeta.suggestedLots,
      delivery,
      createdAt: new Date().toISOString(),
    };
    store.alerts.unshift(alertDoc);
    if (store.alerts.length > 50) store.alerts.length = 50;
    saveStore(store);

    return res.json({ id: alertDoc.id, delivery, alert: alertDoc });
  } catch (err) {
    console.error('/api/test-alert error:', err);
    return res.status(500).json({ error: err.message });
  }
});

async function handleCronScan(req, res) {
  try {
    const token = String(req.query.token || req.headers['x-cron-token'] || req.body?.token || '').trim();
    if (!token || !safeCompare(token, store.config.cronToken)) {
      return res.status(403).json({ error: 'Invalid or missing cron token' });
    }
    if (!store.config.enabled) {
      return res.json({ skipped: true, reason: 'Scanner paused' });
    }
    const summary = await runScanCycle();
    return res.json(summary);
  } catch (err) {
    console.error('/api/scan error:', err);
    return res.status(500).json({ error: err.message });
  }
}

app.get('/api/scan', handleCronScan);
app.post('/api/scan', handleCronScan);

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const port = Number(process.env.PORT || 8080);
app.listen(port, '0.0.0.0', () => {
  console.log(`SweepPulse listening on port ${port}`);
});
