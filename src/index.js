#!/usr/bin/env node
import readline from 'node:readline'
import { config, getApiKey } from './config.js'
import { runAgentTurn } from './agent.js'

const dim = '\x1b[2m'
const reset = '\x1b[0m'
const bold = '\x1b[1m'
const cyan = '\x1b[36m'
const red = '\x1b[31m'

async function checkServer() {
  try {
    const response = await fetch(`${config.baseUrl}/health`, {
      signal: AbortSignal.timeout(3000)
    })
    return response.ok
  } catch {
    return false
  }
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout })

let history = []

console.log(`${bold}local-agent${reset} ${dim}${config.model} @ ${config.baseUrl}${reset}`)
console.log(`${dim}cwd: ${process.cwd()}${reset}`)
console.log(`${dim}команды: /exit /quit /history /clear${reset}\n`)

// Проверка сервера отложенно — не должна съедать stdin до первого rl.question
checkServer().then((healthy) => {
  if (!healthy) console.log(`${red}warning:${reset} ${dim}сервер ${config.baseUrl}/health не отвечает${reset}`)
})

function prompt() {
  rl.question(`${cyan}you>${reset} `, async (line) => {
    const input = (line || '').trim()
    if (!input) {
      prompt()
      return
    }

    if (input === '/exit' || input === '/quit') {
      rl.close()
      return
    }
    if (input === '/history') {
      console.log(`${dim}сообщений в истории: ${history.length}${reset}`)
      prompt()
      return
    }
    if (input === '/clear') {
      history = []
      console.log(`${dim}история сброшена${reset}`)
      prompt()
      return
    }

    try {
      const turn = await runAgentTurn(input, history, {
        onIteration: (iteration) => {
          console.log(`${dim}iter ${iteration}${reset}`)
        },
        onTodo: (items) => {
          console.log(`${bold}План:${reset}`)
          for (const it of items) console.log(`  ${it.done ? '[x]' : '[ ]'} ${it.text}`)
        },
        askUser: (question, options, allowText) => new Promise((resolve) => {
          console.log(`${bold}? ${question}${reset}`)
          options.forEach((o, i) => console.log(`  ${i + 1}) ${o}`))
          rl.question(`${cyan}${allowText ? 'номер или свой ответ' : 'номер'}>${reset} `, (line) => {
            const text = (line || '').trim()
            const n = Number(text)
            if (Number.isInteger(n) && n >= 1 && n <= options.length) return resolve(options[n - 1])
            if (allowText && text) return resolve(text)
            resolve(options[0])
          })
        }),
        onTool: (name, args) => {
          const argStr = Object.values(args || {}).slice(0, 2).map(v => String(v).slice(0, 60)).join(', ')
          console.log(`${dim}  → ${name}${argStr ? ' (' + argStr + ')' : ''}${reset}`)
        }
      })
      if (turn.reasoning) console.log(`${dim}think: ${turn.reasoning}${reset}`)
      if (turn.text) console.log(turn.text)
      console.log(`${dim}iter ${turn.iterations}${reset}\n`)
    } catch (err) {
      console.log(`${red}error:${reset} ${String(err.message || err)}\n`)
    }

    prompt()
  })
}

rl.on('close', () => {
  console.log(`${dim}пока${reset}`)
  process.exit(0)
})

prompt()