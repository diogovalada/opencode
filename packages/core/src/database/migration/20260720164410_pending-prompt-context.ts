import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260720164410_pending-prompt-context",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_pending\` ADD \`prompt_id\` text;`)
      yield* tx.run(`CREATE UNIQUE INDEX \`session_pending_prompt_id_idx\` ON \`session_pending\` (\`prompt_id\`);`)
    })
  },
} satisfies DatabaseMigration.Migration
