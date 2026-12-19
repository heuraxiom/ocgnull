// Streaming tokens-per-second tracker for the inline status line.
//
// Mirrors SessionTurn.tokensPerSecond: each step contributes its output and
// reasoning tokens over the provider-active decode window (first token to the
// response body boundary), skipping buffered sub-250ms bursts. The tracker
// keeps completed steps for the current execution so multi-step turns report
// one weighted rate, then resets when the next execution starts.
const MIN_DECODE_WINDOW_MS = 250

export type TpsStep = {
  started: number
  firstToken?: number
  streamed?: number
  output?: number
}

export function stepTokensPerSecond(step: TpsStep) {
  if (step.streamed === undefined) return
  const duration = Math.max(0, step.streamed - (step.firstToken ?? step.started))
  if (step.firstToken !== undefined && duration < MIN_DECODE_WINDOW_MS) return
  if (step.output === undefined || step.output < 0 || duration <= 0) return
  return {
    output: step.output,
    duration,
  }
}

export function createTpsTracker() {
  let current: TpsStep | undefined
  let steps: TpsStep[] = []

  const value = () => {
    if (steps.some((step) => step.output !== undefined && step.streamed === undefined)) return undefined
    let output = 0
    let total = 0
    for (const step of steps) {
      const measured = stepTokensPerSecond(step)
      if (!measured) continue
      output += measured.output
      total += measured.duration
    }
    if (output <= 0 || total <= 0) return undefined
    return output / (total / 1_000)
  }

  const replaceCurrent = (step: TpsStep) => {
    if (current) {
      const index = steps.indexOf(current)
      if (index !== -1) {
        steps[index] = step
        current = step
        return
      }
    }
    steps.push(step)
    current = step
  }

  return {
    reset() {
      current = undefined
      steps = []
    },
    started(at: number) {
      replaceCurrent({ started: at })
    },
    firstToken(at: number) {
      if (!current) return
      current.firstToken = at
    },
    streamed(at: number) {
      if (!current) return
      current.streamed = at
    },
    ended(input: { output: number; reasoning: number }) {
      if (!current) {
        replaceCurrent({ started: 0 })
      }
      current!.output = Math.max(0, input.output) + Math.max(0, input.reasoning)
      // Freeze this step; the next step starts a fresh entry.
      current = undefined
      return value()
    },
    failed() {
      if (current) {
        const index = steps.indexOf(current)
        if (index !== -1) steps.splice(index, 1)
      }
      current = undefined
      return value()
    },
    value,
  }
}
