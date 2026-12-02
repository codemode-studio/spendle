import { assert, describe, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'

import { apiClient, apiTest } from '../../testing/ApiTest.ts'
import { drain } from '../../testing/FakePluggy.ts'

const statement = `OFXHEADER:100
CHARSET:UTF-8

<OFX><MSGS><STMTRS><CURDEF>BRL<BANKTRANLIST>
<STMTTRN><DTPOSTED>20260910<TRNAMT>-25.00<FITID>a1<MEMO>Padaria Pão Quente</STMTTRN>
<STMTTRN><DTPOSTED>20260920<TRNAMT>-31.00<FITID>a2<MEMO>Padaria Pão Quente</STMTTRN>
</BANKTRANLIST></STMTRS></MSGS></OFX>`

const reasonOf = (error: { readonly _tag: string }) => [
  error._tag,
  'reason' in error ? error.reason : null,
]

// A checking account with two bakery purchases nobody categorized yet.
const bakery = Effect.gen(function* () {
  const client = yield* apiClient()
  const owner = yield* client.owners.create({
    payload: { name: 'Donald', kind: 'person' },
  })
  const account = yield* client.accounts.open({
    payload: {
      ownerId: owner.id,
      institutionName: 'Itaú',
      name: 'Conta',
      kind: 'checking',
      purpose: 'operating',
      currency: 'BRL',
    },
  })
  const data = new FormData()
  data.append('accountId', account.id)
  data.append('file', new Blob([statement]), 'set.ofx')
  yield* client.imports.upload({ payload: data })
  yield* drain
  const { entries } = yield* client.entries.list({
    query: { accountId: account.id },
  })
  return { client, later: entries[0]!, earlier: entries[1]! }
})

describe('categories API', () => {
  it.effect('creates, edits and archives a category', () =>
    Effect.gen(function* () {
      const client = yield* apiClient()
      const created = yield* client.categories.create({
        payload: { name: 'Café', bucket: 'lifestyle', color: '#7c2d12' },
      })
      const renamed = yield* client.categories.update({
        params: { categoryId: created.id },
        payload: { name: 'Cafés', parentId: 'restaurants' },
      })
      yield* client.categories.archive({ params: { categoryId: created.id } })
      const offered = yield* client.categories.list({ query: {} })
      const all = yield* client.categories.list({
        query: { includeArchived: true },
      })
      const system = yield* client.categories
        .update({ params: { categoryId: 'transfer' }, payload: { name: 'x' } })
        .pipe(Effect.flip)
      const unknownParent = yield* client.categories
        .update({
          params: { categoryId: 'leisure' },
          payload: { parentId: 'nope' },
        })
        .pipe(Effect.flip)

      assert.deepStrictEqual(
        {
          renamed: [renamed.name, renamed.parentId],
          offered: offered.some((category) => category.id === created.id),
          archived: all.find((category) => category.id === created.id)?.active,
          errors: [system, unknownParent].map(reasonOf),
        },
        {
          renamed: ['Cafés', 'restaurants'],
          offered: false,
          archived: false,
          errors: [
            ['Rejected', 'system_category'],
            ['InvalidRequest', 'invalid_parent'],
          ],
        },
      )
    }).pipe(Effect.provide(apiTest())),
  )

  it.effect('decides, corrects and undoes an entry’s category', () =>
    Effect.gen(function* () {
      const { client, later, earlier } = yield* bakery
      const review = yield* client.categoryDecisions.review()
      const nothing = yield* client.categoryDecisions
        .confirm({ params: { entryId: later.id } })
        .pipe(Effect.flip)
      const decided = yield* client.categoryDecisions.decide({
        params: { entryId: later.id },
        payload: { categoryId: 'groceries' },
      })
      yield* drain
      // The store learned the merchant, so the other purchase follows it.
      const learned = yield* client.categoryDecisions.explain({
        params: { entryId: earlier.id },
      })
      const corrected = yield* client.categoryDecisions.correct({
        params: { entryId: earlier.id },
        payload: { categoryId: 'restaurants' },
      })
      const undone = yield* client.categoryDecisions.undo({
        params: { entryId: later.id },
      })
      const refused = yield* client.categoryDecisions
        .decide({
          params: { entryId: later.id },
          payload: { categoryId: 'transfer' },
        })
        .pipe(Effect.flip)

      assert.deepStrictEqual(
        {
          review: review.length,
          nothing: reasonOf(nothing),
          decided: [decided.categoryId, decided.origin],
          learned: [learned.categoryId, learned.origin],
          corrected: [corrected.categoryId, corrected.origin],
          undone: undone.origin,
          refused: reasonOf(refused),
        },
        {
          review: 0,
          nothing: ['Rejected', 'nothing_to_confirm'],
          decided: ['groceries', 'decision'],
          learned: ['groceries', 'pattern'],
          corrected: ['restaurants', 'decision'],
          undone: 'pattern',
          refused: ['Rejected', 'category_not_assignable'],
        },
      )
    }).pipe(Effect.provide(apiTest())),
  )

  it.effect('decides several entries at once, or none of them', () =>
    Effect.gen(function* () {
      const { client, later, earlier } = yield* bakery
      const decideMany = (entryIds: Array<string>, categoryId: string) =>
        client.categoryDecisions.decideMany({
          payload: { entryIds, categoryId, learn: false },
        })
      const categoryOf = (entryId: string) =>
        client.categoryDecisions
          .explain({ params: { entryId } })
          .pipe(Effect.map((explained) => explained.categoryId))
      const unknownEntry = yield* decideMany(
        [later.id, 'missing'],
        'groceries',
      ).pipe(Effect.flip)
      const untouched = yield* categoryOf(later.id)
      const unknownCategory = yield* decideMany([later.id], 'nope').pipe(
        Effect.flip,
      )
      yield* decideMany([later.id, earlier.id], 'groceries')
      const patterns = yield* client.categoryStore.patterns()

      assert.deepStrictEqual(
        {
          unknownEntry: reasonOf(unknownEntry),
          untouched,
          unknownCategory: reasonOf(unknownCategory),
          decided: [yield* categoryOf(later.id), yield* categoryOf(earlier.id)],
          learned: patterns.length,
        },
        {
          unknownEntry: ['NotFound', 'entry_not_found'],
          untouched: null,
          unknownCategory: ['NotFound', 'category_not_found'],
          decided: ['groceries', 'groceries'],
          learned: 0,
        },
      )
    }).pipe(Effect.provide(apiTest())),
  )

  it.effect('previews a store edit before applying it to history', () =>
    Effect.gen(function* () {
      const { client, later, earlier } = yield* bakery
      yield* client.categoryDecisions.decide({
        params: { entryId: later.id },
        payload: { categoryId: 'groceries' },
      })
      yield* drain
      const [pattern] = yield* client.categoryStore.patterns()
      const edit = {
        _tag: 'Recategorize' as const,
        id: pattern!.id,
        categoryId: 'restaurants',
      }
      const preview = yield* client.categoryStore.preview({
        payload: { edit },
      })
      const untouched = yield* client.categoryDecisions.explain({
        params: { entryId: earlier.id },
      })
      yield* client.categoryStore.edit({ payload: { edit } })
      yield* drain
      const applied = yield* client.categoryDecisions.explain({
        params: { entryId: earlier.id },
      })
      const taken = yield* client.categoryStore
        .edit({ payload: { edit: { _tag: 'Remove', id: 'nope' } } })
        .pipe(Effect.flip)

      assert.deepStrictEqual(
        {
          pattern: [pattern?.categoryName, pattern?.source],
          preview: preview.map((change) => [
            change.entry?.description,
            change.before.categoryId,
            change.after.categoryId,
          ]),
          untouched: untouched.categoryId,
          applied: applied.categoryId,
          missing: reasonOf(taken),
        },
        {
          pattern: ['Mercado', 'transaction_list'],
          preview: [['Padaria Pão Quente', 'groceries', 'restaurants']],
          untouched: 'groceries',
          applied: 'restaurants',
          missing: ['NotFound', 'pattern_not_found'],
        },
      )
    }).pipe(Effect.provide(apiTest())),
  )

  it.effect('applies a rule the person writes to every matching movement', () =>
    Effect.gen(function* () {
      const { client, later, earlier } = yield* bakery
      const edit = {
        _tag: 'AddPattern' as const,
        pattern: 'Padaria',
        matchMode: 'prefix' as const,
        direction: 'expense' as const,
        categoryId: 'restaurants',
      }
      const preview = yield* client.categoryStore.preview({
        payload: { edit },
      })
      yield* client.categoryStore.edit({ payload: { edit } })
      yield* drain
      const categoryOf = (entryId: string) =>
        client.categoryDecisions
          .explain({ params: { entryId } })
          .pipe(Effect.map((explained) => explained.categoryId))
      const short = yield* client.categoryStore
        .edit({ payload: { edit: { ...edit, pattern: 'pa' } } })
        .pipe(Effect.flip)
      assert.deepStrictEqual(
        {
          preview: preview.length,
          applied: [yield* categoryOf(later.id), yield* categoryOf(earlier.id)],
          short: reasonOf(short),
        },
        {
          preview: 2,
          applied: ['restaurants', 'restaurants'],
          short: ['InvalidRequest', 'invalid_pattern'],
        },
      )
    }).pipe(Effect.provide(apiTest())),
  )

  it.effect('maps a Pluggy category to one of ours', () =>
    Effect.gen(function* () {
      const client = yield* apiClient()
      yield* client.categoryStore.edit({
        payload: {
          edit: {
            _tag: 'SetProviderMapping',
            provider: 'pluggy',
            providerCategory: '05070000',
            categoryId: 'leisure',
          },
        },
      })
      const mappings = yield* client.categoryStore.providerMappings()
      assert.deepStrictEqual(
        mappings.filter((mapping) => mapping.source === 'person'),
        [
          {
            provider: 'pluggy',
            providerCategory: '05070000',
            categoryId: 'leisure',
            source: 'person',
          },
        ],
      )
      assert.isTrue(
        mappings.some(
          (mapping) =>
            mapping.source === 'built_in' &&
            mapping.providerCategory === 'Groceries',
        ),
      )
    }).pipe(Effect.provide(apiTest())),
  )
})
