/**
 * Closed Shadow DOM capture hook (`lingoweave/preload`).
 *
 * Load this module before custom elements register so `Element.prototype.attachShadow`
 * records closed shadow roots in a shared WeakMap registry without keeping detached
 * hosts alive. Core `scan()` and `LingoWeave` read the registry passively via
 * {@link SHADOW_REGISTRY_KEY} so importing core alone pays zero bundle cost.
 */

export const SHADOW_REGISTRY_KEY = Symbol.for('lingoweave.shadowRegistry')
const HOOK_STATE_KEY = Symbol.for('lingoweave.shadowHookState')

export interface ShadowRegistry {
  roots: WeakMap<Element, ShadowRoot>
  listeners: Set<(root: ShadowRoot, host: Element) => void>
}

interface HookState {
  original: typeof Element.prototype.attachShadow
  wrapped: typeof Element.prototype.attachShadow
}

type GlobalStore = Record<symbol, unknown>

function globalStore(): GlobalStore {
  return globalThis as unknown as GlobalStore
}

/** Return the shared shadow registry if {@link installShadowHook} has created it. */
export function getShadowRegistry(): ShadowRegistry | null {
  const registry = globalStore()[SHADOW_REGISTRY_KEY]
  return registry ? (registry as ShadowRegistry) : null
}

/** Return an element's open shadow root or a closed root captured by the preload hook. */
export function getShadowRoot(host: Element): ShadowRoot | null {
  return host.shadowRoot ?? getShadowRegistry()?.roots.get(host) ?? null
}

/**
 * Idempotently wrap `Element.prototype.attachShadow` to record shadow roots
 * (including `mode: 'closed'`) and notify active listeners. No-op in SSR.
 */
export function installShadowHook(): void {
  if (typeof Element === 'undefined' || typeof Element.prototype?.attachShadow !== 'function') {
    return
  }

  const store = globalStore()
  let registry = store[SHADOW_REGISTRY_KEY] as ShadowRegistry | undefined
  if (!registry) {
    registry = {
      roots: new WeakMap<Element, ShadowRoot>(),
      listeners: new Set<(root: ShadowRoot, host: Element) => void>(),
    }
    store[SHADOW_REGISTRY_KEY] = registry
  }

  const existing = store[HOOK_STATE_KEY] as HookState | undefined
  if (existing && Element.prototype.attachShadow === existing.wrapped) {
    return
  }

  const original = Element.prototype.attachShadow
  const activeRegistry = registry
  const wrapped: typeof Element.prototype.attachShadow = function attachShadow(
    this: Element,
    init: ShadowRootInit,
  ): ShadowRoot {
    const root = original.call(this, init)
    activeRegistry.roots.set(this, root)
    for (const listener of [...activeRegistry.listeners]) {
      try {
        listener(root, this)
      } catch {
        /* listener failures must never break the host element's attachShadow */
      }
    }
    return root
  }

  Element.prototype.attachShadow = wrapped
  store[HOOK_STATE_KEY] = { original, wrapped } satisfies HookState
}

/** Restore the original `Element.prototype.attachShadow` if installed by this hook. */
export function uninstallShadowHook(): void {
  if (typeof Element === 'undefined') return

  const store = globalStore()
  const state = store[HOOK_STATE_KEY] as HookState | undefined
  if (!state) return

  if (Element.prototype.attachShadow === state.wrapped) {
    Element.prototype.attachShadow = state.original
  }
  delete store[HOOK_STATE_KEY]
}

installShadowHook()
