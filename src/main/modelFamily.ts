import type { CliModelFamily, CliProviderId } from '../common/types'

export interface ResolvedModelInfo {
  reportedModel?: string
  configuredModel?: string
  modelSource?: 'reported' | 'configured'
  family?: CliModelFamily
}

/**
 * Infers the underlying model family from a model identifier (including
 * prefixed strings like `opencode-go/gpt-6-luna` or `anthropic/claude-opus`)
 * with provider fallback when the model name is omitted.
 */
export function inferModelFamily(
  model: string | undefined,
  provider?: CliProviderId
): CliModelFamily {
  const raw = (model ?? '').trim().toLowerCase()
  const leaf = raw.includes('/') ? raw.split('/').pop()! : raw

  if (
    leaf.startsWith('claude') ||
    leaf === 'opus' ||
    leaf === 'sonnet' ||
    leaf === 'haiku' ||
    raw.includes('anthropic') ||
    leaf.includes('claude-')
  ) {
    return 'anthropic'
  }

  if (
    leaf.startsWith('gemini') ||
    raw.includes('google/') ||
    leaf.includes('neon') ||
    leaf.includes('carbon') ||
    leaf.includes('helium') ||
    leaf.includes('hydrogen')
  ) {
    return 'google'
  }

  if (
    leaf.startsWith('gpt-') ||
    leaf.startsWith('gpt4') ||
    leaf.startsWith('gpt5') ||
    leaf.startsWith('gpt6') ||
    leaf.startsWith('codex') ||
    leaf.includes('codex') ||
    /^o[134](?:[-_]|$)/.test(leaf) ||
    raw.startsWith('openai/')
  ) {
    return 'openai'
  }

  if (!raw && provider) {
    if (provider === 'claude-code') return 'anthropic'
    if (provider === 'antigravity') return 'google'
    if (provider === 'codex') return 'openai'
  }

  return 'other'
}

export function resolveModelMetadata(
  provider: CliProviderId,
  configuredModel?: string,
  reportedModel?: string
): ResolvedModelInfo {
  const cleanReported = reportedModel?.trim() || undefined
  const cleanConfigured = configuredModel?.trim() || undefined
  const effective = cleanReported ?? cleanConfigured
  if (!effective) {
    return {}
  }
  return {
    ...(cleanReported ? { reportedModel: cleanReported } : {}),
    ...(cleanConfigured ? { configuredModel: cleanConfigured } : {}),
    modelSource: cleanReported ? 'reported' : 'configured',
    family: inferModelFamily(effective, provider)
  }
}
