import type { AcpSessionResult } from "./acp"

export interface AcpModelVariant {
  id: string
  acpModelId: string
  thoughtLevel?: string
}

export interface AcpDiscoveredModel {
  id: string
  name: string
  family: string
  variants: AcpModelVariant[]
  defaultAcpModelId: string
}

const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "extra_high", "max"] as const
const FALLBACK_THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const
const DEFAULT_THINKING_LEVELS = ["high", "medium", "low", "xhigh", "extra_high", "max", "minimal"] as const
const THINKING_LEVEL_PATTERN = new RegExp(`^(.*)-(${THINKING_LEVELS.join("|")})$`)

export const FALLBACK_MODELS: readonly AcpDiscoveredModel[] = [
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    family: "gemini-4-hydrogen",
    defaultAcpModelId: "gemini-4-hydrogen-high",
    variants: FALLBACK_THINKING_LEVELS.map((level) => ({ id: level, acpModelId: `gemini-4-hydrogen-${level}`, thoughtLevel: level })),
  },
  {
    id: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    family: "gemini-3.8-flash",
    defaultAcpModelId: "gemini-3.8-flash-high",
    variants: ["low", "medium", "high"].map((level) => ({ id: level, acpModelId: `gemini-3.8-flash-${level}`, thoughtLevel: level })),
  },
]

interface AvailableModel {
  id: string
  name?: string
}

function cleanName(name: string | undefined, fallback: string): string {
  const cleaned = (name || "").replace(/\s*\(ACP\)\s*$/i, "").trim()
  return cleaned || FALLBACK_MODELS.find((model) => model.id === fallback)?.name || fallback
}

function availableModels(session: AcpSessionResult): AvailableModel[] {
  return (session.models?.availableModels || []).flatMap((model) => {
    if (typeof model === "string") return model ? [{ id: model }] : []
    return model?.modelId ? [{ id: model.modelId, name: model.name }] : []
  })
}

function thinkingLevelRank(level: string): number {
  const index = (THINKING_LEVELS as readonly string[]).indexOf(level)
  return index === -1 ? THINKING_LEVELS.length : index
}

function defaultModel(base: string, variants: AcpModelVariant[], available: Set<string>, current?: string): string {
  if (current === base || variants.some((variant) => variant.acpModelId === current)) return current || base
  if (available.has(base)) return base
  for (const level of DEFAULT_THINKING_LEVELS) {
    const variant = variants.find((item) => item.id === level)
    if (variant) return variant.acpModelId
  }
  return variants[0]?.acpModelId || base
}

export function buildModelCatalog(session?: AcpSessionResult): AcpDiscoveredModel[] {
  if (!session) return [...FALLBACK_MODELS]

  const available = availableModels(session)
  const availableIds = new Set(available.map((model) => model.id))
  const modelOptions = session.configOptions?.find((option) => option.id === "model")?.options || []
  const thinkingOptions = session.configOptions?.find((option) => option.id === "thought_level" || option.id === "thinking_level")?.options || []
  if (!available.length && !modelOptions.length) return [...FALLBACK_MODELS]

  const catalog: AcpDiscoveredModel[] = []
  const matched = new Set<string>()
  const baseIds = new Set(modelOptions.map((option) => option.value))
  const thinkingLevels = thinkingOptions.length ? thinkingOptions.map((option) => option.value) : [...THINKING_LEVELS]

  if (modelOptions.length) {
    for (const option of modelOptions) {
      const base = option.value
      const variants: AcpModelVariant[] = []
      for (const level of thinkingLevels) {
        const candidate = `${base}-${level}`
        if (!availableIds.has(candidate) || baseIds.has(candidate)) continue
        variants.push({ id: level, acpModelId: candidate, thoughtLevel: level })
        matched.add(candidate)
      }

      const prefix = `${base}-`
      for (const model of available) {
        if (!model.id.startsWith(prefix) || matched.has(model.id) || baseIds.has(model.id)) continue
        const suffix = model.id.slice(prefix.length)
        if (!suffix || variants.some((variant) => variant.acpModelId === model.id)) continue
        variants.push({ id: suffix, acpModelId: model.id, thoughtLevel: suffix })
        matched.add(model.id)
      }

      catalog.push({
        id: base,
        name: cleanName(option.name, base),
        family: base,
        variants,
        defaultAcpModelId: defaultModel(base, variants, availableIds, session.models?.currentModelId),
      })
      if (availableIds.has(base)) matched.add(base)
    }
  } else {
    const groups = new Map<string, AvailableModel[]>()
    const standalone: AvailableModel[] = []
    for (const model of available) {
      const match = THINKING_LEVEL_PATTERN.exec(model.id)
      if (!match) {
        standalone.push(model)
        continue
      }
      const group = groups.get(match[1]) || []
      group.push(model)
      groups.set(match[1], group)
    }

    for (const [base, models] of groups) {
      const variants = models
        .map((model) => {
          const thoughtLevel = model.id.slice(base.length + 1)
          return { id: thoughtLevel, acpModelId: model.id, thoughtLevel }
        })
        .sort((a, b) => thinkingLevelRank(a.id) - thinkingLevelRank(b.id))
      catalog.push({
        id: base,
        name: cleanName(models[0]?.name, base),
        family: base,
        variants,
        defaultAcpModelId: defaultModel(base, variants, availableIds, session.models?.currentModelId),
      })
      for (const model of models) matched.add(model.id)
    }
    catalog.push(...standalone.map((model) => ({
      id: model.id,
      name: cleanName(model.name, model.id),
      family: model.id,
      variants: [],
      defaultAcpModelId: model.id,
    })))
  }

  for (const model of available) {
    if (matched.has(model.id) || baseIds.has(model.id)) continue
    catalog.push({
      id: model.id,
      name: cleanName(model.name, model.id),
      family: model.id,
      variants: [],
      defaultAcpModelId: model.id,
    })
  }

  return catalog.length ? catalog : [...FALLBACK_MODELS]
}

export function resolveAcpModelTarget(
  catalog: readonly AcpDiscoveredModel[],
  baseModelId: string,
  variant?: string,
): { acpModelId: string; thoughtLevel?: string } {
  const model = catalog.find((item) => item.id === baseModelId)
  if (!model) {
    return {
      acpModelId: variant ? `${baseModelId}-${variant}` : baseModelId,
      thoughtLevel: variant || undefined,
    }
  }
  if (variant) {
    const selected = model.variants.find((item) => item.id === variant)
    if (selected) return { acpModelId: selected.acpModelId, thoughtLevel: selected.thoughtLevel }
    if ((THINKING_LEVELS as readonly string[]).includes(variant)) {
      return { acpModelId: `${model.id}-${variant}`, thoughtLevel: variant }
    }
  }
  return {
    acpModelId: model.defaultAcpModelId,
    thoughtLevel: model.variants.find((item) => item.acpModelId === model.defaultAcpModelId)?.thoughtLevel,
  }
}
