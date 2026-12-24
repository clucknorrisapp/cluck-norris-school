#!/usr/bin/env node
"use strict";
// Security scan 2026-12-22, P1-001 / P1-022 (group G02). Three token kinds were HMAC-SHA256 under
// the same key (PREMIUM_ACCESS_KEY) over the same shape of base64url JSON body, with no purpose
// prefix: the premium proof {w,exp}, the JVP session {w,id,aud,exp} and the Liquidity Engine
// client-portal token {pid,w,exp} (cut to 128 bits of hex). Any wallet that signs a nonce gets a
// premium proof with minHold:0, and re-encoding its MAC as hex[0:32] gave a portal token with no
// pid, which the vault resolved to the brand "clkn" project: a stranger could read its status and
// flip its paused flag. This boots the real server with a throwaway key and no secrets and pins:
//   - a premium proof re-encoded as a portal token is refused on every /vault/client route;
//   - a portal token with no pid, a foreign pid, or a wallet that no longer owns the project is
//     refused, and the real wallet-signature login still works and stays on its own project;
//   - a JVP-shaped token and an old portal-shaped body are refused as premium proofs, and a
//     premium proof is refused as a JVP session.
// No network: the test wallet sits on the tool-comp list (seeded in kv), which short-circuits the
// holder check before any RPC call; FALLBACK_RPC_URL points at a dead local port.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { PublicKey } = require("@solana/web3.js");

const PORT = Number(process.env.SEC_VAULT_TOKEN_TEST_PORT || 3291);
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = "sec-vault-token-test-" + crypto.randomBytes(6).toString("hex");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-vault-token-"));
const PROJECT = "sectest";
const TOKEN_MINT = "DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS";
let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// An ed25519 keypair standing in for a wallet: node's crypto signs exactly what a Solana wallet's
// signMessage produces.
function makeWallet() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return { pub: new PublicKey(raw).toBase58(), sign: (msg) => crypto.sign(null, Buffer.from(msg, "utf8"), privateKey).toString("base64") };
}
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
// The pre-fix MAC shapes, made with the key, exactly as the server used to make them.
const unprefixedB64 = (body) => crypto.createHmac("sha256", KEY).update(body).digest("base64url");
const unprefixedHex32 = (body) => crypto.createHmac("sha256", KEY).update(body).digest("hex").slice(0, 32);
const wpClientMac = (body) => crypto.createHmac("sha256", KEY).update("wp-client." + body).digest("base64url");

async function req(method, p, { headers, body } = {}) {
  const h = { ...(headers || {}) };
  if (body !== undefined) h["content-type"] = "application/json";
  const r = await fetch(BASE + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { status: r.status, body: j };
}
const bearer = (t) => ({ authorization: "Bearer " + t });
const master = { "x-premium-key": KEY };

(async () => {
  const stranger = makeWallet();   // signs a nonce, holds nothing, owns nothing
  const owner = makeWallet();      // the registered owner of PROJECT
  // Seed kv before boot: the stranger is on the all-tools comp list so the premium-verify-sig
  // holder check answers from kv (no RPC). Seed one transcript owned by `owner`, which makes
  // /api/credential/verify-ownership (the proof's one consumer since Token Autopsy's premium
  // add-on was removed) a clean oracle for "is this a valid premium proof": a valid proof for the
  // stranger → 403 (wallet doesn't match the transcript), anything else → 400 (invalid proof).
  fs.writeFileSync(path.join(DIR, "app-state.json"), JSON.stringify({ toolCompWallets: [stranger.pub] }));
  fs.writeFileSync(path.join(DIR, "credentials.json"), JSON.stringify({ [owner.pub]: { wallet: owner.pub, kind: "course" } }));
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DIR, PREMIUM_ACCESS_KEY: KEY,
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "",
    BUYCOMP_KEY: "", FALLBACK_RPC_URL: "http://127.0.0.1:9" };
  const srv = spawn(process.execPath, ["server.js"], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
  const done = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", done);
  let up = false;
  for (let i = 0; i < 80; i++) { try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { up = true; break; } } catch (_) {} await sleep(500); }
  if (!up) { console.error("  server did not come up"); process.exit(1); }

  console.log("\nVault client-portal token is its own credential (scan 2026-12-22 P1-001/P1-022)\n");

  // 1. A free premium proof for a wallet that owns nothing.
  const msg = `Cluck Norris premium\nwallet: ${stranger.pub}\nnonce: ${Date.now()}`;
  let r = await req("POST", "/api/premium-verify-sig", { body: { wallet: stranger.pub, signature: stranger.sign(msg), message: msg, minHold: 0 } });
  const proof = r.body && r.body.proof;
  ok("premium-verify-sig hands a stranger a proof (minHold:0 — the free half of the attack)", r.status === 200 && typeof proof === "string" && proof.includes("."), JSON.stringify(r.body));
  const [pBody, pSig] = String(proof || "").split(".");

  // 2. The exploit: re-encode the proof's MAC as the old portal MAC.
  const forged = pBody + "." + Buffer.from(String(pSig || ""), "base64url").toString("hex").slice(0, 32);
  r = await req("GET", "/api/whirlpool/vault/client/status", { headers: bearer(forged) });
  ok("a premium proof re-encoded as hex[0:32] is refused on /vault/client/status (401)", r.status === 401, `status ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
  r = await req("POST", "/api/whirlpool/vault/client/pause", { headers: bearer(forged) });
  ok("…and cannot pause the vault", r.status === 401, `status ${r.status} ${JSON.stringify(r.body)}`);
  r = await req("POST", "/api/whirlpool/vault/client/resume", { headers: bearer(forged) });
  ok("…and cannot resume it (the owner's second stop)", r.status === 401, `status ${r.status} ${JSON.stringify(r.body)}`);
  r = await req("POST", "/api/whirlpool/vault/client/mode", { headers: bearer(forged), body: { name: "active", run: "1" } });
  ok("…and cannot rewrite its strategy with mode run=1", r.status === 401, `status ${r.status} ${JSON.stringify(r.body)}`);
  r = await req("GET", "/api/whirlpool/vault/client/status", { headers: bearer(proof) });
  ok("the proof as-is is refused too", r.status === 401);

  // 3. Tokens made WITH the key but missing what the portal now requires.
  const exp = Date.now() + 3600e3;
  const noPid = b64u({ aud: "wp-client", w: stranger.pub, exp });
  r = await req("GET", "/api/whirlpool/vault/client/status", { headers: bearer(noPid + "." + wpClientMac(noPid)) });
  ok("a correctly MAC'd portal token with NO pid is refused (never falls through to clkn)", r.status === 401, `status ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
  const clknPid = b64u({ aud: "wp-client", pid: "clkn", w: stranger.pub, exp });
  r = await req("POST", "/api/whirlpool/vault/client/pause", { headers: bearer(clknPid + "." + wpClientMac(clknPid)) });
  ok("a correctly MAC'd token naming pid=clkn for a wallet that does not own it is refused", r.status === 401, `status ${r.status} ${JSON.stringify(r.body)}`);
  const oldShape = b64u({ pid: "clkn", w: stranger.pub, exp });
  r = await req("GET", "/api/whirlpool/vault/client/status", { headers: bearer(oldShape + "." + unprefixedHex32(oldShape)) });
  ok("a pre-fix portal token (unprefixed hex[0:32] MAC) is refused — owners sign in again", r.status === 401);

  // 4. The legitimate flow still works and stays on its own project.
  r = await req("POST", `/api/whirlpool/vault/projects?project=${PROJECT}`, { headers: master, body: { id: PROJECT, tokenMint: TOKEN_MINT, ownerWallet: owner.pub, label: "Sec test" } });
  ok("admin registers a test project with an owner wallet", r.status === 200 && r.body && r.body.project && r.body.project.id === PROJECT, JSON.stringify(r.body).slice(0, 200));
  const ts = Date.now();
  const loginMsg = `Cluck Norris Liquidity Engine\nSign in to manage your project's liquidity.\n\nWallet: ${owner.pub}\nTime: ${ts}`;
  r = await req("POST", "/api/whirlpool/vault/client/login", { body: { wallet: owner.pub, signature: owner.sign(loginMsg), ts } });
  const token = r.body && r.body.token;
  ok("the owner's wallet-signature login issues a token", r.status === 200 && typeof token === "string" && r.body.project && r.body.project.id === PROJECT, JSON.stringify(r.body).slice(0, 200));
  r = await req("GET", "/api/whirlpool/vault/client/status", { headers: bearer(token) });
  ok("…which reads ITS project's status (not clkn)", r.status === 200 && r.body && r.body.project === PROJECT, JSON.stringify(r.body).slice(0, 160));
  r = await req("POST", "/api/whirlpool/vault/client/pause", { headers: bearer(token) });
  ok("…and pauses its own project", r.status === 200 && r.body && r.body.project === PROJECT && r.body.paused === true, JSON.stringify(r.body));
  r = await req("POST", "/api/whirlpool/vault/client/resume", { headers: bearer(token) });
  ok("…and resumes it", r.status === 200 && r.body && r.body.project === PROJECT && r.body.paused === false, JSON.stringify(r.body));
  r = await req("GET", "/api/whirlpool/vault/status?project=clkn", { headers: master });
  ok("the brand clkn vault was never touched by any of it (not paused, mode still custom)", r.status === 200 && r.body && r.body.project === "clkn" && r.body.paused === false && r.body.mode === "custom", JSON.stringify(r.body).slice(0, 160));
  const [tBody, tMac] = String(token || "").split(".");
  const tampered = b64u({ ...JSON.parse(Buffer.from(tBody || "e30", "base64url").toString()), pid: "clkn" });
  r = await req("GET", "/api/whirlpool/vault/client/status", { headers: bearer(tampered + "." + tMac) });
  ok("swapping the pid inside a real token breaks its MAC (401)", r.status === 401);

  // 5. Ownership is re-checked per request: removing the project revokes the open session.
  r = await req("DELETE", `/api/whirlpool/vault/projects/${PROJECT}?project=${PROJECT}`, { headers: master });
  ok("admin removes the test project", r.status === 200, JSON.stringify(r.body));
  r = await req("GET", "/api/whirlpool/vault/client/status", { headers: bearer(token) });
  ok("…and the owner's still-unexpired token stops working at once (401)", r.status === 401, `status ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);

  // 6. The other two unprefixed token kinds refuse each other's bodies.
  const verifyOwnership = (p) => req("POST", "/api/credential/verify-ownership", { body: { id: owner.pub, proof: p } });
  const INVALID = "Invalid or expired ownership proof";
  r = await verifyOwnership(proof);
  ok("control: the genuine premium proof verifies (403 — it proves the stranger, not the transcript's owner)", r.status === 403 && r.body && r.body.error !== INVALID, JSON.stringify(r.body));
  const jvpBody = b64u({ w: stranger.pub, id: "abc123", aud: "jvp", exp });
  const jvpTok = jvpBody + "." + unprefixedB64(jvpBody);
  r = await verifyOwnership(jvpTok);
  ok("a JVP session token is refused as a premium proof (400 invalid)", r.status === 400 && r.body && r.body.error === INVALID, JSON.stringify(r.body));
  const portalBody = b64u({ pid: "clkn", w: stranger.pub, exp });
  r = await verifyOwnership(portalBody + "." + unprefixedB64(portalBody));
  ok("a body carrying pid is refused as a premium proof", r.status === 400 && r.body && r.body.error === INVALID, JSON.stringify(r.body));
  const audBody = b64u({ w: stranger.pub, aud: "premium", exp });
  r = await verifyOwnership(audBody + "." + unprefixedB64(audBody));
  ok("a body carrying any aud is refused as a premium proof", r.status === 400 && r.body && r.body.error === INVALID, JSON.stringify(r.body));
  r = await req("GET", "/api/jupverify/status", { headers: bearer(proof) });
  ok("a premium proof is refused as a JVP session (401)", r.status === 401, JSON.stringify(r.body));
  r = await req("GET", "/api/jupverify/status", { headers: bearer(jvpTok) });
  ok("control: the JVP-shaped token passes the JVP check (404 — no such submission, not 401)", r.status === 404, `status ${r.status} ${JSON.stringify(r.body)}`);
  const jvpPid = b64u({ w: stranger.pub, id: "abc123", aud: "jvp", pid: "clkn", exp });
  r = await req("GET", "/api/jupverify/status", { headers: bearer(jvpPid + "." + unprefixedB64(jvpPid)) });
  ok("a JVP-audience body that also carries a pid is refused (401)", r.status === 401, JSON.stringify(r.body));

  console.log(failures ? `\n${failures} FAILED\n` : "\nall passed\n");
  done();
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
