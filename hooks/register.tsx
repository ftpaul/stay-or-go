import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderSurface, SessionMessage, SessionPromptCache, ModelCompleteResult } from 'claude-code'

import type { CacheInfo, SummaryStep } from '../types'

// The row gives advice only after this idle time...
const IDLE_MS = 60 * 60 * 1000
// ...and only when the context grew this much since the session's first response.
// Below it, a new session can cost more than it saves (it repeats some work).
const GROWTH_TOKENS = 100_000
// Most transcript characters sent to the summary model (about 25K tokens).
// `session.redact` refuses a text longer than this.
const MAX_CHARS = 100_000
// Characters kept of each message: all of them, and less only when the session is too long.
const MESSAGE_LIMITS = [MAX_CHARS, 8000, 2000]
// Characters kept at each end of a tool result.
const RESULT_CHARS = 300

const cache = atom({ plugin: 'stay-or-go', key: 'cache' } as const, null)
const tokens = atom({ plugin: 'stay-or-go', key: 'tokens' } as const, 0)
const start = atom({ plugin: 'stay-or-go', key: 'start' } as const, 0)
const newSession = atom({ plugin: 'stay-or-go', key: 'newSession' } as const, '')
const now = atom({ plugin: 'stay-or-go', key: 'now' } as const, 0)
const summary = atom({ plugin: 'stay-or-go', key: 'summary' } as const, 'idle')
const failure = atom({ plugin: 'stay-or-go', key: 'failure' } as const, '')

const TTL_MS = { '5m': 5 * 60 * 1000, '1h': 60 * 60 * 1000 } as const

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function duration(ms: number) {
  if (ms < MINUTE) return 'less than 1 min'
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min`
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h`
  const days = Math.floor(ms / DAY)
  return days === 1 ? '1 day' : `${days} days`
}

const thousands = (n: number) => `${Math.round(n / 1000)}K`

// Prompts a person sends. Task notifications and other automatic ones are not here.
const FROM_PERSON: readonly string[] = ['composer', 'bridge', 'sdk', 'slack-ping', 'auto-continuation']

// A cut can leave part of a credential that the masking no longer knows. So a text
// that is too long is masked before the cut, with a margin for the part at the edge.
// The rest is masked in one call later.
const MARGIN = 10_000
const cut = async ($: EngineInterface, text: string, max: number) =>
  text.length <= max ? text : (await $.session.redact(text.slice(0, Math.min(max + MARGIN, MAX_CHARS)))).slice(0, max)

// The start and the end: a command's error or result is often in its last lines.
async function ends($: EngineInterface, text: string) {
  if (text.length <= 2 * RESULT_CHARS) return text
  const tail = (await $.session.redact(text.slice(-MARGIN))).slice(-RESULT_CHARS)
  return `${await cut($, text, RESULT_CHARS)} … ${tail}`
}

// Kept values come back from the transcript file, which anyone can edit.
const isSize = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
const isCache = (c: CacheInfo | null): c is CacheInfo => c !== null && isSize(c.expiresAt) && isSize(c.ttlMs)

async function keep($: EngineInterface, used: number | undefined, pc: SessionPromptCache | undefined) {
  // A resumed session has no figure before its first response: keep the saved one.
  if (isSize(used)) await update($, tokens, () => used, { lasts: 'transcript' })
  if (pc?.expiresAt !== undefined) {
    const info: CacheInfo = { expiresAt: pc.expiresAt, ttlMs: TTL_MS[pc.ttl] }
    await update($, cache, () => info, { lasts: 'transcript' })
    await refresh($)
  }
}

let tick: { cancel: () => void } | undefined

async function refresh($: EngineInterface) {
  const t = await $.clock.now()
  await update($, now, () => t)
}

type ToolUse = SessionMessage['toolUses'][number]

const commandOf = (u: ToolUse) => (typeof u.input.command === 'string' ? u.input.command : '')

// A command without the texts in it: here-documents and quoted strings go, but a `$(...)`
// in double quotes stays, because it runs.
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/g
const QUOTED = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g
const bare = (command: string) =>
  command
    .replace(/\\\n/g, ' ')
    .replace(HEREDOC, '')
    .replace(QUOTED, text => (text.startsWith("'") ? "''" : (text.match(/\$\([^)]*\)?/g) ?? ['""']).join(' ').replace(/\s+/g, ' ')))

// The same command for the privacy check, which must not miss a part that runs. Texts
// become `Q`. A text or here-document that runs or shows something keeps a `$`.
const HEREDOC_PARTS = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:([\s\S]*?)\n)??[ \t]*\2(?=[\s)]|$)/g
const TEXT = /\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|(?<=^|\s)#[^\n]*/g
const runs = (text: string) => /[$`]/.test(text.replace(/\\[\s\S]/g, ''))
const plain = (command: string) =>
  command
    .replace(/\\\n/g, ' ')
    .replace(/\$(?:\?|\{PIPESTATUS\[\d+\]\})/g, '0')
    .replace(HEREDOC_PARTS, (_, quote, _name, rest, body = '') => ` ${rest}${!quote && runs(body) ? ' $' : ''}`)
    .replace(TEXT, text => {
      if (text.startsWith('#')) return ''
      return text.startsWith('"') && runs(text.replace(/\$\(\s*cat\s*\)/g, '')) ? '$' : 'Q'
    })
    .replace(/\d?>&\d|&?\d?>>?\s*\/dev\/null/g, '')

// Results that say how the work stands are sent. Others, such as file contents, are not.
// So each part of the command must be on a list: `cat .env && git status` is not sent.
const GIT = String.raw`^git\s+(?:-C\s+\S+\s+|-c\s+user\.\w+=\S*\s+|--no-pager\s+)*`
const LOG_OPTION = String.raw`-n?\s*\d+|--(?:oneline|stat|shortstat|numstat|name-only|name-status|graph|all|reverse|follow|merges|no-merges|first-parent|left-right|cherry-pick|abbrev-commit|no-color|no-patch|cached|staged|decorate|no-decorate|(?:format|pretty|date|since|until|after|before|author|grep|max-count)=\S*)(?=\s|$)`
const onlyLogOptions = String.raw`(?!.*\s(?!${LOG_OPTION})-)`
const TELLING = [
  // These can print the contents of files, so only with options that do not.
  new RegExp(String.raw`${GIT}log\b${onlyLogOptions}`),
  new RegExp(String.raw`${GIT}(?:diff|show)\b(?=.*\s--(?:stat|shortstat|numstat|name-only|name-status)(?=\s|$))${onlyLogOptions}(?!.*(?::|\sQ))`),
  new RegExp(String.raw`${GIT}(?:status|commit)\b(?!.*\s(?:-\w*[vp]|--verbose|--patch))`),
  new RegExp(
    String.raw`${GIT}(?:add|branch|checkout|cherry-pick|fetch|for-each-ref|ls-files|ls-remote|ls-tree|merge|merge-base|pull|push|rebase|reset|restore|rev-list|rev-parse|revert|rm|switch|tag|worktree|stash\s+(?:list|push|pop|apply|drop))(?=\s|$)(?!.*\s(?:-p\b|--patch|--show-current-patch))`,
  ),
  /^gh\s+(?:pr|issue|run|release|workflow)\s+(?:create|view|list|status|checks|merge|ready|edit|close|reopen|comment|review|watch)(?=\s|$)(?!.*\s--log(?!-failed))/,
  /^(?:npm|pnpm|yarn|bun|deno|go|cargo|make|mvn|gradle|dotnet|swift|claude)\s+(?:(?:run|plugin|-\S+)\s+)*tests?(?=[\s:]|$)/,
]
const SILENT = /^(?:(?:cd|echo|sleep|true|pwd|mkdir|rm|cp|mv|touch|exit)(?=\s|$)|export\s+\w+=|set\s+[-+]\w|[)}])/
// They read only what comes through the pipe: no file name, and no `grep -r` or `-f`.
const FILTER = [
  /^(?:head|tail)(?:\s+-(?:[nc]\s*)?\+?\d+)*$/,
  /^(?:cat|wc|sort|uniq)(?:\s+-[a-zA-Z]+)*$/,
  /^grep(?:\s+-(?:[ABCm]\s*)?\d+|\s+-[abchilnoqsvwxzEFGHLPT]+)*\s+(?!-)\S+$/,
]
const isAny = (list: readonly RegExp[], text: string) => list.some(pattern => pattern.test(text))
function isTelling(u: ToolUse) {
  if (u.isError) return true
  const command = plain(commandOf(u))
  // Variables, `$(...)`, `<(...)`, a quote that does not close, and other devices.
  if (/[$`'"]|[<>]\(|\/dev\//.test(command)) return false
  const parts = command
    .split(/\n|;|&&|\|\|/)
    .map(part => part.trim().replace(/^[({]\s*/, '').replace(/^(?:\w+=\S*\s+)+/, ''))
    .filter(Boolean)
  return (
    parts.some(part => isAny(TELLING, part)) &&
    parts.every(part => {
      // A single `&` starts another command.
      if (part.includes('&')) return false
      const [first = '', ...filters] = part.split('|').map(piece => piece.trim())
      return (isAny(TELLING, first) || SILENT.test(first)) && filters.every(piece => isAny(FILTER, piece))
    })
  )
}

async function describe($: EngineInterface, r: SessionMessage, limit: number) {
  const tools: string[] = []
  const results: string[] = []
  for (const u of r.toolUses) {
    const detail = u.input.file_path ?? u.input.command
    tools.push(typeof detail === 'string' ? `${u.tool}: ${await cut($, detail, 200)}` : u.tool)
    if (u.text && isTelling(u)) results.push(`\n[result of ${u.tool}: ${await ends($, u.text)}]`)
  }
  // Reminders are the engine's own text, not the person's.
  const text = await cut($, r.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim(), limit)
  if (!text && tools.length === 0) return ''
  return `${r.role.toUpperCase()}: ${text}${tools.length ? ` [tools: ${tools.join('; ')}]` : ''}${results.join('')}`
}

async function transcript($: EngineInterface, rows: readonly SessionMessage[]) {
  let lines: string[] = []
  for (const limit of MESSAGE_LIMITS) {
    lines = []
    for (const r of rows) {
      const line = await describe($, r, limit)
      if (line) lines.push(line)
    }
    if (lines.join('\n').length <= MAX_CHARS) return lines.join('\n')
  }
  // Still too long: keep the first message, which often holds the goal, and the newest.
  const first = await cut($, lines[0] ?? '', MAX_CHARS / 10)
  const gap = '[older messages left out]'
  const kept: string[] = []
  let size = first.length + gap.length + 1
  for (const line of lines.slice(1).reverse()) {
    if (size + line.length + 1 > MAX_CHARS) break
    kept.unshift(line)
    size += line.length + 1
  }
  return [first, gap, ...kept].join('\n')
}

const PULL_REQUEST = /https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+/g
const CREATE = /(?:^|[\n;&|(])\s*(?:\w+=\S*\s+)*gh\s+pr\s+create\b([^\n;&|]*)/g
// These options create nothing on the command line.
const NO_CREATE = /\s(?:--dry-run|--help|-h|--web|-w)\b/
const countCreates = (u: ToolUse) =>
  [...bare(commandOf(u)).matchAll(CREATE)].filter(([, options = '']) => !NO_CREATE.test(options)).length
// `gh pr view` and the like, with the pull request or branch it names, if any.
const LOOK = /(?:^|[\n;&|(])\s*gh\s+pr\s+(?:view|status|list)\b[ \t]*([^\s;&|)]*)/
const EXISTS = /a pull request for branch .* already exists/i
const FAILED = /pull request create failed|GraphQL:|gh auth login|^(?:error|fatal|aborted|could not|must|unknown)\b/im

// Only pull requests this session created, not ones it read. A new one has an address
// that was not seen before, and the highest number. `gh` prints it alone on a line. A
// command such as `| tail -2` can cut it off: then it comes from the next `gh pr` command
// about its branch. Never from what Claude writes, which can name another pull request.
function createdPullRequests(rows: readonly SessionMessage[]) {
  const created = new Set<string>()
  const seen = new Set<string>()
  let isMissing = false
  let creator = ''
  // About the current branch, or a branch that the create command named. Not a number.
  const isOwn = (u: ToolUse) => {
    const name = LOOK.exec(bare(commandOf(u)))?.[1]
    return name !== undefined && (!name || name.startsWith('-') || (!/^\d+$/.test(name) && creator.includes(name)))
  }
  const numberOf = (url: string) => Number(url.slice(url.lastIndexOf('/') + 1))
  const add = (urls: readonly string[], count: number) => {
    const fresh = [...new Set(urls)].filter(url => !seen.has(url)).sort((a, b) => numberOf(b) - numberOf(a))
    const found = fresh.slice(0, count).reverse()
    for (const url of found) created.add(url)
    return found.length > 0
  }
  const lookIn = (text: string) => {
    if (isMissing && add(text.match(PULL_REQUEST) ?? [], 1)) isMissing = false
  }
  const markSeen = (text: string) => {
    for (const url of text.match(PULL_REQUEST) ?? []) seen.add(url)
  }
  for (const r of rows) {
    markSeen(r.text)
    for (const u of r.toolUses) {
      const text = u.text ?? ''
      const count = countCreates(u)
      if (count > 0) {
        creator = commandOf(u)
        const alone = text.split('\n').map(line => line.trim()).filter(line => line && line.replace(PULL_REQUEST, '') === '')
        const isFound = !EXISTS.test(text) && add(alone, count)
        isMissing = !isFound && !u.isError && !EXISTS.test(text) && !FAILED.test(text)
        // A command can print it inside a line, such as `echo "PR: $URL"`.
        lookIn(text)
      } else if (isOwn(u)) {
        lookIn(text)
      }
      markSeen(text)
    }
  }
  return [...created]
}

async function branchOf($: EngineInterface, cwd: string) {
  try {
    const { exitCode, stdout } = await $.process.run(['git', 'branch', '--show-current'], { cwd, timeoutMs: 5000 })
    return exitCode === 0 ? stdout.trim() : ''
  } catch {
    return ''
  }
}

// Written by code and not by the model, so the addresses are exact.
async function writeLinks($: EngineInterface, rows: readonly SessionMessage[]) {
  const folder = await $.session.root()
  const branch = await branchOf($, folder)
  const { transcriptPath } = await $.session.info()
  const home = /^\/(?:Users|home)\/[^/]+(?=\/)/.exec(transcriptPath)?.[0]
  const short = (path: string) => (home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path)
  const [, day, month, year, time = ''] = new Date(await $.clock.now()).toUTCString().split(' ')
  return [
    `Hand-off from an earlier Claude Code session, written ${Number(day)} ${month} ${year}, ${time.slice(0, 5)} UTC. ` +
      'The state can be older than the repository: check the links before you act.',
    '',
    '## Links',
    ...createdPullRequests(rows).map(url => `- Pull request created: ${url}`),
    ...(branch ? [`- Branch: ${branch}`] : []),
    `- Folder: ${short(folder)}`,
    ...(transcriptPath ? [`- Full transcript, if a detail is missing: ${short(transcriptPath)}`] : []),
  ].join('\n')
}

const PROMPT = `Write a hand-off from this Claude Code session to a new session that has seen none of it. Use exactly these Markdown headings, in this order. Leave out a heading that has nothing true to say.

## Goal
What the user wants and why, in one to three sentences. Use the latest goal if it changed.
## State now
What is done, what is verified and what is not. Give each pull request or issue as its full URL with its last known status.
## Next step
The one action to take first, specific enough to start. If the work waits for the user, say for what. Then other open work, as a short list.
## Decisions
One line each: the decision, then the reason. Put "(Claude)" after a decision that the user did not make or approve.
## Tried and rejected
Approaches to this work that failed or were dropped, and why.
## Facts to keep
Only numbers, limits, commands and error messages that the next session needs.

Rules: include a point only if the next session would act differently without it. Leave out trouble with tools that is now solved. Say each thing once. Copy URLs, paths, names, numbers and commands exactly. When a later message contradicts an earlier one, keep only the later one. Never invent. If you are unsure, say so. Aim for 300 to 500 words. Start with the first heading.

SESSION:
`

// Why the model gave no summary, in words for the failure line.
function noReply(reply: ModelCompleteResult) {
  if (reply.isAnswered || reply.reason === 'empty-reply') return 'the model sent no text'
  if (reply.reason === 'aborted') return 'the call was stopped'
  return reply.status === null ? 'no response from the API' : `API error ${reply.status} (${reply.error})`
}

const NOTHING = { reason: 'no messages to summarize' }

async function writeSummary($: EngineInterface): Promise<{ text: string } | { reason: string }> {
  const rows = await $.session.messages()
  if (!Array.isArray(rows)) return NOTHING

  const text = await transcript($, rows)
  if (!text) return NOTHING

  const reply = await $.model.complete({
    model: 'haiku',
    maxTokens: 3000,
    system:
      'You write hand-off notes so a new coding session can continue work. ' +
      'Use short, plain sentences. Never invent facts that are not in the transcript.',
    prompt: PROMPT + (await $.session.redact(text)),
  })
  if (!reply.isAnswered || !reply.text.trim()) return { reason: noReply(reply) }
  return { text: `${await writeLinks($, rows)}\n\n${reply.text.trim()}\n` }
}

async function copySummary($: EngineInterface, surface: RenderSurface) {
  if ((await read($, summary)) === 'writing') return
  await update($, summary, () => 'writing')

  let step: SummaryStep = 'failed'
  let reason = ''
  try {
    const written = await writeSummary($)
    // A prompt sent meanwhile ends the offer: leave the clipboard alone.
    if ((await read($, summary)) !== 'writing') return
    if ('reason' in written) reason = written.reason
    else {
      const copy = await $.ui.copy({ text: written.text, surface })
      if (copy.isCopied) step = 'copied'
      else reason = `could not copy (${copy.reason})`
    }
  } catch (error) {
    // One line, and short: the row is small.
    const message = error instanceof Error ? error.message : String(error)
    reason = (message.trim().split('\n')[0] ?? '').slice(0, 100).replace(/\.+$/, '') || 'unknown error'
  }
  await update($, failure, () => reason)
  await update($, summary, was => (was === 'writing' ? step : was))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    // Redraw once a minute, so the times stay true.
    tick?.cancel()
    tick = $.clock.every(MINUTE, () => {
      void refresh($)
    })
    await refresh($)
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    // A person's prompt ends the offer. An automatic one makes a finished summary
    // old, but leaves one that is being written.
    const isPerson = FROM_PERSON.includes(e.origin.kind)
    await update($, summary, was => (was === 'writing' && !isPerson ? was : 'idle'))
    // Only a session with no reply yet can tell its own start size. The mark holds
    // the session's id, so it cannot pass to a conversation resumed later.
    if ((await read($, start)) === 0) {
      const id = await $.session.id()
      if ((await read($, newSession)) !== id) {
        const rows = await $.session.messages({ last: 50 })
        const isEmpty = Array.isArray(rows) && !rows.some(r => r.role === 'assistant')
        await update($, newSession, () => (isEmpty ? id : ''))
      }
    }
    return next(e)
  })

  // The start size is what the first response was answered over. `session.measure`
  // comes only after the whole turn, which can be much larger.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    const u = result.usage
    if (e.agentId === undefined && u && (await read($, newSession)) === (await $.session.id())) {
      const first = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
      if (isSize(first)) {
        await update($, start, () => first, { lasts: 'transcript' })
        await update($, newSession, () => '')
      }
    }
    if (e.agentId === undefined) {
      const { context, promptCache } = await $.session.usage()
      await keep($, context.tokens, promptCache)
    }
    return result
  })

  // A turn can end without a response, and the figures still move.
  on('session.measure', async ($, e, next) => {
    await keep($, e.context.tokens, e.promptCache)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const info = await read($, cache)
    const t = await read($, now)
    const used = await read($, tokens)
    const first = await read($, start)
    const step = await read($, summary)
    const reason = await read($, failure)

    const hasCache = isCache(info) && t > 0
    const size = isSize(used) ? `Context: ${thousands(used)}` : ''
    if (e.props.hasSurvey || (!e.props.isWorking && !hasCache && !size)) return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)
    const join = (...parts: string[]) => parts.filter(Boolean).join(' · ')

    if (e.props.isWorking) {
      // Until the first response, a long-idle session still holds the old, expired time.
      const warm = hasCache && info.expiresAt > t ? `Cache: ${duration(info.expiresAt - t)} left` : ''
      return <Text dimColor>{join('Working…', warm, size)}</Text>
    }

    if (!hasCache) return <Text dimColor>{size}</Text>

    const left = info.expiresAt - t
    if (left > 0) return <Text dimColor>{join(`Cache: ${duration(left)} left`, size)}</Text>

    const expired = join(`Cache expired ${duration(-left)} ago`, size)
    const idle = t - (info.expiresAt - info.ttlMs)
    const isLarge = isSize(first) && used - first >= GROWTH_TOKENS
    if (idle < IDLE_MS || !isLarge) return <Text dimColor>{expired}</Text>

    return (
      <Box flexDirection="column">
        <Text color="yellow">
          {`${expired}, started at ${thousands(first)}. For a new task, a new session costs less.`}
        </Text>
        {step === 'writing' ? <Text dimColor>Writing summary…</Text> : null}
        {step === 'copied' ? <Text dimColor>Summary copied. Paste it in a new session.</Text> : null}
        {step === 'failed' ? <Text color="yellow">{reason ? `Summary failed: ${reason}. Try again.` : 'Summary failed. Try again.'}</Text> : null}
        {step === 'idle' || step === 'failed' ? (
          <Button key="copy-summary" label="Copy summary" onPress={press => copySummary($, press.surface)} />
        ) : null}
      </Box>
    )
  })
}
