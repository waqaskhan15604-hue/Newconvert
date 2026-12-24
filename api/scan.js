
import crypto from "node:crypto";

const BASE = "https://api.binance.com";
const ASSETS = ["BTC", "ETH", "BNB", "SOL", "XRP"];
const SPOT_FEE = 0.001;

function sign(params, secret) {
  const query = new URLSearchParams(params).toString();
  return crypto.createHmac("sha256", secret)
    .update(query).digest("hex");
}

async function convertQuote(fromAsset, toAsset, amount) {
  const params = {
    fromAsset,
    toAsset,
    fromAmount: Number(amount).toFixed(8),
    validTime: "10s",
    timestamp: Date.now(),
    recvWindow: 5000
  };

  const signature = sign(params, process.env.BINANCE_API_SECRET);

  const response = await fetch(
    `${BASE}/sapi/v1/convert/getQuote?${new URLSearchParams({
      ...params, signature
    })}`,
    {
      method: "POST",
      headers: {
        "X-MBX-APIKEY": process.env.BINANCE_API_KEY
      }
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.msg || "Convert quote failed");
  }

  return data;
}

async function orderBook(symbol) {
  const response = await fetch(
    `${BASE}/api/v3/depth?symbol=${symbol}&limit=1000`
  );

  if (!response.ok) throw new Error("Order book unavailable");

  return response.json();
}

// Simulate selling into available bids.
function sellIntoBids(quantity, bids) {
  let remaining = quantity;
  let proceeds = 0;

  for (const [price, qty] of bids) {
    const fill = Math.min(remaining, Number(qty));
    proceeds += fill * Number(price);
    remaining -= fill;

    if (remaining <= 0) break;
  }

  return remaining <= quantity * 0.00000001
    ? proceeds
    : null;
}

// Simulate buying from available asks using a USDT budget.
function buyFromAsks(budget, asks) {
  let remaining = budget;
  let quantity = 0;

  for (const [priceText, qtyText] of asks) {
    const price = Number(priceText);
    const available = Number(qtyText);
    const cost = price * available;

    if (cost <= remaining) {
      quantity += available;
      remaining -= cost;
    } else {
      quantity += remaining / price;
      remaining = 0;
      break;
    }

    if (remaining <= 0) break;
  }

  return remaining <= budget * 0.00000001
    ? quantity
    : null;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    return res.status(405).json({ error: "GET only" });
  }

  const key = process.env.BINANCE_API_KEY;
  const secret = process.env.BINANCE_API_SECRET;

  if (!key || !secret) {
    return res.status(500).json({
      error: "Add Binance API credentials in Vercel environment variables."
    });
  }

  const capital = Math.max(
    10,
    Math.min(1000, Number(req.query.capital) || 100)
  );

  const minProfit = Math.max(
    0,
    Number(req.query.minProfit) || 0.50
  );

  const opportunities = [];
  const errors = [];

  for (const asset of ASSETS) {
    const symbol = `${asset}USDT`;

    try {
      const book = await orderBook(symbol);

      if (!book.bids?.length || !book.asks?.length) {
        continue;
      }

      // Strategy A: Convert USDT to coin, then sell on Spot.
      try {
        const quote = await convertQuote("USDT", asset, capital);
        const coinReceived = Number(quote.toAmount);

        if (coinReceived > 0) {
          const spotGross = sellIntoBids(coinReceived, book.bids);

          if (spotGross !== null) {
            const net = spotGross * (1 - SPOT_FEE) - capital;

            if (net >= minProfit) {
              opportunities.push({
                route: `USDT → ${asset} Convert → USDT Spot`,
                direction: "Convert → Spot",
                capital,
                result: spotGross * (1 - SPOT_FEE),
                profit: net,
                profitPercent: net / capital * 100,
                quoteExpires: quote.validTimestamp || null
              });
            }
          }
        }
      } catch (e) {
        errors.push(`${asset} forward: ${e.message}`);
      }

      // Strategy B: Buy coin on Spot, then convert to USDT.
      try {
        const bought = buyFromAsks(capital, book.asks);

        if (bought !== null) {
          // Conservative allowance for spot fee charged in base asset.
          const afterFee = bought * (1 - SPOT_FEE);

          const quote = await convertQuote(
            asset, "USDT", afterFee
          );

          const result = Number(quote.toAmount);
          const net = result - capital;

          if (result > 0 && net >= minProfit) {
            opportunities.push({
              route: `USDT → ${asset} Spot → USDT Convert`,
              direction: "Spot → Convert",
              capital,
              result,
              profit: net,
              profitPercent: net / capital * 100,
              quoteExpires: quote.validTimestamp || null
            });
          }
        }
      } catch (e) {
        errors.push(`${asset} reverse: ${e.message}`);
      }
    } catch (e) {
      errors.push(`${asset}: ${e.message}`);
    }
  }

  opportunities.sort((a, b) => b.profit - a.profit);

  return res.status(200).json({
    capital,
    minProfit,
    feeAssumption: SPOT_FEE,
    opportunities,
    errors: errors.slice(0, 10),
    scannedAssets: ASSETS,
    timestamp: new Date().toISOString(),
    note: "Estimated only. Confirm fresh Convert quotes and executable depth before trading."
  });
}
