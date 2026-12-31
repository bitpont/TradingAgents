// SPDX-License-Identifier: Apache-2.0
/** Exact-input estimates on Solana. This provider never requests a wallet or builds transactions. */
import { z } from "zod";
import type { Clock } from "../../contracts/index.js";
import { REQUEST_MS } from "../../contracts/limits.js";
import { bounded } from "../bounded.js";
import type { DataProvider, SwapToken } from "../capabilities.js";
import { DataError } from "../errors.js";

const source = "Bitpont";
const endpoint = "https://www.bitpont.com/api/v1/agent/swap/solana/quote";
const slippage = 50;
const feeBps = 40;
const token = {
  SOL: { mint: "So11111111111111111111111111111111111111112", places: 9 },
  USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", places: 6 },
};

const limit = 1n << 64n;
const positive = z.string().refine((s) => /^[1-9][0-9]{0,19}$/.test(s) && BigInt(s) < limit);
const status = z.object({
  stale: z.literal(false).optional(),
  degraded: z.literal(false).optional(),
  expired: z.literal(false).optional(),
  partial: z.literal(false).optional(),
  executable: z.literal(false).optional(),
  error: z.null().optional(),
});
const response = status.extend({
  resource: z.literal("agent.solQuote"),
  state: z.literal("available"),
  servedAt: z.int().positive(),
  freshness: z.enum(["unknown", "fresh"]),
  data: status.extend({
    amount: positive,
    inputMint: z.string(),
    outputMint: z.string(),
    outAmount: positive,
    minOut: positive,
    slippageBps: z.literal(slippage),
    submitted: z.literal(false),
    feeReady: z.literal(true),
    expiresAt: z.int().positive().optional(),
    fee: z.object({
      mint: z.string(),
      amount: positive,
      amountSource: z.literal("provider"),
      side: z.enum(["input", "output"]),
      bps: z.literal(feeBps),
      feeBps: z.literal(feeBps),
    }),
  }),
});

function baseUnits(sell: SwapToken, amount: string): bigint {
  const { places } = token[sell];
  const invalid = new DataError(
    "invalid",
    `Use a positive ${sell} amount with up to ${places} decimals in range.`,
    { source },
  );
  if (!/^[0-9]{1,20}(?:\.[0-9]{1,9})?$/.test(amount)) throw invalid;
  const [whole, fraction = ""] = amount.split(".");
  if (!whole || fraction.length > places) throw invalid;
  const units = BigInt(whole + fraction.padEnd(places, "0"));
  if (units === 0n || units >= limit) throw invalid;
  return units;
}

function show(symbol: SwapToken, units: bigint): string {
  const { places } = token[symbol];
  const digits = units.toString().padStart(places + 1, "0");
  const decimals = digits.slice(-places).replace(/0+$/, "");
  return `${digits.slice(0, -places)}${decimals ? `.${decimals}` : ""} ${symbol}`;
}

function unavailable() {
  return new DataError("unavailable", "Bitpont did not return a usable Solana estimate.", { source });
}

export function bitpontProvider(request: typeof fetch, clock: Clock): DataProvider {
  return {
    name: source,
    capabilities: {
      swapEstimates: {
        async estimate(sell, amount, { signal } = {}) {
          const input = baseUnits(sell, amount);
          const buy = sell === "SOL" ? "USDC" : "SOL";
          const inputMint = token[sell].mint;
          const outputMint = token[buy].mint;
          try {
            const result = await request(endpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                inputMint,
                outputMint,
                amount: input.toString(),
                slippageBps: slippage,
              }),
              redirect: "error",
              signal: AbortSignal.any([AbortSignal.timeout(REQUEST_MS.bitpont), ...(signal ? [signal] : [])]),
            });
            if (result.status === 429)
              throw new DataError("rate_limited", "Bitpont is rate limiting quotes.", { source });
            if (result.status !== 200) throw unavailable();
            const { data, servedAt } = response.parse(await bounded(result, 65_536, unavailable).json());
            const now = clock().getTime();
            if (Math.abs(now - servedAt) >= 20_000 || (data.expiresAt !== undefined && data.expiresAt <= now))
              throw unavailable();
            if (
              data.inputMint !== inputMint ||
              data.outputMint !== outputMint ||
              data.amount !== input.toString()
            )
              throw unavailable();
            const output = BigInt(data.outAmount);
            const minimum = BigInt(data.minOut);
            if (minimum > output || minimum < (output * BigInt(10_000 - slippage)) / 10_000n)
              throw unavailable();
            const feeToken = data.fee.side === "input" ? sell : buy;
            const cost = BigInt(data.fee.amount);
            // An output fee is quoted on the gross amount. Allow one base unit of rounding.
            const expected =
              feeToken === sell
                ? (input * BigInt(feeBps)) / 10_000n
                : (output * BigInt(feeBps)) / BigInt(10_000 - feeBps);
            if (data.fee.mint !== token[feeToken].mint || cost < expected - 1n || cost > expected + 1n)
              throw unavailable();
            return {
              as_of: new Date(servedAt).toISOString(),
              sell: show(sell, input),
              expected: show(buy, output),
              minimum: show(buy, minimum),
              fee: show(feeToken, cost),
              fee_bps: feeBps,
              slippage_bps: slippage,
              review: `https://www.bitpont.com/swap/${sell.toLowerCase()}/${buy.toLowerCase()}/`,
            };
          } catch (error) {
            if (signal?.aborted || error instanceof DataError) throw error;
            throw unavailable();
          }
        },
      },
    },
  };
}
