import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import express from 'express';
import { INSTRUMENTS, resolveInstrument, loadMarketData } from './lib/marketData.js';
import { evaluateSetup, buildPineHybridLtfBars } from './lib/scanner.js';
import { dispatchAlert } from './lib/notifier.js';
import { calculateLotSize } from './lib/lotCalculator.js';
import { buildPairBarsFromCsv } from './lib/tvCsvImport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.SWEEPPULSE_DATA_DIR
  ? path.resolve(process.env.SWEEPPULSE_DATA_DIR)
  : path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const INDEX_HTML_PATH = path.join(__dirname, 'public', 'index.html');

const app = express();
app.use((req, res, next) => {
  const limit = req.path === '/api/import-tv-csv' ? '15mb' : '1mb';
  return express.json({ limit })(req, res, next);
});
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

function parseBool(val, fallback) {
  if (val == null || val === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(val).trim().toLowerCase());
}

const DEFAULT_PAIR_PRESETS = [
  { id: 'pair1', symbol: 'XAUUSD', htfMinutes: 5, ltfMinutes: 1, htfPivotLen: 2, htfPoolSize: 6, ltfPivotLen: 6, targetRR: 10.0, pointValue: 100 },
  { id: 'pair2', symbol: 'XAGUSD', htfMinutes: 15, ltfMinutes: 1, htfPivotLen: 2, htfPoolSize: 6, ltfPivotLen: 6, targetRR: 10.0, pointValue: 100 },
  { id: 'pair3', symbol: 'NAS100', htfMinutes: 3, ltfMinutes: 1, htfPivotLen: 2, htfPoolSize: 6, ltfPivotLen: 6, targetRR: 10.0, pointValue: 10 },
  { id: 'pair4', symbol: 'BTCUSD', htfMinutes: 60, ltfMinutes: 30, htfPivotLen: 2, htfPoolSize: 6, ltfPivotLen: 6, targetRR: 10.0, pointValue: 1, singleActiveSetup: true },
];

function pairRulesSignature(p = {}) {
  return [
    String(p.symbol || '').trim().toUpperCase(),
    Number(p.htfMinutes || 5),
    Number(p.ltfMinutes || 1),
    Number(p.htfPivotLen || 2),
    Number(p.htfPoolSize || 6),
    Number(p.ltfPivotLen || 6),
    Number(p.maxChochWaitBars || 30),
    Number(p.maxEntryWaitBars || 45),
    Number(p.minSlAtrMult ?? 1.0),
    Number(p.beTriggerR ?? 1.5),
    Number(p.targetRR || 10.0),
    p.allowLongs !== false ? 1 : 0,
    p.allowShorts !== false ? 1 : 0,
    p.singleActiveSetup !== false ? 1 : 0,
    p.requireSweepCandleClose !== false ? 1 : 0,
  ].join('|');
}

const CURRENT_RULE_PRESET_VERSION = 2;

const PINE_PARITY_RULES = {
  htfPivotLen: 2,
  htfPoolSize: 6,
  ltfPivotLen: 6,
  maxChochWaitBars: 30,
  maxEntryWaitBars: 45,
  minSlAtrMult: 1.0,
  beTriggerR: 1.5,
  targetRR: 10.0,
  allowLongs: true,
  allowShorts: true,
  singleActiveSetup: true,
  requireSweepCandleClose: true,
};

function isLegacy3xRuleSet(p = {}) {
  const maxC = Number(p.maxChochWaitBars);
  const maxE = Number(p.maxEntryWaitBars);
  return maxE === 135 || maxE === 120 || (maxC === 90 && maxE >= 90);
}

function healLegacyPairConfig(rawPair = {}, idx = 0) {
  const preset = DEFAULT_PAIR_PRESETS[idx] || DEFAULT_PAIR_PRESETS[0];
  const symClean = String(rawPair.symbol || preset.symbol).trim().toUpperCase().replace(/^[A-Z0-9_]+:/, '');
  const canonicalBySym = {
    XAUUSD: { htfMinutes: 5, ltfMinutes: 1 },
    XAGUSD: { htfMinutes: 15, ltfMinutes: 1 },
    NAS100: { htfMinutes: 3, ltfMinutes: 1 },
    BTCUSD: { htfMinutes: 60, ltfMinutes: 30 },
  };
  const tfOverride = canonicalBySym[symClean] || null;
  return {
    ...rawPair,
    ...(tfOverride || {}),
    ...PINE_PARITY_RULES,
    rulePresetVersion: CURRENT_RULE_PRESET_VERSION,
  };
}

function sanitizePairConfig(incoming = {}, fallback = {}, idx = 0) {
  const preset = DEFAULT_PAIR_PRESETS[idx] || DEFAULT_PAIR_PRESETS[0];
  const defaultId = `pair${idx + 1}`;
  const rawSym = String(incoming.symbol ?? fallback.symbol ?? preset.symbol)
    .trim()
    .toUpperCase() || preset.symbol;
  const inst = resolveInstrument(rawSym);
  const htfMinutes = Math.max(1, Math.min(240, parseInt(incoming.htfMinutes ?? fallback.htfMinutes, 10) || preset.htfMinutes));
  const ltfMinutes = Math.max(1, Math.min(htfMinutes, Math.min(60, parseInt(incoming.ltfMinutes ?? fallback.ltfMinutes, 10) || preset.ltfMinutes)));
  return {
    id: String(incoming.id || fallback.id || defaultId),
    enabled: incoming.enabled !== undefined ? Boolean(incoming.enabled) : (fallback.enabled !== false),
    symbol: inst.key,
    tvSymbol: inst.tvSymbol,
    displayName: inst.displayName,
    decimals: inst.decimals,
    htfMinutes,
    ltfMinutes,
    htfPivotLen: Math.max(1, Math.min(15, parseInt(incoming.htfPivotLen ?? fallback.htfPivotLen, 10) || 2)),
    htfPoolSize: Math.max(1, Math.min(15, parseInt(incoming.htfPoolSize ?? fallback.htfPoolSize, 10) || 6)),
    ltfPivotLen: Math.max(1, Math.min(10, parseInt(incoming.ltfPivotLen ?? fallback.ltfPivotLen, 10) || 6)),
    maxChochWaitBars: Math.max(5, Math.min(120, parseInt(incoming.maxChochWaitBars ?? fallback.maxChochWaitBars, 10) || 30)),
    maxEntryWaitBars: Math.max(5, Math.min(240, parseInt(incoming.maxEntryWaitBars ?? fallback.maxEntryWaitBars, 10) || 45)),
    allowLongs: incoming.allowLongs !== undefined ? Boolean(incoming.allowLongs) : (fallback.allowLongs !== false),
    allowShorts: incoming.allowShorts !== undefined ? Boolean(incoming.allowShorts) : (fallback.allowShorts !== false),
    singleActiveSetup: incoming.singleActiveSetup !== undefined ? Boolean(incoming.singleActiveSetup) : (fallback.singleActiveSetup !== false),
    requireSweepCandleClose: incoming.requireSweepCandleClose !== undefined ? Boolean(incoming.requireSweepCandleClose) : (fallback.requireSweepCandleClose !== false),
    minSlAtrMult: Math.max(0, Math.min(5, Number(incoming.minSlAtrMult ?? fallback.minSlAtrMult ?? 1.0))),
    beTriggerR: Math.max(0, Math.min(5, Number(incoming.beTriggerR ?? fallback.beTriggerR ?? 1.5))),
    targetRR: Math.max(0.5, Math.min(50, Number(incoming.targetRR ?? fallback.targetRR ?? preset.targetRR))),
    riskUsd: Math.max(0, Number(incoming.riskUsd ?? fallback.riskUsd ?? preset.riskUsd ?? 100)),
    pointValue: Math.max(0.01, Number(incoming.pointValue ?? fallback.pointValue ?? preset.pointValue ?? inst.defaultPointValue ?? 100)),
    rulePresetVersion: Number(incoming.rulePresetVersion ?? fallback.rulePresetVersion ?? 0),
  };
}

function buildEnvConfig() {
  const rawSyms = (process.env.SYMBOLS || 'XAUUSD,XAGUSD,NAS100,BTCUSD')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const baseSyms = rawSyms.length ? rawSyms : ['XAUUSD', 'XAGUSD', 'NAS100', 'BTCUSD'];
  const hasV2EnvPreset = Number(process.env.ENV_RULE_PRESET_VERSION || 0) >= CURRENT_RULE_PRESET_VERSION;

  const base = {
    cronToken: (process.env.SCAN_SECRET || '').trim(),
    dashboardPin: (process.env.DASHBOARD_PIN || '').trim(),
    enabled: parseBool(process.env.SCANNER_ENABLED, true),
    symbols: baseSyms,
    htfMinutes: Math.max(1, Math.min(240, Number(process.env.HTF_MINUTES || 5))),
    ltfMinutes: Math.max(1, Math.min(60, Number(process.env.LTF_MINUTES || 1))),
    htfPivotLen: hasV2EnvPreset ? Number(process.env.HTF_PIVOT_LEN || 2) : 2,
    htfPoolSize: hasV2EnvPreset ? Number(process.env.HTF_POOL_SIZE || 6) : 6,
    ltfPivotLen: hasV2EnvPreset ? Number(process.env.LTF_PIVOT_LEN || 6) : 6,
    maxChochWaitBars: hasV2EnvPreset ? Number(process.env.MAX_CHOCH_WAIT_BARS || 30) : 30,
    maxEntryWaitBars: hasV2EnvPreset ? Number(process.env.MAX_ENTRY_WAIT_BARS || 45) : 45,
    allowLongs: hasV2EnvPreset ? parseBool(process.env.ALLOW_LONGS, true) : true,
    allowShorts: hasV2EnvPreset ? parseBool(process.env.ALLOW_SHORTS, true) : true,
    singleActiveSetup: hasV2EnvPreset ? parseBool(process.env.SINGLE_ACTIVE_SETUP, true) : true,
    requireSweepCandleClose: hasV2EnvPreset ? parseBool(process.env.REQUIRE_SWEEP_CANDLE_CLOSE, true) : true,
    minSlAtrMult: hasV2EnvPreset ? Number(process.env.MIN_SL_ATR_MULT ?? 1.0) : 1.0,
    beTriggerR: hasV2EnvPreset ? Number(process.env.BE_TRIGGER_R ?? 1.5) : 1.5,
    targetRR: hasV2EnvPreset ? Number(process.env.TARGET_RR || 10.0) : 10.0,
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

  let envPairs = null;
  if (process.env.PAIRS_JSON) {
    try {
      const parsed = JSON.parse(process.env.PAIRS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) envPairs = parsed;
    } catch {}
  }

  const pairConfigs = DEFAULT_PAIR_PRESETS.map((preset, idx) => {
    if (envPairs?.[idx]) {
      let envPair = { ...envPairs[idx] };
      if (Number(envPair.rulePresetVersion || 0) < CURRENT_RULE_PRESET_VERSION) {
        envPair = healLegacyPairConfig(envPair, idx);
      }
      if (
        idx === 3 &&
        Number(envPair.riskUsd) === 100 &&
        process.env.RISK_USD &&
        base.riskUsd > 0 &&
        base.riskUsd !== 100 &&
        Number(envPairs[0]?.riskUsd ?? base.riskUsd) === base.riskUsd
      ) {
        envPair.riskUsd = base.riskUsd;
      }
      return sanitizePairConfig(envPair, { ...base, ...preset, rulePresetVersion: CURRENT_RULE_PRESET_VERSION }, idx);
    }
    const sym = baseSyms[idx] || preset.symbol;
    const isLegacy2SymEnv = !envPairs && process.env.SYMBOLS && rawSyms.length <= 2 && idx >= 2;
    const defaultPv = sym.includes('NAS')
      ? base.nasContractValue
      : (sym.includes('BTC') ? 1 : (preset.pointValue ?? base.xauContractValue));
    return sanitizePairConfig(
      {
        id: preset.id,
        enabled: isLegacy2SymEnv ? false : true,
        symbol: sym,
        htfMinutes: idx === 0 && hasV2EnvPreset && process.env.HTF_MINUTES ? base.htfMinutes : preset.htfMinutes,
        ltfMinutes: idx === 0 && hasV2EnvPreset && process.env.LTF_MINUTES ? base.ltfMinutes : preset.ltfMinutes,
        targetRR: hasV2EnvPreset && process.env.TARGET_RR ? base.targetRR : preset.targetRR,
        pointValue: defaultPv,
        rulePresetVersion: CURRENT_RULE_PRESET_VERSION,
      },
      { ...base, ...preset, rulePresetVersion: CURRENT_RULE_PRESET_VERSION },
      idx
    );
  });

  return {
    ...base,
    pairConfigs,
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

  const hasEnvPairsJson = Boolean(process.env.PAIRS_JSON);
  let pairConfigs;
  if (hasEnvPairsJson && !saved.hasRuntimeSave) {
    pairConfigs = envCfg.pairConfigs;
  } else if (Array.isArray(savedCfg.pairConfigs) && savedCfg.pairConfigs.length >= 1) {
    pairConfigs = DEFAULT_PAIR_PRESETS.map((_, idx) =>
      sanitizePairConfig(savedCfg.pairConfigs[idx] || {}, envCfg.pairConfigs[idx], idx)
    );
  } else {
    const legacySyms = Array.isArray(savedCfg.symbols) && savedCfg.symbols.length ? savedCfg.symbols : envCfg.symbols;
    pairConfigs = DEFAULT_PAIR_PRESETS.map((_, idx) => {
      const preset = envCfg.pairConfigs[idx];
      const sym = legacySyms[idx] || preset.symbol;
      return sanitizePairConfig(
        {
          ...savedCfg,
          id: preset.id,
          enabled: idx < 2 ? (idx === 0 || legacySyms.length > 1 || preset.enabled) : preset.enabled,
          symbol: sym,
          htfMinutes: idx === 0 ? (savedCfg.htfMinutes ?? preset.htfMinutes) : preset.htfMinutes,
          ltfMinutes: idx < 2 ? (savedCfg.ltfMinutes ?? preset.ltfMinutes) : preset.ltfMinutes,
          targetRR: savedCfg.targetRR ?? preset.targetRR,
          pointValue: sym.includes('NAS')
            ? (savedCfg.nasContractValue ?? envCfg.nasContractValue)
            : (sym.includes('BTC') ? 1 : (savedCfg.xauContractValue ?? envCfg.xauContractValue)),
        },
        preset,
        idx
      );
    });
  }

  const config = {
    ...envCfg,
    ...savedCfg,
    dashboardPin: (process.env.DASHBOARD_PIN || savedCfg.dashboardPin || '').trim(),
    pairConfigs,
    channels: mergedChannels,
  };
  if (!config.cronToken) {
    config.cronToken = crypto.randomBytes(20).toString('hex');
  }

  const scannerStates = saved.scannerStates || {};
  for (const pair of pairConfigs) {
    if (!scannerStates[pair.id] && scannerStates[pair.symbol]) {
      scannerStates[pair.id] = { ...scannerStates[pair.symbol], pairId: pair.id };
      delete scannerStates[pair.symbol];
    }
  }

  let tradeHistory = Array.isArray(saved.tradeHistory) ? saved.tradeHistory : [];
  let lastBackfillCoverage = Array.isArray(saved.lastBackfillCoverage) ? saved.lastBackfillCoverage : [];
  if (!saved.nas3m1mMigratedV3) {
    for (let i = 0; i < pairConfigs.length; i++) {
      const p = pairConfigs[i];
      if (p?.symbol === 'NAS100' && p.htfMinutes === 15 && [1, 3].includes(p.ltfMinutes)) {
        pairConfigs[i] = sanitizePairConfig({ ...p, htfMinutes: 3, ltfMinutes: 1 }, p, i);
        delete scannerStates[p.id];
        tradeHistory = tradeHistory.filter((t) => t.pairId !== p.id);
        lastBackfillCoverage = lastBackfillCoverage.filter((c) => c.pairId !== p.id);
      }
    }
  }

  if (!saved.btcRiskAlignedV1 && pairConfigs[3]?.riskUsd === 100) {
    const r0 = Number(pairConfigs[0]?.riskUsd || 100);
    if (r0 > 0 && r0 !== 100 && Number(pairConfigs[1]?.riskUsd) === r0 && Number(pairConfigs[2]?.riskUsd) === r0) {
      pairConfigs[3] = sanitizePairConfig({ ...pairConfigs[3], riskUsd: r0 }, pairConfigs[3], 3);
    }
  }

  if (!saved.htfPivotTieMigratedV1) {
    for (const p of pairConfigs) {
      if (p?.symbol === 'NAS100') {
        delete scannerStates[p.id];
      }
    }
    tradeHistory = tradeHistory.filter((t) => t.fromCsv || (t.symbol !== 'NAS100' && t.pairId !== 'pair3'));
    lastBackfillCoverage = lastBackfillCoverage.filter((c) => c.symbol !== 'NAS100' && c.pairId !== 'pair3');
  }

  if (!saved.silver15m1mMigratedV1) {
    for (let i = 0; i < pairConfigs.length; i++) {
      const p = pairConfigs[i];
      if (p?.symbol === 'XAGUSD' && (Number(p.htfMinutes) !== 15 || Number(p.ltfMinutes) !== 1)) {
        pairConfigs[i] = sanitizePairConfig({ ...p, htfMinutes: 15, ltfMinutes: 1 }, p, i);
        delete scannerStates[p.id];
      }
    }
    const isStaleSilver = (x) =>
      (x?.symbol === 'XAGUSD' || x?.pairId === 'pair2') &&
      (Number(x.htfMinutes) !== 15 || Number(x.ltfMinutes) !== 1);
    if (tradeHistory.some((t) => !t.fromCsv && isStaleSilver(t))) {
      for (const p of pairConfigs) {
        if (p?.symbol === 'XAGUSD') delete scannerStates[p.id];
      }
    }
    tradeHistory = tradeHistory.filter((t) => t.fromCsv || !isStaleSilver(t));
    lastBackfillCoverage = lastBackfillCoverage.filter((c) => !isStaleSilver(c));
  }

  if (!saved.pineParityAllPairsV2) {
    for (let i = 0; i < pairConfigs.length; i++) {
      const p = pairConfigs[i];
      if (!p) continue;
      if (Number(p.rulePresetVersion || 0) < CURRENT_RULE_PRESET_VERSION) {
        const healed = sanitizePairConfig(healLegacyPairConfig(p, i), p, i);
        if (pairRulesSignature(healed) !== pairRulesSignature(p)) {
          delete scannerStates[p.id];
        }
        pairConfigs[i] = healed;
      }
    }
    const cleanSigMap = new Map(pairConfigs.map((p) => [p.id, pairRulesSignature(p)]));
    tradeHistory = tradeHistory.filter((t) => {
      if (t.fromCsv) return true;
      const expectedSig = cleanSigMap.get(t.pairId);
      if (!expectedSig) return true;
      return Boolean(t.rulesSignature && t.rulesSignature === expectedSig);
    });
    lastBackfillCoverage = lastBackfillCoverage.filter((c) => {
      const expectedSig = cleanSigMap.get(c.pairId);
      if (!expectedSig) return true;
      return Boolean(c.rulesSignature && c.rulesSignature === expectedSig);
    });
  }

  const pairMap = new Map(pairConfigs.map((p) => [p.id, p]));
  tradeHistory = tradeHistory.map((t) => {
    const p = pairMap.get(t.pairId);
    if (!p) return t;
    const riskUsd = Number(p.riskUsd ?? t.riskUsd ?? 100);
    const pnlUsd = Number((Number(t.rMultiple || 0) * riskUsd).toFixed(2));
    return { ...t, riskUsd, pnlUsd };
  });

  const store = {
    config,
    hasRuntimeSave: Boolean(saved.hasRuntimeSave),
    nas3m1mMigratedV3: true,
    silver15m1mMigratedV1: true,
    xauPineParityMigratedV1: true,
    pineParityAllPairsV2: true,
    btcRiskAlignedV1: true,
    htfPivotTieMigratedV1: true,
    lastCronScanAt: saved.lastCronScanAt || null,
    scannerStates,
    alerts: Array.isArray(saved.alerts) ? saved.alerts : [],
    deliveredAlertKeys: Array.isArray(saved.deliveredAlertKeys) ? saved.deliveredAlertKeys.slice(-500) : [],
    tradeHistory,
    lastBackfillCoverage,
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

function getEffectiveDashboardPin() {
  const envPin = (process.env.DASHBOARD_PIN || '').trim();
  if (envPin) return envPin;
  return (typeof store !== 'undefined' ? (store?.config?.dashboardPin || '').trim() : '');
}

function checkDashboardPin(req) {
  const pin = getEffectiveDashboardPin();
  if (!pin) return true;
  const supplied = req.headers['x-dashboard-pin'] || req.query.pin || '';
  return safeCompare(supplied, pin);
}

function sanitizeConfigForClient(cfg, unlocked) {
  const { dashboardPin: _omittedPin, ...safeCfg } = cfg || {};
  if (unlocked) return safeCfg;
  const ch = safeCfg.channels || {};
  return {
    ...safeCfg,
    cronToken: safeCfg.cronToken ? '********' : '',
    twelveDataApiKey: safeCfg.twelveDataApiKey ? '********' : '',
    channels: {
      ...ch,
      telegramBotToken: ch.telegramBotToken ? '********' : '',
      telegramChatId: ch.telegramChatId ? '********' : '',
      discordWebhookUrl: ch.discordWebhookUrl ? '********' : '',
      ntfyTopic: ch.ntfyTopic ? '********' : '',
      ntfyServer: ch.ntfyTopic ? '********' : '',
      emailTo: ch.emailTo ? '********' : '',
      resendApiKey: ch.resendApiKey ? '********' : '',
      smtpHost: '',
      smtpPort: 465,
      smtpUser: ch.smtpUser ? '********' : '',
      smtpPass: ch.smtpPass ? '********' : '',
    },
  };
}

function getRiskConfig(config = {}) {
  return {
    riskUsd: Number(config.riskUsd || 0),
    pointValue: config.pointValue != null ? Number(config.pointValue) : undefined,
    xauContractValue: Number(config.xauContractValue || 100),
    nasContractValue: Number(config.nasContractValue || 10),
    targetRR: Number(config.targetRR || 10.0),
  };
}

function computeAlertLotMeta(ev, riskConfig) {
  const slDist = ev.entry50 != null && ev.sweepExtreme != null
    ? Math.abs(Number(ev.entry50) - Number(ev.sweepExtreme))
    : null;
  const pointVal = riskConfig.pointValue != null
    ? Number(riskConfig.pointValue)
    : (String(ev.symbol).toUpperCase().includes('NAS') ? riskConfig.nasContractValue : riskConfig.xauContractValue);
  const calc = riskConfig.riskUsd > 0 && slDist > 0
    ? calculateLotSize({ riskUsd: riskConfig.riskUsd, slDistance: slDist, usdPerPointPerLot: pointVal })
    : null;
  return {
    slDistance: slDist != null ? Number(slDist.toFixed(4)) : null,
    suggestedLots: calc ? calc.lots : null,
  };
}

function appendClosedTradeToHistory(pair, ev, nowIso = new Date().toISOString(), { fromCsv = false } = {}) {
  if (!ev || (ev.eventType !== 'TP_HIT' && ev.eventType !== 'SL_HIT')) return false;
  const outcome = ev.eventType === 'TP_HIT' ? 'TP' : (ev.isBeStop ? 'BE' : 'SL');
  const rMultiple = outcome === 'TP' ? Number(pair.targetRR || 10) : (outcome === 'BE' ? 0 : -1);
  const riskUsd = Number(pair.riskUsd || 0);
  const pnlUsd = Number((rMultiple * riskUsd).toFixed(2));
  const filledAt = ev.tradeFillTime
    ? new Date(Number(ev.tradeFillTime) * 1000).toISOString()
    : nowIso;
  const closedAt = ev.barTime
    ? new Date(Number(ev.barTime) * 1000).toISOString()
    : nowIso;
  const tradeKey = `${pair.id}_${ev.direction}_${filledAt}_${ev.entry50}`;
  if (!Array.isArray(store.tradeHistory)) store.tradeHistory = [];
  if (store.tradeHistory.some((t) => t.tradeKey === tradeKey)) return false;

  store.tradeHistory.push({
    id: crypto.randomUUID(),
    tradeKey,
    pairId: pair.id,
    symbol: pair.symbol,
    tvSymbol: pair.tvSymbol,
    decimals: pair.decimals,
    htfMinutes: pair.htfMinutes,
    ltfMinutes: pair.ltfMinutes,
    direction: ev.direction,
    outcome,
    rMultiple,
    riskUsd,
    pnlUsd,
    fromCsv: Boolean(fromCsv),
    entry50: ev.entry50,
    stopLoss: ev.sweepExtreme,
    exitPrice: ev.exitPrice ?? ev.currentPrice,
    targetRR: pair.targetRR,
    rulesSignature: pairRulesSignature(pair),
    filledAt,
    closedAt,
  });
  return true;
}

function finalizeTradeHistoryOrder() {
  if (!Array.isArray(store.tradeHistory)) {
    store.tradeHistory = [];
    return;
  }
  store.tradeHistory.sort(
    (a, b) => new Date(b.filledAt || b.closedAt).getTime() - new Date(a.filledAt || a.closedAt).getTime()
  );
  if (store.tradeHistory.length > 2000) store.tradeHistory.length = 2000;
}

function recalcHistoryPnlForPairs() {
  if (!Array.isArray(store.tradeHistory)) return;
  const pairMap = new Map((store.config?.pairConfigs || []).map((p) => [p.id, p]));
  store.tradeHistory = store.tradeHistory.map((t) => {
    const p = pairMap.get(t.pairId);
    if (!p) return t;
    const riskUsd = Number(p.riskUsd ?? t.riskUsd ?? 100);
    const pnlUsd = Number((Number(t.rMultiple || 0) * riskUsd).toFixed(2));
    return { ...t, riskUsd, pnlUsd };
  });
}

let activeScanPromise = null;
let lastScanRunAtMs = 0;
let activeBackfillPromise = null;
let lastBackfillRunAtMs = 0;
let historyClearedManually = false;

async function runScanCycle() {
  const config = store.config;
  const activePairs = (Array.isArray(config.pairConfigs) && config.pairConfigs.length
    ? config.pairConfigs
    : buildEnvConfig().pairConfigs
  ).filter((p) => p.enabled !== false);

  const { data: marketMap, tvError } = await loadMarketData(activePairs, {
    twelveDataApiKey: config.twelveDataApiKey || '',
    bars1mCount: 1500,
    bars5mCount: 1500,
    timeoutMs: 18000,
    sequential: false,
  });

  const results = [];
  const emittedAlerts = [];

  for (const pair of activePairs) {
    const market = marketMap[pair.id];
    const prevState = store.scannerStates[pair.id] || null;

    if (!market) {
      results.push({ pairId: pair.id, symbol: pair.symbol, ok: false, error: tvError || 'Market data unavailable' });
      continue;
    }

    const evalLtfBars = buildPineHybridLtfBars(market.bars1m, market.bars5m);
    const { nextState, events, closedTrades = [] } = evaluateSetup({
      symbol: pair.symbol,
      bars1m: evalLtfBars,
      bars5m: market.bars5m,
      prevState,
      settings: pair,
      coldStartCatchupSec: prevState ? 0 : 300,
    });

    const pairRiskConfig = getRiskConfig({
      ...config,
      riskUsd: pair.riskUsd,
      pointValue: pair.pointValue,
      targetRR: pair.targetRR,
    });

    const nowIso = new Date().toISOString();
    store.scannerStates[pair.id] = {
      ...nextState,
      pairId: pair.id,
      symbol: pair.symbol,
      tvSymbol: pair.tvSymbol,
      displayName: pair.displayName,
      decimals: pair.decimals,
      htfMinutes: pair.htfMinutes,
      ltfMinutes: pair.ltfMinutes,
      targetRR: pair.targetRR,
      riskUsd: pair.riskUsd,
      pointValue: pair.pointValue,
      dataSource: market.source,
      updatedAt: nowIso,
    };

    if (prevState && prevState.lastProcessedBarTime > 0) {
      for (const ct of closedTrades) {
        if (Number(ct.barTime || 0) > Number(prevState.lastProcessedBarTime)) {
          appendClosedTradeToHistory(pair, ct, nowIso);
        }
      }
    }

    if (!Array.isArray(store.deliveredAlertKeys)) store.deliveredAlertKeys = [];
    const deliveredSet = new Set(store.deliveredAlertKeys);

    for (const ev of events) {
      const stableTimeKey = ev.tradeFillTime || ev.barTime || '';
      const alertKey = `${pair.id}_${ev.eventType}_${ev.direction}_${stableTimeKey}_${ev.entry50}`;
      if (deliveredSet.has(alertKey)) continue;
      deliveredSet.add(alertKey);
      store.deliveredAlertKeys.push(alertKey);
      if (store.deliveredAlertKeys.length > 500) {
        store.deliveredAlertKeys = store.deliveredAlertKeys.slice(-500);
      }

      const enrichedEv = {
        ...ev,
        pairId: pair.id,
        tvSymbol: pair.tvSymbol,
        decimals: pair.decimals,
        htfMinutes: pair.htfMinutes,
        ltfMinutes: pair.ltfMinutes,
        targetRR: pair.targetRR,
        beTriggerR: pair.beTriggerR,
      };
      const delivery = await dispatchAlert(config.channels || {}, enrichedEv, pairRiskConfig);
      const lotMeta = computeAlertLotMeta(enrichedEv, pairRiskConfig);
      const alertDoc = {
        id: crypto.randomUUID(),
        pairId: pair.id,
        symbol: enrichedEv.symbol,
        tvSymbol: pair.tvSymbol,
        decimals: pair.decimals,
        htfMinutes: pair.htfMinutes,
        ltfMinutes: pair.ltfMinutes,
        targetRR: pair.targetRR,
        beTriggerR: pair.beTriggerR,
        direction: enrichedEv.direction,
        eventType: enrichedEv.eventType,
        expireReason: enrichedEv.expireReason || null,
        isBeStop: Boolean(enrichedEv.isBeStop),
        exitPrice: enrichedEv.exitPrice ?? null,
        tradeTp: enrichedEv.tradeTp ?? null,
        entry50: enrichedEv.entry50,
        mssLine: enrichedEv.mssLine,
        sweepExtreme: enrichedEv.sweepExtreme,
        sweptLevel: enrichedEv.sweptLevel,
        currentPrice: enrichedEv.currentPrice,
        slDistance: lotMeta.slDistance,
        suggestedLots: (enrichedEv.eventType === 'SETUP_EXPIRED' || enrichedEv.eventType === 'SL_HIT' || enrichedEv.eventType === 'TP_HIT') ? null : lotMeta.suggestedLots,
        delivery,
        createdAt: nowIso,
      };
      store.alerts.unshift(alertDoc);
      if (store.alerts.length > 50) store.alerts.length = 50;
      emittedAlerts.push(alertDoc);

      appendClosedTradeToHistory(pair, enrichedEv, nowIso);
    }

    results.push({
      pairId: pair.id,
      symbol: pair.symbol,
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

  finalizeTradeHistoryOrder();
  saveStore(store);
  lastScanRunAtMs = Date.now();
  return { scannedAt: new Date().toISOString(), results, emittedAlerts };
}

async function ensureLiveScanSynced({ minIntervalMs = 30000, force = false } = {}) {
  const activePairs = (Array.isArray(store.config?.pairConfigs) && store.config.pairConfigs.length
    ? store.config.pairConfigs
    : buildEnvConfig().pairConfigs
  ).filter((p) => p.enabled !== false);
  const allHaveState = activePairs.length > 0 && activePairs.every((p) => Boolean(store.scannerStates?.[p.id]));
  if (!force && lastScanRunAtMs > 0 && (Date.now() - lastScanRunAtMs) < minIntervalMs && allHaveState) {
    return { cached: true, scannedAt: store.lastCronScanAt || null, results: [], emittedAlerts: [] };
  }
  if (!activeScanPromise) {
    activeScanPromise = runScanCycle().finally(() => {
      activeScanPromise = null;
    });
  }
  return activeScanPromise;
}

app.get(['/api/health', '/health'], (_req, res) => {
  res.json({ ok: true, service: 'SweepPulse', mode: 'standalone', lastCronScanAt: store.lastCronScanAt || null });
});

app.get('/api/pinescript', (_req, res) => {
  const pinePath = path.join(__dirname, 'tradingview', 'SweepPulse_5m_1m.pine');
  res.type('text/plain').send(fs.readFileSync(pinePath, 'utf8'));
});

app.get('/api/state', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const effectivePin = getEffectiveDashboardPin();
  const envPinSet = Boolean((process.env.DASHBOARD_PIN || '').trim());
  const requiresPin = Boolean(effectivePin);
  const unlocked = checkDashboardPin(req);
  const orderedStates = (store.config.pairConfigs || [])
    .map((p) => store.scannerStates[p.id])
    .filter(Boolean);
  res.json({
    requiresPin,
    unlocked,
    pinSource: envPinSet ? 'env' : (store.config?.dashboardPin ? 'runtime' : 'none'),
    hasRuntimeSave: Boolean(store.hasRuntimeSave),
    lastCronScanAt: store.lastCronScanAt || null,
    config: sanitizeConfigForClient(store.config, unlocked),
    scannerStates: orderedStates,
    alerts: store.alerts,
    tradeHistory: Array.isArray(store.tradeHistory) ? store.tradeHistory : [],
    backfillCoverage: Array.isArray(store.lastBackfillCoverage) ? store.lastBackfillCoverage : [],
  });
});

app.post('/api/security/pin', (req, res) => {
  if (!checkDashboardPin(req)) {
    return res.status(403).json({ error: 'Enter the current Admin PIN before changing protection.' });
  }
  if ((process.env.DASHBOARD_PIN || '').trim()) {
    return res.status(400).json({
      error: 'Admin PIN is locked by DASHBOARD_PIN in Render Environment Variables. Update or remove DASHBOARD_PIN in Render.',
    });
  }
  const newPin = String(req.body?.newPin ?? '').trim();
  if (!newPin) {
    store.config.dashboardPin = '';
    store.hasRuntimeSave = true;
    saveStore(store);
    return res.json({ ok: true, requiresPin: false, unlocked: true, pinSource: 'none' });
  }
  if (newPin.length < 4 || newPin.length > 64) {
    return res.status(400).json({ error: 'Admin PIN must be between 4 and 64 characters.' });
  }
  store.config.dashboardPin = newPin;
  store.hasRuntimeSave = true;
  saveStore(store);
  return res.json({ ok: true, requiresPin: true, unlocked: true, pinSource: 'runtime' });
});

async function runBackfillHistory({ force = false, minIntervalMs = 120000 } = {}) {
  const config = store.config;
  const activePairs = (Array.isArray(config.pairConfigs) && config.pairConfigs.length
    ? config.pairConfigs
    : buildEnvConfig().pairConfigs
  ).filter((p) => p.enabled !== false);

  if (force) {
    historyClearedManually = false;
  } else {
    if (historyClearedManually && (Date.now() - lastBackfillRunAtMs) < minIntervalMs) {
      return {
        ok: true,
        cached: true,
        added: 0,
        total: Array.isArray(store.tradeHistory) ? store.tradeHistory.length : 0,
        coverage: Array.isArray(store.lastBackfillCoverage) ? store.lastBackfillCoverage : [],
        tradeHistory: Array.isArray(store.tradeHistory) ? store.tradeHistory : [],
      };
    }
    const existingCov = Array.isArray(store.lastBackfillCoverage) ? store.lastBackfillCoverage : [];
    const allCoveredClean = activePairs.length > 0 && activePairs.every((p) => {
      const c = existingCov.find((x) => x.pairId === p.id);
      return c && c.ok && c.rulesSignature === pairRulesSignature(p);
    });
    if (allCoveredClean && lastBackfillRunAtMs > 0 && (Date.now() - lastBackfillRunAtMs) < minIntervalMs) {
      return {
        ok: true,
        cached: true,
        added: 0,
        total: Array.isArray(store.tradeHistory) ? store.tradeHistory.length : 0,
        coverage: existingCov,
        tradeHistory: Array.isArray(store.tradeHistory) ? store.tradeHistory : [],
      };
    }
  }

  if (activeBackfillPromise) {
    return activeBackfillPromise;
  }

  activeBackfillPromise = (async () => {
    const nowIso = new Date().toISOString();
    let added = 0;
    const coverage = [];

    for (const pair of activePairs) {
      let market = null;
      let pairError = null;
      try {
        const loaded = await loadMarketData([pair], {
          twelveDataApiKey: config.twelveDataApiKey || '',
          bars1mCount: 10000,
          bars5mCount: 10000,
          paginatePages: 4,
          timeoutMs: 25000,
          sequential: true,
        });
        market = loaded.data?.[pair.id] || null;
        pairError = loaded.tvError || null;
      } catch (err) {
        pairError = err.message;
      }

      if (!market) {
        coverage.push({
          pairId: pair.id,
          symbol: pair.symbol,
          tvSymbol: pair.tvSymbol,
          htfMinutes: pair.htfMinutes,
          ltfMinutes: pair.ltfMinutes,
          ok: false,
          error: pairError || 'Unavailable',
        });
        continue;
      }

      const evalLtfBars = buildPineHybridLtfBars(market.bars1m, market.bars5m);
      const { closedTrades = [] } = evaluateSetup({
        symbol: pair.symbol,
        bars1m: evalLtfBars,
        bars5m: market.bars5m,
        prevState: null,
        settings: pair,
      });

      const earliestEvalSec = evalLtfBars[0]?.time;
      const latestEvalSec = evalLtfBars.at(-1)?.time;
      const pairSig = pairRulesSignature(pair);
      const beforeKeys = new Set(
        (store.tradeHistory || []).filter((t) => t.pairId === pair.id).map((t) => t.tradeKey)
      );
      if (Array.isArray(store.tradeHistory) && earliestEvalSec && latestEvalSec) {
        store.tradeHistory = store.tradeHistory.filter((t) => {
          if (t.pairId !== pair.id) return true;
          if (
            !t.fromCsv &&
            (t.symbol !== pair.symbol ||
              Number(t.htfMinutes) !== Number(pair.htfMinutes) ||
              Number(t.ltfMinutes) !== Number(pair.ltfMinutes) ||
              (t.rulesSignature && t.rulesSignature !== pairSig))
          ) {
            return false;
          }
          const ms = Date.parse(t.filledAt || t.closedAt);
          if (!Number.isFinite(ms)) return true;
          const sec = Math.floor(ms / 1000);
          return sec < earliestEvalSec || sec > latestEvalSec;
        });
      }

      let pairNewlyAdded = 0;
      for (const ct of closedTrades) {
        if (appendClosedTradeToHistory(pair, ct, nowIso)) {
          const fillIso = ct.tradeFillTime ? new Date(Number(ct.tradeFillTime) * 1000).toISOString() : nowIso;
          const key = `${pair.id}_${ct.direction}_${fillIso}_${ct.entry50}`;
          if (!beforeKeys.has(key)) {
            added += 1;
            pairNewlyAdded += 1;
          }
        }
      }

      const ltfEarliestSec = market.bars1m?.[0]?.time;
      const latestSec = market.bars1m?.at(-1)?.time;
      const htfEarliestSec = market.bars5m?.[0]?.time;
      coverage.push({
        pairId: pair.id,
        symbol: pair.symbol,
        tvSymbol: pair.tvSymbol,
        htfMinutes: pair.htfMinutes,
        ltfMinutes: pair.ltfMinutes,
        rulesSignature: pairSig,
        ok: true,
        source: market.source || 'TradingView',
        bars: market.bars1m?.length || 0,
        htfBars: market.bars5m?.length || 0,
        earliestAt: earliestEvalSec ? new Date(earliestEvalSec * 1000).toISOString() : null,
        ltfEarliestAt: ltfEarliestSec ? new Date(ltfEarliestSec * 1000).toISOString() : null,
        latestAt: latestSec ? new Date(latestSec * 1000).toISOString() : null,
        htfEarliestAt: htfEarliestSec ? new Date(htfEarliestSec * 1000).toISOString() : null,
        foundClosed: closedTrades.length,
        added: pairNewlyAdded,
      });
    }

    recalcHistoryPnlForPairs();
    finalizeTradeHistoryOrder();
    store.lastBackfillCoverage = coverage;
    saveStore(store);
    lastBackfillRunAtMs = Date.now();
    return {
      ok: true,
      cached: false,
      added,
      total: store.tradeHistory.length,
      coverage,
      tradeHistory: store.tradeHistory,
    };
  })().finally(() => {
    activeBackfillPromise = null;
  });

  return activeBackfillPromise;
}

app.post('/api/auto-sync', async (_req, res) => {
  try {
    const liveRes = await ensureLiveScanSynced({ minIntervalMs: 30000, force: false });
    const backfillRes = await runBackfillHistory({ minIntervalMs: 120000, force: false });
    const orderedStates = (store.config.pairConfigs || [])
      .map((p) => store.scannerStates[p.id])
      .filter(Boolean);
    return res.json({
      ok: true,
      syncedAt: new Date().toISOString(),
      syncedLive: !liveRes?.cached,
      syncedBackfill: !backfillRes?.cached,
      lastCronScanAt: store.lastCronScanAt || null,
      scannerStates: orderedStates,
      alerts: store.alerts,
      tradeHistory: Array.isArray(store.tradeHistory) ? store.tradeHistory : [],
      backfillCoverage: Array.isArray(store.lastBackfillCoverage) ? store.lastBackfillCoverage : [],
    });
  } catch (err) {
    console.error('/api/auto-sync error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/backfill-history', async (req, res) => {
  if (!checkDashboardPin(req)) {
    return res.status(403).json({ error: 'Invalid Dashboard PIN' });
  }
  try {
    const result = await runBackfillHistory({ force: true });
    return res.json(result);
  } catch (err) {
    console.error('/api/backfill-history error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.delete('/api/trade-history', (req, res) => {
  if (!checkDashboardPin(req)) {
    return res.status(403).json({ error: 'Invalid Dashboard PIN' });
  }
  historyClearedManually = true;
  lastBackfillRunAtMs = Date.now();
  store.tradeHistory = [];
  store.lastBackfillCoverage = [];
  saveStore(store);
  return res.json({ ok: true, tradeHistory: [], coverage: [] });
});

app.post('/api/import-tv-csv', async (req, res) => {
  if (!checkDashboardPin(req)) {
    return res.status(403).json({ error: 'Invalid Dashboard PIN' });
  }
  try {
    const csvText = String(req.body?.csvText || '');
    if (!csvText.trim()) {
      return res.status(400).json({ error: 'CSV content is empty.' });
    }
    const pairs = Array.isArray(store.config.pairConfigs) && store.config.pairConfigs.length
      ? store.config.pairConfigs
      : buildEnvConfig().pairConfigs;
    const reqPairId = String(req.body?.pairId || '').trim();
    const reqSymbol = String(req.body?.symbol || '').trim().toUpperCase();
    const pair = pairs.find((p) => p.id === reqPairId)
      || (reqSymbol ? pairs.find((p) => p.symbol === reqSymbol) : null)
      || pairs[0];

    let liveMarket = null;
    try {
      const loaded = await loadMarketData([pair], {
        twelveDataApiKey: store.config.twelveDataApiKey || '',
        bars1mCount: 10000,
        bars5mCount: 10000,
        paginatePages: 4,
        timeoutMs: 15000,
        sequential: true,
      });
      liveMarket = loaded.data?.[pair.id] || null;
    } catch {}

    const { csvBarsCount, detectedTimeframeMinutes, bars1m, bars5m } = buildPairBarsFromCsv({
      csvText,
      pair,
      liveBars1m: liveMarket?.bars1m || [],
      liveBars5m: liveMarket?.bars5m || [],
    });

    const evalLtfBars = buildPineHybridLtfBars(bars1m, bars5m);
    const { closedTrades = [] } = evaluateSetup({
      symbol: pair.symbol,
      bars1m: evalLtfBars,
      bars5m,
      prevState: null,
      settings: pair,
    });

    const nowIso = new Date().toISOString();
    let pairAdded = 0;
    for (const ct of closedTrades) {
      if (appendClosedTradeToHistory(pair, ct, nowIso, { fromCsv: true })) {
        pairAdded += 1;
      }
    }
    finalizeTradeHistoryOrder();

    const earliestSec = evalLtfBars[0]?.time;
    const ltfEarliestSec = bars1m[0]?.time;
    const latestSec = bars1m.at(-1)?.time;
    const htfEarliestSec = bars5m[0]?.time;
    const covEntry = {
      pairId: pair.id,
      symbol: pair.symbol,
      tvSymbol: pair.tvSymbol,
      htfMinutes: pair.htfMinutes,
      ltfMinutes: pair.ltfMinutes,
      ok: true,
      source: liveMarket ? `CSV (${detectedTimeframeMinutes}m) + ${liveMarket.source}` : `CSV (${detectedTimeframeMinutes}m)`,
      bars: bars1m.length,
      htfBars: bars5m.length,
      earliestAt: earliestSec ? new Date(earliestSec * 1000).toISOString() : null,
      ltfEarliestAt: ltfEarliestSec ? new Date(ltfEarliestSec * 1000).toISOString() : null,
      latestAt: latestSec ? new Date(latestSec * 1000).toISOString() : null,
      htfEarliestAt: htfEarliestSec ? new Date(htfEarliestSec * 1000).toISOString() : null,
      foundClosed: closedTrades.length,
      added: pairAdded,
    };

    if (!Array.isArray(store.lastBackfillCoverage)) store.lastBackfillCoverage = [];
    const idx = store.lastBackfillCoverage.findIndex((c) => c.pairId === pair.id);
    if (idx >= 0) store.lastBackfillCoverage[idx] = covEntry;
    else store.lastBackfillCoverage.push(covEntry);

    saveStore(store);
    return res.json({
      ok: true,
      pairId: pair.id,
      symbol: pair.symbol,
      csvBarsCount,
      detectedTimeframeMinutes,
      totalBarsUsed: bars1m.length,
      foundClosed: closedTrades.length,
      added: pairAdded,
      total: store.tradeHistory.length,
      coverage: store.lastBackfillCoverage,
      tradeHistory: store.tradeHistory,
    });
  } catch (err) {
    console.error('/api/import-tv-csv error:', err);
    return res.status(400).json({ error: err.message });
  }
});

app.post('/api/config', (req, res) => {
  if (!checkDashboardPin(req)) {
    return res.status(403).json({ error: 'Invalid Dashboard PIN' });
  }
  const incoming = req.body || {};
  const prev = store.config;
  const keepIfMasked = (val, oldVal) => (val === '********' ? oldVal : String(val ?? oldVal ?? '').trim());

  const prevPairs = Array.isArray(prev.pairConfigs) && prev.pairConfigs.length === DEFAULT_PAIR_PRESETS.length
    ? prev.pairConfigs
    : buildEnvConfig().pairConfigs;

  let pairConfigs;
  if (Array.isArray(incoming.pairConfigs) && incoming.pairConfigs.length >= 1) {
    pairConfigs = DEFAULT_PAIR_PRESETS.map((_, idx) =>
      sanitizePairConfig(incoming.pairConfigs[idx] || {}, prevPairs[idx], idx)
    );
  } else {
    const symbolsIn = Array.isArray(incoming.symbols) && incoming.symbols.length
      ? incoming.symbols
      : prevPairs.map((p) => p.symbol);
    pairConfigs = DEFAULT_PAIR_PRESETS.map((_, idx) =>
      sanitizePairConfig(
        {
          ...incoming,
          id: `pair${idx + 1}`,
          enabled: idx === 0 || symbolsIn.length > idx,
          symbol: symbolsIn[idx] || prevPairs[idx].symbol,
        },
        prevPairs[idx],
        idx
      )
    );
  }

  const changedRulePairIds = new Set();
  for (let i = 0; i < pairConfigs.length; i++) {
    const oldP = prevPairs[i];
    const newP = pairConfigs[i];
    newP.rulePresetVersion = CURRENT_RULE_PRESET_VERSION;
    if (oldP && pairRulesSignature(oldP) !== pairRulesSignature(newP)) {
      delete store.scannerStates[newP.id];
      changedRulePairIds.add(newP.id);
    }
  }

  const chIn = incoming.channels || {};
  const chPrev = prev.channels || {};
  const p1 = pairConfigs[0];
  const xauPair = pairConfigs.find((p) => p.symbol.includes('XAU'));
  const nasPair = pairConfigs.find((p) => p.symbol.includes('NAS'));

  store.config = {
    cronToken: incoming.cronToken && incoming.cronToken !== '********' ? String(incoming.cronToken).trim() : prev.cronToken,
    dashboardPin: prev.dashboardPin || '',
    enabled: incoming.enabled !== undefined ? Boolean(incoming.enabled) : prev.enabled,
    pairConfigs,
    symbols: pairConfigs.filter((p) => p.enabled !== false).map((p) => p.symbol),
    htfMinutes: p1.htfMinutes,
    ltfMinutes: p1.ltfMinutes,
    htfPivotLen: p1.htfPivotLen,
    htfPoolSize: p1.htfPoolSize,
    ltfPivotLen: p1.ltfPivotLen,
    maxChochWaitBars: p1.maxChochWaitBars,
    maxEntryWaitBars: p1.maxEntryWaitBars,
    allowLongs: p1.allowLongs,
    allowShorts: p1.allowShorts,
    singleActiveSetup: p1.singleActiveSetup,
    requireSweepCandleClose: p1.requireSweepCandleClose,
    minSlAtrMult: p1.minSlAtrMult,
    beTriggerR: p1.beTriggerR,
    targetRR: p1.targetRR,
    twelveDataApiKey: keepIfMasked(incoming.twelveDataApiKey, prev.twelveDataApiKey),
    riskUsd: p1.riskUsd,
    xauContractValue: xauPair ? xauPair.pointValue : prev.xauContractValue,
    nasContractValue: nasPair ? nasPair.pointValue : prev.nasContractValue,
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
  if (Array.isArray(store.tradeHistory)) {
    const activePairMap = new Map(pairConfigs.map((p) => [p.id, p]));
    store.tradeHistory = store.tradeHistory.filter((t) => {
      const p = activePairMap.get(t.pairId);
      if (!p) return true;
      if (t.fromCsv) return true;
      if (changedRulePairIds.has(t.pairId)) return false;
      if (t.symbol !== p.symbol || Number(t.htfMinutes) !== Number(p.htfMinutes) || Number(t.ltfMinutes) !== Number(p.ltfMinutes)) {
        return false;
      }
      if (t.rulesSignature && t.rulesSignature !== pairRulesSignature(p)) {
        return false;
      }
      return true;
    });
  }
  if (Array.isArray(store.lastBackfillCoverage) && changedRulePairIds.size > 0) {
    store.lastBackfillCoverage = store.lastBackfillCoverage.filter((c) => !changedRulePairIds.has(c.pairId));
  }
  if (changedRulePairIds.size > 0) {
    lastBackfillRunAtMs = 0;
    lastScanRunAtMs = 0;
    historyClearedManually = false;
  }
  recalcHistoryPnlForPairs();
  saveStore(store);
  return res.json({
    ok: true,
    rulesChanged: changedRulePairIds.size > 0,
    config: sanitizeConfigForClient(store.config, true),
    tradeHistory: store.tradeHistory,
    backfillCoverage: store.lastBackfillCoverage || [],
  });
});

app.post('/api/scan-now', async (req, res) => {
  if (!checkDashboardPin(req)) {
    return res.status(403).json({ error: 'Invalid Dashboard PIN' });
  }
  try {
    const summary = await ensureLiveScanSynced({ force: true });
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
    const pairs = store.config.pairConfigs || [];
    const matchedPair = (req.body?.pairId && pairs.find((p) => p.id === req.body.pairId))
      || (req.body?.symbol && pairs.find((p) => p.symbol === String(req.body.symbol).toUpperCase()))
      || pairs[0];
    const rawSym = String(req.body?.symbol || matchedPair?.symbol || 'XAUUSD').toUpperCase();
    const inst = resolveInstrument(rawSym, { ltfMinutes: matchedPair?.ltfMinutes || 1 });
    const channels = req.body?.channels ? { ...store.config.channels, ...req.body.channels } : store.config.channels;
    const riskConfig = getRiskConfig({
      riskUsd: req.body?.riskUsd ?? matchedPair?.riskUsd ?? store.config.riskUsd ?? 100,
      pointValue: req.body?.pointValue ?? matchedPair?.pointValue ?? inst.defaultPointValue,
      targetRR: matchedPair?.targetRR ?? store.config.targetRR ?? 10.0,
    });

    const rawTestType = String(req.body?.testType || 'ENTRY').trim().toUpperCase();
    const isChochTest = rawTestType === 'CHOCH' || rawTestType === 'CHOCH_CONFIRMED' || rawTestType === 'SETUP';
    const isBeTest = rawTestType === 'BE' || rawTestType === 'BREAKEVEN' || rawTestType === 'BREAKEVEN_TRIGGERED';
    const isExpTest = rawTestType === 'EXPIRED' || rawTestType === 'SETUP_EXPIRED';
    const isSlTest = rawTestType === 'SL' || rawTestType === 'SL_HIT';
    const isTpTest = rawTestType === 'TP' || rawTestType === 'TP_HIT';
    const beTriggerR = Number(matchedPair?.beTriggerR ?? store.config.beTriggerR ?? 1.5);

    const sample = inst.key.includes('XAU')
      ? { entry50: 3558.50, mssLine: 3562.00, sweepExtreme: 3555.00, sweptLevel: 3556.20, currentPrice: 3562.40 }
      : inst.key.includes('XAG')
        ? { entry50: 42.185, mssLine: 42.260, sweepExtreme: 42.110, sweptLevel: 42.135, currentPrice: 42.275 }
        : inst.key.includes('NAS')
          ? { entry50: 27385.0, mssLine: 27410.0, sweepExtreme: 27360.0, sweptLevel: 27368.5, currentPrice: 27412.5 }
          : inst.key.includes('BTC')
            ? { entry50: 48862.34, mssLine: 49596.25, sweepExtreme: 48128.43, sweptLevel: 48250.00, currentPrice: 48963.25 }
            : { entry50: 1.0850, mssLine: 1.0860, sweepExtreme: 1.0840, sweptLevel: 1.0843, currentPrice: 1.0862 };

    const slDistSample = Math.abs(sample.entry50 - sample.sweepExtreme);
    const tpSample = Number((sample.entry50 + slDistSample * riskConfig.targetRR).toFixed(inst.decimals));
    if (isBeTest) {
      sample.currentPrice = Number((sample.entry50 + slDistSample * beTriggerR).toFixed(inst.decimals));
    } else if (isSlTest || isExpTest) {
      sample.currentPrice = Number((sample.sweepExtreme - slDistSample * 0.1).toFixed(inst.decimals));
    } else if (isTpTest) {
      sample.currentPrice = tpSample;
    }

    const eventType = isChochTest
      ? 'CHOCH_CONFIRMED'
      : (isBeTest ? 'BREAKEVEN_TRIGGERED' : (isSlTest ? 'SL_HIT' : (isTpTest ? 'TP_HIT' : (isExpTest ? 'SETUP_EXPIRED' : 'TEST'))));

    const testEvent = {
      pairId: matchedPair?.id || 'pair1',
      symbol: inst.key,
      tvSymbol: inst.tvSymbol,
      decimals: inst.decimals,
      htfMinutes: matchedPair?.htfMinutes ?? 5,
      ltfMinutes: matchedPair?.ltfMinutes ?? 1,
      targetRR: riskConfig.targetRR,
      beTriggerR,
      direction: 'LONG',
      eventType,
      isBeStop: false,
      exitPrice: isSlTest ? sample.sweepExtreme : (isTpTest ? tpSample : null),
      tradeTp: tpSample,
      expireReason: isExpTest ? 'INVALIDATED_BEFORE_FILL' : undefined,
      isTest: true,
      ...sample,
    };

    const delivery = await dispatchAlert(channels, testEvent, { ...riskConfig, beTriggerR });
    const lotMeta = computeAlertLotMeta(testEvent, riskConfig);
    const alertDoc = {
      id: crypto.randomUUID(),
      ...testEvent,
      slDistance: lotMeta.slDistance,
      suggestedLots: (isExpTest || isSlTest || isTpTest) ? null : lotMeta.suggestedLots,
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
    store.lastCronScanAt = new Date().toISOString();
    if (!store.config.enabled) {
      saveStore(store);
      return res.json({ ok: true, skipped: true, reason: 'Scanner paused', scannedAt: store.lastCronScanAt });
    }
    const summary = await runScanCycle();
    store.lastCronScanAt = summary.scannedAt;
    saveStore(store);
    if (req.query.verbose === '1') {
      return res.json(summary);
    }
    return res.json({
      ok: true,
      scannedAt: summary.scannedAt,
      pairs: (summary.results || []).map((r) => ({
        pairId: r.pairId,
        symbol: r.symbol,
        ok: r.ok,
        lastPrice: r.lastPrice,
        status: r.statusLabel,
        events: r.eventsCount,
        ...(r.error ? { error: r.error } : {}),
      })),
      alertsEmitted: (summary.emittedAlerts || []).length,
    });
  } catch (err) {
    console.error('/api/scan error:', err);
    return res.status(500).json({ error: err.message });
  }
}

app.get('/api/scan', handleCronScan);
app.post('/api/scan', handleCronScan);

let cachedIndexRaw = null;
let cachedIndexGzip = null;
let cachedIndexMtime = 0;

function getIndexPayloads() {
  const stat = fs.statSync(INDEX_HTML_PATH);
  if (!cachedIndexRaw || stat.mtimeMs !== cachedIndexMtime) {
    cachedIndexRaw = fs.readFileSync(INDEX_HTML_PATH);
    cachedIndexGzip = zlib.gzipSync(cachedIndexRaw, { level: 9 });
    cachedIndexMtime = stat.mtimeMs;
  }
  return { raw: cachedIndexRaw, gzip: cachedIndexGzip };
}

function serveDashboardOrMonitor(req, res) {
  if (req.query?.token || req.headers['x-cron-token']) {
    return handleCronScan(req, res);
  }
  if (req.method === 'HEAD') {
    return res.status(200).end();
  }
  const ua = String(req.headers['user-agent'] || '');
  const accept = String(req.headers['accept'] || '');
  const isCronOrMonitor = /cron-job|uptimerobot|pingdom|betterstack|freshping|statuscake|healthcheck|curl|wget|python-requests|go-http-client/i.test(ua)
    || !accept.includes('text/html');
  if (isCronOrMonitor) {
    return res.json({
      ok: true,
      service: 'SweepPulse',
      note: 'Point cron-job.org to /api/scan?token=YOUR_SCAN_SECRET to trigger 1-minute scans.',
    });
  }

  const { raw, gzip } = getIndexPayloads();
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  if (acceptEncoding.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    return res.send(gzip);
  }
  return res.send(raw);
}

app.get('*', serveDashboardOrMonitor);

const port = Number(process.env.PORT || 8080);
app.listen(port, '0.0.0.0', () => {
  console.log(`SweepPulse listening on port ${port}`);
});
