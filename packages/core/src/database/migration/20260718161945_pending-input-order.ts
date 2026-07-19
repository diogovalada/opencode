import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260718161945_pending-input-order",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_pending\` ADD \`order_seq\` integer NOT NULL DEFAULT 0;`)
      yield* tx.run(`UPDATE \`session_pending\` SET \`order_seq\` = \`admitted_seq\`;`)
      yield* tx.run(`DROP INDEX \`session_pending_session_delivery_seq_idx\`;`)
      yield* tx.run(
        `CREATE INDEX \`session_pending_session_delivery_seq_idx\` ON \`session_pending\` (\`session_id\`,\`delivery\`,\`order_seq\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
