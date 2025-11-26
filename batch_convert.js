#!/usr/bin/env node
/**
 * batch_convert.js
 *
 * Convert a folder of HTML files or a CSV list into PDFs or PNGs using Playwright.
 *
 * This patched version:
 * - Accepts both "--key=value" and "--key value" forms for flags.
 * - Validates common flags passed without values.
 * - Preserves nested directory structure for folder mode.
 * - Supports PDF (default) and PNG (--png).
 * - Supports paper sizes: A4, A5, Letter, Legal.
 * - Orientation: portrait / landscape.
 * - Fit-to-width by default; --single forces single-page (fit width+height).
 * - Concurrency control, overwrite control, margin, manual scale.
 * - DPI support for PNGs (--dpi).
 *
 * Usage examples:
 *  Folder mode -> PDFs:
 *    node batch_convert.js --in ./pages --out ./pdfs --recursive --paper=A4 --orientation=portrait --concurrency=4
 *
 *  CSV mode -> PNGs:
 *    node batch_convert.js --csv ./list.csv --out ./pngs --png --single --dpi=150 --concurrency=3
 *
 * Note: When running under docker-compose, put the service name immediately after `docker compose run`:
 *   docker compose run --rm batch-mounted --in /work/pages --out /work/pdfs --recursive
 *
 */

const { chromium } = require('playwright');
const fs = require('fs').promises;
const fssync = require('fs');
const path = require('path');

const PAPER_SIZES_MM = {
  A4:    { width: 210, height: 297 },
  A5:    { width: 148, height: 210 },
  LETTER:{ width: 216, height: 279 },
  LEGAL: { width: 216, height: 356 }
};

/* Flexible parseArgs: supports --key=value and --key value and boolean flags */
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      // positional argument — ignored in this script
      continue;
    }

    const withoutPrefix = token.slice(2);

    // case: --key=value
    if (withoutPrefix.includes('=')) {
      const [k, ...rest] = withoutPrefix.split('=');
      args[k] = rest.join('=');
      continue;
    }

    // case: --flag with possible next token as value
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[withoutPrefix] = next;
      i++; // consume next token as value
    } else {
      // standalone boolean flag
      args[withoutPrefix] = true;
    }
  }
  return args;
}

function parseMarginToMm(m) {
  if (!m) return 0;
  if (typeof m === 'number') return m;
  if (typeof m !== 'string') return Number(m) || 0;
  if (m.endsWith('mm')) return parseFloat(m.slice(0, -2));
  if (m.endsWith('cm')) return parseFloat(m.slice(0, -2)) * 10;
  if (m.endsWith('in')) return parseFloat(m.slice(0, -2)) * 25.4;
  return parseFloat(m);
}

function clampScale(s) {
  if (s < 0.1) return 0.1;
  if (s > 2) return 2;
  return s;
}

async function findHtmlFiles(dir, recursive = false) {
  const results = [];
  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        if (recursive) await walk(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (ext === '.html' || ext === '.htm') results.push(full);
      }
    }
  }
  await walk(dir);
  return results;
}

async function ensureDirExists(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function readCsvList(csvPath) {
  const content = await fs.readFile(csvPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const items = [];
  for (let raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) continue;
    // split on first comma
    const parts = line.split(',');
    if (parts.length === 1) items.push({ input: parts[0].trim(), outRel: null });
    else {
      const input = parts.shift().trim();
      const outRel = parts.join(',').trim();
      items.push({ input, outRel: outRel || null });
    }
  }
  return items;
}

function isUrlString(s) {
  return /^https?:\/\//i.test(s);
}

/**
 * convertTask
 * - page: Playwright Page (already created)
 * - inputUrl: string (file:// or http://)
 * - outputPath: absolute output path
 * - options: { pdfBase, singlePage, scaleOverride, outputPNG, dpi }
 */
async function convertTask(page, inputUrl, outputPath, options) {
  // navigate
  await page.goto(inputUrl, { waitUntil: 'networkidle', timeout: 60_000 });
  await page.waitForTimeout(150);

  // measure content size (CSS pixels)
  const contentSize = await page.evaluate(() => {
    const b = document.body;
    const h = document.documentElement;
    const width = Math.max(b.scrollWidth, b.offsetWidth, h.clientWidth, h.scrollWidth, h.offsetWidth);
    const height = Math.max(b.scrollHeight, b.offsetHeight, h.clientHeight, h.scrollHeight, h.offsetHeight);
    return { width, height };
  });

  const pxPerMm = 96 / 25.4; // CSS px per mm at 96dpi
  const marginMm = parseMarginToMm(options.pdfBase.margin.top || '0');
  const availableWidthPx  = Math.max(1, (options.pdfBase._paperWidthMm  - 2 * marginMm) * pxPerMm);
  const availableHeightPx = Math.max(1, (options.pdfBase._paperHeightMm - 2 * marginMm) * pxPerMm);

  // fit to width by default
  let scale = availableWidthPx / contentSize.width;
  if (options.singlePage) {
    const scaleH = availableHeightPx / contentSize.height;
    scale = Math.min(scale, scaleH);
  }
  if (typeof options.scaleOverride === 'number' && !Number.isNaN(options.scaleOverride)) {
    scale = options.scaleOverride;
  }
  scale = clampScale(scale);

  // ensure output folder exists
  await ensureDirExists(path.dirname(outputPath));

  if (options.outputPNG) {
    // For PNG, set viewport to scaled content width and either scaled content height (single) or availableHeightPx.
    const targetWidth = Math.max(1, Math.ceil(contentSize.width * scale));
    const targetHeight = options.singlePage ? Math.max(1, Math.ceil(contentSize.height * scale)) : Math.max(1, Math.ceil(availableHeightPx));

    // Set viewport size on the page (affects screenshot) - may throw for huge sizes
    try {
      await page.setViewportSize({ width: targetWidth, height: targetHeight });
    } catch (err) {
      // ignore and fallback to capturing with fullPage where possible
    }

    const screenshotOpts = {
      path: outputPath,
      fullPage: options.singlePage,
    };

    await page.screenshot(screenshotOpts);
    return { contentSize, scale, availableWidthPx, availableHeightPx, mode: 'png' };
  }

  // PDF mode
  const pdfOptions = Object.assign({}, options.pdfBase, { scale, path: outputPath });
  await page.pdf(pdfOptions);
  return { contentSize, scale, availableWidthPx, availableHeightPx, mode: 'pdf' };
}

async function main() {
  const raw = parseArgs(process.argv.slice(2));

  // --- validation: catch flags passed without values ---
  const suspectFlags = [];
  if (raw.in === true || raw.input === true || raw.i === true) suspectFlags.push('--in');
  if (raw.out === true || raw.output === true || raw.o === true) suspectFlags.push('--out');
  if (raw.csv === true) suspectFlags.push('--csv');
  if (suspectFlags.length) {
    console.error('One or more required flags were passed without values:', suspectFlags.join(', '));
    console.error('Make sure you pass values, e.g. --in=/work/pages --out=/work/pdfs (or use --in /work/pages with the updated parser).');
    console.error('Also ensure you placed the service name immediately after `docker compose run` when using docker-compose.');
    process.exit(2);
  }

  const csvPath = raw.csv;
  const inputDir = raw.in || raw.input || raw.i;
  const outputDir = raw.out || raw.output || raw.o;
  const recursive = Boolean(raw.recursive);
  const concurrency = Math.max(1, parseInt(raw.concurrency || raw.c || '4', 10));
  let paper = (raw.paper || 'A4').toUpperCase();
  let orientation = ((raw.orientation || (raw.landscape ? 'landscape' : (raw.portrait ? 'portrait' : 'portrait'))) || 'portrait').toLowerCase();
  const margin = raw.margin || '10mm';
  const singlePage = Boolean(raw.single);
  const overwrite = Boolean(raw.overwrite);
  const scaleOverride = raw.scale ? Number(raw.scale) : null;
  const outputPNG = Boolean(raw.png);
  const outputPDF = raw.pdf ? true : !outputPNG; // default PDF unless --png passed
  const dpi = raw.dpi ? Math.max(1, Number(raw.dpi)) : 96; // for PNG deviceScaleFactor

  if (!csvPath && (!inputDir || !outputDir)) {
    console.error('Missing required args. Use either --csv list OR both --in and --out.');
    console.error('Examples:');
    console.error('  node batch_convert.js --in ./input --out ./output --recursive');
    console.error('  node batch_convert.js --csv ./list.csv --out ./output');
    process.exit(2);
  }

  if (!PAPER_SIZES_MM[paper]) {
    console.warn(`Unknown paper "${paper}", falling back to A4`);
    paper = 'A4';
  }

  if (!['portrait', 'landscape'].includes(orientation)) {
    console.warn(`Unknown orientation "${orientation}", falling back to portrait`);
    orientation = 'portrait';
  }

  const psize = PAPER_SIZES_MM[paper] || PAPER_SIZES_MM['A4'];
  let paperWidthMm = psize.width, paperHeightMm = psize.height;
  if (orientation === 'landscape') [paperWidthMm, paperHeightMm] = [paperHeightMm, paperWidthMm];

  // collect tasks
  const tasks = [];

  if (csvPath) {
    if (!fssync.existsSync(csvPath)) {
      console.error('CSV file not found:', csvPath);
      process.exit(3);
    }
    const csvItems = await readCsvList(csvPath);
    const csvDir = path.dirname(path.resolve(csvPath));
    if (!outputDir) {
      console.error('--out is required in CSV mode to determine where to write outputs.');
      process.exit(2);
    }

    for (const it of csvItems) {
      const inputRaw = it.input;
      const outRel = it.outRel; // may be null
      if (isUrlString(inputRaw)) {
        // remote URL
        let outputPath;
        if (outRel) {
          outputPath = path.isAbsolute(outRel) ? outRel : path.join(outputDir, outRel);
        } else {
          // generate safe filename
          const u = new URL(inputRaw);
          let name = u.hostname + u.pathname;
          if (name.endsWith('/')) name += 'index';
          name = name.replace(/[^a-z0-9_\-\.\/]/ig, '_');
          const ext = outputPNG ? '.png' : '.pdf';
          outputPath = path.join(outputDir, name + ext);
        }
        tasks.push({ input: inputRaw, output: outputPath });
      } else {
        // local path: resolve relative to CSV file location
        const resolved = path.resolve(csvDir, inputRaw);
        if (!fssync.existsSync(resolved)) {
          console.warn(`Warning: input path not found for CSV entry, skipping: ${inputRaw}`);
          continue;
        }
        let outputPath;
        if (outRel) {
          outputPath = path.isAbsolute(outRel) ? outRel : path.join(outputDir, outRel);
          if (!/\.(pdf|png)$/i.test(outputPath)) {
            outputPath += outputPNG ? '.png' : '.pdf';
          }
        } else {
          const rel = path.relative(csvDir, resolved);
          const relOut = rel.replace(/\.(html?|htm)$/i, outputPNG ? '.png' : '.pdf');
          outputPath = path.join(outputDir, relOut);
        }
        tasks.push({ input: 'file://' + resolved, output: outputPath });
      }
    }
  } else {
    // ------- Folder mode with nested output -------
    if (!fssync.existsSync(inputDir)) {
      console.error('Input folder does not exist:', inputDir);
      process.exit(3);
    }

    const absIn = path.resolve(inputDir);
    const absOut = path.resolve(outputDir);

    const files = await findHtmlFiles(absIn, recursive);
    if (files.length === 0) {
      console.log('No HTML files found in', absIn);
      return;
    }

    for (const filePath of files) {
      const relativePath = path.relative(absIn, filePath);
      // change extension
      const outRel = relativePath.replace(/\.(html?|htm)$/i, outputPNG ? '.png' : '.pdf');
      // full output path, preserving nested structure
      const outFull = path.join(absOut, outRel);
      tasks.push({
        input: 'file://' + path.resolve(filePath),
        output: outFull
      });
    }
  }

  if (tasks.length === 0) {
    console.log('No tasks to process.');
    return;
  }

  console.log(`Will convert ${tasks.length} items. Concurrency=${concurrency}  mode=${outputPNG ? 'PNG' : 'PDF'}  paper=${paper} orientation=${orientation} dpi=${dpi}`);

  const pdfBase = {
    format: paper,
    landscape: orientation === 'landscape',
    printBackground: true,
    margin: { top: margin, bottom: margin, left: margin, right: margin },
    _paperWidthMm: paperWidthMm,
    _paperHeightMm: paperHeightMm
  };

  // Launch browser once
  const browser = await chromium.launch({
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    headless: true
  });

  let index = 0;
  let errors = 0;

  // Worker loop (updated to handle deviceScaleFactor requirement)
  async function workerLoop(queue) {
    while (true) {
      const task = queue.shift();
      if (!task) break;
      const i = ++index;
      const shortOut = path.relative(process.cwd(), task.output);
      try {
        if (!overwrite && fssync.existsSync(task.output)) {
          console.log(`[${i}/${tasks.length}] SKIP (exists): ${shortOut}`);
          continue;
        }

        // Determine deviceScaleFactor for PNG output (dpi / 96)
        const deviceScaleFactor = outputPNG ? (dpi / 96) : 1;

        // Playwright requires a non-null viewport when deviceScaleFactor is set.
        // Use a small default viewport which will be overridden later by page.setViewportSize().
        const contextOptions = {};
        if (outputPNG) {
          contextOptions.deviceScaleFactor = deviceScaleFactor;
          // choose modest default viewport to avoid huge memory usage
          contextOptions.viewport = { width: 1280, height: 800 };
        } else {
          // PDF mode doesn't need deviceScaleFactor; allow null to let Playwright manage sizing
          contextOptions.viewport = null;
        }

        const context = await browser.newContext(contextOptions);
        const page = await context.newPage();

        try {
          const result = await convertTask(page, task.input, task.output, {
            pdfBase,
            singlePage,
            scaleOverride,
            outputPNG,
            dpi
          });
          console.log(`[${i}/${tasks.length}] OK: ${task.input} -> ${shortOut} (mode=${result.mode} scale=${result.scale.toFixed(3)})`);
        } finally {
          try { await page.close(); } catch (e) { /* ignore */ }
          try { await context.close(); } catch (e) { /* ignore */ }
        }
      } catch (err) {
        errors++;
        console.error(`[${i}/${tasks.length}] ERROR converting ${task.input}:`, err && err.message ? err.message : err);
      }
    }
  }

  // run workers
  const q = tasks.slice();
  const workers = new Array(concurrency).fill(0).map(() => workerLoop(q));
  await Promise.allSettled(workers);

  await browser.close();

  console.log(`Done. ${tasks.length - errors} succeeded, ${errors} failed.`);
  if (errors > 0) process.exit(4);
}

main().catch(err => {
  console.error('Fatal error:', err && err.message ? err.message : err);
  process.exit(1);
});

