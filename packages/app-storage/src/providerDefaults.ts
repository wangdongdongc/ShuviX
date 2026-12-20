export interface DefaultModelResolution {
  providerId: string
  modelId: string
}

/**
 * Shared default-model semantics: only use the configured provider/model when both exist and
 * are enabled. Missing, disabled or absent values resolve to no default — never to the first
 * list item. Already-locked session models are resolved elsewhere and still run when disabled.
 */
export function resolveDefaultModelSelection(input: {
  configuredProvider: string | undefined
  configuredModel: string | undefined
  providers: readonly { id: string; isEnabled: boolean | number }[]
  models: readonly { providerId: string; modelId: string; isEnabled: boolean | number }[]
}): DefaultModelResolution {
  const providerId =
    typeof input.configuredProvider === 'string' ? input.configuredProvider.trim() : ''
  if (!providerId) return { providerId: '', modelId: '' }
  const provider = input.providers.find((candidate) => candidate.id === providerId)
  if (!provider || !(provider.isEnabled === true || provider.isEnabled === 1)) {
    return { providerId: '', modelId: '' }
  }
  const modelId = typeof input.configuredModel === 'string' ? input.configuredModel.trim() : ''
  if (!modelId) return { providerId: '', modelId: '' }
  const model = input.models.find(
    (candidate) => candidate.providerId === providerId && candidate.modelId === modelId
  )
  if (!model || !(model.isEnabled === true || model.isEnabled === 1)) {
    return { providerId: '', modelId: '' }
  }
  return { providerId, modelId }
}
