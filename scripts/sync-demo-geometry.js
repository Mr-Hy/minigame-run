const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const source = path.join(root, 'cloudfunctions/running/geometry.js')
const npmImport = "require('polygon-clipping')"
const miniImport = "require('../../vendor/polygon-clipping')"
const server = fs.readFileSync(source, 'utf8')
if (!server.includes(npmImport)) throw new Error('请检查云函数的 polygon-clipping 依赖路径')
for (const [name, content] of [
  ['geometry.js', server.replace(npmImport, miniImport)],
  ['track-checksum.js', fs.readFileSync(path.join(root, 'cloudfunctions/running/track-checksum.js'), 'utf8')]
]) {
  const target = path.join(root, 'miniprogram/lib/generated', name)
  if (process.argv.includes('--check')) {
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== content) {
      throw new Error(name + ' 需要更新，请运行 node scripts/sync-demo-geometry.js')
    }
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
}
