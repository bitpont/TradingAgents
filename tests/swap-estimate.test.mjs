// SPDX-License-Identifier: Apache-2.0
// Run with node --test tests/swap-estimate.test.mjs after npm run build.
import assert from "node:assert/strict";
import test from "node:test";
import { route } from "../dist/data/router.js";
import { dataProviders } from "../dist/engine/factory.js";
import { dataToolNames, dataTools } from "../dist/tools/catalog.js";
import { ToolRegistry } from "../dist/tools/registry.js";

const name = "solana_swap_estimate";
const sol = "So11111111111111111111111111111111111111112";
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const clock = () => new Date("2026-01-01T10:00:00Z");
const reply = {
  state: "available",
  freshness: "unknown",
  resource: "agent.solQuote",
  servedAt: clock().getTime(),
  data: {
    amount: "10000000",
    inputMint: sol,
    outputMint: usdc,
    slippageBps: 50,
    submitted: false,
    feeReady: true,
    outAmount: "996000",
    minOut: "991020",
    fee: { amount: "4000", mint: usdc, bps: 40, feeBps: 40, side: "output", amountSource: "provider" },
  },
};

function setup(fetch, enabled = true) {
  const { capabilities, available } = route(dataProviders({ fetch, bitpontQuotes: enabled }, clock));
  assert.equal(available.has("swapEstimates"), enabled);
  const tools = dataTools(capabilities, clock, available.has("swapEstimates")).map(([, tool]) => tool);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    dataToolNames(enabled),
  );
  const registry = new ToolRegistry(tools);
  return (sell = "SOL", amount = "0.01", signal = new AbortController().signal) =>
    registry.execute({ callId: "test", name, args: { sell, amount } }, new Set([name]), { signal });
}

test("no default tool or provider, invalid amounts and cancelled calls stay local", async () => {
  let calls = 0;
  const send = async () => {
    calls++;
    return Response.json(reply);
  };
  assert.equal(dataProviders({}).bitpont, undefined);
  assert.equal(dataToolNames().includes(name), false);
  await setup(send, false)();
  const invoke = setup(send);
  for (const amount of ["-1", "1e2", "0", "0.0000001", "18446744073709.551616"]) {
    await invoke("USDC", amount);
  }
  await invoke("BTC", "1");
  await invoke("SOL", "0.01", AbortSignal.abort());
  assert.equal(calls, 0);
});

test("only sends quote parameters and reports the dated amount, minimum, fee and source", async () => {
  let request;
  const invoke = setup(async (url, init) => {
    request = new Request(url, init);
    return Response.json(reply);
  });
  const { output } = await invoke();
  assert.equal(request.url, "https://www.bitpont.com/api/v1/agent/swap/solana/quote");
  assert.equal(request.method, "POST");
  assert.deepEqual(await request.json(), {
    inputMint: sol,
    outputMint: usdc,
    amount: "10000000",
    slippageBps: 50,
  });
  for (const field of [
    "Bitpont",
    "2026-01-01T10:00:00",
    "0.996 USDC",
    "0.99102 USDC",
    "0.004 USDC",
    "50 bps",
    "https://www.bitpont.com/swap/sol/usdc/",
  ]) {
    assert.ok(output.includes(field), field);
  }
});

test("USDC input retains the last unit above the safe integer range", async () => {
  const data = {
    ...reply.data,
    amount: "9007199254740993",
    inputMint: usdc,
    outputMint: sol,
    fee: { ...reply.data.fee, mint: sol },
  };
  const { output } = await setup(async () => Response.json({ ...reply, data }))("USDC", "9007199254.740993");
  assert.ok(output.includes("9007199254.740993 USDC"));
  assert.ok(output.includes("0.000996 SOL"));
  assert.ok(output.includes("https://www.bitpont.com/swap/usdc/sol/"));
});

test("drops stale quotes, inconsistent payloads, redirects and partial responses", async () => {
  const cases = [
    Response.json({ ...reply, servedAt: reply.servedAt - 20000 }),
    Response.json({ ...reply, state: "unavailable" }),
    ...[
      { amount: "5" },
      { inputMint: usdc },
      { submitted: true },
      { feeReady: false },
      { minOut: "991019" },
      { fee: { ...reply.data.fee, amount: "2" } },
      { expiresAt: reply.servedAt - 1 },
    ].map((change) => Response.json({ ...reply, data: { ...reply.data, ...change } })),
    ...[206, 302, 429].map((status) => Response.json(reply, { status })),
  ];
  for (const response of cases) {
    const { output } = await setup(async () => response)();
    assert.ok(!output.includes("https://www.bitpont.com/"));
    assert.ok(!output.includes("0.996 USDC"));
  }
});
