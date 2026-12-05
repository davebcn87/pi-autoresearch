// Captures the top of a built page as its 1200×630 social preview.
//
//   pnpm --dir site social                 every page whose preview file is missing
//   pnpm --dir site social pareto-frontier regenerate the preview of the named pages
//
// Run it on a Mac and commit the image. CI machines have other fonts, so a card
// captured there would not look like the page readers see.
import {execFileSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isMissingSocialImage, pagesWithSocialImage} from './social-images.mjs';

const siteDirectory = resolve(import.meta.dirname, '..');
const buildDirectory = resolve(siteDirectory, 'build');
const assetsDirectory = resolve(siteDirectory, 'public/assets');

const CARD = {width: 1200, height: 630};
// The page is laid out 1080 pixels wide, which fills the card with the article column, and
// rendered above the card's resolution so the text stays sharp once it is scaled down.
const PAGE_WIDTH = 1080;
const SUPERSAMPLING = 2;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// The card is the page's header and nothing else: entrance animations would be caught half-way,
// and whatever follows the header would be cut off at the bottom edge.
const STILL_HEADER = `<style>
*, *::before, *::after { animation: none !important; transition: none !important; }
.hero-enter, .reveal { opacity: 1 !important; transform: none !important; }
article > header ~ * { visibility: hidden; }
</style>`;

requireMacWithChrome();
buildSite();
const previews = requestedPreviews(process.argv.slice(2));
if (previews.length === 0) console.log('Every page already has its social preview.');
previews.forEach(capture);

function requireMacWithChrome() {
  if (process.platform !== 'darwin') fail('Social previews are captured on a Mac, so their fonts match the site.');
  if (!existsSync(CHROME)) fail(`Chrome was not found at ${CHROME}. Set CHROME_PATH to its binary.`);
}

function buildSite() {
  execFileSync(process.execPath, [resolve(siteDirectory, 'build.mjs'), '--allow-missing-social-images'], {stdio: 'inherit'});
}

function requestedPreviews(pageNames) {
  const pages = pagesWithSocialImage(buildDirectory);
  if (pageNames.length === 0) return pages.filter((page) => isMissingSocialImage(assetsDirectory, page));
  return pageNames.map((name) => pages.find(({page}) => page === `${name}.html`) ?? fail(`No built page named ${name}.html declares a social image.`));
}

function capture({page, image}) {
  const stillPage = resolve(buildDirectory, `_social-capture-${page}`);
  const workDirectory = mkdtempSync(join(tmpdir(), 'social-preview-'));
  const screenshot = join(workDirectory, 'screenshot.png');
  try {
    writeFileSync(stillPage, readFileSync(resolve(buildDirectory, page), 'utf8').replace('</head>', `${STILL_HEADER}</head>`));
    screenshotOf(stillPage, screenshot);
    scaleToCard(screenshot, resolve(assetsDirectory, image));
    copyFileSync(resolve(assetsDirectory, image), resolve(buildDirectory, 'assets', image));
    console.log(`${page} → public/assets/${image}`);
  } finally {
    rmSync(stillPage, {force: true});
    rmSync(workDirectory, {recursive: true, force: true});
  }
}

function screenshotOf(pagePath, screenshotPath) {
  const pageHeight = Math.round((PAGE_WIDTH * CARD.height) / CARD.width);
  const scale = (CARD.width * SUPERSAMPLING) / PAGE_WIDTH;
  execFileSync(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    `--window-size=${PAGE_WIDTH},${pageHeight}`,
    `--force-device-scale-factor=${scale}`,
    '--virtual-time-budget=10000',
    `--screenshot=${screenshotPath}`,
    pathToFileURL(pagePath).href,
  ], {stdio: 'ignore'});
}

function scaleToCard(screenshotPath, cardPath) {
  execFileSync('sips', ['-z', String(CARD.height), String(CARD.width), screenshotPath, '--out', cardPath], {stdio: 'ignore'});
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
