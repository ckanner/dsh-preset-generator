/**
 * The generator, against a synthetic profile patch.
 *
 * The base preset and ASAR container are portable fixtures. Everything else is
 * built here: a patch with the markers and the
 * foreign entries DSH's settings UI is known to write between them.
 *
 * The properties under test are the ones that failed in production. Splicing the
 * marked region deleted settings the UI had put there; re-emitting them without
 * de-duplicating grew the file by one entry per settings write. Both are silent —
 * nothing errors, the file just loses or accumulates rows — so they are pinned
 * here rather than left to a review.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'src', 'gen-presets.mjs')

/** The marker this script must keep using, whatever path it now lives at. */
const BEGIN = '# >>> BEGIN generated presets (scripts/gen-presets.mjs) >>>'
const END = '# <<< END generated presets <<<'

const tempDirs = []
process.on('exit', () => {
  for (const directory of tempDirs) rmSync(directory, { recursive: true, force: true })
})

// Exercise the real archive reader and CLI on every platform. This deliberately
// small base includes a nested group and a config that must survive verbatim;
// it is a test fixture, not a claim about a user's installed application.
const fixtureDirectory = mkdtempSync(join(tmpdir(), 'dsh-preset-asar-'))
tempDirs.push(fixtureDirectory)
const ASAR = join(fixtureDirectory, 'app.asar')
function fixtureAsar(root = 'tool-executor-ptc', { extra = [], nested = [] } = {}) {
  const registry = root.startsWith('tool-registry-')
  const contents = Buffer.from([
    '- insert:', '    - id: preset-ptc', "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:', '        id: ptc', '        plugins:',
    '          - id: tool-fs', "            name: '@deepseek-ai/dsh-tool-fs'",
    ...(registry ? [] : ['            config:', '              applyPatch: false']),
    '          - id: delegation', '            name: cordis:group', '            group: true',
    '            config:', '              - id: tool-subagent',
    "                name: '@deepseek-ai/dsh-tool-subagent'",
    '                config:', '                  provider: spawn', '                  toolName: subagent',
    ...nested,
    `          - id: ${root}`,
    `            name: '@deepseek-ai/dsh-${root === 'tool-presentation' ? 'agent-tool-presentation' : root}'`,
    ...(root === 'tool-presentation' ? ['            config:', '              mode: native'] : []),
    ...extra,
    ...(registry ? ['          - id: tool-document', "            name: '@deepseek-ai/dsh-tool-document'"] : []),
    '',
  ].join('\n'))
  let leaf = { size: contents.length, offset: '0' }
  for (const segment of 'dsh/node_modules/@deepseek-ai/dsh-web-app/presets/ptc.patch.yml'.split('/').reverse()) {
    leaf = { files: { [segment]: leaf } }
  }
  const json = Buffer.from(JSON.stringify(leaf))
  const header = Buffer.alloc(16)
  header.writeUInt32LE(8 + json.length, 4)
  header.writeUInt32LE(json.length, 12)
  writeFileSync(ASAR, Buffer.concat([header, json, contents]))
}
fixtureAsar()

/** A profile patch with the markers, an old block, and the settings entries. */
function syntheticPatch(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-preset-generator-test-'))
  tempDirs.push(directory)
  const path = join(directory, 'cordis.patch.yml')
  writeFileSync(path, [
    '- id: ui-chat',
    '  name: "@deepseek-ai/dsh-ui-chat"',
    '',
    BEGIN,
    '- insert:',
    '    - id: preset-daily',
    "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:',
    '        id: daily',
    '        plugins: []',
    // What the settings UI appends, and where it lands: between the markers,
    // after this script's own entry.
    '- id: agent-preset-registry',
    '  name: "@deepseek-ai/dsh-agent-preset-registry"',
    '  config:',
    `    default: ${options.defaultPreset ?? 'standard'}`,
    `    selectedDefault: ${options.defaultPreset ?? 'standard'}`,
    '- id: subagent-model-selection-settings',
    '  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"',
    '  config:',
    '    enabled: false',
    '    allowedModels: []',
    END,
    '',
    '- id: ui-settings',
    '  name: "@deepseek-ai/dsh-ui-settings"',
    '',
  ].join('\n'))
  return path
}

/** Run the generator, in place, against a synthetic patch. */
function generate(path, args = []) {
  return execFileSync(process.execPath, [SCRIPT, '--asar', ASAR, '--out', path, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** The ids of a patch's top-level entries. */
function topLevelIds(text) {
  return text.split('\n')
    .filter((line) => /^-\s+id:\s*\S+/.test(line))
    .map((line) => /^-\s+id:\s*(\S+)/.exec(line)[1])
}

/** How many times a top-level entry with this id appears. */
function idCount(text, id) {
  return topLevelIds(text).filter((found) => found === id).length
}

/** The value of the settings entry this test file's patch carries. */
function defaultValue(text) {
  const lines = text.split('\n')
  const at = lines.findIndex((line) => /^-\s+id:\s*agent-preset-registry\s*$/.test(line))
  if (at < 0) return undefined
  // `/m`, or `^` anchors to the start of the whole slice rather than the line.
  return /^\s+default:\s*(\S+)/m.exec(lines.slice(at, at + 6).join('\n'))?.[1]
}

test('the marker still names the path profiles were generated with', () => {
  // Not cosmetic: a profile generated before this script moved already contains
  // this exact string, and a different one would make it append a second block
  // instead of replacing the first.
  const source = readFileSync(SCRIPT, 'utf8')
  assert.ok(source.includes(`const BEGIN = '${BEGIN}'`), 'the BEGIN marker must be unchanged')
  assert.ok(source.includes(`const END = '${END}'`))
})

test('--out creates a missing patch and later runs preserve added settings', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-preset-first-output-'))
  tempDirs.push(directory)
  const path = join(directory, 'new.patch.yml')
  assert.equal(existsSync(path), false)
  generate(path)
  const once = readFileSync(path, 'utf8')
  assert.ok(once.startsWith(`${BEGIN}\n`))
  assert.ok(once.includes('preset-daily') && once.includes('preset-heavy'))
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)

  const configured = `${once}\n- id: agent-preset-registry\n  config:\n    default: heavy\n`
  writeFileSync(path, configured)
  generate(path)
  assert.equal(readFileSync(path, 'utf8'), configured)
  generate(path)
  assert.equal(readFileSync(path, 'utf8'), configured)
})

test('--profile creates its first cordis.patch.yml without changing other files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-preset-first-profile-'))
  tempDirs.push(directory)
  const sentinel = join(directory, 'cordis.yml')
  writeFileSync(sentinel, 'existing profile configuration\n')
  execFileSync(process.execPath, [SCRIPT, '--asar', ASAR, '--profile', directory], { stdio: 'pipe' })
  const patch = readFileSync(join(directory, 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.startsWith(`${BEGIN}\n`))
  assert.ok(patch.includes('preset-daily') && patch.includes('preset-heavy'))
  assert.equal(readFileSync(sentinel, 'utf8'), 'existing profile configuration\n')
})

test('missing parent directories and existing directory targets still fail', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-preset-output-errors-'))
  tempDirs.push(directory)
  const missingParent = join(directory, 'missing')
  const path = join(missingParent, 'patch.yml')
  assert.throws(() => generate(path), error => {
    const stderr = String(error.stderr ?? '')
    return stderr.includes('ENOENT') && stderr.includes(path)
  })
  assert.equal(existsSync(missingParent), false)
  const sentinel = join(directory, 'keep.txt')
  writeFileSync(sentinel, 'keep\n')
  assert.throws(() => generate(directory), error => /EISDIR|EPERM/.test(String(error.stderr ?? '')))
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep\n')
})

test('a denied patch read never becomes an empty document or overwrites the file', () => {
  const path = syntheticPatch()
  const before = readFileSync(path, 'utf8')
  const preload = join(dirname(path), 'deny-patch-read.mjs')
  // Inject the OS error at the real CLI boundary so this also runs as root,
  // where chmod alone cannot reproduce a permission-denied read.
  writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = function(path, ...args) {
  if (path === ${JSON.stringify(path)}) throw Object.assign(new Error('fixture denied patch read'), { code: 'EACCES' });
  return read.call(this, path, ...args);
};
syncBuiltinESMExports();
`)
  assert.throws(() => execFileSync(process.execPath,
    ['--import', preload, SCRIPT, '--asar', ASAR, '--out', path], { stdio: 'pipe' }),
    error => /EACCES/.test(String(error.stderr ?? '')))
  assert.equal(readFileSync(path, 'utf8'), before)
})

test('first creation does not overwrite a patch that appears after the missing read', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-preset-output-race-'))
  tempDirs.push(directory)
  const path = join(directory, 'new.patch.yml')
  const preload = join(directory, 'create-after-read.mjs')
  writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = function(path, ...args) {
  try { return read.call(this, path, ...args); } catch (error) {
    if (path === ${JSON.stringify(path)} && error.code === 'ENOENT') fs.writeFileSync(path, 'another writer\\n', { flag: 'wx' });
    throw error;
  }
};
syncBuiltinESMExports();
`)
  assert.throws(() => execFileSync(process.execPath,
    ['--import', preload, SCRIPT, '--asar', ASAR, '--out', path], { stdio: 'pipe' }),
    error => /EEXIST/.test(String(error.stderr ?? '')))
  assert.equal(readFileSync(path, 'utf8'), 'another writer\n')
})

test('a run replaces the block, keeps every other entry, and stays idempotent', () => {
  const path = syntheticPatch()
  const before = topLevelIds(readFileSync(path, 'utf8'))
  generate(path)
  const once = readFileSync(path, 'utf8')
  const after = topLevelIds(once)

  // The `preset-daily` / `preset-heavy` rows live inside the block, so they are
  // not top-level entries of the patch. Everything else must survive.
  for (const id of before) {
    assert.ok(after.includes(id), `${id} was lost`)
  }
  assert.ok(once.includes('preset-daily') && once.includes('preset-heavy'), 'both presets are generated')

  generate(path)
  assert.equal(readFileSync(path, 'utf8'), once, 'a second run must change nothing')
})

test('the presets preserve the base’s nested tool-subagent surface', () => {
  const path = syntheticPatch()
  generate(path)
  const text = readFileSync(path, 'utf8')
  // DSH 0.2.1 removed `backgroundMode` from tool-subagent's config and stopped
  // shipping a per-preset tool-subagent-codex row: the official Codex bundle now
  // contributes a global Host tool instead. The generated block must carry
  // neither leftover, and the `{{cwd}}` template variable must be gone.
  const codexRows = text.split('\n').filter((line) => /^\s+- id: tool-subagent-codex\s*$/.test(line))
  assert.equal(codexRows.length, 0, 'the current base ships no per-preset Codex row')
  assert.doesNotMatch(text, /^\s+backgroundMode:/m, 'backgroundMode was removed from tool-subagent config')
  assert.ok(!text.includes('{{cwd}}'), 'the {{cwd}} prompt variable no longer exists')
  assert.equal(text.match(/toolName: subagent/g)?.length, 2, 'nested configuration survives in both presets')
})

test('both generated presets mount the PTC executor', () => {
  const path = syntheticPatch()
  generate(path)
  const text = readFileSync(path, 'utf8')
  // DSH 0.2.2 deprecates the tool-presentation selector; presets name the
  // executor plugin directly and never carry a `mode:` field.
  assert.match(text, /- id: tool-executor-ptc\n\s+name: '@deepseek-ai\/dsh-tool-executor-ptc'/)
  assert.doesNotMatch(text, /tool-executor-native/)
  assert.doesNotMatch(text, /tool-presentation/)
  assert.doesNotMatch(text, /^\s+mode:/m)
})

test('settings entries are left exactly where the settings UI put them', () => {
  // The whole class of bug this replaces came from moving them: a run relocated
  // them out of the region, the next settings write landed inside again, and each
  // run left another copy behind. Replacing only this script's own entry means
  // there is nothing to move, so there is nothing to accumulate.
  const path = syntheticPatch()
  generate(path)
  const once = readFileSync(path, 'utf8')
  const region = once.slice(once.indexOf(BEGIN), once.indexOf(END))

  assert.ok(region.includes('id: agent-preset-registry'), 'left inside the region')
  assert.ok(region.includes('id: subagent-model-selection-settings'), 'left inside the region')
  assert.equal(idCount(once, 'agent-preset-registry'), 1)

  // A second run must not add another, and must not move it out either.
  generate(path)
  const twice = readFileSync(path, 'utf8')
  assert.equal(twice, once)
  assert.equal(idCount(twice, 'agent-preset-registry'), 1)
  assert.equal(defaultValue(twice), 'standard', 'the value it had is the value it keeps')
})

test('a value the settings UI changed is not overwritten', () => {
  const path = syntheticPatch()
  generate(path)
  const lines = readFileSync(path, 'utf8').split('\n')
  const at = lines.findIndex((line) => /^\s+default: standard\s*$/.test(line))
  assert.ok(at > 0, 'the settings entry is there to change')
  lines[at] = '    default: heavy'
  writeFileSync(path, lines.join('\n'))

  generate(path)
  // The entry is not ours, so its value is none of our business — including when
  // it is a value we would not have written.
  assert.equal(defaultValue(readFileSync(path, 'utf8')), 'heavy')
})

test('--daily-only refuses to drop a preset the file already defines', () => {
  const path = syntheticPatch()
  generate(path)
  assert.throws(
    () => generate(path, ['--daily-only']),
    (error) => /heavy/.test(String(error.stderr ?? '') + String(error.message ?? '')),
  )
  assert.ok(readFileSync(path, 'utf8').includes('preset-heavy'), 'the preset is still there')
})

test('legacy selector and native executor bases both become concrete PTC presets', () => {
  try {
    for (const executor of ['tool-presentation', 'tool-executor-native']) {
      fixtureAsar(executor)
      const path = syntheticPatch()
      generate(path)
      const text = readFileSync(path, 'utf8')
      assert.equal(text.match(/- id: tool-executor-ptc/g)?.length, 2)
      assert.doesNotMatch(text, /tool-presentation|tool-executor-native|mode: native/)
    }
  } finally {
    fixtureAsar()
  }
})

test('upgrading a generated desktop block uses only the shipped registry family, with settings intact', t => {
  t.after(() => fixtureAsar())
  const path = syntheticPatch({ defaultPreset: 'heavy' })
  generate(path)
  const before = readFileSync(path, 'utf8')
  fixtureAsar('tool-registry-ptc', {
    extra: ['            disabled: true', '            config:', '              timeoutMs: 90000',
      "              disabled: !!js process.platform === 'win32'"],
    nested: ['              - id: tool-registry-native', "                name: '@deepseek-ai/dsh-tool-registry-native'"],
  })
  const preview = generate(path, ['--dry-run'])
  assert.equal(readFileSync(path, 'utf8'), before)
  assert.equal(preview.match(/- id: tool-registry-ptc\n +name: '@deepseek-ai\/dsh-tool-registry-ptc'/g)?.length, 2)
  assert.equal(preview.match(/tool-document'/g)?.length, 2)
  assert.equal(preview.match(/timeoutMs: 90000/g)?.length, 2)
  assert.equal(preview.match(/disabled: !!js process.platform/g)?.length, 2)
  assert.equal(preview.match(/              - id: tool-registry-native/g)?.length, 2)
  assert.doesNotMatch(preview, /disabled: true|tool-executor|tool-office|applyPatch/)
  generate(path)
  const once = readFileSync(path, 'utf8')
  assert.equal(once.slice(once.indexOf('- id: agent-preset-registry')), before.slice(before.indexOf('- id: agent-preset-registry')))
  generate(path)
  assert.equal(readFileSync(path, 'utf8'), once)
})

test('a native registry becomes PTC without falling back to a legacy package', t => {
  t.after(() => fixtureAsar())
  fixtureAsar('tool-registry-native')
  const result = generate(syntheticPatch(), ['--dry-run', '--daily-only'])
  assert.match(result, /- id: tool-registry-ptc\n +name: '@deepseek-ai\/dsh-tool-registry-ptc'/)
  assert.doesNotMatch(result, /tool-registry-native|tool-executor|preset-heavy/)
})

test('ambiguous or missing root rows fail before modifying a profile', t => {
  t.after(() => fixtureAsar())
  const path = syntheticPatch()
  const before = readFileSync(path, 'utf8')
  for (const root of ['tool-registry-ptc', 'unknown']) {
    fixtureAsar(root, { extra: root === 'unknown' ? [] : [
      '          - id: tool-executor-ptc', "            name: '@deepseek-ai/dsh-tool-executor-ptc'",
    ] })
    assert.throws(() => generate(path), error => /expected one top-level/.test(String(error.stderr)))
    assert.equal(readFileSync(path, 'utf8'), before)
  }
})
