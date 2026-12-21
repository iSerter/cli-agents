import { extractJsonCandidate } from '../common/json-extract'
import type {
  CliRunRequest,
  CliRunResult,
  StructuredValidationOutcome
} from '../common/types'

/**
 * Lightweight, zero-dependency recursive JSON Schema validator covering the
 * draft-07 / 2020-12 subset used across CLI structured outputs (`type`,
 * `required`, `properties`, `additionalProperties`, `items`, `enum`, `const`,
 * `minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `anyOf`, `oneOf`).
 */
export function validateAgainstJsonSchema(
  value: unknown,
  schema: Record<string, any>,
  path = '$'
): StructuredValidationOutcome {
  const errors: string[] = []
  checkNode(value, schema, path, errors)
  return errors.length === 0 ? { ok: true, data: value } : { ok: false, errors }
}

function checkNode(
  value: unknown,
  schema: Record<string, any> | boolean | undefined,
  path: string,
  errors: string[]
): void {
  if (schema === false) {
    errors.push(`${path}: value disallowed by false schema`)
    return
  }
  if (!schema || schema === true) return

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const branchOk = schema.anyOf.some((sub: Record<string, any>) => {
      const subErrs: string[] = []
      checkNode(value, sub, path, subErrs)
      return subErrs.length === 0
    })
    if (!branchOk) {
      errors.push(`${path}: did not match any branch in anyOf`)
    }
    return
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matches = schema.oneOf.filter((sub: Record<string, any>) => {
      const subErrs: string[] = []
      checkNode(value, sub, path, subErrs)
      return subErrs.length === 0
    })
    if (matches.length !== 1) {
      errors.push(`${path}: expected to match exactly one branch in oneOf (matched ${matches.length})`)
    }
    return
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`)
    return
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`)
    return
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!allowedTypes.some((t) => matchesJsonType(value, t))) {
      errors.push(`${path}: expected type ${allowedTypes.join('|')}, got ${describeType(value)}`)
      return
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} is less than minLength ${schema.minLength}`)
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} exceeds maxLength ${schema.maxLength}`)
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: ${value} is less than minimum ${schema.minimum}`)
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: ${value} exceeds maximum ${schema.maximum}`)
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} is less than minItems ${schema.minItems}`)
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} exceeds maxItems ${schema.maxItems}`)
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        checkNode(value[i], schema.items, `${path}[${i}]`, errors)
      }
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(reqKey in record) || record[reqKey] === undefined) {
          errors.push(`${path}: missing required property '${reqKey}'`)
        }
      }
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in record && record[key] !== undefined) {
        checkNode(record[key], propSchema as Record<string, any>, `${path}.${key}`, errors)
      }
    }
    if (schema.additionalProperties === false && schema.properties) {
      const allowedKeys = new Set(Object.keys(props))
      for (const key of Object.keys(record)) {
        if (!allowedKeys.has(key)) {
          errors.push(`${path}: unexpected additional property '${key}'`)
        }
      }
    }
  }
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'null':
      return value === null
    case 'boolean':
      return typeof value === 'boolean'
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'array':
      return Array.isArray(value)
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    default:
      return true
  }
}

function describeType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * Extracts and validates `structuredOutput` from a single provider run result.
 */
export function evaluateStructuredResult(
  result: CliRunResult,
  req: Pick<CliRunRequest, 'jsonSchema' | 'validateOutput'>
): StructuredValidationOutcome {
  let candidate = result.structuredOutput

  if (typeof candidate === 'string') {
    const extracted = extractJsonCandidate(candidate)
    if (extracted !== undefined) {
      candidate = extracted
    } else {
      return {
        ok: false,
        errors: ['Output was a non-JSON string; expected valid JSON matching schema.']
      }
    }
  } else if (candidate === undefined) {
    const fallbackSource = result.text ?? result.rawOutput ?? ''
    const extracted = extractJsonCandidate(fallbackSource)
    if (extracted !== undefined) {
      candidate = extracted
    } else {
      return {
        ok: false,
        errors: ['No JSON object or array could be parsed from CLI output.']
      }
    }
  }

  if (req.jsonSchema) {
    const schemaCheck = validateAgainstJsonSchema(candidate, req.jsonSchema)
    if (!schemaCheck.ok) return schemaCheck
  }

  if (req.validateOutput) {
    const customCheck = req.validateOutput(candidate)
    if (!customCheck.ok) return customCheck
    if (customCheck.data !== undefined) {
      candidate = customCheck.data
    }
  }

  return { ok: true, data: candidate }
}

export function buildSchemaRepairPrompt(
  originalResult: CliRunResult,
  errors: string[],
  jsonSchema?: Record<string, any>
): string {
  const previousText =
    typeof originalResult.structuredOutput === 'string'
      ? originalResult.structuredOutput
      : originalResult.structuredOutput !== undefined
        ? JSON.stringify(originalResult.structuredOutput, null, 2)
        : (originalResult.text ?? originalResult.rawOutput ?? '(empty)')

  const schemaSection = jsonSchema
    ? `\nRequired JSON Schema:\n\`\`\`json\n${JSON.stringify(jsonSchema, null, 2)}\n\`\`\`\n`
    : ''

  return [
    'Your previous response did not pass structured JSON schema validation.',
    'Validation errors:',
    ...errors.map((e) => `- ${e}`),
    schemaSection,
    'Previous output:',
    '```',
    previousText.slice(0, 12_000),
    '```',
    'Return ONLY valid JSON that fixes every validation error above (no prose or markdown commentary outside JSON).'
  ].join('\n')
}

/**
 * Wraps a provider's single-attempt execution with L5 schema validation and
 * up to 1 automatic repair retry when `jsonSchema` or `validateOutput` is set.
 */
export async function runWithSchemaValidationAndRepair(
  executeOnce: (req: CliRunRequest) => Promise<CliRunResult>,
  req: CliRunRequest,
  supportsSessionResume = true
): Promise<CliRunResult> {
  const first = await executeOnce(req)
  if (!req.jsonSchema && !req.validateOutput) {
    return first
  }

  // Do not attempt schema repair if the CLI failed due to quota, auth, cancellation, or crash.
  if (first.error || first.timedOut || req.signal.aborted) {
    return { ...first, structuredOutput: undefined }
  }

  const check1 = evaluateStructuredResult(first, req)
  if (check1.ok) {
    return { ...first, structuredOutput: check1.data }
  }

  const allowRepair = req.repairStructuredOutput !== false
  if (!allowRepair) {
    return {
      ...first,
      structuredOutput: undefined,
      error: {
        code: 'tool-validation-failed',
        message: `Structured output validation failed: ${(check1.errors ?? []).join('; ')}`
      }
    }
  }

  req.onEvent({
    kind: 'phase',
    phase: 'validating',
    status: 'start'
  })

  const repairPrompt = buildSchemaRepairPrompt(first, check1.errors ?? ['Invalid JSON'], req.jsonSchema)
  const repairReq: CliRunRequest = {
    ...req,
    prompt: repairPrompt,
    repairStructuredOutput: false,
    ...(supportsSessionResume && first.sessionId
      ? { resumeSessionId: first.sessionId }
      : {})
  }

  const second = await executeOnce(repairReq)
  req.onEvent({
    kind: 'phase',
    phase: 'validating',
    status: 'end'
  })

  const combinedDuration = first.durationMs + second.durationMs
  const combinedTokensIn = (first.tokensIn ?? 0) + (second.tokensIn ?? 0) || undefined
  const combinedTokensOut = (first.tokensOut ?? 0) + (second.tokensOut ?? 0) || undefined
  const combinedCostUsd =
    first.costUsd !== undefined || second.costUsd !== undefined
      ? (first.costUsd ?? 0) + (second.costUsd ?? 0)
      : undefined

  if (second.error || second.timedOut) {
    return {
      ...second,
      durationMs: combinedDuration,
      tokensIn: combinedTokensIn,
      tokensOut: combinedTokensOut,
      costUsd: combinedCostUsd,
      structuredOutput: undefined
    }
  }

  const check2 = evaluateStructuredResult(second, req)
  if (check2.ok) {
    return {
      ...second,
      durationMs: combinedDuration,
      tokensIn: combinedTokensIn,
      tokensOut: combinedTokensOut,
      costUsd: combinedCostUsd,
      structuredOutput: check2.data
    }
  }

  const errMsg = `Structured output failed schema validation after repair retry: ${(check2.errors ?? []).join('; ')}`
  req.onEvent({
    kind: 'error',
    code: 'tool-validation-failed',
    message: errMsg,
    recoverable: false
  })
  return {
    ...second,
    durationMs: combinedDuration,
    tokensIn: combinedTokensIn,
    tokensOut: combinedTokensOut,
    costUsd: combinedCostUsd,
    structuredOutput: undefined,
    error: {
      code: 'tool-validation-failed',
      message: errMsg
    }
  }
}
