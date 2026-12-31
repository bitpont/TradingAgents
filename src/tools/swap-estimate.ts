// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type { SwapEstimates } from "../data/capabilities.js";
import { defineTool } from "./tool.js";
import { provenanceOf } from "./tool-text.js";

export function swapEstimateTool(swaps: SwapEstimates) {
  return defineTool({
    name: "solana_swap_estimate",
    description:
      "Estimate SOL to USDC or USDC to SOL on Solana only for a user-requested swap size. " +
      "Sends the token pair, amount and slippage to Bitpont. Use quote for spot prices. No wallet or execution.",
    kind: "data",
    parallelSafe: true,
    input: z.object({
      sell: z.enum(["SOL", "USDC"]),
      amount: z.string().describe('Exact sell amount in whole token units, e.g. "0.025"'),
    }),
    output: z.object({
      as_of: z.string(),
      sell: z.string(),
      expected: z.string(),
      minimum: z.string(),
      fee: z.string(),
      fee_bps: z.number(),
      slippage_bps: z.number(),
      review: z.string(),
    }),
    async run({ sell, amount }, { signal }) {
      const answer = await swaps.estimate(sell, amount, { signal });
      return {
        payload: answer.data,
        provenance: provenanceOf(answer, { subject: answer.data.sell, as_of: answer.data.as_of }),
      };
    },
    render(q) {
      return [
        `Solana estimate at ${q.as_of} for ${q.sell}. Expected ${q.expected}, minimum ${q.minimum} at ${q.slippage_bps} bps slippage.`,
        `Quoted fee ${q.fee} (${q.fee_bps} bps). Network fees may apply. No trade submitted.`,
        `Estimates change. Review a new quote at ${q.review}`,
      ];
    },
  });
}
