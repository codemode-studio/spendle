import * as Effect from 'effect/Effect'
import * as SqlClient from 'effect/sql/SqlClient'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  // The person's readable name for a merchant, keyed by the merchant
  // signature of its descriptions (`categories/Patterns.ts`), so it names
  // every movement of that merchant, past and later ones.
  yield* sql`
    CREATE TABLE payee_names (
      signature TEXT PRIMARY KEY,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
      named_at TEXT NOT NULL
    )
  `
})
