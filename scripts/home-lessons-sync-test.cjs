#!/usr/bin/env node
"use strict";
// The homepage's "Continue: <next lesson>" button (public/home.html) carries its own copy of the
// Incubator and core-course lesson ids and titles, because home.html is a static page served
// outside the React school. A renamed, added or reordered lesson in src/App.jsx would leave that
// button pointing at the wrong lesson or showing a stale title. This compares the two, in order.
const fs = require("fs");
const path = require("path");
const { loadArray } = require("../lib/curriculum");

let failures = 0;
const ok = (name, cond, detail) => {
  if (cond) console.log("  ✓ " + name);
  else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); }
};
const html = fs.readFileSync(path.join(__dirname, "..", "public", "home.html"), "utf8");
function homeArray(name) {
  const m = new RegExp("var " + name + " = (\\[\\[[\\s\\S]*?\\]\\]);").exec(html);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch (_) { return null; }
}
console.log("\nHomepage lesson lists match the school\n");
for (const [homeName, appName] of [["BASICS", "INCUBATOR_LESSONS"], ["COURSE", "LESSONS"]]) {
  const home = homeArray(homeName);
  const app = loadArray("src/App.jsx", appName).map((l) => [l.id, l.title]);
  ok(`home.html ${homeName} is readable`, Array.isArray(home), "var " + homeName + " = [[…]]; not found or not JSON");
  if (!Array.isArray(home)) continue;
  ok(`${homeName} has the same ${app.length} lessons as ${appName}`, home.length === app.length, `home ${home.length}, App.jsx ${app.length}`);
  const diff = app.map((a, i) => [i, a, home[i]]).filter(([, a, h]) => !h || a[0] !== h[0] || a[1] !== h[1]);
  ok(`${homeName} ids and titles match ${appName} in order`, diff.length === 0,
    diff.slice(0, 3).map(([i, a, h]) => `#${i}: App.jsx ${JSON.stringify(a)} vs home ${JSON.stringify(h)}`).join("; "));
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
