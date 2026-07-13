require("dotenv").config();
const express = require("express");
const twilio = require("twilio");
const fetch = require("node-fetch");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const PORT = process.env.PORT || 3000;

// ---------- Address detection ----------
const EVM_ADDRESS = /0x[a-fA-F0-9]{40}/;
const SOLANA_ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}/;

function extractAddress(text) {
  if (!text) return null;

  const evmMatch = text.match(EVM_ADDRESS);
  if (evmMatch) return { address: evmMatch[0], family: "evm" };

  const candidates = text.match(new RegExp(SOLANA_ADDRESS, "g")) || [];
  for (const candidate of candidates) {
    if (
      candidate.length >= 32 &&
      /[0-9]/.test(candidate) &&
      /[A-Z]/.test(candidate) &&
      /[a-z]/.test(candidate)
    ) {
      return { address: candidate, family: "solana" };
    }
  }
  return null;
}

// ---------- DexScreener lookup ----------
const DEXSCREENER_URL = "https://api.dexscreener.com/latest/dex/tokens";

async function lookupToken(address) {
  const res = await fetch(`${DEXSCREENER_URL}/${address}`);
  if (!res.ok) throw new Error(`DexScreener request failed: ${res.status}`);

  const data = await res.json();
  const pairs = data?.pairs;
  if (!pairs || pairs.length === 0) return null;

  const best = pairs.reduce((a, b) =>
    (b.liquidity?.usd || 0) > (a.liquidity?.usd || 0) ? b : a
  );

  return {
    chainId: best.chainId,
    dexId: best.dexId,
    name: best.baseToken?.name,
    symbol: best.baseToken?.symbol,
    priceUsd: best.priceUsd,
    priceChange24h: best.priceChange?.h24,
    liquidityUsd: best.liquidity?.usd,
    marketCap: best.marketCap || best.fdv,
    volume24h: best.volume?.h24,
    pairAddress: best.pairAddress,
    url: best.url,
  };
}

// ---------- Top holders (optional, needs API keys) ----------
const EXPLORER_HOST = {
  ethereum: { host: "api.etherscan.io", envKey: "ETHERSCAN_API_KEY" },
  bsc: { host: "api.bscscan.com", envKey: "BSCSCAN_API_KEY" },
  base: { host: "api.basescan.org", envKey: "BASESCAN_API_KEY" },
};

async function getSolanaHolders(address) {
  const apiKey = process.env.SOLSCAN_API_KEY;
  if (!apiKey) return null;
  try {
    const res = await fetch(
      `https://pro-api.solscan.io/v2.0/token/holders?address=${address}&page=1&page_size=5`,
      { headers: { token: apiKey } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const list = data?.data?.items || [];
    return list.map((h) => ({ owner: h.owner, amount: h.amount }));
  } catch {
    return null;
  }
}

async function getEvmHolders(chainId, address) {
  const config = EXPLORER_HOST[chainId];
  const apiKey = config && process.env[config.envKey];
  if (!config || !apiKey) return null;
  try {
    const res = await fetch(
      `https://${config.host}/api?module=token&action=topholders&contractaddress=${address}&apikey=${apiKey}`
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (data.status !== "1" || !Array.isArray(data.result)) return null;
    return data.result.slice(0, 5).map((h) => ({ owner: h.address, amount: h.balance }));
  } catch {
    return null;
  }
}

async function getTopHolders(chainId, address) {
  if (chainId === "solana") return getSolanaHolders(address);
  return getEvmHolders(chainId, address);
}

// ---------- Reply formatting ----------
function fmtUsd(n) {
  if (n === undefined || n === null || Number.isNaN(Number(n))) return "n/a";
  const num = Number(n);
  if (num >= 1_000_000_000) return `$${(num / 1_000_000_000).toFixed(2)}B`;
  if (num >= 1_000_000) return `$${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `$${(num / 1_000).toFixed(2)}K`;
  return `$${num.toFixed(num < 1 ? 6 : 2)}`;
}

function fmtPct(n) {
  if (n === undefined || n === null || Number.isNaN(Number(n))) return "n/a";
  const num = Number(n);
  const sign = num > 0 ? "+" : "";
  return `${sign}${num.toFixed(1)}%`;
}

function shortAddr(addr) {
  if (!addr || addr.length < 12) return addr || "n/a";
  return `${addr.slice(0, 5)}…${addr.slice(-4)}`;
}

function formatScanReply(token, holders) {
  const lines = [];
  lines.push(`🕵️ *${token.name || "Unknown"}* (${token.symbol || "?"})`);
  lines.push(`Chain: ${token.chainId} · DEX: ${token.dexId}`);
  lines.push("");
  lines.push(`💵 Price: ${fmtUsd(token.priceUsd)}  (24h: ${fmtPct(token.priceChange24h)})`);
  lines.push(`💧 Liquidity: ${fmtUsd(token.liquidityUsd)}`);
  lines.push(`🏷️ Market cap: ${fmtUsd(token.marketCap)}`);
  lines.push(`📊 24h volume: ${fmtUsd(token.volume24h)}`);
  lines.push("");

  if (holders && holders.length > 0) {
    lines.push("👥 Top holders:");
    holders.forEach((h, i) => {
      lines.push(`  ${i + 1}. ${shortAddr(h.owner)} — ${h.amount}`);
    });
  } else {
    lines.push("👥 Top holders: unavailable (needs an explorer API key — see README)");
  }

  if (token.url) {
    lines.push("");
    lines.push(`📈 Chart: ${token.url}`);
  }

  return lines.join("\n");
}

// ---------- Routes ----------
app.get("/", (_req, res) => {
  res.send("WhatsApp token scanner is running.");
});

app.post("/whatsapp", async (req, res) => {
  const twiml = new twilio.twiml.MessagingResponse();
  const incomingText = (req.body.Body || "").trim();

  try {
    if (/^\/help$|^help$/i.test(incomingText)) {
      twiml.message(
        "🕵️ Send me a token contract address (Solana or EVM) and I'll scan it: price, liquidity, market cap, volume, top holders, and a chart link."
      );
      return res.type("text/xml").send(twiml.toString());
    }

    const found = extractAddress(incomingText);
    if (!found) {
      twiml.message(
        "Didn't spot a contract address in that message. Paste a Solana or EVM (0x...) token address and I'll scan it. Send 'help' for info."
      );
      return res.type("text/xml").send(twiml.toString());
    }

    const token = await lookupToken(found.address);
    if (!token) {
      twiml.message(`No pairs found for ${found.address} on DexScreener. Double-check the address.`);
      return res.type("text/xml").send(twiml.toString());
    }

    const holders = await getTopHolders(token.chainId, found.address);
    const reply = formatScanReply(token, holders);

    twiml.message(reply);
    res.type("text/xml").send(twiml.toString());
  } catch (err) {
    console.error("Scan error:", err);
    twiml.message("Something went wrong scanning that token. Try again in a moment.");
    res.type("text/xml").send(twiml.toString());
  }
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
