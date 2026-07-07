import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260706211119_add_session_input_agent_model",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_input\` ADD COLUMN \`agent\` text;`)
      yield* tx.run(`ALTER TABLE \`session_input\` ADD COLUMN \`model\` text;`)
      yield* tx.run(`ALTER TABLE \`session_input\` ADD COLUMN \`input_fingerprint\` text;`)
    })
  },
} satisfies DatabaseMigration.Migration
