/**
 * Pluggable owner liveness probes for shared-host coding agents.
 *
 * Each registered owner type implements:
 *   validate(owner) -> void (throws on invalid descriptor)
 *   probe(owner)    -> Promise<{
 *     alive: boolean,
 *     running?: boolean,
 *     lastActivityAt?: number,
 *     reason?: string,
 *   }>
 */

const PROBE_TIMEOUT_MS = 5000;

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "EPIPE",
]);

function validateAntigravityOwner(owner) {
  if (typeof owner.conversationId !== "string" || !owner.conversationId.trim()) {
    throw new Error("antigravity owner requires conversationId");
  }
  if (typeof owner.lsAddress !== "string" || !owner.lsAddress.trim()) {
    throw new Error("antigravity owner requires lsAddress");
  }
  if (typeof owner.csrfToken !== "string" || !owner.csrfToken.trim()) {
    throw new Error("antigravity owner requires csrfToken");
  }
}

async function probeAntigravityOwner(owner) {
  let response;
  try {
    response = await fetch(
      `http://${owner.lsAddress}/product.v1.ConversationService/GetConversation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": owner.csrfToken,
        },
        body: JSON.stringify({ conversationId: owner.conversationId }),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      },
    );
  } catch (err) {
    const code = err?.cause?.code || err?.code;
    if (code && UNREACHABLE_CODES.has(code)) {
      return { alive: false, reason: `Antigravity server unreachable (${code})` };
    }
    throw err;
  }

  if (response.status === 404) {
    return { alive: false, reason: "Antigravity conversation deleted" };
  }
  if (response.status === 401 || response.status === 403) {
    return { alive: false, reason: `Antigravity server rejected credentials (HTTP ${response.status})` };
  }
  if (!response.ok) {
    throw new Error(`Antigravity GetConversation failed with HTTP ${response.status}`);
  }

  const data = await response.json();
  if (data?.annotations?.archived === true) {
    return { alive: false, reason: "Antigravity conversation archived" };
  }

  const runState = data?.state?.runState;
  const running = runState === "RUN_STATE_RUNNING" || runState === "RUN_STATE_CANCELLING";
  const parsedUpdate = Date.parse(data?.state?.updateTime || "");
  const lastActivityAt = Number.isFinite(parsedUpdate) ? parsedUpdate : undefined;

  return {
    alive: true,
    running,
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
  };
}

const PROBE_PROVIDERS = new Map([
  [
    "antigravity",
    {
      validate: validateAntigravityOwner,
      probe: probeAntigravityOwner,
    },
  ],
]);

export function hasLivenessProbe(type) {
  return PROBE_PROVIDERS.has(type);
}

export function validateProbeOwner(owner) {
  if (!owner || typeof owner !== "object" || typeof owner.type !== "string") {
    throw new Error("owner must be an object with a string type");
  }
  const provider = PROBE_PROVIDERS.get(owner.type);
  if (!provider) {
    throw new Error(`Unsupported liveness probe owner type: ${owner.type}`);
  }
  provider.validate(owner);
}

export async function probeOwnerLiveness(owner) {
  const provider = PROBE_PROVIDERS.get(owner?.type);
  if (!provider) {
    throw new Error(`Unsupported liveness probe owner type: ${owner?.type}`);
  }
  return provider.probe(owner);
}
