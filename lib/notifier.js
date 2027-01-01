import nodemailer from 'nodemailer';
import { resolveInstrument } from './marketData.js';
import { calculateLotSize } from './lotCalculator.js';

function fmtPrice(symbol, val, decimalsOverride = null) {
  if (val == null || !Number.isFinite(Number(val))) return '-';
  const dec = decimalsOverride ?? resolveInstrument(symbol).decimals ?? 2;
  return Number(val).toFixed(dec);
}

function getAssetLabel(symbol) {
  const clean = String(symbol || '').trim().toUpperCase().replace(/^[A-Z0-9_]+:/, '');
  if (clean.includes('XAU')) return 'GOLD';
  if (clean.includes('XAG')) return 'SILVER';
  if (clean.includes('NAS') || clean.includes('US100') || clean.includes('USTEC')) return 'NAS100';
  if (clean.includes('BTC')) return 'BTC';
  return clean || 'ASSET';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatUsd(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '-';
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2).replace(/\.00$/, '')}`;
}

function formatRR(rr) {
  const n = Number(rr);
  if (!Number.isFinite(n) || n <= 0) return '1:10';
  return `1:${Number.isInteger(n) ? n : Number(n.toFixed(2))}`;
}

export function buildAlertContent(alert, riskConfig = {}) {
  const ltfMin = Math.max(1, Number(alert.ltfMinutes || 1));
  const htfMin = Math.max(ltfMin, Number(alert.htfMinutes || 5));
  const ltfUpper = `${ltfMin}M`;
  const htfUpper = `${htfMin}M`;
  const inst = resolveInstrument(alert.tvSymbol || alert.symbol, { ltfMinutes: ltfMin });
  const dec = inst.decimals ?? 2;
  const isLong = alert.direction === 'LONG';
  const sideLabel = isLong ? 'BUY' : 'SELL';
  const assetLabel = getAssetLabel(alert.symbol || inst.key);
  const symClean = String(alert.symbol || inst.key).trim().toUpperCase().replace(/^[A-Z0-9_]+:/, '');

  const isExpired = alert.eventType === 'SETUP_EXPIRED';
  const isBreakeven = alert.eventType === 'BREAKEVEN_TRIGGERED';
  const isSlHit = alert.eventType === 'SL_HIT';
  const isTpHit = alert.eventType === 'TP_HIT';
  const isOutcome = isSlHit || isTpHit;
  const hideStructure = isExpired || isOutcome;
  const isTest = Boolean(alert.isTest) || alert.eventType === 'TEST';
  const beTriggerR = Number(alert.beTriggerR ?? riskConfig.beTriggerR ?? 1.5);
  const reasonText = alert.expireReason === 'INVALIDATED_BEFORE_FILL'
    ? 'SL Hit Before 50% Fill'
    : 'Max Wait Bars Elapsed Before 50% Fill';

  const entryStr = fmtPrice(alert.symbol, alert.entry50, dec);
  const mssStr = fmtPrice(alert.symbol, alert.mssLine, dec);
  const slStr = fmtPrice(alert.symbol, alert.sweepExtreme, dec);
  const sweptStr = fmtPrice(alert.symbol, alert.sweptLevel, dec);
  const priceStr = fmtPrice(alert.symbol, alert.currentPrice, dec);

  const slDist = (alert.entry50 != null && alert.sweepExtreme != null)
    ? Math.abs(Number(alert.entry50) - Number(alert.sweepExtreme))
    : null;

  const defaultPointVal = riskConfig.pointValue != null
    ? Number(riskConfig.pointValue)
    : (String(alert.symbol).toUpperCase().includes('NAS')
      ? Number(riskConfig.nasContractValue || 10)
      : Number(riskConfig.xauContractValue || inst.defaultPointValue || 100));
  const targetRR = Number(alert.targetRR || riskConfig.targetRR || 10.0);
  const rrLabel = formatRR(targetRR);
  const rrNumStr = Number.isInteger(targetRR) ? String(targetRR) : String(Number(targetRR.toFixed(2)));

  let headline;
  let stageSubtitle;
  if (alert.eventType === 'CHOCH_CONFIRMED') {
    headline = `${isLong ? '⚡' : '🔻'} ${assetLabel} ${sideLabel} SETUP | ${symClean}`;
    stageSubtitle = `50% Limit Ready • ${htfUpper}/${ltfUpper}`;
  } else if (isBreakeven) {
    headline = `🛡️ MOVE SL TO BREAKEVEN | ${symClean}`;
    stageSubtitle = `${assetLabel} ${sideLabel} Hit +${beTriggerR}R — Protect Position (${htfUpper}/${ltfUpper})`;
  } else if (isSlHit) {
    headline = alert.isBeStop ? `🛡️ BREAKEVEN STOP HIT | ${symClean}` : `🛑 STOP LOSS HIT | ${symClean}`;
    stageSubtitle = alert.isBeStop
      ? `${assetLabel} ${sideLabel} Closed at 0R Entry (${htfUpper}/${ltfUpper})`
      : `${assetLabel} ${sideLabel} Closed at -1R (${htfUpper}/${ltfUpper})`;
  } else if (isTpHit) {
    headline = `✅ TAKE PROFIT HIT | ${symClean}`;
    stageSubtitle = `${assetLabel} ${sideLabel} Hit +${rrNumStr}R Target (${htfUpper}/${ltfUpper})`;
  } else if (isExpired) {
    headline = `⏰ ${assetLabel} ${sideLabel} EXPIRED | ${symClean}`;
    stageSubtitle = `Setup Expired — Cancel Limit • ${htfUpper}/${ltfUpper}`;
  } else {
    headline = `${isLong ? '⚡' : '🔻'} ${assetLabel} ${sideLabel} ALERT | ${symClean}`;
    stageSubtitle = isTest ? `Test Signal • ${htfUpper}/${ltfUpper}` : `50% Entry Tapped • ${htfUpper}/${ltfUpper}`;
  }
  if (isTest && !headline.startsWith('🧪')) {
    headline = `🧪 TEST — ${headline}`;
  }

  const tpPrice = (!isExpired && alert.tradeTp != null)
    ? Number(alert.tradeTp)
    : ((!isExpired && alert.entry50 != null && slDist != null && slDist > 0)
      ? (isLong ? Number(alert.entry50) + slDist * targetRR : Number(alert.entry50) - slDist * targetRR)
      : null);
  const tpStr = tpPrice != null ? fmtPrice(alert.symbol, tpPrice, dec) : '-';

  const beTriggerPrice = (isBreakeven && alert.entry50 != null && slDist != null && slDist > 0)
    ? (isLong ? Number(alert.entry50) + slDist * beTriggerR : Number(alert.entry50) - slDist * beTriggerR)
    : null;
  const beTriggerPriceStr = beTriggerPrice != null ? fmtPrice(alert.symbol, beTriggerPrice, dec) : null;

  const lotCalc = (!isExpired && riskConfig.riskUsd > 0 && slDist > 0)
    ? calculateLotSize({ riskUsd: riskConfig.riskUsd, slDistance: slDist, usdPerPointPerLot: defaultPointVal })
    : null;
  const lotSizeStr = lotCalc ? lotCalc.lots.toFixed(2) : null;
  const riskAmountStr = lotCalc
    ? formatUsd(lotCalc.actualRiskUsd)
    : (riskConfig.riskUsd > 0 ? formatUsd(riskConfig.riskUsd) : null);
  const profitAmountStr = lotCalc
    ? formatUsd(lotCalc.actualRiskUsd * targetRR)
    : (riskConfig.riskUsd > 0 ? formatUsd(riskConfig.riskUsd * targetRR) : null);

  const divider = '━━━━━━━━━━━━━━━━━━';
  const primaryTitle = isExpired
    ? 'CANCELLED SETUP'
    : (isOutcome ? 'TRADE OUTCOME' : (isBreakeven ? 'ACTION REQUIRED' : 'TRADE DETAILS'));

  const tradeRows = isExpired
    ? [
        { label: 'Cancelled Limit', value: entryStr },
        { label: 'Stop Loss Ref', value: slStr },
        { label: 'Status', value: reasonText },
      ]
    : (isSlHit
      ? (alert.isBeStop
        ? [
            { label: 'Exit Price', value: `${entryStr} (Entry / 0R)` },
            { label: 'Original SL', value: slStr },
            { label: 'Result', value: '0R (Break-Even)' },
          ]
        : [
            { label: 'Entry', value: entryStr },
            { label: 'SL Hit', value: slStr },
            { label: 'Result', value: riskAmountStr ? `-1R (-${riskAmountStr})` : '-1R' },
          ])
      : (isTpHit
        ? [
            { label: 'Entry', value: entryStr },
            { label: 'TP Hit', value: tpStr },
            { label: 'Result', value: profitAmountStr ? `+${rrNumStr}R (+${profitAmountStr})` : `+${rrNumStr}R (${rrLabel})` },
          ]
        : (isBreakeven
          ? [
              { label: 'Move Stop Loss To', value: `${entryStr} (Entry / 0R)` },
              { label: 'Previous SL', value: slStr },
              { label: 'Trigger Hit', value: beTriggerPriceStr ? `+${beTriggerR}R (${beTriggerPriceStr})` : `+${beTriggerR}R` },
              ...(tpPrice != null ? [{ label: 'Take Profit', value: tpStr }] : []),
            ]
          : [
              { label: 'Entry', value: entryStr },
              { label: 'Stop Loss', value: slStr },
              ...(tpPrice != null ? [{ label: 'Take Profit', value: tpStr }] : []),
            ])));

  const structureRows = [
    { label: `${htfUpper} Liquidity Sweep`, value: sweptStr },
    { label: `${ltfUpper} MSS / CHoCH`, value: mssStr },
    ...(priceStr !== '-' ? [{ label: 'Current Price', value: priceStr }] : []),
  ];

  const riskRows = hideStructure
    ? []
    : (isBreakeven
      ? [
          { label: 'Target R:R', value: rrLabel },
          ...(lotSizeStr ? [{ label: 'Lot Size', value: lotSizeStr }] : []),
          ...(riskAmountStr ? [{ label: 'Risk Protected', value: riskAmountStr }] : []),
        ]
      : [
          { label: 'Risk-to-Reward', value: rrLabel },
          ...(lotSizeStr ? [{ label: 'Lot Size', value: lotSizeStr }] : []),
          ...(riskAmountStr ? [{ label: 'Risk Amount', value: riskAmountStr }] : []),
        ]);

  const textLines = isBreakeven
    ? [
        headline,
        stageSubtitle,
        '',
        divider,
        '',
        `🔗 OPEN LIVE CHART: ${inst.tvChartUrl}`,
      ]
    : [
        headline,
        stageSubtitle,
        '',
        divider,
        '',
        primaryTitle,
        ...tradeRows.map((r) => `• ${r.label}: ${r.value}`),
        ...(!hideStructure ? [
          '',
          'MARKET STRUCTURE',
          ...structureRows.map((r) => `• ${r.label}: ${r.value}`),
        ] : []),
        ...(riskRows.length ? [
          '',
          'RISK MANAGEMENT',
          ...riskRows.map((r) => `• ${r.label}: ${r.value}`),
        ] : []),
        '',
        divider,
        '',
        `🔗 OPEN LIVE CHART: ${inst.tvChartUrl}`,
      ];
  const textBody = textLines.join('\n');

  const tgLines = isBreakeven
    ? [
        `<b>${escapeHtml(headline)}</b>`,
        `<i>${escapeHtml(stageSubtitle)}</i>`,
        '',
        divider,
        '',
        `🔗 <a href="${escapeHtml(inst.tvChartUrl)}">OPEN LIVE CHART</a>`,
      ]
    : [
        `<b>${escapeHtml(headline)}</b>`,
        `<i>${escapeHtml(stageSubtitle)}</i>`,
        '',
        divider,
        '',
        `<b>${primaryTitle}</b>`,
        ...tradeRows.map((r) => `• ${escapeHtml(r.label)}: <b>${escapeHtml(r.value)}</b>`),
        ...(!hideStructure ? [
          '',
          '<b>MARKET STRUCTURE</b>',
          ...structureRows.map((r) => `• ${escapeHtml(r.label)}: <b>${escapeHtml(r.value)}</b>`),
        ] : []),
        ...(riskRows.length ? [
          '',
          '<b>RISK MANAGEMENT</b>',
          ...riskRows.map((r) => `• ${escapeHtml(r.label)}: <b>${escapeHtml(r.value)}</b>`),
        ] : []),
        '',
        divider,
        '',
        `🔗 <a href="${escapeHtml(inst.tvChartUrl)}">OPEN LIVE CHART</a>`,
      ];
  const telegramHtmlBody = tgLines.join('\n');

  const dcLines = isBreakeven
    ? [
        `*${stageSubtitle}*`,
        '',
        divider,
        '',
        `🔗 **[OPEN LIVE CHART](${inst.tvChartUrl})**`,
      ]
    : [
        `*${stageSubtitle}*`,
        '',
        divider,
        '',
        `**${primaryTitle}**`,
        ...tradeRows.map((r) => `• ${r.label}: **${r.value}**`),
        ...(!hideStructure ? [
          '',
          '**MARKET STRUCTURE**',
          ...structureRows.map((r) => `• ${r.label}: **${r.value}**`),
        ] : []),
        ...(riskRows.length ? [
          '',
          '**RISK MANAGEMENT**',
          ...riskRows.map((r) => `• ${r.label}: **${r.value}**`),
        ] : []),
        '',
        divider,
        '',
        `🔗 **[OPEN LIVE CHART](${inst.tvChartUrl})**`,
      ];
  const discordDescription = dcLines.join('\n');

  const htmlTitleColor = (isExpired || (isSlHit && alert.isBeStop))
    ? '#94a3b8'
    : (isSlHit ? '#ef4444' : (isTpHit ? '#10b981' : (isBreakeven ? '#38bdf8' : (isLong ? '#10b981' : '#ef4444'))));
  const renderHtmlRows = (rows, highlightFirst = false) => rows.map((r, i) => (
    `<tr><td style="padding:5px 0;color:#94a3b8;">${escapeHtml(r.label)}</td><td style="padding:5px 0;text-align:right;font-weight:700;color:${highlightFirst && i === 0 ? '#f59e0b' : '#f8fafc'};">${escapeHtml(r.value)}</td></tr>`
  )).join('');

  const htmlBody = isBreakeven
    ? `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:22px;background:#0f172a;color:#e2e8f0;border-radius:14px;border:1px solid #1e293b;">
        <h2 style="margin:0 0 4px;color:${htmlTitleColor};font-size:18px;">${escapeHtml(headline)}</h2>
        <p style="margin:0 0 14px;color:#94a3b8;font-size:12px;">${escapeHtml(stageSubtitle)}</p>
        <hr style="border:0;border-top:1px solid #334155;margin:14px 0;" />
        <p style="margin:0;">
          <a href="${escapeHtml(inst.tvChartUrl)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;font-size:13px;">🔗 OPEN LIVE CHART</a>
        </p>
      </div>
    `
    : `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:22px;background:#0f172a;color:#e2e8f0;border-radius:14px;border:1px solid #1e293b;">
        <h2 style="margin:0 0 4px;color:${htmlTitleColor};font-size:18px;">${escapeHtml(headline)}</h2>
        <p style="margin:0 0 14px;color:#94a3b8;font-size:12px;">${escapeHtml(stageSubtitle)}</p>
        <hr style="border:0;border-top:1px solid #334155;margin:12px 0;" />
        <p style="margin:10px 0 6px;font-size:11px;letter-spacing:0.08em;color:#38bdf8;font-weight:700;">${primaryTitle}</p>
        <table style="width:100%;border-collapse:collapse;font-size:14px;">${renderHtmlRows(tradeRows, !hideStructure)}</table>
        ${!hideStructure ? `
          <p style="margin:14px 0 6px;font-size:11px;letter-spacing:0.08em;color:#38bdf8;font-weight:700;">MARKET STRUCTURE</p>
          <table style="width:100%;border-collapse:collapse;font-size:14px;">${renderHtmlRows(structureRows)}</table>
        ` : ''}
        ${riskRows.length ? `
          <p style="margin:14px 0 6px;font-size:11px;letter-spacing:0.08em;color:#38bdf8;font-weight:700;">RISK MANAGEMENT</p>
          <table style="width:100%;border-collapse:collapse;font-size:14px;">${renderHtmlRows(riskRows)}</table>
        ` : ''}
        <hr style="border:0;border-top:1px solid #334155;margin:16px 0;" />
        <p style="margin:0;">
          <a href="${escapeHtml(inst.tvChartUrl)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;font-size:13px;">🔗 OPEN LIVE CHART</a>
        </p>
      </div>
    `;

  return {
    headline,
    stageSubtitle,
    textBody,
    telegramHtmlBody,
    discordDescription,
    htmlBody,
    chartUrl: inst.tvChartUrl,
    discordColor: (isExpired || (isSlHit && alert.isBeStop))
      ? 0x64748b
      : (isSlHit ? 0xef4444 : (isTpHit ? 0x10b981 : (isBreakeven ? 0x38bdf8 : (isTest ? 0xf59e0b : (isLong ? 0x10b981 : 0xef4444))))),
  };
}

async function sendTelegram(channels, content) {
  if (!channels.telegramEnabled) return 'disabled';
  const token = (channels.telegramBotToken || '').trim();
  const chatId = (channels.telegramChatId || '').trim();
  if (!token || !chatId) return 'skipped: missing bot token or chat ID';

  const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: content.telegramHtmlBody,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Telegram ${res.status}: ${errText.slice(0, 160)}`);
  }
  return 'sent';
}

async function sendDiscord(channels, content) {
  if (!channels.discordEnabled) return 'disabled';
  const rawWebhook = (channels.discordWebhookUrl || '').trim();
  if (!rawWebhook) return 'skipped: missing webhook URL';
  const webhook = rawWebhook.replace(/^https:\/\/discordapp\.com\//i, 'https://discord.com/');

  const payload = JSON.stringify({
    embeds: [
      {
        title: content.headline,
        url: content.chartUrl,
        color: content.discordColor,
        description: content.discordDescription,
        footer: { text: 'SweepPulse • FXCM Scanner' },
        timestamp: new Date().toISOString(),
      },
    ],
  });

  const postDiscord = () => fetch(webhook, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'DiscordBot (https://github.com/collixydave2/sweeppulse-fxcm-alerts, 1.0)',
    },
    body: payload,
    signal: AbortSignal.timeout(7000),
  });

  let res = await postDiscord();
  let errText = res.ok ? '' : await res.text();

  if (res.status === 429) {
    let retrySec = Number(res.headers.get('retry-after') || 0);
    const trimmed = errText.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Number(parsed.retry_after) > 0) retrySec = Number(parsed.retry_after);
      } catch {}
    }
    const isCfHtml = /<!doctype|<html|cloudflare|1015/i.test(errText);
    if (!isCfHtml && retrySec > 0 && retrySec <= 5) {
      await new Promise((r) => setTimeout(r, Math.ceil(retrySec * 1000) + 250));
      res = await postDiscord();
      errText = res.ok ? '' : await res.text();
    }
  }

  if (!res.ok) {
    const cleanErr = errText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (res.status === 429 && /cloudflare|1015|access denied|rate limited/i.test(errText)) {
      throw new Error('Discord 429 (Render shared IP temporarily rate-limited by Cloudflare — wait 5-15m or redeploy Render for a new IP; Telegram stays unaffected)');
    }
    const retryHdr = res.headers.get('retry-after');
    if (res.status === 429 && retryHdr) {
      throw new Error(`Discord 429 (rate-limited, retry in ${retryHdr}s — ${cleanErr.slice(0, 100)})`);
    }
    throw new Error(`Discord ${res.status}: ${cleanErr.slice(0, 160)}`);
  }
  return 'sent';
}

async function sendNtfy(channels, alert, content) {
  if (!channels.ntfyEnabled) return 'disabled';
  const topic = (channels.ntfyTopic || '').trim();
  const server = (channels.ntfyServer || 'https://ntfy.sh').replace(/\/+$/, '');
  if (!topic) return 'skipped: missing ntfy topic';

  const res = await fetch(`${server}/${encodeURIComponent(topic)}`, {
    method: 'POST',
    headers: {
      Title: content.headline.replace(/[^\x20-\x7E]/g, '').trim() || `SweepPulse ${alert.symbol}`,
      Priority: (alert.eventType === 'ENTRY_50_TAPPED' || alert.eventType === 'TP_HIT') ? 'urgent' : (alert.eventType === 'SETUP_EXPIRED' ? 'default' : 'high'),
      Tags: alert.eventType === 'SETUP_EXPIRED' ? 'hourglass' : (alert.eventType === 'BREAKEVEN_TRIGGERED' ? 'shield' : (alert.eventType === 'TP_HIT' ? 'white_check_mark' : (alert.eventType === 'SL_HIT' ? 'octagonal_sign' : (alert.direction === 'LONG' ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend')))),
      Click: content.chartUrl,
    },
    body: content.textBody,
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`ntfy ${res.status}: ${errText.slice(0, 160)}`);
  }
  return 'sent';
}

async function sendEmail(channels, content) {
  if (!channels.emailEnabled) return 'disabled';
  const to = (channels.emailTo || '').trim();
  if (!to) return 'skipped: missing recipient email';

  const resendKey = (channels.resendApiKey || '').trim();
  if (resendKey) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: (channels.emailFrom || '').trim() || 'SweepPulse Alerts <onboarding@resend.dev>',
        to: [to],
        subject: content.headline,
        text: content.textBody,
        html: content.htmlBody,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Resend ${res.status}: ${errText.slice(0, 160)}`);
    }
    return 'sent (Resend)';
  }

  const smtpUser = (channels.smtpUser || '').trim();
  const smtpPass = (channels.smtpPass || '').trim();
  const smtpHost = (channels.smtpHost || 'smtp.gmail.com').trim();
  const smtpPort = Number(channels.smtpPort || 465);

  if (!smtpUser || !smtpPass) {
    return 'skipped: provide Resend API key or SMTP user & app password';
  }

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    auth: { user: smtpUser, pass: smtpPass },
  });

  await transporter.sendMail({
    from: `"SweepPulse Alerts" <${smtpUser}>`,
    to,
    subject: content.headline,
    text: content.textBody,
    html: content.htmlBody,
  });
  return 'sent (SMTP)';
}

export async function dispatchAlert(channels = {}, alert, riskConfig = {}) {
  const content = buildAlertContent(alert, riskConfig);
  const [tg, dc, ntfy, mail] = await Promise.allSettled([
    sendTelegram(channels, content),
    sendDiscord(channels, content),
    sendNtfy(channels, alert, content),
    sendEmail(channels, content),
  ]);

  const summarize = (r) => (r.status === 'fulfilled' ? r.value : `error: ${r.reason?.message || String(r.reason)}`);
  return {
    telegram: summarize(tg),
    discord: summarize(dc),
    ntfy: summarize(ntfy),
    email: summarize(mail),
  };
}
