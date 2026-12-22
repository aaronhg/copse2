#!/usr/bin/env node
// Two `run.mjs --json` files → a markdown table: before, after, ratio. node bench/compare.mjs before.json after.json
import { readFileSync } from 'node:fs';
const [a, b] = process.argv.slice(2).map((f) => JSON.parse(readFileSync(f, 'utf8')));
const fmt = (v, u) => (u === 'bytes' ? String(v) : v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(3));
const before = new Map(a.results.map((r) => [r.name, r]));
console.log(`before: ${a.cpu}, node ${a.node} · after: ${b.cpu}, node ${b.node}\n`);
console.log('| what | before | after | ratio |\n|---|---:|---:|---:|');
for (const r of b.results) {
  const p = before.get(r.name); if (!p) { console.log(`| ${r.name} | — | ${fmt(r.value, r.unit)} ${r.unit} | new |`); continue; }
  const calls = p.calls != null ? [` (${p.calls} calls)`, ` (${r.calls} calls)`] : ['', ''];
  const x = p.value / r.value;
  console.log(`| ${r.name} | ${fmt(p.value, p.unit)} ${p.unit}${calls[0]} | ${fmt(r.value, r.unit)} ${r.unit}${calls[1]} | ${x >= 10 ? x.toFixed(0) : x.toFixed(1)}× |`);
}
