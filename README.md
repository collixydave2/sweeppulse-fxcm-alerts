# SweepPulse — FXCM 5m Liquidity Sweep → 1m CHoCH → 50% Entry Scanner & Lot Size Calculator

A **$0 / billing-free** trading alert tool built around **FXCM** feeds (`FX:XAUUSD` and `FX:NAS100`) with:

- **TradingView Pine Script v6 Indicator** ([`tradingview/SweepPulse_5m_1m.pine`](tradingview/SweepPulse_5m_1m.pine)) — works on TradingView's **Free Basic** plan to draw 5m liquidity pools, 5m wick-only sweeps, 1m candle-body-close CHoCH/MSS lines, 50% limit entry levels, and suggested lot sizes right on your chart.
- **24/7 Cloud Scanner & 4-Channel Notifier** (`Telegram`, `Discord`, `ntfy` mobile app, and `Email`) — runs every 1 minute for **$0** on **Render** or **Koyeb** + **cron-job.org**, alerting you even when your computer and chats are closed.
- **Built-in Position & Lot Size Calculator** — enter your account risk (`$`) and SL distance (or 50% Entry & Sweep Extreme SL) to get your exact floored lot size for Gold & NAS100, both on the web dashboard and inside every alert message.

---

## Quick \$0 Deployment (Render + cron-job.org)

1. Push/connect this GitHub repository in **[Render.com](https://render.com)** → **New + → Blueprint** (uses `render.yaml`, **Free** plan) — or **New Web Service** (`Build: npm install`, `Start: npm start`).
2. Open your deployed Render URL → go to **Telegram / Discord / App / Email**, fill in your channels + default **Alert Risk Amount ($)**, and click **Send Test Alert** to verify all 4 channels.
3. Go to **24/7 Free Host & Cron Setup** → click **Copy .env Block** and paste those variables into **Render → Environment** so your tokens persist permanently across container restarts. *(Optionally set `DASHBOARD_PIN` in Render Environment to lock settings editing.)*
4. Copy your **1-Minute Scan URL** from the 24/7 tab, create a free account at **[cron-job.org](https://cron-job.org)**, and create a cronjob hitting that URL **every 1 minute** (`* * * * *`).

---

## TradingView Setup (Free Plan)

1. Open **TradingView** on **`FX:XAUUSD`** or **`FX:NAS100`** on the **1-minute** chart.
2. Open **Pine Editor**, paste the contents of `tradingview/SweepPulse_5m_1m.pine`, and click **Add to chart**.
3. Open the indicator settings (**⚙**) to set your **Account Risk ($)** and **$ Value per 1.00 Price Move (1.00 Lot)** (`100` for standard 100oz Gold MT4/MT5; `1` for FXCM 1oz Gold or 1-contract NAS100).

---

## Local Run

```bash
npm install
npm test
npm start
```
Open `http://localhost:8080`.
