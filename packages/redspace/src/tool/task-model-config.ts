import { Schema } from "effect"

const ID = Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^[\w.-]+\/[\w.:+@/-]+$/))
const Variant = Schema.optional(Schema.String).annotate({
  description: 'Model variant ID. "default" selects the model default; omit to keep existing agent behavior.',
})
const Pair = Schema.Struct({ light: ID, strong: ID, light_variant: Variant, strong_variant: Variant })
export const TaskModelConfig = Schema.Struct({
  explore: Schema.optional(Schema.Union([Pair, Schema.Literal("inherit")])),
  execute: Schema.optional(Schema.Union([Pair, Schema.Literal("inherit")])),
})

export type TaskModelConfig = Schema.Schema.Type<typeof TaskModelConfig>
export type ModelTier = "light" | "strong"
