import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { makeSignature } from 'better-auth/crypto'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, expect, it } from 'vite-plus/test'

import { getAuth } from '#/features/auth/auth.server'
import { api } from '#/lib/api/client.server'
import { startTestApi } from '#/test/api'
import type { TestApi } from '#/test/api'
import { openChecking } from '#/test/fixtures'

import { handleMcpRequest } from './endpoint.server'

// Better Auth serves over real HTTP: the MCP endpoint fetches its signing
// keys from `/api/auth/jwks` as it would in production.
const authServer = createServer(
  toNodeHandler(async (request) => (await getAuth()).handler(request)),
)
let testApi: TestApi
let base: string
let mcpUrl: string

beforeAll(async () => {
  await new Promise<void>((resolve) =>
    authServer.listen(0, '127.0.0.1', resolve),
  )
  base = `http://127.0.0.1:${(authServer.address() as AddressInfo).port}`
  mcpUrl = `${base}/api/mcp`
  // Overrides whatever `.env.local` holds, before Better Auth is first built.
  Object.assign(process.env, {
    BETTER_AUTH_URL: base,
    BETTER_AUTH_SECRET: 'mcp-test-secret-0123456789abcdef0123456789',
    GOOGLE_CLIENT_ID: 'test',
    GOOGLE_CLIENT_SECRET: 'test',
    SPENDLE_ALLOWED_EMAILS: 'ana@example.com',
    SPENDLE_AUTH_DATABASE_PATH: ':memory:',
  })
  testApi = await startTestApi()
})
afterAll(async () => {
  await testApi.close()
  await new Promise((resolve) => authServer.close(resolve))
})

const auth = async (path: string, init?: RequestInit) =>
  (await getAuth()).handler(new Request(new URL(path, base), init))

/** A session cookie for a person, as Google sign-in would leave one. */
async function signIn(email: string) {
  const context = await (await getAuth()).$context
  const user =
    (await context.internalAdapter.findUserByEmail(email))?.user ??
    (await context.internalAdapter.createUser(
      { email, name: email },
      { method: 'admin' },
    ))
  const session = await context.internalAdapter.createSession(user.id)
  const signature = await makeSignature(session.token, context.secret)
  return `${context.authCookies.sessionToken.name}=${session.token}.${signature}`
}

/**
 * What an MCP client does: register, send the person through authorization
 * and consent, and exchange the code (with PKCE) for an access token bound
 * to the MCP endpoint. `granted` is what the person accepts on the consent
 * page, all of `scope` by default.
 */
async function connectClient(
  cookie: string,
  {
    scope = 'openid offline_access',
    granted = scope,
  }: { scope?: string; granted?: string } = {},
) {
  const redirectUri = 'http://127.0.0.1:9/callback'
  const registered = await auth('/api/auth/oauth2/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test client',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
    }),
  })
  const { client_id: clientId } = await registered.json()

  const verifier = randomBytes(32).toString('base64url')
  const authorize = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope,
    state: 'state',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: mcpUrl,
  })
  const toConsent = await auth(`/api/auth/oauth2/authorize?${authorize}`, {
    headers: { cookie },
  })
  const consentPage = new URL(toConsent.headers.get('location') ?? '', base)
  expect(consentPage.pathname).toBe('/autorizar')

  const consent = await auth('/api/auth/oauth2/consent', {
    method: 'POST',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({
      accept: true,
      scope: granted,
      oauth_query: consentPage.search.slice(1),
    }),
  })
  const { url } = await consent.json()
  const code = new URL(url).searchParams.get('code') ?? ''

  const tokens = await auth('/api/auth/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: mcpUrl,
    }),
  })
  const { access_token: accessToken } = await tokens.json()
  return accessToken as string
}

/** One JSON-RPC call as a 2025-era streamable HTTP client sends it. */
async function callMcp(token: string | null, method: string, params = {}) {
  const response = await handleMcpRequest(
    new Request(mcpUrl, {
      method: 'POST',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  )
  const text = await response.text()
  // The response is JSON, or a one-event stream carrying it.
  const json = text.startsWith('{') ? text : /^data: (.*)$/m.exec(text)?.[1]
  return { response, body: json ? JSON.parse(json) : null }
}

it('points an unauthenticated client to where it signs in', async () => {
  const { response } = await callMcp(null, 'tools/list')
  expect(response.status).toBe(401)
  const challenge = response.headers.get('www-authenticate') ?? ''
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? ''
  expect(new URL(metadataUrl).pathname).toBe(
    '/.well-known/oauth-protected-resource/api/mcp',
  )

  const resource = await (await fetch(metadataUrl)).json()
  expect(resource).toMatchObject({
    resource: mcpUrl,
    authorization_servers: [`${base}/api/auth`],
  })
  const server = await (
    await fetch(`${base}/.well-known/oauth-authorization-server/api/auth`)
  ).json()
  expect(server).toMatchObject({ issuer: `${base}/api/auth` })
})

it("reads the member's transactions with a token they approved, until their email leaves the allowlist", async () => {
  const account = await openChecking()
  await api((client) =>
    client.manual.createTransaction({
      payload: {
        accountId: account.id,
        bookedOn: '2026-09-12',
        amountCents: -4_590,
        description: 'Mercado do bairro',
      },
    }),
  )
  await testApi.drain()
  const token = await connectClient(await signIn('ana@example.com'))

  const { body } = await callMcp(token, 'tools/call', {
    name: 'search_transactions',
    arguments: { text: 'mercado' },
  })
  expect(body.result.isError).toBeFalsy()
  const page = JSON.parse(body.result.content[0].text)
  expect(
    page.entries.map((entry: { amountCents: number }) => entry.amountCents),
  ).toEqual([-4_590])

  process.env.SPENDLE_ALLOWED_EMAILS = 'someone-else@example.com'
  try {
    const { response } = await callMcp(token, 'tools/list')
    expect(response.status).toBe(403)
  } finally {
    process.env.SPENDLE_ALLOWED_EMAILS = 'ana@example.com'
  }
})

it('reports an API failure to the client as a tool error', async () => {
  const token = await connectClient(await signIn('ana@example.com'))
  const { response, body } = await callMcp(token, 'tools/call', {
    name: 'get_transaction',
    arguments: { entryId: 'missing' },
  })
  expect(response.status).toBe(200)
  expect(body.result).toMatchObject({ isError: true })
})

const writeTools = [
  'update_transaction',
  'mark_transfer',
  'fix_income_tag',
  'create_category_rule',
  'set_payee_alias',
  'set_budget',
  'update_plan',
  'update_recurrence',
]

const writeScope = 'openid offline_access spendle:write'

/** A token the person granted writing, as `/autorizar` does when they tick it. */
async function writer() {
  return connectClient(await signIn('ana@example.com'), { scope: writeScope })
}

/** A tool call's outcome: its parsed JSON, or the error text. */
async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const { body } = await callMcp(token, 'tools/call', {
    name,
    arguments: args,
  })
  if (body.error) return { error: String(body.error.message) }
  const text: string = body.result.content[0].text
  return body.result.isError ? { error: text } : { value: JSON.parse(text) }
}

async function typed(
  accountId: string,
  bookedOn: string,
  amountCents: number,
  description: string,
) {
  const { entryId } = await api((client) =>
    client.manual.createTransaction({
      payload: { accountId, bookedOn, amountCents, description },
    }),
  )
  return entryId!
}

const entryOf = (entryId: string) =>
  api((client) => client.entries.get({ params: { entryId } })).then(
    ({ entry }) => entry,
  )

it('lists and runs the tools that change data only for a client the person let write', async () => {
  const account = await openChecking()
  const entryId = await typed(account.id, '2026-09-20', -350_000, 'Fogão')
  await testApi.drain()
  const reader = await connectClient(await signIn('ana@example.com'), {
    scope: writeScope,
    granted: 'openid offline_access',
  })
  const toolNames = async (token: string): Promise<Array<string>> =>
    (await callMcp(token, 'tools/list')).body.result.tools.map(
      (tool: { name: string }) => tool.name,
    )
  const refused = await Promise.all(
    writeTools.map(async (name) => [
      name,
      'error' in (await callTool(reader, name, { entryId })),
    ]),
  )
  const before = await entryOf(entryId)
  const updated = await callTool(await writer(), 'update_transaction', {
    entryIds: [entryId],
    oneOff: true,
    note: 'Fogão novo',
  })

  expect({
    reader: (await toolNames(reader)).filter((name) =>
      writeTools.includes(name),
    ),
    writer: (await toolNames(await writer())).filter((name) =>
      writeTools.includes(name),
    ),
    refused: Object.fromEntries(refused),
    unchanged: [before.oneOff, before.note],
    updated: updated.value,
  }).toMatchObject({
    reader: [],
    writer: writeTools,
    refused: Object.fromEntries(writeTools.map((name) => [name, true])),
    unchanged: [false, null],
    updated: {
      updated: 1,
      entries: [{ id: entryId, oneOff: true, note: 'Fogão novo' }],
    },
  })
})

it('categorizes many transactions in one call, and changes nothing for an unknown category or entry', async () => {
  const account = await openChecking('Feira')
  const entryIds: Array<string> = []
  for (let day = 1; day <= 35; day++)
    entryIds.push(
      await typed(
        account.id,
        `2026-08-${String(Math.min(day, 28)).padStart(2, '0')}`,
        -1_000 - day,
        `Barraca ${day}`,
      ),
    )
  await testApi.drain()
  const token = await writer()
  const categorized = async () =>
    (
      await api((client) =>
        client.entries.list({
          query: { accountId: account.id, categoryId: 'groceries' },
        }),
      )
    ).total

  const unknownCategory = await callTool(token, 'update_transaction', {
    entryIds,
    categoryId: 'nope',
  })
  const unknownEntry = await callTool(token, 'update_transaction', {
    entryIds: [...entryIds, 'missing'],
    categoryId: 'groceries',
  })
  const system = await callTool(token, 'update_transaction', {
    entryIds,
    categoryId: 'transfer',
  })
  const untouched = await categorized()
  const batch = await callTool(token, 'update_transaction', {
    entryIds,
    categoryId: 'groceries',
  })

  expect({
    unknownCategory: unknownCategory.error,
    unknownEntry: unknownEntry.error,
    system: system.error,
    untouched,
    updated: batch.value.updated,
    categories: new Set(
      batch.value.entries.map(
        (entry: { categoryId: string }) => entry.categoryId,
      ),
    ),
    categorized: await categorized(),
  }).toMatchObject({
    unknownCategory: expect.stringContaining('Unknown categoryId nope'),
    unknownEntry: expect.stringContaining('missing'),
    system: expect.stringContaining('cannot be chosen by hand'),
    untouched: 0,
    updated: 35,
    categories: new Set(['groceries']),
    categorized: 35,
  })
})

it('tells real income from money moving between the person’s accounts', async () => {
  const checking = await openChecking('Corrente')
  const savings = await openChecking('Poupança')
  const salary = await typed(checking.id, '2026-09-05', 800_000, 'TED Acme')
  const refund = await typed(checking.id, '2026-09-06', 20_000, 'Devolução')
  const outflow = await typed(savings.id, '2026-09-07', -50_000, 'Envio')
  const arrival = await typed(checking.id, '2026-09-07', 50_000, 'Chegada')
  await testApi.drain()
  const token = await writer()
  const tag = (args: Record<string, unknown>) =>
    callTool(token, 'fix_income_tag', args)

  const income = await tag({ entryId: salary, kind: 'income' })
  const notIncome = await tag({
    entryId: salary,
    kind: 'income',
    categoryId: 'groceries',
  })
  const movement = await tag({ entryId: refund, kind: 'movement' })
  const paired = await tag({
    entryId: arrival,
    kind: 'movement',
    counterpartEntryId: outflow,
  })
  await testApi.drain()
  const pairedEntry = await entryOf(arrival)
  const alreadyPaired = await tag({
    entryId: arrival,
    kind: 'movement',
    categoryId: 'investment',
  })
  const unpaired = await tag({ entryId: arrival, kind: 'income' })
  const anOutflow = await tag({ entryId: outflow, kind: 'income' })
  const purchase = await typed(checking.id, '2026-09-02', -20_000, 'Loja')
  await testApi.drain()
  await tag({ entryId: refund, kind: 'income' })
  await tag({ entryId: refund, kind: 'movement', counterpartEntryId: purchase })
  await testApi.drain()
  const refunded = await entryOf(refund)

  expect({
    income: income.value?.category,
    notIncome: notIncome.error,
    movement: movement.value?.category?.categoryId,
    paired: [paired.value?.paired !== undefined, pairedEntry.category],
    alreadyPaired: alreadyPaired.error,
    unpaired: unpaired.value?.category,
    anOutflow: anOutflow.error,
    refunded: refunded.category?.origin,
  }).toMatchObject({
    income: { categoryId: 'other_income', origin: 'decision' },
    notIncome: expect.stringContaining('not an income category'),
    movement: 'uncategorized',
    paired: [true, { excludedFromSpending: true }],
    alreadyPaired: expect.stringContaining('already paired'),
    unpaired: {
      categoryId: 'other_income',
      origin: 'decision',
      excludedFromSpending: false,
    },
    anOutflow: expect.stringContaining('outflow'),
    refunded: 'refund',
  })
})

it('keeps the person’s category under a transfer they pair, for when they reject it', async () => {
  const from = await openChecking('Origem')
  const to = await openChecking('Destino')
  const outflow = await typed(from.id, '2026-09-12', -70_000, 'Envio')
  const inflow = await typed(to.id, '2026-09-12', 70_000, 'Recebido')
  await testApi.drain()
  const token = await writer()
  await callTool(token, 'fix_income_tag', { entryId: inflow, kind: 'income' })
  const paired = await callTool(token, 'fix_income_tag', {
    entryId: inflow,
    kind: 'movement',
    counterpartEntryId: outflow,
  })
  await api((client) =>
    client.reconciliation.decide({
      payload: { key: paired.value.paired, decision: 'rejected' },
    }),
  )
  await testApi.drain()
  expect((await entryOf(inflow)).category).toMatchObject({
    categoryId: 'other_income',
    origin: 'decision',
  })
})

it('marks a card bill paid to a card Spendle does not track', async () => {
  const account = await openChecking('Pagadora')
  const bill = await typed(account.id, '2026-09-10', -120_000, 'Fatura')
  await testApi.drain()
  const marked = await callTool(await writer(), 'mark_transfer', {
    entryId: bill,
    kind: 'bill_payment',
  })
  const transfer = await callTool(await writer(), 'mark_transfer', {
    entryId: bill,
    kind: 'transfer',
  })
  expect({
    marked: marked.value?.category?.categoryId,
    transfer: transfer.error,
  }).toMatchObject({
    marked: 'card_payment',
    transfer: expect.stringContaining('counterpartEntryId'),
  })
})

it('creates a category rule for later movements, touching history only when asked', async () => {
  const account = await openChecking('Regras')
  await typed(account.id, '2026-09-01', -2_500, 'Quitanda Zeferino 01')
  await typed(account.id, '2026-09-08', -3_100, 'Quitanda Zeferino 02')
  await testApi.drain()
  const token = await writer()
  const rule = (args: Record<string, unknown>) =>
    callTool(token, 'create_category_rule', {
      pattern: 'Quitanda Zeferino',
      categoryId: 'groceries',
      ...args,
    })

  const refused = await rule({})
  const preview = await rule({ dryRun: true })
  const patternsBefore = (
    await api((client) => client.categoryStore.patterns())
  ).length
  const applied = await rule({ applyToHistory: true })
  const forward = await callTool(token, 'create_category_rule', {
    pattern: 'Armazem Ventania',
    categoryId: 'groceries',
  })

  expect({
    refused: refused.error,
    preview: [preview.value.patternId, preview.value.changed],
    patternsBefore,
    applied: [typeof applied.value.patternId, applied.value.changed],
    forward: [typeof forward.value.patternId, forward.value.changed],
  }).toMatchObject({
    refused: expect.stringContaining('recategorize 2 past movements'),
    preview: [null, 2],
    patternsBefore: 0,
    applied: ['string', 2],
    forward: ['string', 0],
  })
})

it('names a payee on every movement of that merchant', async () => {
  const account = await openChecking('Diarista')
  const first = await typed(
    account.id,
    '2026-09-02',
    -18_000,
    'PIX ENVIADO 02/09 MARIA APARECIDA',
  )
  await typed(
    account.id,
    '2026-09-16',
    -18_000,
    'PIX ENVIADO 16/09 MARIA APARECIDA',
  )
  await testApi.drain()
  const token = await writer()
  const named = await callTool(token, 'set_payee_alias', {
    entryId: first,
    name: 'Diarista Maria',
  })
  const search = await callTool(token, 'search_transactions', {
    accountId: account.id,
  })
  expect({
    named: named.value,
    payees: search.value.entries.map(
      (entry: { payee: string | null }) => entry.payee,
    ),
  }).toEqual({
    named: { entryId: first, payee: 'Diarista Maria' },
    payees: ['Diarista Maria', 'Diarista Maria'],
  })
})

it('changes the plan’s envelopes and a category cap', async () => {
  const token = await writer()
  const allocation = {
    essential: 5_000,
    lifestyle: 2_000,
    investment: 2_000,
    reserve: 1_000,
  }
  const plan = await callTool(token, 'update_plan', {
    allocation,
    reserveMonths: 9,
  })
  const invalid = await callTool(token, 'update_plan', {
    allocation: { ...allocation, reserve: 3_000 },
  })
  const cap = await callTool(token, 'set_budget', {
    categoryId: 'restaurants',
    month: '2026-12',
    capCents: 60_000,
  })
  expect({
    reserveMonths: plan.value.settings.reserveMonths,
    active: plan.value.strategies.find(
      (strategy: { isDefault: boolean }) => strategy.isDefault,
    )?.allocation,
    invalid: invalid.error,
    cap: cap.value,
  }).toMatchObject({
    reserveMonths: 9,
    active: allocation,
    invalid: expect.stringContaining('invalid_allocation'),
    cap: { categoryId: 'restaurants', fromMonth: '2026-12', cents: 60_000 },
  })
})

it('edits, pauses and resumes a recurrence', async () => {
  const { id: recurrenceId } = await api((client) =>
    client.recurrences.create({
      payload: {
        name: 'Academia',
        accountId: null,
        categoryId: 'health',
        amountCents: 12_000,
        currency: 'BRL',
        direction: 'expense',
        amountMode: 'fixed',
        matchMode: 'single',
        destinationMode: 'automatic',
        frequency: 'monthly',
        nextDate: '2026-12-10',
      },
    }),
  )
  const token = await writer()
  const update = (args: Record<string, unknown>) =>
    callTool(token, 'update_recurrence', { recurrenceId, ...args })

  const edited = await update({ amountCents: 14_900, nextDate: '2026-12-15' })
  const paused = await update({ active: false })
  const resumed = await update({ active: true })
  const unknown = await callTool(token, 'update_recurrence', {
    recurrenceId: 'nope',
    active: false,
  })
  const impossible = await update({ nextDate: '2026-02-31' })

  expect({
    edited: edited.value,
    paused: paused.value?.active,
    resumed: resumed.value?.active,
    unknown: unknown.error,
    impossible: impossible.error,
  }).toMatchObject({
    edited: {
      name: 'Academia',
      amountCents: 14_900,
      nextDate: '2026-12-15',
      active: true,
    },
    paused: false,
    resumed: true,
    unknown: expect.stringContaining('Unknown recurrenceId'),
    impossible: expect.any(String),
  })
})
