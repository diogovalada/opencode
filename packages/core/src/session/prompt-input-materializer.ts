export * as SessionPromptInputMaterializer from "./prompt-input-materializer"

import { Context, Effect, Layer } from "effect"
import { PromptInput } from "@opencode-ai/schema/prompt-input"
import { makeGlobalNode } from "../effect/app-node"

export interface Interface {
  readonly materialize: (input: PromptInput.Prompt) => Effect.Effect<PromptInput.Prompt>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/SessionPromptInputMaterializer") {}

const identity = Layer.succeed(
  Service,
  Service.of({
    materialize: (input) => Effect.succeed(input),
  }),
)

export const node = makeGlobalNode({ service: Service, layer: identity, deps: [] })
