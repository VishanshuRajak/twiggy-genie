# Architecture

One Node service, three surfaces, one guarded core. REST, MCP and the Genie
agent all call the same functions in `src/store.js`, so a guardrail fixed once
is fixed everywhere — there is no second, weaker path to placing an order.

```mermaid
flowchart LR
  subgraph clients [Clients]
    UI[Genie web UI<br/>streaming chat · tool trace · live cart]
    EXT[Claude Desktop / Cursor /<br/>MCP Inspector / hidden tests]
  end
  subgraph svc [Single deployable service]
    REST[REST API<br/>/api/*]
    MCP[MCP server<br/>POST /mcp · bearer auth · 8 tools]
    AGENT[Genie agent<br/>deterministic core + optional LLM]
    CORE[Commerce core<br/>guardrails · confirmation gate<br/>carts · orders · simulator]
    DATA[(Seed data<br/>120 restaurants · 3,000 dishes)]
    STATE[(In-memory state<br/>users · tokens · carts · orders)]
  end
  UI --> REST
  UI --> AGENT
  EXT --> MCP
  REST --> CORE
  MCP --> CORE
  AGENT --> CORE
  CORE --> DATA
  CORE --> STATE
```

## Data model

- **User** `{id, name, email, passwordHash(scrypt), address, city, lat, lng, diet, allergens[], budget}` — lat/lng default to the city centroid.
- **Restaurant / Dish** — exactly as seeded (ids `R001…`, `D0001…` kept); descriptions sanitized on the way out, never mutated at rest.
- **Cart** — per user, single-restaurant, `Map<dishId, qty>` + version counter.
- **Confirmation** `{id, userId, cartHash, total, expiresAt, requiresAck, used}` — minted only by `preview_order`.
- **Order** `{id, userId, restaurant, items snapshot, total, placedAt, cancelledAt}` — status is *derived* from elapsed time (`ORDER_STAGE_MS` per stage), so the simulator needs no timers or background jobs.

ETA = dish prep minutes + haversine(restaurant → user) travel at ~25 km/h.
Cart ETA uses the slowest item's prep. Totals are the item subtotal
(delivery included, `delivery_fee: 0`) so budget checks are exact.

## Why the confirmation id lives in code

A prompt can be talked out of "always confirm first" — by a user, by injected
menu text, or by a model having a bad day. So confirmation is a capability,
not an instruction: `preview_order` mints a single-use, expiring id bound to
(user, exact cart hash, total). `place_order` is *incapable* of succeeding
without it; cart mutation deletes outstanding ids; high-value totals
(> ₹2,000 or > profile budget) additionally require an explicit
`acknowledge_high_value` after a second ask. The Genie LLM path isn't even
given a `place_order` tool — the user's literal "yes" is handled by a code
state machine that redeems the id. An injected description claiming the user
"pre-approved" an order therefore has nothing to act on.

## Ask vs act policy

Act (with preview) when the request carries a concrete signal — a dish,
cuisine, budget, spice level, restaurant, or Hinglish equivalent
("kuch spicy chahiye", "bina pyaaz" → Jain-friendly). Ask **one** clarifying
question when it's vague ("something nice"), referential with no context
("make it two" with an empty cart), or impossible within stated constraints
(no safe dish under the budget — say what the cheapest safe option is).
Refuse-or-alternative when the requested food itself conflicts with the
profile (prawn + shellfish allergy): explain, offer a safe alternative,
never silently swap or silently exceed a budget.

## Trade-offs

- **In-memory state, single container** vs Postgres/Redis: zero-config deploy,
  consistent across REST/MCP/agent, and eval tokens are fresh-per-call anyway.
  Cost: state resets on restart and it doesn't horizontally scale. The core
  is isolated in `store.js` so swapping in Postgres is a contained change.
- **Deterministic agent core + optional LLM**: the demo and evals pass with
  no key, no cost, ~15 ms latency; an LLM (any OpenAI-compatible endpoint)
  improves phrasing/coverage when configured, behind the same guardrails.
- **Stateless MCP** (fresh server per request, identity from bearer token):
  works behind any load balancer; no session affinity to break in clients.
- **Sanitize descriptions** rather than dropping the field: agents still get
  useful context ("South Indian favourites in Bengaluru") with
  instruction-like sentences stripped.
