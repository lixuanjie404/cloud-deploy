import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit', windowsHide: true })
    child.on('error', reject)
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`${path.basename(command)} 退出码 ${code}`)))
  })
}

try {
  if (fs.existsSync(path.join(root, '.dev.vars'))) {
    await run(process.execPath, ['scripts/push-vars.mjs', '--push'])
  } else {
    console.log('[deploy] 未找到 .dev.vars，跳过本地密钥推送')
  }
  const wrangler = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
  await run(process.execPath, [wrangler, 'deploy', ...process.argv.slice(2)])
} catch (err) {
  console.error('[deploy] 失败:', String(err.message || err))
  process.exitCode = 1
}
