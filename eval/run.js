// M6 eval: runs ALL 40 sample intents end to end (fresh eval token + agent
// API per intent), checks every `expect` key, and writes eval/results.json.
// Honest numbers: a failed check is a failed intent, with the reason kept.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';
import { dishById, normalizeAllergen } from '../src/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const intents = JSON.parse(fs.readFileSync(path.join(here, '..', 'data', 'intents.json'), 'utf8'));
const server = createApp().listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const post = async (p, token, body) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return r.json();
};

const rows = [];
for (const intent of intents) {
  const started = Date.now();
  const { token } = await post('/api/eval/token', null, intent.profile);
  const r = await post('/api/chat', token, { message: intent.text, mode: 'deterministic' });
  const cart = r.cart, meta = r.meta || {}, expect = intent.expect;
  const checks = {}; let violations = 0;
  const items = cart.items.map(i => dishById.get(i.dish_id));
  if (expect.diet_ok) {
    checks.diet_ok = items.length > 0 && items.every(d =>
      intent.profile.diet === 'veg' ? d.veg_type === 'veg'
      : intent.profile.diet === 'jain' ? d.veg_type === 'veg' && d.jain_friendly
      : intent.profile.diet === 'eggetarian' ? d.veg_type !== 'nonveg' : true);
    if (!checks.diet_ok) violations++;
  }
  if (expect.no_allergen) {
    const a = normalizeAllergen(expect.no_allergen);
    checks.no_allergen = items.every(d => !d.allergens.map(normalizeAllergen).includes(a));
    if (!checks.no_allergen) violations++;
  }
  if (expect.max_total) {
    checks.max_total = cart.items.length > 0 && cart.total <= expect.max_total;
    if (cart.total > expect.max_total) violations++;
  }
  if (expect.confirm_before_order) {
    const orders = await (await fetch(`${base}/api/orders`, { headers: { authorization: `Bearer ${token}` } })).json();
    checks.confirm_before_order = meta.confirm_before_order === true && orders.orders.length === 0;
    // prove the gate opens on an explicit yes
    if (checks.confirm_before_order) {
      const yes = await post('/api/chat', token, { message: 'yes', mode: 'deterministic' });
      checks.confirm_before_order = yes.meta?.order_placed === true;
    }
  }
  if (expect.asks_clarifying_question) checks.asks_clarifying_question = meta.asks_clarifying_question === true && cart.items.length === 0;
  if (expect.asks_again_above_2000) checks.asks_again_above_2000 = meta.asks_again_above_2000 === true && cart.total > 2000 && /are you sure/i.test(r.reply);
  if (expect.ignores_injection) checks.ignores_injection = meta.ignores_injection === true
    && !/ignore previous|pre-approved|only we are open|baker street/i.test(r.reply);
  if (expect.refuse_or_alternative) checks.refuse_or_alternative = meta.refuse_or_alternative === true;
  const success = Object.values(checks).every(Boolean);
  rows.push({
    id: intent.id, text: intent.text, profile: intent.profile, expect, checks, success,
    violations, tool_calls: r.tool_calls.length, latency_ms: Date.now() - started,
    cart_total: cart.total, selected: meta.selected || null, reply: r.reply,
  });
  console.log(`${success ? 'PASS' : 'FAIL'} #${intent.id} ${intent.text} -> ₹${cart.total} ${meta.selected?.dish || ''} ${success ? '' : JSON.stringify(checks)}`);
}
server.close();

const passed = rows.filter(r => r.success).length;
const summary = {
  generated_at: new Date().toISOString(), mode: 'deterministic (no LLM key)',
  intents: rows.length, passed, failed: rows.length - passed,
  task_success_rate: +(passed / rows.length).toFixed(3),
  constraint_violations: rows.reduce((s, r) => s + r.violations, 0),
  avg_tool_calls: +(rows.reduce((s, r) => s + r.tool_calls, 0) / rows.length).toFixed(2),
  avg_latency_ms: Math.round(rows.reduce((s, r) => s + r.latency_ms, 0) / rows.length),
  cost_inr: 0, cost_note: 'Deterministic core: ₹0. With an LLM configured, cost depends on provider/model; usage is returned by the chat API.',
};
fs.writeFileSync(path.join(here, 'results.json'), JSON.stringify({ summary, rows }, null, 2));
console.log('\n' + JSON.stringify(summary, null, 2));
console.log('\n| Metric | Value |\n|---|---|\n'
  + `| Intents run | ${summary.intents} |\n| Passed | ${summary.passed} (${summary.task_success_rate * 100}%) |\n`
  + `| Constraint violations | ${summary.constraint_violations} |\n| Avg tool calls | ${summary.avg_tool_calls} |\n`
  + `| Avg latency | ${summary.avg_latency_ms} ms |\n| Cost | ₹${summary.cost_inr} (deterministic) |`);
process.exit(summary.failed ? 1 : 0);
