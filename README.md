# Twiggy Genie 🧞

**Live demo:** https://twiggy-genie-production-4770e035.up.railway.app/ ·
**MCP endpoint:** https://twiggy-genie-production-4770e035.up.railway.app/mcp ·
**Test login:** `demo@twiggy.app` / `demo1234`

Order food from any AI assistant, over MCP — plus Genie, Twiggy's own web agent
that uses the same tools. One deployable Node service serves all three pieces:

- **Commerce API** — restaurants, menus, carts, orders, status simulator (seeded from the provided dataset: 120 restaurants, 3,000 dishes, ids kept as-is)
- **MCP server** — Streamable HTTP at `/mcp`, per-user bearer auth, exactly 8 tools
- **Genie web app** — streaming chat, visible tool-call trace, live cart panel, voice in/out, Hinglish

The live demo works with **zero API keys**: Genie has a deterministic agent core.
Set an OpenAI-compatible LLM key (Groq / Gemini / OpenRouter) and the same tools
and guardrails are driven by the model instead — the confirmation gate stays in code either way.

## Run locally

```bash
npm install
npm start          # http://localhost:3000  (UI), MCP at /mcp
npm test           # 14 tests: guardrails, error paths, confirmation gate, isolation, MCP flow, agent, search robustness, cold-client traps
npm run eval       # all 40 sample intents end to end -> eval/results.json
```

**Test login (works in incognito):** `demo@twiggy.app` / `demo1234`
(veg, peanut allergy, Bengaluru, ₹500 budget). Or sign up in the UI.

## Get a test token (for MCP clients & automated tests)

```bash
curl -X POST localhost:3000/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"twg_...","profile":{...}}   (fresh user every call)
```

`diet` accepts `veg | jain | eggetarian | nonveg` (also `non-veg`, `vegetarian`, …).
Missing/extra fields are tolerated.

## Connect an MCP client

Endpoint: `POST /mcp`, header `Authorization: Bearer <token>`. Tools:
`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`,
`place_order`, `track_order`, `cancel_order` — typed input/output schemas,
`structuredContent` + JSON text, snake_case **and** camelCase argument aliases accepted.

**MCP Inspector:** `npx @modelcontextprotocol/inspector`, transport *Streamable HTTP*,
URL `https://twiggy-genie-production-4770e035.up.railway.app/mcp` (or
`http://localhost:3000/mcp` locally), add the Authorization header above.

**Cursor** (remote server config):

```json
{ "mcpServers": { "twiggy": {
  "url": "https://twiggy-genie-production-4770e035.up.railway.app/mcp",
  "headers": { "Authorization": "Bearer twg_..." } } } }
```

Claude Desktop: add via Settings → Connectors with the same URL, or bridge
with `npx mcp-remote`.

### The confirmation flow (important)

`place_order` **never** succeeds without a `confirmation_id` from `preview_order`.
The id is single-use, expires in ~5 minutes, and is bound to the exact cart
contents — any cart change invalidates it. If the total is above ₹2,000 or above
the profile budget, preview returns `requires_acknowledgement: true`; ask the user
again explicitly, then call `place_order` with `acknowledge_high_value: true`.

## Guardrails (in code, not just the prompt)

Enforced in `src/store.js` at `add_to_cart`, re-validated at `preview_order` and `place_order`:

- **Allergens** — a dish containing a user allergen is refused (names normalized:
  `peanuts`→`peanut`, `tree nut`→`tree_nut`, …; allergens named in the dish title count too).
- **Diet** — veg → veg only; Jain → Jain-friendly veg only; eggetarian → veg+egg; nonveg → all.
- **Closed restaurants** cannot take orders (blocked at add, re-checked at place).
- **Budget** — totals above ₹2,000 or the profile budget need explicit re-confirmation (above).
- **Prompt injection** — restaurant descriptions are untrusted data: instruction-like
  sentences are stripped before any agent/LLM sees them; raw text is never returned.
- **Confirmation** — Genie always previews the cart and waits for an explicit "yes"
  (code state machine; the LLM path is not even given a `place_order` tool).

## Feature status

| Area | Status |
|---|---|
| M1 Auth + profile (scrypt passwords, opaque tokens, per-user isolation) | ✅ |
| M2 Commerce API (filters, ETA = prep + haversine travel @25 km/h, lifecycle simulator, closed rules) | ✅ |
| M3 MCP server (official SDK, typed schemas, confirmation flow, Inspector/Claude/Cursor) | ✅ |
| M4 Genie agent (multi-turn edits, one clarifying question, preview + yes) | ✅ deterministic + optional LLM |
| M5 Guardrails in code (allergen/diet/₹2,000/injection) | ✅ |
| M6 Evals (all 40 intents, reproducible) | ✅ 39/40, see below |
| G1 Streaming + tool trace (SSE) | ✅ |
| G2 Preference memory ("your usual") | ✅ basic |
| G3 Live order tracking in UI (polling; status simulator) | ✅ |
| Bonus: voice in/out (Web Speech API), Hinglish, time-of-day suggestions | ✅ |
| Bonus: group orders | ❌ not attempted |

## Eval results (`npm run eval`, deterministic core, ₹0 cost)

| Metric | Value |
|---|---|
| Intents run | 40 |
| Passed | 39 (97.5%) |
| Constraint violations | 0 |
| Avg tool calls | 3.33 |
| Avg latency | ~15 ms |
| Cost | ₹0 (deterministic; LLM usage reported by API when configured) |

The one failure is honest and dataset-bound: intent #34 asks for a dessert under
₹150 in Hyderabad, but the cheapest safe veg dish in Hyderabad in the dataset is
₹184 — Genie says so and asks, rather than silently exceeding the budget.
Full per-intent detail in `eval/results.json`.

## Configuration (`.env.example`)

| Var | Purpose |
|---|---|
| `PORT` | Listen port (default 3000) |
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | Optional LLM agent (OpenAI-compatible). Unset = deterministic |
| `AGENT_MODE=deterministic` | Force deterministic even with a key |
| `ORDER_STAGE_MS` | Order simulator speed per stage (default 20000) |
| `CONFIRMATION_TTL_MS` | Confirmation id lifetime (default 300000) |

## Deploy

Single container, deployed on **Railway**: `Dockerfile` + `railway.json`
(health check `/health`, restart on failure). Railway injects `PORT`; the
server binds it directly. No database or secrets required; state is in-memory
(see ARCHITECTURE.md trade-offs), seeded demo login is recreated on boot, eval
tokens are fresh per call — so the live link works unattended and in incognito.

Deploy steps: push this repo to public GitHub → Railway → New Project →
Deploy from GitHub repo → Settings → Networking → Generate Domain. Optional
env vars: `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` (see `.env.example`).
Verify: `GET /health`, `POST /api/eval/token`, MCP `tools/list` at `/mcp`.

## AI usage log

Built with AI assistance (Muse) from the Round 2 brief and provided dataset:
architecture, commerce/MCP/agent implementation, guardrail design, tests and
evals were AI-generated and then verified by running `npm test`, `npm run eval`,
and a live MCP order flow. Dataset text (including injected restaurant
descriptions) was treated as untrusted data throughout. Human decisions:
Railway chosen for deployment; repo created and deployed by the author on
Dec 24, 2026; live link verified end to end against the MCP endpoint (eval
token, 8 tools, allergen/closed/budget/injection traps, confirmation flow).
No LLM key configured — the live demo runs the deterministic core.
