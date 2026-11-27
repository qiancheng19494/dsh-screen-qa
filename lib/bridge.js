/**
 * Loopback bridge for the standalone macOS menu-bar app.
 *
 * The DSH plugin already knows how to answer a question (configured API key or
 * the host's own model account). This server exposes that ability on a fixed
 * loopback port so the ScreenQABar app can use it without a separate API key.
 */
import { createServer } from 'node:http'

const MAX_BODY_BYTES = 4 * 1024 * 1024

function sendJson(response, status, value) {
  const payload = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
  })
  response.end(payload)
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

/**
 * @param {object} options
 * @param {(question: string, overrides: object) => Promise<object>} options.solve
 * @param {string} options.version
 */
export function createAnswerBridge({ solve, version }) {
  const server = createServer(async (request, response) => {
    try {
      const url = request.url || '/'
      if (request.method === 'OPTIONS') {
        response.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'content-type',
          'access-control-allow-methods': 'GET,POST,OPTIONS',
        })
        response.end()
        return
      }
      if (request.method === 'GET' && (url === '/health' || url === '/')) {
        sendJson(response, 200, { ok: true, name: 'dsh-screen-qa', version })
        return
      }
      if (request.method === 'POST' && url === '/answer') {
        const raw = await readBody(request)
        let body = {}
        try {
          body = JSON.parse(raw || '{}')
        } catch {
          sendJson(response, 400, { ok: false, error: 'invalid JSON body' })
          return
        }
        const question = String(body.question || '').trim()
        if (!question) {
          sendJson(response, 400, { ok: false, error: 'question is required' })
          return
        }
        const payload = await solve(question, {
          samples: body.samples,
          verify: body.verify,
          adaptive: body.adaptive,
          reasoner: body.reasoner,
          fast: body.fast,
          temperature: body.temperature,
        })
        if (payload && payload.ok === true) {
          sendJson(response, 200, payload)
        } else {
          sendJson(response, 200, {
            ok: false,
            error: String((payload && payload.error) || 'solver failed'),
            ...(payload && payload.warnings ? { warnings: payload.warnings } : {}),
          })
        }
        return
      }
      sendJson(response, 404, { ok: false, error: 'not found' })
    } catch (error) {
      try {
        sendJson(response, 500, { ok: false, error: String((error && error.message) || error) })
      } catch {
        // response already gone
      }
    }
  })

  let listening = null
  return {
    /** Bind to the loopback port. Rejects with EADDRINUSE when taken. */
    start(port) {
      if (listening) return listening
      listening = new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          const address = server.address()
          if (address && typeof address === 'object') resolve(address.port)
          else reject(new Error('answer bridge failed to bind a loopback port'))
        })
      })
      return listening
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

export default createAnswerBridge
