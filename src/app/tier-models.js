// Tier routing: each board tier heads its own failover chain. The director
// sets the tier on the card; the worker/merger session then spawns through
// router/auto with PI_ROUTER_CHAIN seeded so the tier model is tried first
// and the default chain is the safety net behind it.

export const DEFAULT_CHAIN = [
  "opencode-go/muse-ember-1.1-free",
  "opencode-go/subq-savant-1.4-free",
  "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
];

export const DEFAULT_TIER_MODELS = {
  fast: "opencode-go/muse-ember-1.1-free",
  standard: "opencode-go/subq-savant-1.4-free",
  strong: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
};

const clean = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

export function tierModelsFromEnv(env = process.env) {
  return {
    fast: clean(env.PIDESK_TIER_FAST) || DEFAULT_TIER_MODELS.fast,
    standard: clean(env.PIDESK_TIER_STANDARD) || DEFAULT_TIER_MODELS.standard,
    strong: clean(env.PIDESK_TIER_STRONG) || DEFAULT_TIER_MODELS.strong,
  };
}

export function chainForTier(tier, env = process.env) {
  const base = clean(env.PI_ROUTER_CHAIN)
    ? env.PI_ROUTER_CHAIN.split(",").map((s) => s.trim()).filter(Boolean)
    : [...DEFAULT_CHAIN];
  const head = tierModelsFromEnv(env)[tier];
  if (!head) return base.join(",");
  return [head, ...base.filter((m) => m !== head)].join(",");
}
