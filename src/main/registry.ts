import type { ProviderStatus } from '../common/external-types'
import {
  CLI_PROVIDER_IDS,
  type CliAgentProvider,
  type CliProviderId,
  type DetectionResult
} from '../common/types'
import { AntigravityProvider } from './providers/antigravity'
import { ClaudeCodeProvider } from './providers/claude-code'
import { CodexProvider } from './providers/codex'
import { FakeProvider } from './providers/fake'
import { OpenCodeProvider } from './providers/opencode'

export class CliAgentRegistry {
  private readonly providers: Map<CliProviderId, CliAgentProvider>
  private readonly detectionCache = new Map<CliProviderId, { at: number; result: DetectionResult }>()
  private readonly TTL_MS = 30_000

  constructor(providers?: Partial<Record<CliProviderId, CliAgentProvider>>) {
    const map = new Map<CliProviderId, CliAgentProvider>()
    map.set('antigravity', providers?.antigravity ?? new AntigravityProvider())
    map.set('claude-code', providers?.['claude-code'] ?? new ClaudeCodeProvider())
    map.set('codex', providers?.codex ?? new CodexProvider())
    map.set('fake', providers?.fake ?? new FakeProvider())
    map.set('opencode', providers?.['opencode'] ?? new OpenCodeProvider())
    this.providers = map
  }

  get(id: CliProviderId): CliAgentProvider {
    const p = this.providers.get(id)
    if (!p) throw new Error(`Unknown CLI provider: ${id}`)
    return p
  }

  list(): CliAgentProvider[] {
    return [...this.providers.values()]
  }

  async detect(id: CliProviderId, opts?: { force?: boolean }): Promise<DetectionResult> {
    const cached = this.detectionCache.get(id)
    if (cached && !opts?.force && Date.now() - cached.at < this.TTL_MS) {
      return cached.result
    }
    const result = await this.get(id).detect()
    this.detectionCache.set(id, { at: Date.now(), result })
    return result
  }

  async detectAll(opts?: { force?: boolean }): Promise<Record<CliProviderId, DetectionResult>> {
    const results = await Promise.all(CLI_PROVIDER_IDS.map((id) => this.detect(id, opts)))
    return Object.fromEntries(CLI_PROVIDER_IDS.map((id, i) => [id, results[i]!])) as Record<
      CliProviderId,
      DetectionResult
    >
  }

  /**
   * Convert detection results to the `ProviderStatus` shape used elsewhere
   * by callers (a settings screen, `smartflows doctor`).
   */
  async getProviderStatuses(
    opts?: { force?: boolean; requireSubscriptionAuth?: boolean }
  ): Promise<ProviderStatus[]> {
    const all = await this.detectAll(opts)
    return Object.entries(all).map(([id, det]) =>
      detectionToStatus(id as CliProviderId, det, opts?.requireSubscriptionAuth)
    )
  }

  invalidateCache(id?: CliProviderId): void {
    if (id) this.detectionCache.delete(id)
    else this.detectionCache.clear()
  }

  /**
   * Cancel any active subprocess across every provider — call on shutdown.
   */
  async cancelAll(): Promise<void> {
    await Promise.all(this.list().map((p) => p.cancel()))
  }
}

function detectionToStatus(
  id: CliProviderId,
  det: DetectionResult,
  requireSubscriptionAuth = false
): ProviderStatus {
  let reason: ProviderStatus['reason']
  let available = false
  if (!det.installed) {
    reason = 'not-installed'
  } else if (det.versionTooOld) {
    reason = 'version-mismatch'
  } else if (det.authStatus === 'missing') {
    reason = 'not-authenticated'
  } else if (requireSubscriptionAuth && det.authMethod === 'api-key') {
    reason = 'api-key-disallowed'
  } else {
    reason = 'ready'
    available = true
  }
  return {
    id,
    available,
    reason,
    version: det.version,
    detail: det.authDetail,
    authMethod: det.authMethod,
    subscriptionTier: det.subscriptionTier,
    loginExpiresAt: det.loginExpiresAt,
    installHint: det.installHint,
    docsUrl: det.docsUrl,
    installUrl: det.installUrl
  }
}
