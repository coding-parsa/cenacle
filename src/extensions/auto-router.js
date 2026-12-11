// Auto-failover router: a pi virtual model that walks a chain of physical
// models. Registered from an extension (pi's own mechanism, see
// docs/virtual-models.md): a fresh user request starts at the chain head
// (or wherever state left it), continuations stay sticky on the model that
// worked, and each automatic retry advances to the next model.
// Chain comes from PI_ROUTER_CHAIN="provider/id,provider/id,...".

function parseChain(raw) {
  return String(raw || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const slash = part.indexOf("/");
      if (slash <= 0) return null;
      return { provider: part.slice(0, slash), id: part.slice(slash + 1) };
    })
    .filter(Boolean);
}

export default function autoRouter(pi) {
  const chain = parseChain(process.env.PI_ROUTER_CHAIN);
  if (!chain.length) return;

  const find = (ctx, index) => {
    const clamped = Math.max(0, Math.min(index, chain.length - 1));
    for (let i = clamped; i < chain.length; i++) {
      const model = ctx.modelRegistry.find(chain[i].provider, chain[i].id);
      if (model) return { model, index: i };
    }
    return null;
  };
  const indexOf = (model) => {
    if (!model) return -1;
    const id = model.id || model.model; // assistant messages name the physical model in `model`
    return chain.findIndex((c) => c.provider === model.provider && c.id === id);
  };

  pi.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Auto (failover)",
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    route(request, ctx) {
      const level = request.thinkingLevel || "medium";
      if (request.reason === "continuation" && request.previous) {
        return { model: request.previous.model, thinkingLevel: request.previous.thinkingLevel ?? level };
      }
      let index = request.state && Number.isInteger(request.state.index) ? request.state.index : 0;
      if (request.reason === "retry" && request.failed) {
        const at = indexOf(request.failed.model);
        index = (at >= 0 ? at : index) + 1;
      }
      // Some provider failures (e.g. quota) end the run without a routed
      // retry. The next user request then arrives with the failed assistant
      // message still in its history: treat that as the failure signal and
      // advance, instead of starting again at the broken head of the chain.
      if (request.reason === "user" && Array.isArray(request.messages)) {
        for (let i = request.messages.length - 1; i >= 0; i--) {
          const message = request.messages[i];
          if (!message || message.role !== "assistant") continue;
          if (message.stopReason === "error" && indexOf(message) === index) index += 1;
          break;
        }
      }
      const picked = find(ctx, index);
      if (!picked) throw new Error("auto router: no model in the chain has credentials");
      const result = { model: picked.model, thinkingLevel: level };
      if (picked.index !== (request.state && request.state.index)) {
        result.state = { index: picked.index };
      }
      return result;
    },
  });
}
