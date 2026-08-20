import 'dotenv/config'
import crypto from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import express from 'express'
import cors from 'cors'
import Database from 'better-sqlite3'
import { Bot, InlineKeyboard } from 'grammy'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(dirname, '..')
const port = Number(process.env.PORT || 3001)
fs.mkdirSync(path.join(root, 'data'), { recursive: true })
const token = process.env.BOT_TOKEN || ''
const webappUrl = process.env.WEBAPP_URL || `http://localhost:${port}`
const db = new Database(path.join(root, 'data', 'arcade.db'))

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, username TEXT, first_name TEXT NOT NULL, avatar TEXT,
    streak INTEGER NOT NULL DEFAULT 1, last_seen TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, game TEXT NOT NULL,
    score INTEGER NOT NULL, created_at TEXT NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
  CREATE INDEX IF NOT EXISTS idx_scores_week ON scores(game, created_at, score DESC);
`)

type TgUser = { id: number; username?: string; first_name: string; photo_url?: string }

function validateInitData(initData: string): TgUser | null {
  if (!token || !initData) return null
  const params = new URLSearchParams(initData)
  const hash = params.get('hash') || ''
  params.delete('hash')
  const dataCheck = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n')
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest()
  const expected = crypto.createHmac('sha256', secret).update(dataCheck).digest('hex')
  if (hash.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected))) return null
  const authDate = Number(params.get('auth_date'))
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null
  try { return JSON.parse(params.get('user') || 'null') as TgUser | null } catch { return null }
}

function upsertUser(user: TgUser) {
  const today = new Date().toISOString().slice(0, 10)
  const row = db.prepare('SELECT last_seen, streak FROM users WHERE id = ?').get(user.id) as { last_seen: string; streak: number } | undefined
  let streak = row?.streak || 1
  if (row && row.last_seen !== today) {
    const previous = new Date(`${row.last_seen}T00:00:00Z`)
    const diff = Math.round((Date.parse(`${today}T00:00:00Z`) - previous.getTime()) / 86400000)
    streak = diff === 1 ? streak + 1 : 1
  }
  db.prepare(`INSERT INTO users(id, username, first_name, avatar, streak, last_seen, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET username=excluded.username,
    first_name=excluded.first_name, avatar=excluded.avatar, streak=excluded.streak, last_seen=excluded.last_seen`)
    .run(user.id, user.username || '', user.first_name, user.photo_url || '', streak, today, new Date().toISOString())
  return streak
}

const app = express()
app.use(cors())
app.use(express.json({ limit: '32kb' }))
app.use(express.static(path.join(root, 'dist')))

app.use('/api', (req, res, next) => {
  const user = validateInitData(String(req.headers['x-telegram-init-data'] || ''))
  if (!user && process.env.NODE_ENV === 'production') return res.status(401).json({ error: 'Invalid Telegram context' })
  ;(req as express.Request & { tgUser?: TgUser }).tgUser = user || { id: 1, first_name: 'Arcade Pilot', username: 'pilot' }
  next()
})

app.get('/api/me', (req, res) => {
  const user = (req as express.Request & { tgUser: TgUser }).tgUser
  const streak = upsertUser(user)
  const best = db.prepare('SELECT game, MAX(score) score FROM scores WHERE user_id = ? GROUP BY game').all(user.id)
  res.json({ user, streak, best })
})

app.post('/api/scores', (req, res) => {
  const user = (req as express.Request & { tgUser: TgUser }).tgUser
  const game = String(req.body.game || '')
  const score = Math.max(0, Math.min(10_000_000, Math.floor(Number(req.body.score))))
  if (!['block', 'snake', '2048', 'tap'].includes(game) || !Number.isFinite(score)) return res.status(400).json({ error: 'Bad score' })
  upsertUser(user)
  db.prepare('INSERT INTO scores(user_id, game, score, created_at) VALUES(?, ?, ?, ?)').run(user.id, game, score, new Date().toISOString())
  res.json({ ok: true })
})

app.get('/api/leaderboard', (req, res) => {
  const game = ['block', 'snake', '2048', 'tap'].includes(String(req.query.game)) ? String(req.query.game) : 'block'
  const rows = db.prepare(`SELECT u.id, u.first_name, u.username, u.avatar, MAX(s.score) score
    FROM scores s JOIN users u ON u.id=s.user_id WHERE s.game=? AND s.created_at >= datetime('now','-7 days')
    GROUP BY u.id ORDER BY score DESC LIMIT 10`).all(game)
  res.json(rows)
})

app.get('*', (_req, res) => res.sendFile(path.join(root, 'dist', 'index.html')))

if (token) {
  const bot = new Bot(token)
  bot.command('start', (ctx) => ctx.reply('ARCADE ONLINE. Выбирай игру, ставь рекорд, забирай топ недели.', {
    reply_markup: new InlineKeyboard().webApp('ОТКРЫТЬ ARCADE', webappUrl)
  }))
  bot.catch((error) => console.error('Bot error', error.error))
  bot.start()
}

app.listen(port, () => console.log(`NOON Arcade running on ${port}`))
