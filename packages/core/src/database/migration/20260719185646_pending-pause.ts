import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260719185646_pending-pause",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session\` ADD \`pending_paused\` integer DEFAULT false NOT NULL;`)
    })
  },
} satisfies DatabaseMigration.Migration
