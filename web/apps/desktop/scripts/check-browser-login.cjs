// Real Electron host + system browser; synthetic authorization, not account acceptance.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const { app, BrowserWindow } = require('electron')
const product = process.argv.includes('--pa') ? 'pa' : 'ba'
const profile = mkdtempSync(join(tmpdir(), `blade-${product}-browser-login-`))
app.setPath('appData', profile)
app.setPath('userData', profile)
let grant
let browserSeen = false
let completed = false
let origin
const page = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin)
    res.setHeader('Cache-Control', 'no-store')
    const cookie = product === 'pa' ? 'pa_session' : 'fixture_ba_session'
    if (url.pathname === '/api/auth/me') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ user: req.headers.cookie?.includes(`${cookie}=desktop-only`) ? { id: 'desktop-user' } : null })); return
    }
    if (url.pathname === '/api/auth/start') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const auth = new URL('/api/auth/sdk/authorize', origin)
      for (const [key, value] of Object.entries({ ...body, state: 'fixture-pa-state' })) auth.searchParams.set(key, value)
      res.setHeader('Set-Cookie', 'pa_auth=desktop-pending; HttpOnly; SameSite=Lax; Path=/')
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ url: auth.href, state: 'fixture-pa-state' })); return
    }
    if (url.pathname === '/api/auth/sdk/authorize') {
      assert.ok(!req.headers.cookie?.includes('pa_auth=desktop-pending'))
      grant = Object.fromEntries(url.searchParams)
      browserSeen = true
      res.setHeader('Set-Cookie', 'browser_only=browser; HttpOnly; SameSite=Lax; Path=/')
      const callback = new URL(grant.callback_uri)
      for (const [key, value] of Object.entries({ state: grant.state, status: 'success', code: 'fixture-one-time-code' })) callback.searchParams.set(key, value)
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(`<script>location.replace(${JSON.stringify(callback.href)})</script>`); return
    }
    if (url.pathname === '/api/auth/sdk/desktop-session' || url.pathname === '/api/auth/complete') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      assert.equal(req.headers.origin, origin)
      assert.equal(body.state, grant.state)
      assert.equal(body.desktop_app, product)
      assert.equal(body.callback_uri, grant.callback_uri)
      assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), grant.code_challenge)
      if (product === 'pa') assert.ok(req.headers.cookie?.includes('pa_auth=desktop-pending'))
      assert.ok(!req.headers.cookie?.includes('browser_only=browser'))
      completed = true
      res.setHeader('Set-Cookie', `${cookie}=desktop-only; HttpOnly; SameSite=Lax; Path=/; Max-Age=300`)
      res.setHeader('Content-Type', 'application/json')
      res.end('{"ok":true}'); return
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end('<h1>Desktop browser login fixture</h1>')
  } catch (error) { console.error(error); res.writeHead(500).end(); app.exit(2) }
})
async function main() {
  await new Promise(resolve => page.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${page.address().port}`
  const settingsDir = product === 'pa' ? join(profile, 'Blade Personal Agent') : profile
  mkdirSync(settingsDir, { recursive: true })
  writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({ serverUrl: origin, autoUpdate: false, autoConnect: false, autoStartConfigured: true }))
  require(product === 'pa' ? join(__dirname, '../../../../apps/personal-agent/desktop/dist/main.cjs') : join(__dirname, '../dist/main/index.js'))
  await app.whenReady()
  // PA builds its window after its awaited initialization.
  const win = await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('no main window')), 10000)
    const check = () => { const win = BrowserWindow.getAllWindows()[0]; if (win) { clearTimeout(deadline); resolve(win) } else setTimeout(check, 20) }; check()
  })
  if (win.webContents.isLoading() || !win.webContents.getURL()) await new Promise(resolve => win.webContents.once('did-finish-load', resolve))
  const reloaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve))
  const bridge = product === 'pa' ? 'personalAgentDesktop' : 'desktop'
  void win.webContents.executeJavaScript(`window.${bridge}.startLogin()`).catch(() => undefined)
  await reloaded
  assert.ok(browserSeen && completed)
  const me = await win.webContents.executeJavaScript("fetch('/api/auth/me').then(r => r.json())")
  assert.equal(me.user.id, 'desktop-user')
  const cookies = await win.webContents.session.cookies.get({ url: origin })
  assert.ok(cookies.some(cookie => cookie.httpOnly && cookie.value === 'desktop-only'))
  assert.ok(!cookies.some(cookie => cookie.name === 'browser_only'))
  console.log(`${product}: real system browser -> loopback -> host IPC -> independent HttpOnly session verified`)
  page.close(); page.closeAllConnections(); app.quit()
}
main().catch(error => { console.error(error); app.exit(2) })
setTimeout(() => { console.error('browser login smoke deadline exceeded'); app.exit(3) }, 45000).unref()
