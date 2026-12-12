// Cenacle was pidesk-mini until the 2026-12 rename. Existing deployments
// (a systemd EnvironmentFile, an operator's shell exports) still speak the
// PIDESK_MINI_* prefix, so at startup the legacy names fill in wherever the
// new CENACLE_* name is absent. The new name always wins when both are set
// (even when set to "" — presence, not truthiness). Legacy keys are left
// in place: extension code running in pi children may still read them.
export function applyLegacyEnvPrefix(target = process.env, from = "PIDESK_MINI_", to = "CENACLE_") {
  for (const [key, value] of Object.entries(target)) {
    if (!key.startsWith(from)) continue;
    const renamed = to + key.slice(from.length);
    if (!(renamed in target)) target[renamed] = value;
  }
  return target;
}
