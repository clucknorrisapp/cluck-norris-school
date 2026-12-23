#!/usr/bin/env node
"use strict";
// Security scan 2026-12-22, P1-015 (sibling): lib/cuna-giveaway.js recordPayout kept an existing
// record under a DIFFERENT signature silently, so a payout retry admitted once the 10-minute payout
// lock went stale broadcast a second prize transfer to a winner the first run was still paying.
// It must throw instead — runPayoutLoop then stops before submit() — while the same-signature
// pending -> confirmed update keeps working. Offline: a temp DATA_DIR, no RPC, no keys.
const fs = require("fs");
const os = require("os");
const path = require("path");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-giveaway-record-"));
process.env.DATA_DIR = DIR;   // before any require that reads it (the giveaway store, lib/kvstore.js)
const gw = require("../lib/cuna-giveaway");
const { runPayoutLoop } = require("../lib/whirlpool-vault");

let failures = 0;
const ok = (n, c, d) => { if (c) console.log("  ✓ " + n); else { failures++; console.log("  ✗ " + n + (d ? "\n      " + d : "")); } };
const W1 = "BtrxmsfE3XTwvJaJ9q4u4dpdrykMDaVavwbnRRAizdCE", W2 = "4f2gAxUftav2zLYFiouwGf7SwtHyazBDy72feEu3eAHz";

(async () => {
  console.log("\nrecordPayout refuses a second transfer to a recorded winner\n");
  gw.recordPayout([{ wallet: W1, amountUi: 100, sig: "SIG_ONE", pending: true }], "R1");
  let threw = null;
  try { gw.recordPayout([{ wallet: W1, amountUi: 100, sig: "SIG_ONE" }], "R1"); } catch (e) { threw = e; }
  ok("the same signature's pending -> confirmed update still goes through", !threw && gw.payoutState().R1[W1].pending === false, threw && threw.message);
  threw = null;
  try { gw.recordPayout([{ wallet: W1, amountUi: 100, sig: "SIG_TWO", pending: true }], "R1"); } catch (e) { threw = e; }
  ok("a record under a different signature throws", !!threw && /already recorded/.test(threw.message), threw ? threw.message : "no throw");
  ok("…and the original record is untouched", gw.payoutState().R1[W1].sig === "SIG_ONE", JSON.stringify(gw.payoutState().R1[W1]));

  console.log("\nthrough the real runPayoutLoop: a stale-lock retry stops before it broadcasts\n");
  // Run 1 is still paying W2 (recorded pending, confirm not back yet) when run 2 is let in.
  gw.recordPayout([{ wallet: W2, amountUi: 50, sig: "RUN1_SIG", pending: true }], "R1");
  const submitted = [];
  const r = await runPayoutLoop({
    list: [{ wallet: W2, amountUi: 50 }],
    prepareOne: async () => ({ sig: "RUN2_SIG", submit: async () => { submitted.push("RUN2_SIG"); return "RUN2_SIG"; } }),
    confirmOne: async () => {},
    onPaid: (row) => gw.recordPayout([row], "R1"),
  });
  ok("run 2 never broadcast", submitted.length === 0, JSON.stringify(submitted));
  ok("run 2 reports the refusal and stops", r.recordFailed === true && /already recorded/.test(r.recordError || ""), JSON.stringify(r));
  ok("run 1's record stands", gw.payoutState().R1[W2].sig === "RUN1_SIG");

  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {}
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
