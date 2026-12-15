import { glob, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformAsync } from '@babel/core'
import presetEnv from '@babel/preset-env'
import presetTypeScript from '@babel/preset-typescript'
import autoprefixer from 'autoprefixer'
import browserSync from 'browser-sync'
import CoffeeScript from 'coffeescript'
import cssnano from 'cssnano'
import gulp from 'gulp'
import { minify as minifyHtml } from 'html-minifier-terser'
import less from 'less'
import postcss from 'postcss'
import pug from 'pug'
import * as sass from 'sass'
import sharp from 'sharp'
import { SourceMapConsumer, SourceNode } from 'source-map-js'
import stylus from 'stylus'
import { minify as minifyJs } from 'terser'

// Здесь собраны пути к исходникам и результатам. Шаблон ** ищет и во вложенных
// папках. Фигурные скобки перечисляют расширения. Готовые файлы пишем в dist/.
const paths = {
  html: 'src/*.{html,pug}',
  styles: 'src/styles/**/*.{css,sass,scss,less,styl}',
  scripts: 'src/scripts/**/*.{js,ts,coffee}',
  images: 'src/img/**/*',
  dist: 'dist',
  cssBundle: 'dist/css/style.min.css',
  jsBundle: 'dist/js/main.min.js',
  imageDir: 'dist/img'
}

const server = browserSync.create()

// Используем прямые слеши в путях для шаблонов поиска и карт исходников.
function portable(path) {
  return path.split(sep).join('/')
}

// Некоторые инструменты в Windows возвращают путь вида //?/C:/…
// Убираем служебный префикс перед вычислением относительного пути.
function sourcePath(path) {
  return portable(path).replace(/^\/\/\?\/(?=[a-z]:\/)/i, '')
}

async function findFiles(pattern) {
  const files = []
  for await (const entry of glob(pattern, { withFileTypes: true })) {
    if (entry.isFile()) files.push(portable(join(entry.parentPath, entry.name)))
  }
  // Сортируем пути, чтобы порядок файлов в сборке был предсказуемым.
  return files.sort()
}

async function writeOutput(file, contents) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, contents)
  console.log(`  ${portable(file)} · ${Buffer.byteLength(contents)} B`)
}

async function removeBundle(file) {
  await rm(file, { force: true })
  await rm(`${file}.map`, { force: true })
}

// При пересборке удаляем ранее созданные файлы, для которых больше нет исходников.
async function removeStaleFiles(directory, pattern, expected) {
  for (const file of await findFiles(pattern)) {
    if (!expected.has(portable(relative(directory, file)))) await rm(file)
  }
}

// Карта исходников связывает позиции в итоговом файле со строками исходного кода.
// Компиляторы указывают пути по-разному. Приводим их к путям относительно
// итогового файла и добавляем фрагмент вместе с его картой в общий результат.
function addMappedFile(bundle, code, rawMap, base, output) {
  const map = typeof rawMap === 'string' ? JSON.parse(rawMap) : rawMap
  const sources = map.sources.map((source) => {
    const absolute = source.startsWith('file:')
      ? fileURLToPath(source)
      : resolve(base, map.sourceRoot || '', sourcePath(source))
    return portable(relative(dirname(output), absolute))
  })
  const consumer = new SourceMapConsumer({ ...map, sourceRoot: '', sources })
  bundle.add(SourceNode.fromStringWithSourceMap(code, consumer))
  bundle.add('\n')
}

// Перед полной сборкой очищаем dist/. Папка dist/img остаётся кешем изображений.
export async function clean() {
  await mkdir(paths.dist, { recursive: true })
  for (const entry of await readdir(paths.dist)) {
    if (entry !== 'img') {
      await rm(join(paths.dist, entry), { recursive: true, force: true })
    }
  }
}

// Готовим страницы в памяти перед записью. Если шаблон содержит ошибку или
// две страницы дали одно имя файла, задача завершится до обновления страниц.
export async function html() {
  const pages = new Map()
  for (const file of await findFiles(paths.html)) {
    const extension = extname(file)
    // Pug-файлы с начальным подчёркиванием предназначены для подключения через include.
    if (extension === '.pug' && basename(file).startsWith('_')) continue

    const name = `${basename(file, extension)}.html`
    if (pages.has(name.toLowerCase())) {
      throw new Error(`Несколько исходных страниц создают dist/${name}`)
    }
    const source = extension === '.pug' ? pug.renderFile(file) : await readFile(file, 'utf8')
    pages.set(name.toLowerCase(), {
      name,
      contents: await minifyHtml(source, { collapseWhitespace: true })
    })
  }

  for (const { name, contents } of pages.values()) {
    await writeOutput(join(paths.dist, name), contents)
  }
  const expected = new Set([...pages.values()].map(({ name }) => name))
  await removeStaleFiles(paths.dist, 'dist/*.html', expected)
}

// Выбираем компилятор по расширению. Каждый вариант возвращает CSS и данные
// для карты исходников, чтобы дальше собрать разные форматы одним способом.
async function compileStyle(file) {
  const extension = extname(file)
  const absolute = resolve(file)
  if (extension === '.scss' || extension === '.sass') {
    const result = await sass.compileAsync(absolute, { sourceMap: true, sourceMapIncludeSources: true })
    return { css: result.css, map: result.sourceMap, base: dirname(absolute) }
  }

  const source = await readFile(file, 'utf8')
  if (extension === '.less') {
    const result = await less.render(source, {
      filename: portable(absolute),
      sourceMap: { outputSourceFiles: true, disableSourcemapAnnotation: true }
    })
    return { css: result.css, map: result.map, base: dirname(absolute) }
  }
  if (extension === '.styl') {
    const base = dirname(absolute)
    const compiler = stylus(source, {
      filename: portable(absolute),
      sourcemap: { basePath: base, comment: false }
    })
    const css = compiler.render()
    const map = compiler.sourcemap
    map.sourcesContent = await Promise.all(map.sources.map((file) => readFile(resolve(base, file), 'utf8')))
    return { css, map, base }
  }

  // Обычный CSS проходит через PostCSS здесь для получения карты исходников.
  const result = await postcss().process(source, {
    from: absolute,
    to: absolute,
    map: { inline: false, annotation: false }
  })
  return { css: result.css, map: result.map.toJSON(), base: dirname(absolute) }
}

// Файлы с начальным подчёркиванием подключаются из других стилей.
// Остальные файлы компилируем и объединяем в style.min.css.
export async function styles() {
  const files = (await findFiles(paths.styles)).filter((file) => !basename(file).startsWith('_'))
  if (!files.length) return removeBundle(paths.cssBundle)

  const bundle = new SourceNode()
  for (const file of files) {
    const { css, map, base } = await compileStyle(file)
    if (css.trim()) addMappedFile(bundle, css, map, base, paths.cssBundle)
  }

  const output = resolve(paths.cssBundle)
  const compiled = bundle.toStringWithSourceMap({ file: basename(output) })
  // Autoprefixer добавляет префиксы для целевых браузеров, cssnano сжимает CSS.
  // Передаём карту предыдущего этапа, чтобы отладчик показывал исходные файлы.
  const result = await postcss([autoprefixer({ cascade: false }), cssnano()]).process(compiled.code, {
    from: output,
    to: output,
    map: { prev: compiled.map.toJSON(), inline: false }
  })
  await writeOutput(`${paths.cssBundle}.map`, result.map.toString())
  await writeOutput(paths.cssBundle, result.css)
}

// CoffeeScript сначала превращаем в JavaScript и передаём его карту в Babel.
// Для TypeScript Babel убирает синтаксис типов. Проверка типов здесь не запускается.
async function compileScript(file) {
  const extension = extname(file)
  let source = await readFile(file, 'utf8')
  let inputSourceMap
  if (extension === '.coffee') {
    const result = CoffeeScript.compile(source, {
      bare: true,
      filename: basename(file),
      sourceMap: true
    })
    source = result.js
    inputSourceMap = JSON.parse(result.v3SourceMap)
  }

  // Babel подстраивает синтаксис под браузеры из browserslist в package.json.
  // Итог подключается на странице как обычный скрипт.
  const presets = [[presetEnv, { modules: false }]]
  if (extension === '.ts') presets.push(presetTypeScript)
  return transformAsync(source, {
    filename: resolve(file),
    sourceFileName: basename(file),
    sourceType: 'script',
    sourceMaps: true,
    inputSourceMap,
    presets
  })
}

// Декларации .d.ts описывают типы и пропускаются при сборке.
export async function scripts() {
  const files = (await findFiles(paths.scripts)).filter((file) => !file.endsWith('.d.ts'))
  if (!files.length) return removeBundle(paths.jsBundle)

  const bundle = new SourceNode()
  for (const file of files) {
    const { code, map } = await compileScript(file)
    addMappedFile(bundle, code, map, dirname(file), paths.jsBundle)
    // Точка с запятой защищает границу файлов при объединении.
    bundle.add(';\n')
  }

  const name = basename(paths.jsBundle)
  const compiled = bundle.toStringWithSourceMap({ file: name })
  // Terser сжимает общий JavaScript и обновляет карту с учётом минификации.
  const result = await minifyJs(compiled.code, {
    sourceMap: {
      content: compiled.map.toString(),
      filename: name,
      url: `${name}.map`,
      includeSources: true
    }
  })
  await writeOutput(`${paths.jsBundle}.map`, result.map)
  await writeOutput(paths.jsBundle, result.code)
}

async function optimizeImage(file, original) {
  const extension = extname(file).toLowerCase()
  if (extension === '.jpg' || extension === '.jpeg') {
    return sharp(original).autoOrient().withIccProfile('srgb').jpeg({ mozjpeg: true }).toBuffer()
  }
  // Маркер acTL указывает на анимированный PNG. Копируем его целиком, сохраняя кадры.
  if (extension === '.png' && !original.includes('acTL')) {
    return sharp(original).keepMetadata().png({ compressionLevel: 9 }).toBuffer()
  }
  if (extension === '.gif') {
    return sharp(original, { animated: true }).gif().toBuffer()
  }
  return original
}

// Сохраняем структуру папок src/img. Повторно обрабатываем файл, только если
// он новый или его исходник был изменён позже сохранённого результата.
export async function img() {
  const expected = new Set()
  for (const file of await findFiles(paths.images)) {
    const key = portable(relative('src/img', file))
    expected.add(key)
    const output = join(paths.imageDir, key)
    const inputStats = await stat(file)
    const outputStats = await stat(output, { throwIfNoEntry: false })
    if (outputStats && outputStats.mtimeMs >= inputStats.mtimeMs) continue

    const original = await readFile(file)
    const optimized = await optimizeImage(file, original)
    // Записываем меньший вариант, чтобы оптимизация не увеличивала размер файла.
    await writeOutput(output, optimized.length < original.length ? optimized : original)
  }
  await removeStaleFiles(paths.imageDir, 'dist/img/**/*', expected)
}

// Обновляем страницу после успешной пересборки. При ошибке выводим её в терминал,
// а наблюдение продолжается, чтобы следующий запуск подхватил исправление.
function rebuild(task) {
  return async function rebuildAndReload() {
    try {
      await task()
      server.reload()
    } catch (error) {
      console.error(error)
    }
  }
}

// BrowserSync раздаёт dist/ на локальном адресе. Gulp следит за исходниками
// и запускает только ту задачу, к которой относится изменившийся файл.
export async function watch() {
  await mkdir(paths.dist, { recursive: true })
  await new Promise((resolve, reject) => {
    server.init({
      server: { baseDir: paths.dist },
      listen: '127.0.0.1',
      online: false,
      open: false,
      ui: false,
      notify: false
    }, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
  // Следим и за вложенными Pug-шаблонами, от которых могут зависеть страницы.
  gulp.watch('src/**/*.{html,pug}', rebuild(html))
  gulp.watch(paths.styles, rebuild(styles))
  gulp.watch(paths.scripts, rebuild(scripts))
  gulp.watch(paths.images, rebuild(img))
}

// series запускает этапы по очереди, parallel выполняет независимые задачи вместе.
// npm run build заканчивается после сборки. npm run dev затем запускает watch.
export const build = gulp.series(clean, gulp.parallel(html, styles, scripts, img))
export default gulp.series(build, watch)
