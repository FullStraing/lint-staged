import { createDebug } from './debug.js'
import { getSpawnedTask } from './getSpawnedTask.js'
import { configurationError } from './messages.js'
import { isSequentialTasks } from './validateConfig.js'

const debugLog = createDebug('lint-staged:getSpawnedTasks')

const WINDOWS_QUOTING_REGEXP = /[\s"]/
const WINDOWS_QUOTE_REGEXP = /(\\*)"/g
const WINDOWS_TRAILING_BACKSLASH_REGEXP = /(\\+)$/

/**
 * Length of a file argument as it will appear in the spawned command.
 *
 * On Windows, arguments are joined into a single command-line string
 * for `cmd.exe`, and arguments containing whitespace or double quotes
 * (or empty arguments) are wrapped in double quotes, with backslashes
 * before a quote or at the end of the argument escaped by doubling.
 * Without counting the quotes, a chunk estimated to fit under the
 * 8191 character `cmd.exe` limit can exceed it once quoted. On other
 * platforms arguments are passed through as-is, without quoting.
 *
 * @param {string} file
 * @param {string} platform
 * @returns {number}
 */
const getFileArgLength = (file, platform) => {
  if (platform !== 'win32') return file.length
  if (file && !WINDOWS_QUOTING_REGEXP.test(file)) return file.length

  const escaped = file
    .replace(WINDOWS_QUOTE_REGEXP, '$1$1\\"')
    .replace(WINDOWS_TRAILING_BACKSLASH_REGEXP, '$1$1')
  return escaped.length + 2
}

/**
 * @param {import('./config.js').SequentialTasks} commands
 * @param {string[]} files
 * @param {number} [maxArgLength]
 * @param {number} [arrayDepth] the maximum depth of commands array is 2, the inner is for concurrent tasks
 * @param {string} [platform]
 * @returns
 */
const prepare = async (
  commands,
  files,
  maxArgLength,
  arrayDepth = 0,
  platform = process.platform
) => {
  const isFunction = typeof commands === 'function'
  const resolved = isFunction ? await commands([...files]) : commands

  if (!isSequentialTasks(resolved, arrayDepth, !isFunction)) {
    throw new Error(
      configurationError(
        isFunction ? '[Function]' : '[Commands]',
        'Commands must be strings, with at most one nested array inside the sequential task list. Function results must preserve this nesting limit.',
        resolved
      )
    )
  }

  if (Array.isArray(commands)) {
    const prepared = await Promise.all(
      commands.map((command) => prepare(command, files, maxArgLength, arrayDepth + 1, platform))
    )

    return [prepared.flat()]
  }

  /** Function tasks are meant to generate the file list themselves */
  const toCommand = (command) =>
    Array.isArray(command) ? command.map(toCommand) : { command, files: isFunction ? [] : files }

  const prepared = toCommand(resolved)

  const fits = (command) => {
    if (Array.isArray(command)) {
      return command.every(fits)
    }

    const filesLength = command.files.reduce(
      (length, file) => length + getFileArgLength(file, platform),
      0
    )
    /** One space before each file, separating it from the command or previous file */
    const commandLength =
      command.command.length + (command.files.length ? command.files.length + filesLength : 0)

    return commandLength <= maxArgLength
  }

  if (!maxArgLength || maxArgLength === Infinity || files.length <= 1 || fits(prepared)) {
    /** No need for chunking */
    return [prepared]
  }

  /** Split into two chunks, and try again recursively */
  const middle = Math.ceil(files.length / 2)

  debugLog('Splitting %d files for maxArgLength of %d', files.length, maxArgLength)

  const chunks = await Promise.all([
    prepare(commands, files.slice(0, middle), maxArgLength, arrayDepth, platform),
    prepare(commands, files.slice(middle), maxArgLength, arrayDepth, platform),
  ])

  return chunks.flat()
}

/**
 * Resolve and validate commands, preserving sequential and parallel groups.
 * Functions are reevaluated for smaller file lists when chunking is necessary.
 * Each resulting command contains only the filenames to append when spawning it.
 *
 * @param {import('./config.js').SequentialTasks} commands
 * @param {string[]} files
 * @param {number} [maxArgLength]
 * @param {string} [platform]
 * @returns {Promise<Array<{ command: string, files: string[] } | Array<{ command: string, files: string[] }>>>}
 */
export const chunkFilesForCommand = async (
  commands,
  files,
  maxArgLength,
  platform = process.platform
) => {
  if (files.length === 0) return []
  const chunks = await prepare(commands, files, maxArgLength, 0, platform)
  return chunks.flat()
}

/**
 * Creates and returns an array of tasks which map to the given commands.
 *
 * @param {object} options
 * @param {AbortController} options.abortController
 * @param {Array<string | Function | Array<string | Function>> | string | Function} options.commands
 * @param {string} options.continueOnError
 * @param {string} options.cwd
 * @param {import('./getStagedFiles.js').StagedFile[]} options.files
 * @param {number} [options.maxArgLength]
 * @param {string} options.topLevelDir
 * @param {Boolean} verbose
 */
export const getSpawnedTasks = async ({
  abortController,
  commands,
  continueOnError,
  cwd,
  files,
  maxArgLength,
  topLevelDir,
  verbose,
}) => {
  debugLog('Creating tasks for commands %o', commands)

  const prepared = await chunkFilesForCommand(
    commands,
    files.map((file) => file.filepath),
    maxArgLength
  )

  const createTask = (command) => ({
    title: command.command,
    task: getSpawnedTask({
      abortController,
      command: command.command,
      continueOnError,
      cwd,
      files: command.files,
      topLevelDir,
      verbose,
    }),
  })

  return prepared.map((command) =>
    Array.isArray(command) ? command.map(createTask) : createTask(command)
  )
}
