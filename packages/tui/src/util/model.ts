import { Model } from "@opencode/schema/model"

export function parse(value: string): { providerID: string; modelID: string; variant?: string } {
  try {
    const reference = Model.Ref.parse(value)
    return {
      providerID: reference.providerID,
      modelID: reference.id,
      ...(reference.variant === undefined ? {} : { variant: reference.variant }),
    }
  } catch {
    const [providerID, ...modelID] = value.split("/")
    return { providerID, modelID: modelID.join("/") }
  }
}

export function formatRef(model: { providerID: string; id: string; variant?: string }) {
  return [model.providerID, model.id, model.variant].filter((value) => value !== undefined).join("/")
}

export function switchLabel(
  model: { providerID: string; id: string; variant?: string },
  models?: readonly { providerID: string; id: string; name: string }[],
  previous?: { providerID: string; id: string; variant?: string },
) {
  if (previous?.providerID === model.providerID && previous.id === model.id)
    return `Switched variant to ${model.variant ?? "default"}`
  const display = models?.find((item) => item.providerID === model.providerID && item.id === model.id)?.name
  if (display === undefined) return `Switched model to ${formatRef(model)}`
  const variant = model.variant && model.variant !== "default" ? ` (${model.variant})` : ""
  return `Switched model to ${display}${variant}`
}
