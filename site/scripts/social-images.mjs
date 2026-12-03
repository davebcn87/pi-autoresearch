import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';

const SOCIAL_IMAGE = /<meta\s+property="og:image"\s+content="[^"]*\/assets\/([^"\/]+)"/;

/** Every built page that names a social image, with the file name it expects under `assets/`. */
export function pagesWithSocialImage(buildDirectory) {
  return readdirSync(buildDirectory)
    .filter((file) => file.endsWith('.html'))
    .map((page) => ({page, image: SOCIAL_IMAGE.exec(readFileSync(resolve(buildDirectory, page), 'utf8'))?.[1]}))
    .filter(({image}) => image);
}

export function isMissingSocialImage(assetsDirectory, {image}) {
  return !existsSync(resolve(assetsDirectory, image));
}
