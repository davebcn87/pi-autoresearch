# Landing page

The landing-page source lives entirely under `site/`:

- `public/` contains static files copied as-is.
- `content/` contains Markdown rendered during the build.
- `templates/` contains generated-page templates.
- `scripts/` contains build-time generators.

Build the deployable site with:

```bash
pnpm --dir site install --frozen-lockfile --ignore-scripts
pnpm --dir site build
```

Output is written to `site/build/`. That directory is disposable, ignored by Git, and deployed by `.github/workflows/pages.yml`.

Preview it locally with:

```bash
python3 -m http.server 4173 --directory site/build
```

## Social previews

Every page names its social image in an `og:image` tag, as a file under `public/assets/`. The build fails when that file does not exist, so a page cannot ship with a broken card.

To make the image for a new page, give it an `og:image` such as `assets/social-preview-my-post.png`, then run this on a Mac and commit the result:

```bash
pnpm --dir site social
```

It captures the top of each built page that has no image yet, at 1200×630. To capture a page again after its header changes, name it:

```bash
pnpm --dir site social my-post
```

The capture needs Google Chrome (set `CHROME_PATH` if it lives elsewhere) and is not run in CI: the machines there have other fonts, and the card would not look like the page.
