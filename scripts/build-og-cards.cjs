#!/usr/bin/env node
/**
 * Renders the 1200x630 share cards in public/og/. All wording lives in CONFIG below, so a
 * rename is one edit and one re-run:
 *
 *   NODE_PATH=/opt/node-tools/node_modules node scripts/build-og-cards.cjs
 *
 * The cards carry no brand name. The mascot crop deliberately stops above the name printed
 * under the bird in public/cluck-norris-mascot.jpg (see ART).
 */
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PUB = path.join(ROOT, "public");

const CONFIG = {
  footer: "clucknorris.app",
  cards: [
    { file: "school-card.png", kicker: "FREE CRYPTO SCHOOL",
      title: "Learn crypto before it costs you.",
      sub: "Free Solana crypto school · 10 languages · no wallet, no signup" },
    { file: "solana-room-card.png", kicker: "PLAIN ENGLISH",
      title: "The Solana Room",
      sub: "How Solana actually works, in plain English — free" },
    { file: "firepit-card.png", kicker: "FIREPIT",
      title: "Clear out junk tokens. Get your SOL back.",
      sub: "Free and non-custodial — you sign, we never hold anything" },
    { file: "locker-room-card.png", kicker: "LOCKER ROOM",
      title: "Lock your project's tokens. Let holders check it.",
      sub: "Free, on Jupiter Lock — you sign, we take nothing" },
    { file: "airdrop-card.png", kicker: "AIRDROPPER",
      title: "Send your token to many wallets. Free.",
      sub: "No tool fee — you sign, and pay only Solana's network costs" },
    { file: "project-burn-card.png", kicker: "PROJECT BURN",
      title: "Burn your own supply. Show the receipt.",
      sub: "No cut taken — you sign, and get a receipt verified on-chain" },
  ],
};

// The part of the mascot art above the printed name, in the source image's own pixels.
const ART = { file: "cluck-norris-mascot.jpg", w: 680, h: 453, crop: { x: 160, y: 8, w: 370, h: 292 } };

const b64 = (p) => fs.readFileSync(p).toString("base64");
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function html(card) {
  const font = (f) => `url(data:font/woff2;base64,${b64(path.join(PUB, "vendor", "fonts", f))}) format('woff2')`;
  const scale = 420 / ART.crop.w;
  const titleSize = card.title.length > 36 ? 60 : card.title.length > 24 ? 68 : 88;
  return `<!doctype html><meta charset="utf-8"><style>
@font-face{font-family:Anton;src:${font("anton-400-latin.woff2")}}
@font-face{font-family:'Chakra Petch';src:${font("chakra-petch-400-latin.woff2")}}
*{margin:0;padding:0;box-sizing:border-box}
body{width:1200px;height:630px;overflow:hidden;position:relative;color:#FFF1DC;
  background:radial-gradient(900px 620px at 12% 0%,#3a1d0c 0%,#0b0c10 62%);font-family:'Chakra Petch',sans-serif}
.bar{position:absolute;left:0;top:0;bottom:0;width:14px;background:linear-gradient(180deg,#FFB627,#FF7A18,#E81E0E)}
.art{position:absolute;right:54px;top:110px;width:420px;height:${Math.round(ART.crop.h * scale)}px;border-radius:28px;
  background:#000 url(data:image/jpeg;base64,${b64(path.join(PUB, ART.file))}) no-repeat;
  background-size:${ART.w * scale}px ${ART.h * scale}px;background-position:${-ART.crop.x * scale}px ${-ART.crop.y * scale}px;
  border:3px solid rgba(255,122,24,.65)}
.text{position:absolute;left:72px;top:40px;width:610px;height:470px;display:flex;flex-direction:column;justify-content:center}
.k{font-family:Anton;font-size:26px;letter-spacing:5px;color:#FF7A18;margin-bottom:18px}
h1{font-family:Anton;font-weight:400;font-size:${titleSize}px;line-height:1.14;letter-spacing:.5px}
p{font-size:29px;line-height:1.4;color:#FFD9A0;margin-top:24px}
footer{position:absolute;left:72px;right:54px;bottom:34px;padding-top:22px;border-top:2px solid rgba(255,182,39,.35);
  font-family:Anton;font-size:32px;letter-spacing:1.5px;color:#FFB627}
</style><div class="bar"></div><div class="art"></div>
<div class="text"><div class="k">${esc(card.kicker)}</div><h1>${esc(card.title)}</h1><p>${esc(card.sub)}</p></div>
<footer>${esc(CONFIG.footer)}</footer>`;
}

// A 256-colour palette PNG is about a quarter of the size. sharp is optional here: without it the
// card is written as Chromium rendered it, only larger.
async function shrink(buf) {
  let sharp;
  try { sharp = require("sharp"); } catch (_) { return buf; }
  return sharp(buf).png({ palette: true, colours: 256, dither: 1, compressionLevel: 9 }).toBuffer();
}

(async () => {
  const { chromium } = require("playwright");
  const out = path.join(PUB, "og");
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
    for (const card of CONFIG.cards) {
      await page.setContent(html(card), { waitUntil: "load" });
      await page.evaluate(() => document.fonts.ready);
      // A title that no longer fits after a wording change must fail here, not ship clipped.
      const fits = await page.evaluate(() => {
        const t = document.querySelector(".text");
        return t.scrollHeight <= t.clientHeight && t.scrollWidth <= t.clientWidth;
      });
      if (!fits) throw new Error(`${card.file}: the text does not fit the card`);
      const file = path.join(out, card.file);
      fs.writeFileSync(file, await shrink(await page.screenshot({ type: "png" })));
      console.log(`public/og/${card.file}  ${Math.round(fs.statSync(file).size / 1024)} KB`);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
