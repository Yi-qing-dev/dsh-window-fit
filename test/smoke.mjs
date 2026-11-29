/**
 * Smoke test: host routes + client bundle registration.
 * Run with: node test/smoke.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

/* ---------- client bundle: registers the Settings row ---------- */

let boot
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(entry) {
        boot = entry
      },
    },
  },
  navigator: { language: 'zh-CN' },
  fetch: async () => ({ json: async () => ({ ok: true, widthRatio: 0.5, heightRatio: 0.5 }) }),
  console,
}
vm.runInNewContext(readFileSync(join(root, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })

assert.equal(boot?.id, 'dsh-window-fit', 'client bundle id must equal the package name')
const hooks = boot.factory((name) => {
  assert.equal(name, 'react', 'only react may be required')
  return {
    createElement: (...args) => ({ args }),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useState: (value) => [value, () => {}],
  }
})
assert.equal(JSON.stringify(hooks.inject), '["slots"]', 'client injects the slots service')

let registered
hooks.apply({
  slots: {
    inject: (_slot, run) => run(),
    register: (options) => {
      registered = options
    },
  },
})
assert.equal(registered?.name, 'settings.general.item')
assert.equal(registered?.id, 'window-fit')
console.log('client: ok 鈥?registers settings.general.item as "window-fit"')

/* ---------- host: routes, validation and persistence ---------- */

const { apply, pickRatios, isAuthorizedRequest } = await import(pathToFileURL(join(root, 'index.js')).href)

/* "Apply now" must use the values currently in the inputs, not the saved ones. */
assert.deepEqual(
  pickRatios({ widthRatio: 0.6, heightRatio: 0.55 }, { widthRatio: 0.9, heightRatio: 0.9 }),
  { widthRatio: 0.6, heightRatio: 0.55 },
  'apply uses the requested values',
)
assert.deepEqual(
  pickRatios({}, { widthRatio: 0.9, heightRatio: 0.9 }),
  { widthRatio: 0.9, heightRatio: 0.9 },
  'apply falls back to the saved configuration',
)
assert.deepEqual(
  pickRatios({ widthRatio: 5, heightRatio: 0.05 }, { widthRatio: 0.9, heightRatio: 0.9 }),
  { widthRatio: 0.9, heightRatio: 0.9 },
  'out-of-range values fall back instead of being applied',
)
console.log('host: ok 鈥?apply picks requested ratios with a saved fallback')

const routes = new Map()
const edits = []
const services = {
  webServer: {
    register: ({ path, handler }) => {
      routes.set(path, handler)
      return () => {}
    },
  },
  configEditor: {
    edit: async (entry, change) => {
      edits.push(change({ widthRatio: 0.7875, heightRatio: 0.8144 }))
    },
  },
}

/** Build a context whose `inject` hands the requested services to a child scope. */
function makeCtx() {
  const ctx = {
    effect: (fn) => fn(),
    get: (name) => services[name],
    inject: (deps, run) => {
      const child = makeCtx()
      for (const name of deps) child[name] = services[name]
      return run(child)
    },
    fiber: { entry: { id: 'window-fit' } },
  }
  return ctx
}

apply(makeCtx(), { widthRatio: 0.7875, heightRatio: 0.8144, timeoutSeconds: 5 })

assert.deepEqual(
  [...routes.keys()].sort(),
  ['/api/window-fit/apply', '/api/window-fit/save', '/api/window-fit/state'],
  'all three routes must be registered',
)

/** Minimal response double that records status and body. */
function respond() {
  const res = { status: 0, body: undefined }
  res.writeHead = (status) => {
    res.status = status
  }
  res.end = (buffer) => {
    res.body = JSON.parse(buffer.toString('utf8'))
  }
  return res
}

/** A POST request double carrying the session token the Settings row would send. */
function tokenRequest(token, payload, extraHeaders = {}) {
  return {
    method: 'POST',
    headers: {
      host: '127.0.0.1:5000',
      'x-window-fit-token': token,
      ...extraHeaders,
    },
    on(type, fn) {
      if (type === 'data' && payload !== undefined) fn(Buffer.from(JSON.stringify(payload)))
      if (type === 'end') fn()
    },
  }
}

/* The Settings row reads its token from the state route. */
let res = respond()
await routes.get('/api/window-fit/state')({ method: 'GET', headers: {} }, res)
assert.equal(res.status, 200)
assert.equal(typeof res.body.token, 'string')
assert.ok(res.body.token.length >= 16, 'state must expose a session token')
const sessionToken = res.body.token
console.log('host: ok — state route returns ratios and a session token')

/* Writes without the token are refused before anything runs. */
res = respond()
await routes.get('/api/window-fit/apply')({ method: 'POST', headers: {}, on() {} }, res)
assert.equal(res.status, 403, 'apply without a token must be refused')

res = respond()
await routes.get('/api/window-fit/apply')(tokenRequest('wrong-token', { widthRatio: 0.5 }), res)
assert.equal(res.status, 403, 'apply with a wrong token must be refused')

res = respond()
await routes.get('/api/window-fit/save')({ method: 'POST', headers: {}, on() {} }, res)
assert.equal(res.status, 403, 'save without a token must be refused')
console.log('host: ok — apply/save without a valid token refused with 403')

/* A token from a foreign page still loses: the Origin check refuses it. */
res = respond()
await routes.get('/api/window-fit/save')(
  tokenRequest(sessionToken, { widthRatio: 0.5, heightRatio: 0.5 }, { origin: 'https://evil.example' }),
  res,
)
assert.equal(res.status, 403, 'a foreign Origin must be refused even with a token')
console.log('host: ok — foreign Origin refused even with a token')

/* Invalid bodies are rejected once authorized. */
res = respond()
await routes.get('/api/window-fit/save')(tokenRequest(sessionToken), res)
assert.equal(res.status, 400, 'a save without ratios must be rejected')

res = respond()
await routes.get('/api/window-fit/save')(
  {
    method: 'POST',
    headers: { host: '127.0.0.1:5000', 'x-window-fit-token': sessionToken },
    on(type, fn) {
      if (type === 'data') fn(Buffer.from('{not json'))
      if (type === 'end') fn()
    },
  },
  res,
)
assert.equal(res.status, 400, 'invalid JSON must be rejected')
console.log('host: ok — invalid saves rejected with 400')

/* A valid authorized save persists the values. */
res = respond()
await routes.get('/api/window-fit/save')(tokenRequest(sessionToken, { widthRatio: 0.7, heightRatio: 0.75 }), res)
assert.equal(res.status, 200, 'a valid save must succeed')
assert.deepEqual(edits.at(-1), { widthRatio: 0.7, heightRatio: 0.75 })
console.log('host: ok — valid save persisted', JSON.stringify(edits.at(-1)))

/* The authorization helper covers the header shapes a real request can carry. */
assert.equal(isAuthorizedRequest({ headers: { 'x-window-fit-token': 'abc' } }, 'abc'), true)
assert.equal(isAuthorizedRequest({ headers: {} }, 'abc'), false)
assert.equal(isAuthorizedRequest({ headers: { 'x-window-fit-token': 'abc' } }, 'xyz'), false)
assert.equal(
  isAuthorizedRequest({ headers: { 'x-window-fit-token': 'abc', origin: 'http://127.0.0.1:5000', host: '127.0.0.1:5000' } }, 'abc'),
  true,
)
assert.equal(
  isAuthorizedRequest({ headers: { 'x-window-fit-token': 'abc', origin: 'https://evil.example', host: '127.0.0.1:5000' } }, 'abc'),
  false,
)
assert.equal(
  isAuthorizedRequest({ headers: { 'x-window-fit-token': 'abc', origin: 'null' } }, 'abc'),
  true,
  'the desktop page may send Origin: null',
)
console.log('host: ok — token check accepts the desktop page and rejects foreign origins')

console.log('smoke: all checks passed')
