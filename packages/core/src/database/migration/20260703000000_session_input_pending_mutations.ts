import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260703000000_session_input_pending_mutations",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_input\` ADD COLUMN \`revision_seq\` integer NOT NULL DEFAULT 0;`)
      yield* tx.run(`ALTER TABLE \`session_input\` ADD COLUMN \`order_seq\` integer NOT NULL DEFAULT 0;`)
      yield* tx.run(`ALTER TABLE \`session_input\` ADD COLUMN \`discarded_seq\` integer;`)
      yield* tx.run(
        `UPDATE \`session_input\` SET \`revision_seq\` = \`admitted_seq\`, \`order_seq\` = \`admitted_seq\`;`,
      )
      yield* tx.run(`DROP INDEX IF EXISTS \`session_input_session_pending_delivery_seq_idx\`;`)
      yield* tx.run(
        `CREATE INDEX \`session_input_session_pending_delivery_seq_idx\` ON \`session_input\` (\`session_id\`,\`promoted_seq\`,\`discarded_seq\`,\`delivery\`,\`order_seq\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
