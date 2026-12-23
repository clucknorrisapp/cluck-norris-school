// Cluck Norris — Seeker app, Hatchery pane (docs/SEEKER_TOOLS_BUILD.md — registry id "hatchery",
// the app's one "paid" tier tool).
//
// The flow (owner brief): the SERVER builds the unsigned mint transaction (name/symbol/supply/
// decimals/authorities/fee, all encoded server-side with real @solana/web3.js + @solana/spl-token
// instruction builders — none of that runs in this file), the CONNECTED WALLET signs it, and the
// server co-signs with the ephemeral mint keypair it holds and submits. This file only: renders
// the form, asks the wallet to sign an ALREADY-BUILT transaction, and confirms the result. It
// never constructs an instruction and never touches `SystemProgram.transfer()` or any web3.js
// layout encoder (AGENTS.md — that needs the Node `Buffer` global browsers don't have and killed
// three money paths at once). The only web3.js use here is `Transaction.from()` / `.serialize()`
// on the vendored IIFE (`window.solanaWeb3`, loaded by seeker.html — same posture as
// reclaim-sign.js), never an instruction builder.
//
// Mint != launch (hatchery.js's own header, STRATEGY.md): this creates a fixed-supply SPL token
// with metadata. It adds no liquidity and lists nowhere. Nothing here implies a price, a market,
// or that holding the result is an investment.
//
// ── hatchery.js contracts, pinned exactly as read (2026-09-21) ──────────────────────────────────
//   GET /api/hatchery/config[?wallet=<address>] — the live fee terms. NEVER hardcoded.
//     200 always (even its own internal-error path returns 200 — see the ⚠️ below), body:
//       { feeSol, feeClkn, feeClknSol, clknSavingPct, holderThreshold,
//         solEnabled, clknEnabled, feeWaived }
//     ⚠️ SURPRISE: the route's catch-all returns `{ solEnabled:false, clknEnabled:false }` on ANY
//     internal failure (a thrown price fetch, a bad wallet parse, …) — no `error`, no `success`,
//     no distinct status. That payload is BYTE-IDENTICAL in shape to "no fee is configured right
//     now" (a real, intentional state during the free beta). A pane cannot tell "free" from
//     "the config read broke" from this response alone. Detected here as `cfgDegraded` (the
//     success payload always carries `feeSol`; the failure one never does) and rendered as an
//     honest "couldn't confirm the fee" note rather than a confident "this is free" claim. This is
//     purely a DISPLAY concern — hatchery.js's /build computes and enforces the real fee straight
//     from server env vars regardless of what /config returned, so nothing here can under-charge
//     by trusting a broken config read.
//   POST /api/hatchery/build — uploads the logo + metadata JSON to Arweave (a REAL, permanent
//     action — this is not a dry-run/simulate the way Locker Room's create-tx is) and builds the
//     unsigned, fee-inclusive mint transaction.
//     body: { creator, name, symbol, description, decimals, supply, imageBase64, imageMime,
//             revokeMint, revokeFreeze, payWith:"sol"|"clkn" }   (cluster omitted → mainnet-beta;
//             see the file-level note below on why this pane never exposes a cluster switch)
//     200 { txBase64, mintAddress, metadataUri, imageUri, cluster }
//       ⚠️ NOTE: this response never echoes back what fee (if any) was actually included in
//       txBase64 — no feeSol/feeClkn/feeWaived field. The confirm sheet's fee line is therefore
//       always a CLIENT-SIDE ESTIMATE from the most recent /config read, refreshed right before
//       the sheet opens to minimize staleness, with an explicit line telling the person their
//       wallet's own approval screen is the final word on the real amount.
//     400 { error } — bad/missing field, logo too large, insufficient SOL/CLKN, etc. — a fixable
//       FORM problem, rendered inline over the still-visible form, never a blocking full-page error.
//     500 { error } — Arweave/RPC/server trouble.
//   POST /api/hatchery/submit — the browser returns the WALLET-signed (mint-key-unsigned) tx;
//     the server verifies its core instructions still match what /build produced (so the fee
//     instruction can't be stripped), co-signs with the mint key, and submits.
//     body: { mintAddress, signedTxBase64 }
//     200 { signature }
//     400 { error } — missing fields, unreadable tx, the wallet altered/dropped a fee-bearing
//       instruction, or a missing/invalid wallet signature — a form-level problem.
//     410 { error } — "this mint request expired or was already submitted — build it again."
//       ⚠️ SURPRISE: hatchery.js deletes the pending mint-keypair entry BEFORE calling
//       `sendRawTransaction`, not after it succeeds. So a network hiccup or an RPC-level throw at
//       send time still lands as a 500 (see below) with the entry ALREADY GONE — a naive "retry
//       the same submit" would 410, and there is no way to resubmit that exact signed transaction
//       again. This pane never offers that retry: a submit-time failure or a confirmation timeout
//       both route to the AMBIGUOUS state below (check the mint on Solscan; start a fresh mint —
//       never resend blindly, a second attempt can create and charge for a second token).
//       ⚠️ 410 is NOT proof that nothing landed (adversarial review on #398, item 2): the SAME 410
//       fires both for a genuinely expired entry AND after a PREVIOUS /submit already deleted the
//       entry and broadcast it — so a duplicate delivery of this exact request (a flaky mobile
//       connection retried by the browser/OS) gets 410 while the first attempt may be landing
//       right now. Only a plain 400 (a form-level refusal — tampered/invalid/missing signature)
//       is genuinely "nothing was submitted." A 410 is treated exactly like the 500 case below:
//       the persisted record is kept, never cleared as if this were a clean miss.
//     500 { error } — RPC/submit trouble AFTER the pending entry was already deleted (see above).
//   POST /api/hatchery/minted — best-effort Telegram announce for a REAL, verified mint. This pane
//     calls it once, fire-and-forget, after a landed+confirmed mint; its `{ok:true|false}` result
//     is never surfaced to the user (server re-verifies everything server-side regardless of what
//     name/symbol this call sends).
//
// ── Confirming a submitted signature (the P0 this app has shipped twice) ────────────────────────
// `getSignatureStatuses` returns BOTH `err` and `confirmationStatus` for a transaction that landed
// and then failed — checking confirmationStatus first mis-reports a failed mint as a success. This
// file does not re-implement that check: it imports `confirmSignature` from ../sign.js,
// the one place in this app that already has the fix (err checked first) and the adversarial-review
// comment explaining why, and the generic `isUserRejection` normalizer from the same file. Only two
// browser-primitive helpers are duplicated locally (base64 codec, the `window.solanaWeb3` guard) —
// see the note by web3() below for why those two, and only those two, are not imported.
//
// A mint transaction here is genuinely all-or-nothing: if it lands and fails on-chain, NOTHING in
// it executed — no token was created and no fee was charged (hatchery.js's own comment on why the
// tamper-check only needs to protect the fee instruction's presence, not its execution). So a
// confirmed on-chain failure is reported as safe to retry; an AMBIGUOUS result (a submit-time
// network failure, or a confirmation timeout) is not, and this pane never guesses which one it was.
//
// "Guardrails before power": nothing is signed without the Confirm sheet naming the exact name,
// symbol, supply, decimals, fee (best-known), and the plain consequence of each authority toggle —
// in the row, not a tooltip — plus the fact that this is permanent the moment it is approved.
//
// No cluster switch is exposed — every other signing pane in this app (Firepit, Project Burn,
// Locker Room, Rent Reclaim) mints/burns/locks/reclaims on mainnet only with no devnet toggle in
// its UI, and this pane matches that.
//
// Image upload — the one place this build had to make an honest call, not a copied one:
// hatchery.js hard-refuses any logo over 100 KiB, and the desktop tool's response to that is "compress
// it yourself and try again" (public/hatchery.html has no resize step at all). On a phone that is a
// dead end — a camera-roll photo or a fresh camera shot is routinely 1–15 MB, and a Seeker phone has
// no built-in image editor to shrink it before picking it here. So a file over the limit (or not
// already one of the three accepted mime types) is downscaled and re-compressed client-side via
// <canvas> before it is ever read into base64 — see prepareLogo() below. A file that ALREADY fits is
// sent through untouched (so a project that already has a proper small PNG logo keeps its exact
// pixels and its transparency). This has NOT been exercised on a real device or even a real browser
// in this session — no browser tool was available to test it — so treat the canvas path as
// code-reviewed, not device-verified, until someone runs it on an actual Seeker/Android webview.
import React from "react";
import { t, useI18nReady } from "../i18n.js";
import { Pane, Loading, Unavailable, Confirm, toolFetch, useOnline } from "../pane.jsx";
import { NeedsWallet } from "../needswallet.jsx";
import { shortAddr } from "../addr.js";
import { confirmSignature, isUserRejection, rpcFn } from "../sign.js";
import { useFormError, FormError, fieldErr } from "../a11y.jsx";
import "./tools.css";

// ── constants ────────────────────────────────────────────────────────────────────────────────
// Mirrors hatchery.js's own MAX_LOGO_BYTES. Can't be imported (that file is a Node/Express router
// pulling in @solana/web3.js and @solana/spl-token — not browser-bundleable) so it is restated
// here; if the server's limit ever moves, this constant has to move with it by hand.
const MAX_LOGO_BYTES = 100 * 1024;
// Compress toward comfortably under the server's hard cap, not right up against it — quality/size
// search below is coarse-grained (12% steps), so leaving headroom avoids landing one step over.
const LOGO_TARGET_BYTES = 92 * 1024;
const LOGO_START_DIM = 512;   // generous for a token logo/icon; most source photos are far bigger
const LOGO_MIN_DIM = 96;      // stop shrinking here even if the target still isn't hit
const MINT_ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{60,100}$/;
const DEFAULT_DECIMALS = "9";
const DEFAULT_SUPPLY = "1000000000";
const DESC_MAX = 200; // server allows up to 1000; capped tighter here for a clean phone form

// ── tiny formatters ──────────────────────────────────────────────────────────────────────────
// Comma-groups an arbitrarily long digit STRING without ever routing it through Number() (a
// supply can exceed 2^53 and lose precision) — display-only, the raw string is what's ever sent.
function fmtDigits(s) {
  const str = String(s || "").replace(/\D/g, "");
  if (!str) return "0";
  return str.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
function fmtClkn(n) { return Math.round(Number(n) || 0).toLocaleString(); }

// Only ever build an href from a value THIS PANE validated — chain data (and here, a
// server-generated address) is never trusted straight into an href even when it came from our own
// API (CLAUDE.md: React escapes text but not attributes).
function safeHref(u) { const s = String(u || "").trim(); return /^https?:\/\//i.test(s) ? s : null; }
function mintHref(addr) { return MINT_ADDR_RE.test(String(addr || "")) ? safeHref(`https://solscan.io/token/${encodeURIComponent(addr)}`) : null; }
function txHref(sig) { return SIG_RE.test(String(sig || "")) ? safeHref(`https://solscan.io/tx/${encodeURIComponent(sig)}`) : null; }

// ── logo: read-as-is when it already fits, downscale+recompress on <canvas> when it doesn't ────
// See the file header for why this exists at all (a camera-roll photo is nothing like a
// pre-made 100 KB logo). Always flattens onto white and encodes JPEG when compressing — a plain,
// universally-supported codec chosen over WebP specifically BECAUSE this path is untested on a
// real device: fewer format-support branches to be wrong about. A file that already fits its mime
// type and size ships untouched, so a project with a real small PNG logo keeps its transparency.
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || "");
      const i = s.indexOf(",");
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    reader.onerror = () => reject(new Error(t("Could not read that image.")));
    reader.readAsDataURL(blob);
  });
}
function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(t("Could not read that image."))); };
    img.src = url;
  });
}
function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), mime, quality));
}
// ⚠️ EVERY image is re-encoded through a canvas, including one that is already small enough to
// send as-is (adversarial review P1-5, 2026-09-21).
//
// The fast path this replaces passed a ≤100 KiB png/jpeg/webp through byte-for-byte. `accept`
// on the file input is "image/*", so on a phone that file comes from the camera roll — and a
// camera JPEG carries EXIF, which routinely includes GPS COORDINATES. It was then uploaded to
// Arweave: permanent, public, not deletable by us or by them. Someone minting a token with a
// photo they took would have published where they were standing, forever, with nothing on
// screen saying so.
//
// A canvas re-encode reads pixels only — every EXIF, XMP and ICC block is left behind. The cost
// is one decode of an image we were going to upload anyway. There is no size at which skipping
// this is worth it, so there is no fast path.
// The size the SERVER will see. base64 inflates by 4/3, so checking the encoded string's length
// is not the same number — decode it. MAX_LOGO_BYTES is restated from hatchery.js by hand, so
// this is also where a client/server drift surfaces: as a clear message here rather than as a
// confusing 400 after the person has already tapped Review mint.
function encodedBytes(base64) {
  const s = String(base64 || "");
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.floor((s.length * 3) / 4) - pad;
}
function underServerCap(out) {
  if (encodedBytes(out.base64) > MAX_LOGO_BYTES) {
    throw new Error(t("Couldn't compress this image small enough — try a simpler image, or crop it first."));
  }
  return out;
}

async function prepareLogo(file) {
  if (!file) throw new Error(t("Choose a logo image first."));
  if (!/^image\//.test(file.type)) throw new Error(t("That file isn't an image."));
  const { img, url } = await loadImageFromFile(file);
  try {
    const srcMax = Math.max(img.naturalWidth || LOGO_START_DIM, img.naturalHeight || LOGO_START_DIM);
    for (let dim = Math.min(LOGO_START_DIM, srcMax); dim >= LOGO_MIN_DIM; dim = Math.floor(dim * 0.75)) {
      const scale = dim / srcMax;
      const w = Math.max(1, Math.round((img.naturalWidth || dim) * scale));
      const h = Math.max(1, Math.round((img.naturalHeight || dim) * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      // A PNG logo is usually flat colour with transparency, and JPEG would both bloat it and
      // flatten it onto the white fill below. Try PNG first for a PNG source; fall through to
      // the JPEG quality ladder if it does not fit. (The white fill stays: a transparent source
      // that ends up as JPEG must not come out with a black background.)
      if (file.type === "image/png") {
        // eslint-disable-next-line no-await-in-loop
        const png = await canvasToBlob(canvas, "image/png");
        if (png && png.size <= LOGO_TARGET_BYTES) {
          // eslint-disable-next-line no-await-in-loop
          const base64 = await blobToBase64(png);
          return underServerCap({ base64, mime: "image/png", resized: true });
        }
      }
      for (let q = 0.88; q >= 0.35; q -= 0.12) {
        // eslint-disable-next-line no-await-in-loop
        const blob = await canvasToBlob(canvas, "image/jpeg", q);
        if (blob && blob.size <= LOGO_TARGET_BYTES) {
          // eslint-disable-next-line no-await-in-loop
          const base64 = await blobToBase64(blob);
          return underServerCap({ base64, mime: "image/jpeg", resized: true });
        }
      }
    }
    throw new Error(t("Couldn't compress this image small enough — try a simpler image, or crop it first."));
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ── signing: the vendored web3 IIFE only, never an instruction encoder ─────────────────────────
// Same rule and the same reasoning as reclaim-sign.js's own web3()/bytesToBase64 — duplicated here
// (rather than imported) because they are NOT exported from that file and are trivial, pure
// byte-shuffling with no judgment call in them (unlike confirmSignature/isUserRejection above,
// which ARE imported because they encode a real, previously-shipped-twice bug fix). Importing an
// un-exported binding isn't possible without editing that file, and editing a shared seam another
// pane (Rent Reclaim) depends on is out of scope here.
function web3() {
  const w = typeof window !== "undefined" ? window.solanaWeb3 : null;
  if (!w) throw new Error(t("Solana web3 did not load on this page."));
  return w;
}
function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

// ── in-flight mint persistence (the P0 this section exists to close) ──────────────────────────
// This pane mints a real token for a real fee. Its outcome used to live only in React state, so
// a person who tapped the bottom nav between "wallet signed" and "confirmed" came back to an
// EMPTY FORM — a paid, broadcast mint that looked exactly like one that never happened. ONE
// localStorage record, written at every step of the build → sign → submit → confirm chain and
// read back on mount, so a remount can only ever show the TRUE outcome, never a guess and never
// a blank slate.
//
// Only these fields are ever stored — never the signed transaction bytes, and never anything
// else. Storing signed bytes would let a remount attempt to resubmit a transaction this pane
// never re-verifies, which is exactly the kind of double-charge/double-mint AGENTS.md warns about
// for a signature that "may already be on chain".
//   mintAddress, signature (string|null), name, symbol, stage, at (ms epoch, for staleness)
//   owner    — the wallet address this record belongs to (adversarial review on #398, item 8):
//              the record lives at one localStorage key per ORIGIN, not per wallet, so without
//              this a second wallet on the same device could resolve — or silently clear — a
//              mint someone else's wallet is still waiting on. A record whose owner doesn't match
//              the connected wallet is left completely alone: not resolved, not cleared.
//   announced — set true the moment /api/hatchery/minted has been (or is being) fired for this
//              mint, so a record that gets re-read before the post's own async work finishes
//              can't fire it twice (item 4). The server itself also re-verifies and dedupes, so
//              this is belt-and-suspenders, not the only guard.
const PENDING_KEY = "clkn_seeker_hatchery_pending";
const PENDING_STAGES = ["signed", "submitted", "confirmed", "failed", "unconfirmed"];
// A submitted/unconfirmed record older than this is not worth polling forever (item 3, P2): show
// the ambiguous screen with the signature link straight away instead of re-running a 30-attempt
// searchHistory poll on every single mount.
const STALE_POLL_MS = 24 * 60 * 60 * 1000; // 24h
function readPending() {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    if (!raw) return null;
    const rec = JSON.parse(raw);
    if (!rec || typeof rec !== "object") return null;
    if (!MINT_ADDR_RE.test(String(rec.mintAddress || ""))) return null;
    if (PENDING_STAGES.indexOf(rec.stage) < 0) return null;
    const owner = typeof rec.owner === "string" ? rec.owner.trim() : "";
    if (!owner) return null; // every record this pane writes now carries an owner — no owner, no trust
    const signature = SIG_RE.test(String(rec.signature || "")) ? String(rec.signature) : null;
    // item 7: a "submitted"/"unconfirmed" record with no usable signature can never be resolved by
    // polling a signature that doesn't exist, and silently ignoring it (the old behaviour) is how
    // a recoverable record turned into a blank form. Fold it onto the same path a signed-but-not-
    // yet-submitted record already takes — see the "signed" branch of the mount recovery effect.
    const stage = ((rec.stage === "submitted" || rec.stage === "unconfirmed") && !signature) ? "signed" : rec.stage;
    return {
      mintAddress: String(rec.mintAddress),
      signature,
      name: typeof rec.name === "string" ? rec.name : "",
      symbol: typeof rec.symbol === "string" ? rec.symbol : "",
      owner,
      announced: rec.announced === true,
      stage,
      at: typeof rec.at === "number" ? rec.at : 0,
    };
  } catch (_) { return null; }
}
function writePending(rec) {
  try {
    const signature = rec.signature || null;
    // Same invariant enforced at the write side too (item 7, belt-and-suspenders): never store a
    // "submitted"/"unconfirmed" stage without the signature that stage exists to poll.
    const stage = ((rec.stage === "submitted" || rec.stage === "unconfirmed") && !signature) ? "signed" : rec.stage;
    localStorage.setItem(PENDING_KEY, JSON.stringify({
      mintAddress: rec.mintAddress,
      signature,
      name: rec.name || "",
      symbol: rec.symbol || "",
      owner: rec.owner || "",
      announced: rec.announced === true,
      stage,
      at: Date.now(),
    }));
  } catch (_) {} // private mode / storage unavailable — the pane still has to work
}
function clearPending() {
  try { localStorage.removeItem(PENDING_KEY); } catch (_) {}
}
// The once-only, best-effort announce — shared by the live path and the mount-recovery path
// (item 4: recovery used to never call this at all). No-ops without a signature, since hatchery.js
// needs one and a mint resolved purely from getAccountInfo (see the "signed" recovery branch) may
// not have one — that path marks itself announced without ever calling this, which is honest: it
// really didn't post anything, and the record is cleared right after being shown once anyway.
function announceMinted({ mintAddress, signature, name, symbol }) {
  if (!signature) return;
  toolFetch("/api/hatchery/minted", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ signature, mintAddress, name, symbol }),
  }).catch(() => {});
}
// Persist the "confirmed" transition and fire the announce EXACTLY once for it, from wherever it
// happens (live path or recovery poll) — `announced` on the record already present is the guard.
function markConfirmedAndAnnounce(baseRec, signature) {
  const prev = readPending();
  const already = !!(prev && prev.mintAddress === baseRec.mintAddress && prev.announced);
  writePending({ ...baseRec, signature, stage: "confirmed", announced: true });
  if (!already) announceMinted({ mintAddress: baseRec.mintAddress, signature, name: baseRec.name, symbol: baseRec.symbol });
}

// ── fee line — shared by the form panel and the Confirm sheet so they never disagree ───────────
function feeState(cfg, payWith) {
  if (!cfg) return { kind: "loading" };
  if (typeof cfg.feeSol === "undefined") return { kind: "degraded" }; // the /config catch-all shape, see header
  if (cfg.feeWaived) return { kind: "waived" };
  if (!cfg.solEnabled && !cfg.clknEnabled) return { kind: "free" };
  if (payWith === "clkn" && cfg.clknEnabled) return { kind: "clkn", amount: cfg.feeClkn, savingPct: cfg.clknSavingPct };
  if (cfg.solEnabled) return { kind: "sol", amount: cfg.feeSol };
  if (cfg.clknEnabled) return { kind: "clkn", amount: cfg.feeClkn, savingPct: cfg.clknSavingPct };
  return { kind: "free" };
}
function FeeLine({ cfg, payWith }) {
  const fs = feeState(cfg, payWith);
  if (fs.kind === "loading") return <p className="seeker-tool-note">{t("Loading today's fee…")}</p>;
  if (fs.kind === "degraded") return <p className="seeker-hatch-feenote">{t("Couldn't confirm today's fee. You can still continue — your wallet will show the exact amount before you approve anything.")}</p>;
  if (fs.kind === "waived") return <p className="seeker-hatch-waived">{t("Minting is free for your wallet right now — it holds enough CLKN.")}</p>;
  if (fs.kind === "free") return <p className="seeker-hatch-waived">{t("No mint fee is charged right now (beta).")}</p>;
  if (fs.kind === "sol") return <p className="seeker-tool-note">{t("Fee")}: <strong>{fs.amount} SOL</strong>{cfg.holderThreshold ? <> · {t("free if you hold")} {fmtClkn(cfg.holderThreshold)} {t("CLKN or more")}</> : null}</p>;
  return <p className="seeker-tool-note">{t("Fee")}: <strong>{fmtClkn(fs.amount)} CLKN</strong>{fs.savingPct ? <> ({fs.savingPct}% {t("cheaper than SOL")})</> : null}</p>;
}
function feeConfirmLine(cfg, payWith) {
  const fs = feeState(cfg, payWith);
  if (fs.kind === "waived") return t("Fee: free — your wallet holds enough CLKN.");
  if (fs.kind === "free") return t("Fee: none charged right now (beta).");
  if (fs.kind === "sol") return `${t("Fee")}: ${fs.amount} SOL`;
  if (fs.kind === "clkn") return `${t("Fee")}: ${fmtClkn(fs.amount)} CLKN`;
  return t("Fee could not be confirmed — your wallet will show the exact amount.");
}

export default function HatcheryPane({ wallet }) {
  // Re-render when the dictionary lands. <Pane> subscribes too, but React does not re-render
  // children it was handed as props, so this pane's own t() strings need their own subscription.
  useI18nReady();
  const online = useOnline();

  // ── lifecycle guards for the build → sign → submit → confirm chain ─────────────────────────
  // This pane uploads a permanent public record (the /build Arweave upload) and mints a real
  // token — a setState firing after the user has navigated away is how "did this land" gets
  // mis-tracked (the component is gone, but the flow's on-chain outcome is not). `liveRef` is
  // checked before every setState that follows an await; `abortRef` covers review()'s /build
  // call, `confirmAbortRef` covers onConfirmed()'s /submit and /minted calls, and both are
  // aborted on unmount. Guards only — the signing order, the fee logic and what is sent are
  // unchanged.
  const liveRef = React.useRef(true);
  const abortRef = React.useRef(null);
  const confirmAbortRef = React.useRef(null);
  // Set TRUE in the effect body, not only at ref creation: React StrictMode (src/seeker/main.jsx)
  // mounts, runs the cleanup, then re-runs the effect on the SAME instance, so a cleanup-only
  // effect leaves liveRef false forever and every guard fires — a dead Review button, and worse,
  // a wallet-approved signature that is never submitted (verifier on #396, P2-4).
  React.useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
      try { abortRef.current && abortRef.current.abort(); } catch (_) {}
      try { confirmAbortRef.current && confirmAbortRef.current.abort(); } catch (_) {}
    };
  }, []);

  // ── live fee config — never hardcoded, refetched on wallet connect and again right before the
  // Confirm sheet opens (the freshest read this pane can get without polling). ──
  const [cfg, setCfg] = React.useState(null);
  const [cfgPhase, setCfgPhase] = React.useState("loading"); // loading | ok | offline
  const loadCfg = React.useCallback(() => {
    setCfgPhase("loading");
    const q = wallet.connected && wallet.address ? `?wallet=${encodeURIComponent(wallet.address)}` : "";
    toolFetch(`/api/hatchery/config${q}`).then((res) => {
      if (res.ok) { setCfg(res.data); setCfgPhase("ok"); return; }
      setCfgPhase(res.kind === "offline" ? "offline" : "ok"); // /config never itself 4xx/5xxs meaningfully — see header
    });
  }, [wallet.connected, wallet.address]);
  React.useEffect(() => { if (wallet.connected) loadCfg(); }, [wallet.connected, wallet.address, loadCfg]);

  // ── form state ──
  const [name, setName] = React.useState("");
  const [symbol, setSymbol] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [decimals, setDecimals] = React.useState(DEFAULT_DECIMALS);
  const [supply, setSupply] = React.useState(DEFAULT_SUPPLY);
  const [logoFile, setLogoFile] = React.useState(null);
  const [logoPreviewUrl, setLogoPreviewUrl] = React.useState(null);
  const [revokeMint, setRevokeMint] = React.useState(true);
  const [revokeFreeze, setRevokeFreeze] = React.useState(true);
  const [payWith, setPayWith] = React.useState("sol");
  const [formError, setFormError, formErrTick] = useFormError();   // client-side validation, fixable inline
  const [buildError, setBuildError] = React.useState(null); // server refused /build, fixable inline

  // Once /config loads, don't leave payWith pointed at a method that isn't actually enabled.
  React.useEffect(() => {
    if (!cfg) return;
    if (!cfg.solEnabled && cfg.clknEnabled) setPayWith("clkn");
    else if (cfg.solEnabled && !cfg.clknEnabled) setPayWith("sol");
  }, [cfg]);

  React.useEffect(() => () => { try { logoPreviewUrl && URL.revokeObjectURL(logoPreviewUrl); } catch (_) {} }, [logoPreviewUrl]);

  function onPickLogo(e) {
    const f = e.target.files && e.target.files[0];
    e.target.value = ""; // allow re-picking the same file name after a change
    if (!f) return;
    if (!/^image\//.test(f.type)) { setFormError(t("Choose an image file for the logo.")); return; }
    setFormError(null);
    try { logoPreviewUrl && URL.revokeObjectURL(logoPreviewUrl); } catch (_) {}
    setLogoFile(f);
    setLogoPreviewUrl(URL.createObjectURL(f));
  }

  // ── flow state ──
  // form → building (/build in flight) → reviewed (plan in hand, Confirm not yet opened) →
  // signing (wallet + submit + confirmation in flight) → done | failed (on-chain, safe to retry) |
  // ambiguous (unknown outcome, never auto-retry) | unavailable (a plain network hiccup) |
  // orphaned (a MOUNT found a signed-but-not-yet-submitted record — see the recovery effect below)
  const [phase, setPhase] = React.useState("form");
  const [errKind, setErrKind] = React.useState("unavailable");
  const [plan, setPlan] = React.useState(null);       // /build's response
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [outcomeMsg, setOutcomeMsg] = React.useState(null); // text for failed/ambiguous states
  const [result, setResult] = React.useState(null);   // { signature, mintAddress, name, symbol }

  // ── recover an in-flight mint on mount ──────────────────────────────────────────────────────
  // A remount (the bottom nav, the OS backgrounding the app) between the wallet signing and a
  // confirmed answer must never show the ordinary empty form (see the file header and the
  // persistence helpers above). This reads the one persisted record and — for a signature we
  // already know about — re-runs the SAME confirmSignature the live path uses, with the SAME
  // outcome mapping, so what renders here can never disagree with what a live confirm would have
  // said. NEVER rebuilds, NEVER re-submits, NEVER calls /build or /submit from here.
  //
  // ⚠️ `pendingResolvedRef` only latches once a record has actually been RESOLVED (or found
  // absent) — not merely attempted. Two reasons, both from adversarial review on #398:
  //   · item 8 — a record whose `owner` isn't the connected wallet is left completely alone. If
  //     no wallet is connected yet, or the wrong one is, this effect must try again once the
  //     right wallet connects, so the dependency array watches wallet.connected/wallet.address and
  //     the ref is NOT set on an owner mismatch or while disconnected.
  //   · React StrictMode mounts, cleans up, and re-runs effects on the SAME instance
  //     (src/seeker/main.jsx); once a record IS actually resolved the ref stops a second poll from
  //     racing the first. `liveRef` itself still gates every setState after an await, exactly like
  //     every other async guard in this file, for a REAL unmount while a poll is in flight — but,
  //     per item 1, it never gates the PERSISTENCE itself. Every writePending()/announceMinted()
  //     call below happens unconditionally; only the setResult/setPhase/setOutcomeMsg calls that
  //     follow are wrapped in `if (liveRef.current)`.
  const pendingResolvedRef = React.useRef(false);
  React.useEffect(() => {
    if (pendingResolvedRef.current) return;
    if (!wallet.connected || !wallet.address) return; // wait for a wallet before resolving anything
    const rec = readPending();
    if (!rec) { pendingResolvedRef.current = true; return; }
    if (rec.owner !== wallet.address) return; // not this wallet's record — try again if it changes
    pendingResolvedRef.current = true;

    const baseRec = { mintAddress: rec.mintAddress, name: rec.name, symbol: rec.symbol, owner: rec.owner };

    if (rec.stage === "confirmed") {
      setResult({ signature: rec.signature || undefined, mintAddress: rec.mintAddress, name: rec.name, symbol: rec.symbol });
      setPhase("done");
      clearPending(); // item 3: shown once — a later remount is the ordinary form, not a repeat
      return;
    }
    if (rec.stage === "failed") {
      setResult({ signature: rec.signature || undefined, mintAddress: rec.mintAddress, name: rec.name, symbol: rec.symbol });
      setPhase("failed");
      clearPending();
      return;
    }
    if ((rec.stage === "submitted" || rec.stage === "unconfirmed") && rec.signature) {
      setResult({ signature: rec.signature, mintAddress: rec.mintAddress, name: rec.name, symbol: rec.symbol });
      // item 3: a record this old is not worth polling forever — show the ambiguous screen (the
      // signature link still works) instead of re-running a 30-attempt poll on every mount.
      if (Date.now() - rec.at > STALE_POLL_MS) {
        writePending({ ...baseRec, signature: rec.signature, stage: "unconfirmed" });
        setOutcomeMsg(t("Timed out waiting for the network to confirm it."));
        setPhase("ambiguous");
        return;
      }
      setPhase("signing"); // the exact same "waiting for the network" screen the live path shows
      (async () => {
        let rpc;
        try { rpc = rpcFn(); } catch (e) {
          if (liveRef.current) { setOutcomeMsg((e && e.message) || t("RPC layer did not load.")); setPhase("ambiguous"); }
          return;
        }
        let landed;
        try {
          // searchHistory: true — this signature may be minutes or hours old by the time someone
          // reopens the app, and getSignatureStatuses only looks at the recent-status cache
          // without it (sign.js's own note on a manual recheck of an older signature).
          landed = await confirmSignature(rpc, rec.signature, { attempts: 30, searchHistory: true });
        } catch (e) {
          writePending({ ...baseRec, signature: rec.signature, stage: "failed" });
          if (liveRef.current) { setOutcomeMsg((e && e.message) || t("The transaction failed on-chain.")); setPhase("failed"); }
          clearPending(); // item 3: shown once, whether reached directly or via this re-poll
          return;
        }
        if (!landed) {
          writePending({ ...baseRec, signature: rec.signature, stage: "unconfirmed" });
          if (liveRef.current) { setOutcomeMsg(t("Timed out waiting for the network to confirm it.")); setPhase("ambiguous"); }
          return;
        }
        // item 4: the recovery path used to never announce a landed mint at all.
        markConfirmedAndAnnounce(baseRec, rec.signature);
        if (liveRef.current) setPhase("done");
        clearPending(); // item 3
      })();
      return;
    }
    if (rec.stage === "signed") {
      // Either the wallet signed and we never learned whether /submit was reached, or (item 7)
      // readPending() folded a signature-less submitted/unconfirmed record onto this same path —
      // neither can be resolved by polling a signature we don't have. item 6: the mint keypair is
      // server-held and spent in exactly one transaction, so a mint ACCOUNT existing at this
      // address is proof the mint landed, even without the signature to confirm it by.
      setResult({ mintAddress: rec.mintAddress, name: rec.name, symbol: rec.symbol });
      setPhase("signing"); // a brief network check, not a guess
      (async () => {
        let rpc;
        try { rpc = rpcFn(); } catch (_) { if (liveRef.current) setPhase("orphaned"); return; }
        let info;
        try {
          info = await rpc("getAccountInfo", [rec.mintAddress, { encoding: "base64" }]);
        } catch (_) {
          // Could not check — the plain notice, same as before this check existed.
          if (liveRef.current) setPhase("orphaned");
          return;
        }
        if (info && info.value) {
          // The account exists. It could only have been created by the one mint transaction this
          // record is for — that IS proof it landed, signature or not.
          writePending({ ...baseRec, signature: null, stage: "confirmed", announced: false });
          if (liveRef.current) setPhase("done");
          clearPending(); // item 3
          return;
        }
        // Confirmed absent right now — not proof it will NEVER land, so keep the record and the
        // orphan notice, just say what we found rather than leaving it generic.
        if (liveRef.current) { setOutcomeMsg(t("The chain shows no such mint yet.")); setPhase("orphaned"); }
      })();
      return;
    }
  }, [wallet.connected, wallet.address]);

  function validateForm() {
    if (!name.trim() || name.trim().length > 32) return t("Enter a token name, up to 32 characters.");
    if (!symbol.trim() || symbol.trim().length > 10) return t("Enter a token symbol, up to 10 characters.");
    const dec = parseInt(decimals, 10);
    if (!Number.isInteger(dec) || dec < 0 || dec > 9) return t("Decimals must be a whole number from 0 to 9.");
    if (!/^[1-9]\d*$/.test(String(supply || "").trim())) return t("Enter a whole number greater than zero for the supply.");
    if (!logoFile) return t("Choose a logo image.");
    return null;
  }

  async function review() {
    const err = validateForm();
    if (err) { setFormError(err); return; }
    setFormError(null);
    setBuildError(null);
    if (!online) { setPhase("unavailable"); setErrKind("offline"); return; }
    let logo;
    try {
      logo = await prepareLogo(logoFile);
    } catch (e) {
      if (!liveRef.current) return;
      setFormError((e && e.message) || t("Couldn't prepare that logo. Try a different image."));
      return;
    }
    if (!liveRef.current) return;
    setPhase("building");
    try { abortRef.current && abortRef.current.abort(); } catch (_) {}
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const res = await toolFetch("/api/hatchery/build", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        creator: wallet.address,
        name: name.trim(), symbol: symbol.trim(), description: description.trim(),
        decimals: parseInt(decimals, 10), supply: String(supply).trim(),
        imageBase64: logo.base64, imageMime: logo.mime,
        revokeMint, revokeFreeze, payWith,
      }),
      signal: ctrl.signal,
    });
    if (!liveRef.current) return;
    if (!res.ok) {
      if (res.kind === "aborted") return;
      if (res.kind === "offline") { setErrKind("offline"); setPhase("unavailable"); return; }
      if (res.kind === "refused") {
        setBuildError((res.body && res.body.error) || t("That couldn't be built as entered."));
        setPhase("form");
        return;
      }
      setErrKind("unavailable");
      setPhase("unavailable");
      return;
    }
    setPlan(res.data);
    setPhase("reviewed");
    loadCfg(); // freshest possible fee figure before the Confirm sheet shows one
  }

  function openConfirm() { if (plan) setConfirmOpen(true); }
  function cancelConfirm() { setConfirmOpen(false); }

  async function onConfirmed() {
    setConfirmOpen(false);
    setPhase("signing");
    try { confirmAbortRef.current && confirmAbortRef.current.abort(); } catch (_) {}
    const ctrl = new AbortController();
    confirmAbortRef.current = ctrl;
    // ⚠️ item 1 (adversarial review on #398): PERSISTENCE IS NOT setState. Every writePending() /
    // markConfirmedAndAnnounce() call below runs UNCONDITIONALLY, with no liveRef check anywhere
    // near it — a signature that exists is real whether or not this component is still mounted to
    // hear about it, and the whole point of this file's persistence layer is that navigating away
    // must never be how a landed mint's own signature gets thrown away. `setIfLive` gates ONLY the
    // React state updates that follow each persist; it is never a substitute for one.
    const setIfLive = (fn) => { if (liveRef.current) fn(); };
    const owner = wallet.address;
    const baseRec = { mintAddress: plan.mintAddress, name: name.trim(), symbol: symbol.trim(), owner };
    try {
      // Same class of guard as reclaim-sign.js's P2-J finding, and it matters even more here:
      // every authority and the fee payer in this transaction is the creator address /build was
      // called with. If the wallet's live account has drifted from that, refuse outright rather
      // than let a real wallet's own signing rules decide what happens.
      const liveKey = wallet.provider && wallet.provider.publicKey && typeof wallet.provider.publicKey.toString === "function"
        ? wallet.provider.publicKey.toString() : null;
      if (liveKey && liveKey !== wallet.address) {
        throw new Error(t("Your wallet switched accounts — reconnect and start over."));
      }
      if (!wallet.provider || typeof wallet.provider.signTransaction !== "function") {
        throw new Error(t("This wallet can't sign a transaction from this app — try Phantom, Solflare or Backpack."));
      }
      // Wallet signs FIRST — never signAndSendTransaction here. The mint keypair still has to
      // co-sign server-side before this is broadcast; sending it now would submit a
      // one-signature transaction that is missing a required signer and would also be exactly
      // the multi-signer shape Phantom's Lighthouse flags as suspicious (AGENTS.md).
      const { Transaction } = web3();
      const tx = Transaction.from(base64ToBytes(plan.txBase64));
      let signedTx;
      try {
        signedTx = await wallet.provider.signTransaction(tx);
      } catch (e) {
        if (isUserRejection(e)) {
          setIfLive(() => { setPhase("form"); setFormError(t("You declined to sign — nothing was created.")); });
          return;
        }
        throw e;
      }
      // Persist the moment the wallet hands back a signed tx — BEFORE /submit is even called, and
      // before any liveRef check. From here on, a remount can never show an empty form for a mint
      // that may already be broadcasting; see the recovery effect above and the file header.
      writePending({ ...baseRec, signature: null, stage: "signed" });
      const signedTxBase64 = bytesToBase64(signedTx.serialize({ requireAllSignatures: false, verifySignatures: false }));
      // toolFetch says "offline" both when the device was offline BEFORE the request (it never left)
      // and when fetch itself threw — a dropped connection, possibly after the server had the signed
      // mint and broadcast it. Only the first is a clean "nothing was sent" (send-outcome sweep).
      const offlineBefore = typeof navigator !== "undefined" && navigator.onLine === false;
      const subRes = await toolFetch("/api/hatchery/submit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mintAddress: plan.mintAddress, signedTxBase64 }),
        // No abort signal here (verifier on #396, P2-6): the server broadcasts and charges as soon as
        // the request reaches it, so a client-side abort mid-flight could only hide a mint that
        // landed. `setIfLive` below is the guard on what the UI shows; the request itself must finish.

      });
      if (subRes.kind === "aborted") return; // never actually reached — see the note above
      if (!subRes.ok) {
        if (subRes.kind === "offline" && offlineBefore) { setIfLive(() => { setErrKind("offline"); setPhase("unavailable"); }); return; }
        if (subRes.kind === "refused" && subRes.status === 400) {
          // A plain 400 — hatchery.js's own contract: a form-level refusal (tampered/invalid/
          // missing signature). NOTHING was submitted, so this is the one case actually safe to
          // clear and offer a clean retry from.
          clearPending();
          setIfLive(() => { setPhase("form"); setBuildError((subRes.body && subRes.body.error) || t("That mint request could not be submitted — build it again.")); });
          return;
        }
        // Either a 410 (item 2: NOT proof nothing landed — see the /submit contract note above,
        // it fires for a duplicate delivery of an already-broadcast request too) or a 500 (can
        // land AFTER hatchery.js already deleted the pending mint entry — see the file header).
        // Neither is "failed, retry"; only a Solscan check tells the truth. The persisted record
        // is already "signed" with no signature (written above) — exactly the shape the recovery
        // effect treats as "unknown, check Solscan", so nothing more to write here.
        // A lost connection mid-submit lands here too: it may have been broadcast.
        setIfLive(() => {
          setResult({ mintAddress: plan.mintAddress, name: name.trim(), symbol: symbol.trim() });
          setOutcomeMsg((subRes.body && subRes.body.error) || t("Could not confirm whether this was submitted."));
          setPhase("ambiguous");
        });
        return;
      }
      const signature = subRes.data.signature;
      if (!signature) {
        // item 7: a 200 with no signature must not be treated as more resolved than a plain
        // "signed" record — leave it exactly there rather than writing a submitted/unconfirmed
        // stage with nothing to poll (writePending() enforces this too, belt-and-suspenders).
        setIfLive(() => {
          setResult({ mintAddress: plan.mintAddress, name: name.trim(), symbol: symbol.trim() });
          setOutcomeMsg(t("Could not confirm whether this was submitted."));
          setPhase("ambiguous");
        });
        return;
      }
      // The signature is known now — persisted before the confirmation poll even starts, and
      // before any liveRef check, so a remount mid-poll re-runs confirmSignature on the SAME
      // signature rather than being stuck with the earlier "signed, no signature" record.
      writePending({ ...baseRec, signature, stage: "submitted" });
      const CU = typeof window !== "undefined" ? window.CluckUtil : null;
      if (!CU || typeof CU.rpc !== "function") throw new Error(t("RPC layer did not load."));
      const rpc = (method, params) => CU.rpc(method, params);
      let landed;
      try {
        landed = await confirmSignature(rpc, signature);
      } catch (e) {
        // Landed AND failed on-chain. All-or-nothing: nothing was created, nothing was charged.
        writePending({ ...baseRec, signature, stage: "failed" });
        setIfLive(() => {
          setResult({ signature, mintAddress: plan.mintAddress, name: name.trim(), symbol: symbol.trim() });
          setOutcomeMsg((e && e.message) || t("The transaction failed on-chain."));
          setPhase("failed");
        });
        return;
      }
      if (!landed) {
        writePending({ ...baseRec, signature, stage: "unconfirmed" });
        setIfLive(() => {
          setResult({ signature, mintAddress: plan.mintAddress, name: name.trim(), symbol: symbol.trim() });
          setOutcomeMsg(t("Timed out waiting for the network to confirm it."));
          setPhase("ambiguous");
        });
        return;
      }
      // item 4/1: persist + announce unconditionally, then update the UI only if still mounted.
      markConfirmedAndAnnounce(baseRec, signature);
      setIfLive(() => {
        setResult({ signature, mintAddress: plan.mintAddress, name: name.trim(), symbol: symbol.trim() });
        setPhase("done");
      });
    } catch (e) {
      setIfLive(() => { setOutcomeMsg((e && e.message) || String(e)); setPhase("ambiguous"); });
    }
  }

  function startOver() {
    // Whatever the persisted record says at this point, the person is choosing to move on from
    // it — never leave a stale "done"/"failed"/"unconfirmed"/"orphaned" record behind to
    // mis-render on the next mount.
    clearPending();
    setPlan(null);
    setResult(null);
    setOutcomeMsg(null);
    setBuildError(null);
    setFormError(null);
    setPhase("form");
  }

  // The "failed" screen's own retry: the on-chain failure is terminal and all-or-nothing (nothing
  // was created, nothing was charged). ⚠️ item 5 (adversarial review on #398): calling review()
  // unconditionally was DEAD on a RECOVERED failed screen — the form fields (name/symbol/logo) are
  // still at their empty defaults on a fresh mount, so validateForm() fails, formError is set, and
  // nothing visible happens because formError only renders under phase "form", which this never
  // reaches. If there is nothing usable to rebuild from, go to the empty form instead (startOver()
  // already clears the record); only rebuild in place when the session's own form still has valid
  // values to retry with (the LIVE on-chain-failure case, where the person is still on this form).
  function retryAfterFailure() {
    if (validateForm()) { startOver(); return; }
    clearPending();
    review();
  }

  if (!wallet.connected) {
    return (
      <Pane icon="🥚" title="Hatchery">
        <p className="seeker-tool-lede">{t("Mint a real SPL token on Solana — name, symbol, supply and logo, with each authority choice explained in plain words. This creates a token; it doesn't add liquidity or list it anywhere.")}</p>
        <NeedsWallet why="Connect the wallet that will create and pay for this token." wallet={wallet} />
      </Pane>
    );
  }

  const dec = parseInt(decimals, 10) || 0;
  const feeText = feeConfirmLine(cfg, payWith);
  const confirmLines = plan ? [
    <span key="a">{t("Creating")}: <strong>{name.trim()}</strong> (<strong>{symbol.trim()}</strong>)</span>,
    <span key="s">{t("Total supply")}: <strong>{fmtDigits(supply)}</strong> · {dec} {t("decimals")}</span>,
    <span key="f">{feeText}</span>,
    <span key="rm">{revokeMint
      ? t("Mint authority will be revoked — supply is fixed forever, and nobody, including you, can ever mint more.")
      : t("You keep mint authority — you'll be able to mint more of this token later.")}</span>,
    <span key="rf">{revokeFreeze
      ? t("Freeze authority will be revoked — nobody, including us, can ever freeze a holder's tokens.")
      : t("You keep freeze authority — you'd be able to freeze a holder's tokens later.")}</span>,
    <span key="m">{t("This creates a real token on Solana mainnet. It costs a small amount of SOL in network fees regardless of the amount above, and once you approve it, it cannot be undone.")}</span>,
    <span key="w">{t("Your wallet will show the exact amounts before you approve — check them there too.")}</span>,
  ] : [];

  return (
    <Pane icon="🥚" title="Hatchery">
      <p className="seeker-tool-lede">{t("Mint a real SPL token on Solana — name, symbol, supply and logo, with each authority choice explained in plain words. This creates a token; it doesn't add liquidity or list it anywhere — that's a separate step you'd take yourself, elsewhere.")}</p>

      {phase === "form" ? (
        <div className="seeker-hatch-form">
          <label className="seeker-listing-label" htmlFor="hatch-name">{t("Token name")}</label>
          <input id="hatch-name" className="seeker-listing-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={32} placeholder={t("Cluck Coin")} autoComplete="off" />

          <div className="seeker-hatch-row2">
            <div>
              <label className="seeker-listing-label" htmlFor="hatch-symbol">{t("Symbol")}</label>
              <input id="hatch-symbol" className="seeker-listing-input" value={symbol} onChange={(e) => setSymbol(e.target.value)} maxLength={10} placeholder="CLUCK" autoComplete="off" />
            </div>
            <div>
              <label className="seeker-listing-label" htmlFor="hatch-decimals">{t("Decimals")}</label>
              <input id="hatch-decimals" className="seeker-listing-input" inputMode="numeric" value={decimals} onChange={(e) => setDecimals(e.target.value.replace(/\D/g, "").slice(-1))} placeholder="9" />
            </div>
          </div>

          <label className="seeker-listing-label" htmlFor="hatch-supply">{t("Total supply")}</label>
          <input id="hatch-supply" className="seeker-listing-input" inputMode="numeric" value={supply} onChange={(e) => setSupply(e.target.value.replace(/\D/g, ""))} placeholder="1000000000" />
          {supply ? <p className="seeker-tool-note">{fmtDigits(supply)} {t("tokens total")}</p> : null}

          <label className="seeker-listing-label" htmlFor="hatch-desc">{t("Description")} <span className="seeker-hatch-optional">({t("optional")})</span></label>
          <input id="hatch-desc" className="seeker-listing-input" value={description} onChange={(e) => setDescription(e.target.value.slice(0, DESC_MAX))} maxLength={DESC_MAX} placeholder={t("A short line about the token")} />

          <div className="seeker-listing-label" id="hatch-logo-label">{t("Logo")}</div>
          {logoPreviewUrl ? <img className="seeker-hatch-logopreview" src={logoPreviewUrl} alt="" /> : null}
          <input type="file" id="hatch-logo" className="seeker-hatch-fileinput" accept="image/*" onChange={onPickLogo} aria-labelledby="hatch-logo-label" />
          <label htmlFor="hatch-logo" className="seeker-btn seeker-btn-quiet seeker-hatch-filelabel">
            {logoFile ? t("Change logo") : t("Choose a logo image")}
          </label>
          <p className="seeker-tool-note">{t("Any photo works — it's resized and compressed automatically to fit. A pre-made square logo under 100 KB keeps its exact pixels and transparency.")}</p>

          <label className="seeker-lock-toggle">
            <input type="checkbox" checked={revokeMint} onChange={(e) => setRevokeMint(e.target.checked)} />
            <span>
              <span className="seeker-lock-toggle-label">{t("Revoke mint authority")}</span>
              <span className="seeker-lock-toggle-note">{t("Recommended. After the full supply is minted, no more can ever be created — supply is fixed forever. This cannot be undone.")}</span>
            </span>
          </label>
          <label className="seeker-lock-toggle">
            <input type="checkbox" checked={revokeFreeze} onChange={(e) => setRevokeFreeze(e.target.checked)} />
            <span>
              <span className="seeker-lock-toggle-label">{t("Revoke freeze authority")}</span>
              <span className="seeker-lock-toggle-note">{t("Recommended. Nobody — including us — will ever be able to freeze a holder's tokens. This cannot be undone.")}</span>
            </span>
          </label>

          <div className="seeker-listing-label" id="hatch-fee-label">{t("Mint fee")}</div>
          {cfg && !cfg.feeWaived && cfg.solEnabled && cfg.clknEnabled ? (
            <div className="seeker-hatch-payrow" role="group" aria-labelledby="hatch-fee-label">
              <button type="button" className={"seeker-launch-tabbtn" + (payWith === "sol" ? " active" : "")} aria-pressed={payWith === "sol"} onClick={() => setPayWith("sol")}>{t("Pay in SOL")}</button>
              <button type="button" className={"seeker-launch-tabbtn" + (payWith === "clkn" ? " active" : "")} aria-pressed={payWith === "clkn"} onClick={() => setPayWith("clkn")}>{t("Pay in CLKN")}</button>
            </div>
          ) : null}
          <FeeLine cfg={cfg} payWith={payWith} />
          {cfgPhase === "offline" ? <p className="seeker-tool-note">{t("Offline — fee terms will load once you're back online.")}</p> : null}

          <FormError error={formError} tick={formErrTick} id="hatchery-form-error" />
          {buildError ? <p className="seeker-lock-simwarning" role="alert">{buildError}</p> : null}

          {/* ⚠️ Adversarial review P1-5, 2026-09-21. "Review mint" sounds like a preview, and the
              screen it leads to has a "Start over" button — so everything about this step said
              nothing had happened yet. It is not a preview: /api/hatchery/build uploads the logo
              AND the name, symbol and description to Arweave as the first thing it does, before
              it builds anything. That upload is permanent and public, and backing out afterwards
              does not remove it. This app's rule is guardrails BEFORE power (CLAUDE.md), so the
              sentence goes above the button, not in the spinner that appears once it is too
              late. Its own pane header already recorded that /build is "a REAL, permanent action
              — this is not a dry-run"; this is that fact reaching the person it concerns. */}
          <p className="seeker-hatch-permanentnote">
            {t("Tapping this uploads your logo and token details permanently and publicly. That upload can't be deleted afterwards, even if you stop here.")}
          </p>
          <button type="button" className="seeker-btn seeker-listing-runbtn" onClick={review}>{t("Review mint")}</button>
        </div>
      ) : null}

      {phase === "building" ? <Loading label={t("Uploading your logo and token details permanently…")} /> : null}
      {phase === "unavailable" ? <Unavailable kind={errKind} onRetry={review} /> : null}

      {phase === "reviewed" && plan ? (
        <div className="seeker-burn-tokencard">
          <div className="seeker-burn-tokenhead">
            {logoPreviewUrl ? <img className="seeker-hatch-cardlogo" src={logoPreviewUrl} alt="" /> : <span className="seeker-burn-tokenicon">{(symbol.trim() || "?").slice(0, 2).toUpperCase()}</span>}
            <div>
              <div className="seeker-burn-tokenname">{name.trim()} · {symbol.trim()}</div>
              <div className="seeker-tool-note">{t("Mint")}: {shortAddr(plan.mintAddress)}</div>
            </div>
          </div>
          <dl className="seeker-listing-facts">
            <div><dt>{t("Supply")}</dt><dd>{fmtDigits(supply)}</dd></div>
            <div><dt>{t("Decimals")}</dt><dd>{dec}</dd></div>
            <div><dt>{t("Mint authority")}</dt><dd>{revokeMint ? t("Revoked") : t("Kept")}</dd></div>
            <div><dt>{t("Freeze authority")}</dt><dd>{revokeFreeze ? t("Revoked") : t("Kept")}</dd></div>
          </dl>
          <FeeLine cfg={cfg} payWith={payWith} />
          <button type="button" className="seeker-btn seeker-btn-danger seeker-burn-actionbtn" onClick={openConfirm}>{t("Mint")}</button>
          <button type="button" className="seeker-btn seeker-btn-quiet seeker-hatch-startover" onClick={startOver}>{t("Start over")}</button>
        </div>
      ) : null}

      {phase === "signing" ? <Loading label={t("Waiting for your wallet and the network…")} /> : null}

      {/* A record left over from before this pane last unmounted: the wallet had signed, but we
          never learned whether /submit was even reached. See the mount recovery effect above and
          the file header for why this exists — never a rebuild, never a resubmit; the one network
          call this makes is a read-only getAccountInfo check on the mint address (item 6), which
          resolves straight to the DONE screen below when it proves the mint landed. `outcomeMsg`
          carries what that check found — the chain shows no such mint (yet), or nothing extra when
          the check itself couldn't be made — over the same "ambiguous" wording used elsewhere, so
          the guidance is identical either way this pane learns it can't be sure. */}
      {phase === "orphaned" && result ? (
        <div className="seeker-hatch-ambiguous" role="alert">
          <p className="seeker-hatch-outcome-title">{t("Couldn't confirm what happened")}</p>
          <p>{t("A mint you approved was still being sent when you left this screen.")}</p>
          <p>{t("We lost track of whether this went through. Check the mint below on Solscan before doing anything else — starting a new mint now could create and pay for a second token.")}</p>
          {outcomeMsg ? <p className="seeker-tool-note">{outcomeMsg}</p> : null}
          {mintHref(result.mintAddress) ? <a className="seeker-listing-link" href={mintHref(result.mintAddress)} target="_blank" rel="noopener noreferrer">{t("Check the mint on Solscan →")}<span className="ck-sr-only"> {t("(opens in a new tab)")}</span></a> : null}
          <button type="button" className="seeker-btn seeker-btn-quiet" onClick={startOver}>{t("Start a new mint")}</button>
        </div>
      ) : null}

      {phase === "failed" && result ? (
        <div className="seeker-hatch-failed" role="alert">
          <p className="seeker-hatch-outcome-title">{t("Nothing was created")}</p>
          <p>{t("The transaction landed and failed on-chain — because it's all-or-nothing, nothing was created and no fee was charged.")}</p>
          {outcomeMsg ? <p className="seeker-tool-note">{outcomeMsg}</p> : null}
          {txHref(result.signature) ? <a className="seeker-listing-link" href={txHref(result.signature)} target="_blank" rel="noopener noreferrer">{t("View the transaction →")}<span className="ck-sr-only"> {t("(opens in a new tab)")}</span></a> : null}
          <button type="button" className="seeker-btn" onClick={retryAfterFailure}>{t("Try again")}</button>
        </div>
      ) : null}

      {phase === "ambiguous" && result ? (
        <div className="seeker-hatch-ambiguous" role="alert">
          <p className="seeker-hatch-outcome-title">{t("Couldn't confirm what happened")}</p>
          <p>{t("We lost track of whether this went through. Check the mint below on Solscan before doing anything else — starting a new mint now could create and pay for a second token.")}</p>
          {outcomeMsg ? <p className="seeker-tool-note">{outcomeMsg}</p> : null}
          {mintHref(result.mintAddress) ? <a className="seeker-listing-link" href={mintHref(result.mintAddress)} target="_blank" rel="noopener noreferrer">{t("Check the mint on Solscan →")}<span className="ck-sr-only"> {t("(opens in a new tab)")}</span></a> : null}
          {txHref(result.signature) ? <a className="seeker-listing-link" href={txHref(result.signature)} target="_blank" rel="noopener noreferrer">{t("View the transaction →")}<span className="ck-sr-only"> {t("(opens in a new tab)")}</span></a> : null}
          <button type="button" className="seeker-btn seeker-btn-quiet" onClick={startOver}>{t("Start a new mint")}</button>
        </div>
      ) : null}

      {phase === "done" && result ? (
        <div className="seeker-hatch-done">
          <p className="seeker-hatch-outcome-title">🥚 {t("Token created")}</p>
          <p>{result.name} · {result.symbol}</p>
          <p className="seeker-tool-note">{t("Mint")}: {shortAddr(result.mintAddress)}</p>
          <p className="seeker-tool-note">{t("This created the token only — it has no liquidity and isn't listed anywhere yet. Adding liquidity is a separate step you'd take yourself, elsewhere.")}</p>
          {mintHref(result.mintAddress) ? <a className="seeker-listing-link" href={mintHref(result.mintAddress)} target="_blank" rel="noopener noreferrer">{t("View on Solscan →")}<span className="ck-sr-only"> {t("(opens in a new tab)")}</span></a> : null}
          {txHref(result.signature) ? <a className="seeker-listing-link" href={txHref(result.signature)} target="_blank" rel="noopener noreferrer">{t("View the transaction →")}<span className="ck-sr-only"> {t("(opens in a new tab)")}</span></a> : null}
          <button type="button" className="seeker-btn seeker-listing-runbtn" onClick={startOver}>{t("Mint another")}</button>
        </div>
      ) : null}

      <Confirm
        open={confirmOpen}
        title="Confirm mint"
        lines={confirmLines}
        confirmLabel="Create and sign"
        onConfirm={onConfirmed}
        onCancel={cancelConfirm}
        danger
      />
    </Pane>
  );
}
