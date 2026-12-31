import nodemailer from 'nodemailer';
import { INSTRUMENTS } from './marketData.js';
import { calculateLotSize } from './lotCalculator.js';

function fmtPrice(symbol, val) {
  if (val == null || !Number.isFinite(Number(val))) return '-';
  const dec = INSTRUMENTS[symbol]?.decimals ?? 2;
  return Number(val).toFixed(dec);
}

function buildAlertContent(alert, riskConfig = {}) {
  const inst = INSTRUMENTS[alert.symbol] || {
    displayName: alert.symbol,
    tvChartUrl: 'https://www.tradingview.com/chart/',
  };
  const isLong = alert.direction === 'LONG';
  const dirEmoji = isLong ? '🟢' : '🔴';

  const isExpired = alert.eventType === 'SETUP_EXPIRED';
  const reasonText = alert.expireReason === 'INVALIDATED_BEFORE_FILL'
    ? 'SL Hit Before 50% Fill'
    : 'Max Wait Bars Elapsed Before 50% Fill';

  let headline;
  if (alert.eventType === 'TEST') {
    headline = `🧪 TEST ALERT — ${alert.symbol} (${alert.direction})`;
  } else if (alert.eventType === 'CHOCH_CONFIRMED') {
    headline = `${dirEmoji} ${alert.symbol} ${alert.direction} SETUP CONFIRMED (1m CHoCH)`;
  } else if (isExpired) {
    headline = `⏰ ${alert.symbol} ${alert.direction} SETUP EXPIRED — Cancel 50% Limit`;
  } else {
    headline = `🎯 ${alert.symbol} ${alert.direction} 50% ENTRY TAPPED`;
  }

  const entryStr = fmtPrice(alert.symbol, alert.entry50);
  const mssStr = fmtPrice(alert.symbol, alert.mssLine);
  const slStr = fmtPrice(alert.symbol, alert.sweepExtreme);
  const sweptStr = fmtPrice(alert.symbol, alert.sweptLevel);
  const priceStr = fmtPrice(alert.symbol, alert.currentPrice);

  const slDist = (alert.entry50 != null && alert.sweepExtreme != null)
    ? Math.abs(Number(alert.entry50) - Number(alert.sweepExtreme))
    : null;
  const slDistStr = slDist != null ? slDist.toFixed(INSTRUMENTS[alert.symbol]?.decimals ?? 2) : '-';

  const defaultPointVal = alert.symbol === 'NAS100'
    ? Number(riskConfig.nasContractValue || 10)
    : Number(riskConfig.xauContractValue || 100);
  const targetRR = Number(riskConfig.targetRR || 5.0);
  const tpPrice = (!isExpired && alert.entry50 != null && slDist != null && slDist > 0)
    ? (isLong ? Number(alert.entry50) + slDist * targetRR : Number(alert.entry50) - slDist * targetRR)
    : null;
  const tpStr = tpPrice != null ? fmtPrice(alert.symbol, tpPrice) : '-';
  const rrLabel = `${Number.isInteger(targetRR) ? targetRR : targetRR}R`;

  const lotCalc = (!isExpired && riskConfig.riskUsd > 0 && slDist > 0)
    ? calculateLotSize({ riskUsd: riskConfig.riskUsd, slDistance: slDist, usdPerPointPerLot: defaultPointVal })
    : null;
  const lotStr = lotCalc ? `${lotCalc.lots.toFixed(2)} lots ($${lotCalc.actualRiskUsd} risk)` : null;

  const lines = [
    headline,
    `Instrument: ${inst.displayName}`,
    ...(isExpired ? [`Reason: ${reasonText}`] : []),
    `${isExpired ? 'Cancelled 50% Limit' : '50% Entry'}: ${entryStr}`,
    `1m MSS / CHoCH Line: ${mssStr}`,
    `Sweep Extreme (SL ref): ${slStr} (SL Size: ${slDistStr})`,
    ...(tpPrice != null ? [`Target TP (${rrLabel}): ${tpStr}`] : []),
    ...(lotStr ? [`Suggested Lot Size: ${lotStr}`] : []),
    `Swept 5m Level: ${sweptStr}`,
    `Current Price: ${priceStr}`,
    `Chart: ${inst.tvChartUrl}`,
  ];

  const textBody = lines.join('\n');
  const htmlTitleColor = isExpired ? '#94a3b8' : (isLong ? '#10b981' : '#ef4444');
  const htmlBody = `
    <div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:20px;background:#0f172a;color:#e2e8f0;border-radius:12px;">
      <h2 style="margin:0 0 12px;color:${htmlTitleColor};">${headline}</h2>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <tr><td style="padding:6px 0;color:#94a3b8;">Instrument</td><td style="padding:6px 0;font-weight:600;">${inst.displayName}</td></tr>
        ${isExpired ? `<tr><td style="padding:6px 0;color:#94a3b8;">Status</td><td style="padding:6px 0;font-weight:600;color:#f87171;">EXPIRED (${reasonText})</td></tr>` : ''}
        <tr><td style="padding:6px 0;color:#94a3b8;">${isExpired ? 'Cancelled 50% Limit' : '50% Entry'}</td><td style="padding:6px 0;font-weight:700;color:${isExpired ? '#94a3b8' : '#f59e0b'};">${entryStr}</td></tr>
        <tr><td style="padding:6px 0;color:#94a3b8;">1m MSS / CHoCH</td><td style="padding:6px 0;">${mssStr}</td></tr>
        <tr><td style="padding:6px 0;color:#94a3b8;">Sweep Extreme (SL)</td><td style="padding:6px 0;">${slStr} (Size: ${slDistStr})</td></tr>
        ${tpPrice != null ? `<tr><td style="padding:6px 0;color:#94a3b8;">Target TP (${rrLabel})</td><td style="padding:6px 0;font-weight:600;color:#38bdf8;">${tpStr}</td></tr>` : ''}
        ${lotStr ? `<tr><td style="padding:6px 0;color:#94a3b8;">Suggested Lot Size</td><td style="padding:6px 0;font-weight:700;color:#10b981;">${lotStr}</td></tr>` : ''}
        <tr><td style="padding:6px 0;color:#94a3b8;">Swept 5m Pool</td><td style="padding:6px 0;">${sweptStr}</td></tr>
        <tr><td style="padding:6px 0;color:#94a3b8;">Current Price</td><td style="padding:6px 0;">${priceStr}</td></tr>
      </table>
      <p style="margin:16px 0 0;">
        <a href="${inst.tvChartUrl}" style="display:inline-block;padding:10px 16px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">Open TradingView Chart</a>
      </p>
    </div>
  `;

  return {
    headline,
    textBody,
    htmlBody,
    chartUrl: inst.tvChartUrl,
    discordColor: isExpired ? 0x64748b : (alert.eventType === 'ENTRY_50_TAPPED' ? 0xf59e0b : (isLong ? 0x10b981 : 0xef4444)),
    fields: [
      ...(isExpired ? [{ name: 'Reason', value: reasonText, inline: false }] : []),
      { name: isExpired ? 'Cancelled 50% Limit' : '50% Entry', value: `**${entryStr}**`, inline: true },
      { name: '1m MSS Line', value: mssStr, inline: true },
      { name: 'SL (Sweep)', value: `${slStr} (${slDistStr})`, inline: true },
      ...(tpPrice != null ? [{ name: `Target TP (${rrLabel})`, value: `**${tpStr}**`, inline: true }] : []),
      ...(lotStr ? [{ name: 'Suggested Lot Size', value: `**${lotStr}**`, inline: true }] : []),
      { name: 'Swept 5m Level', value: sweptStr, inline: true },
      { name: 'Current Price', value: priceStr, inline: true },
    ],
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
      text: content.textBody,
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
  const webhook = (channels.discordWebhookUrl || '').trim();
  if (!webhook) return 'skipped: missing webhook URL';

  const res = await fetch(webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      embeds: [
        {
          title: content.headline,
          url: content.chartUrl,
          color: content.discordColor,
          fields: content.fields,
          timestamp: new Date().toISOString(),
        },
      ],
    }),
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Discord ${res.status}: ${errText.slice(0, 160)}`);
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
      Priority: alert.eventType === 'ENTRY_50_TAPPED' ? 'urgent' : (alert.eventType === 'SETUP_EXPIRED' ? 'default' : 'high'),
      Tags: alert.eventType === 'SETUP_EXPIRED' ? 'hourglass' : (alert.direction === 'LONG' ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend'),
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
