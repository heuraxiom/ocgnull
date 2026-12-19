import { useNewDesigns } from "../config"
import { type DialogContext } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"

const SLUG_ADJECTIVES = [
  "brave", "calm", "clever", "cosmic", "crisp", "curious", "eager", "gentle", "glowing", "happy",
  "hidden", "jolly", "kind", "lucky", "mighty", "misty", "neon", "nimble", "playful", "proud", "quick",
  "quiet", "shiny", "silent", "stellar", "sunny", "swift", "tidy", "witty",
] as const

const SLUG_NOUNS = [
  "cabin", "cactus", "canyon", "circuit", "comet", "eagle", "engine", "falcon", "forest", "garden",
  "harbor", "island", "knight", "lagoon", "meadow", "moon", "mountain", "nebula", "orchid", "otter",
  "panda", "pixel", "planet", "river", "rocket", "sailor", "squid", "star", "tiger", "wizard", "wolf",
] as const

export function randomSlug() {
  return `${SLUG_ADJECTIVES[Math.floor(Math.random() * SLUG_ADJECTIVES.length)]}-${SLUG_NOUNS[Math.floor(Math.random() * SLUG_NOUNS.length)]}`
}

export function DialogWorktreeName(props: { onConfirm: (name: string) => void }) {
  const newDesigns = useNewDesigns()
  return (
    <DialogPrompt
      title="Name worktree"
      placeholder="Worktree name"
      onConfirm={(value) => props.onConfirm(slugify(value) || randomSlug())}
      actions={[
        {
          title: newDesigns() ? "generate name" : "generate one",
          command: "dialog.worktree.generate",
          commandTitle: "Generate worktree name",
          onTrigger: (prompt) => prompt.setValue(randomSlug()),
        },
      ]}
    />
  )
}

DialogWorktreeName.show = (dialog: DialogContext) =>
  new Promise<string | null>((resolve) => {
    dialog.replace(
      () => <DialogWorktreeName onConfirm={resolve} />,
      () => resolve(null),
    )
  })

export function slugify(input: string) {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
}
