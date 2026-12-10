/**
 * Post-build prerender for blog article social metadata.
 *
 * This site is a Vite SPA: the server returns the same index.html shell for
 * every route, so crawlers/link unfurlers that do not execute JavaScript only
 * see the homepage OG/Twitter tags. This script generates a static HTML shell
 * per published blog article (dist/blog/<slug>/index.html) with the correct
 * per-article title/description/canonical/OG/Twitter/image tags in the initial
 * HTML. The file remains the normal SPA shell, so the client app still hydrates
 * and renders the article.
 *
 * Static files take precedence over Vercel rewrites, so these files are served
 * directly for /blog/<slug> requests.
 *
 * Requires Sanity env (VITE_SANITY_PROJECT_ID). When missing, the script exits
 * with a warning and non-zero status only in --strict mode; default is to skip
 * so local builds without env still work, but the crawler limitation remains.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { loadSanityConfig, repoRoot } from "./load-env.mjs";

const ORIGIN = "https://edward-kwinane.vercel.app";
const DIST = resolve(repoRoot, "dist");
const INDEX = resolve(DIST, "index.html");
const strict = process.argv.includes("--strict");

const { projectId, dataset, apiVersion } = loadSanityConfig();

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function safeReplace(html, pattern, replacement) {
  return html.replace(pattern, () => replacement);
}

function upsertMeta(html, attr, key, content) {
  const safe = escapeHtml(content);
  const tag = `<meta ${attr}="${key}" content="${safe}" />`;
  const re = new RegExp(`<meta[^>]*${attr}="${key}"[^>]*>`, "i");
  if (re.test(html)) return safeReplace(html, re, tag);
  return safeReplace(html, "</head>", `    ${tag}\n  </head>`);
}

function removeMeta(html, attr, key) {
  const re = new RegExp(`\\s*<meta[^>]*${attr}="${key}"[^>]*>\\s*`, "i");
  return html.replace(re, "\n");
}

function setCanonical(html, href) {
  const tag = `<link rel="canonical" href="${escapeHtml(href)}" />`;
  const re = /<link[^>]*rel="canonical"[^>]*>/i;
  if (re.test(html)) return safeReplace(html, re, tag);
  return safeReplace(html, "</head>", `    ${tag}\n  </head>`);
}

function setTitle(html, title) {
  return safeReplace(html, /<title>[^<]*<\/title>/i, `<title>${escapeHtml(title)}</title>`);
}

import { createImageUrlBuilder } from "@sanity/image-url";

let builder = null;
function getBuilder() {
  if (!builder && projectId) builder = createImageUrlBuilder({ projectId, dataset });
  return builder;
}

function imageUrl(source, width = 1200) {
  const ref = source?.asset?._ref;
  if (!ref || typeof ref !== "string") return null;
  try {
    const b = getBuilder();
    if (!b) return null;
    return b.image(source).width(width).auto("format").url();
  } catch {
    return null;
  }
}

async function fetchPosts() {
  const query = `*[_type == "post" && defined(publishedAt)]{
    title,"slug":slug.current,excerpt,seoDescription,seoTitle,
    coverImage
  }`;
  const url = `https://${projectId}.api.sanity.io/v${apiVersion}/data/query/${dataset}?perspective=published&query=${encodeURIComponent(query)}`;
  const res = await fetch(url);
  if (!res.ok) {
    const msg = `Sanity responded ${res.status} ${res.statusText}`;
    if (strict) throw new Error(msg);
    console.warn(`prerender-blog-meta: ${msg} — skipping (set --strict to fail build)`);
    return null;
  }
  const { result } = await res.json();
  return Array.isArray(result) ? result : [];
}

function isSafeSlug(slug) {
  return typeof slug === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
}

function fsReaddirSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function buildHtml(template, post) {
  const slug = post?.slug;
  if (!isSafeSlug(slug)) return null;
  // Shared SEO selection rule (must match src/pages/BlogDetail.tsx):
  // seoTitle -> title and seoDescription -> excerpt, ignoring empty values.
  const titleBase =
    (typeof post.seoTitle === "string" && post.seoTitle.trim() ? post.seoTitle.trim() : "") ||
    (typeof post.title === "string" && post.title.trim() ? post.title.trim() : "") ||
    "Article";
  // Match Seo.tsx suffix rule: titles naming the site/owner are already complete.
  const fullTitle =
    titleBase === "Edward Kwinane — AI Engineer & Digital Architect" ||
    titleBase.includes("Edward Kwinane")
      ? titleBase
      : `${titleBase} — Edward Kwinane`;
  const description =
    (typeof post.seoDescription === "string" && post.seoDescription.trim()
      ? post.seoDescription.trim()
      : "") ||
    (typeof post.excerpt === "string" && post.excerpt.trim() ? post.excerpt.trim() : "") ||
    "Article by Edward Kwinane.";
  const url = `${ORIGIN}/blog/${slug}`;
  // Social preview image rules (must match client-side Seo/BlogDetail):
  // use coverImage when available; otherwise fall back to site-wide OG image.
  const coverSource = post.coverImage?.asset?._ref ? post.coverImage : null;
  const img = imageUrl(coverSource, 1200);
  const image = img || `${ORIGIN}/og-image.png`;
  const imageAlt = (coverSource?.alt || fullTitle).trim();
  const isDefault = image === `${ORIGIN}/og-image.png`;

  let html = template;
  html = setTitle(html, fullTitle);
  html = setCanonical(html, url);
  html = upsertMeta(html, "name", "description", description);
  html = upsertMeta(html, "property", "og:title", fullTitle);
  html = upsertMeta(html, "property", "og:description", description);
  html = upsertMeta(html, "property", "og:type", "article");
  html = upsertMeta(html, "property", "og:url", url);
  html = upsertMeta(html, "property", "og:site_name", "Edward Kwinane");
  html = upsertMeta(html, "property", "og:image", image);
  html = upsertMeta(html, "property", "og:image:alt", imageAlt);
  if (isDefault) {
    html = upsertMeta(html, "property", "og:image:width", "1200");
    html = upsertMeta(html, "property", "og:image:height", "630");
  } else {
    html = removeMeta(html, "property", "og:image:width");
    html = removeMeta(html, "property", "og:image:height");
  }
  html = upsertMeta(html, "name", "twitter:card", "summary_large_image");
  html = upsertMeta(html, "name", "twitter:title", fullTitle);
  html = upsertMeta(html, "name", "twitter:description", description);
  html = upsertMeta(html, "name", "twitter:image", image);
  html = upsertMeta(html, "name", "twitter:image:alt", imageAlt);
  return { slug, html, image, isDefault };
}

if (!existsSync(INDEX)) {
  console.error("prerender-blog-meta: dist/index.html not found — run vite build first.");
  process.exit(1);
}
if (!projectId) {
  const msg = "prerender-blog-meta: VITE_SANITY_PROJECT_ID not set; skipping blog meta prerender (social crawlers will see generic site metadata).";
  if (strict) { console.error(msg); process.exit(1); }
  console.warn(msg);
  process.exit(0);
}

const template = readFileSync(INDEX, "utf-8");
const posts = await fetchPosts();
if (posts === null) process.exit(0);
const builtPosts = [];
const seen = new Set();
for (const post of posts) {
  const built = buildHtml(template, post);
  if (!built || seen.has(built.slug)) continue;
  seen.add(built.slug);
  builtPosts.push(built);
}

const blogDir = resolve(DIST, "blog");
mkdirSync(blogDir, { recursive: true });

// Clean only stale prerendered article outputs owned by this script.
// Ownership is limited to: <safe-slug>/index.html dirs and <safe-slug>.html files.
// Any other files/dirs in dist/blog are left untouched.
const expected = new Set();
for (const built of builtPosts) {
  expected.add(built.slug);
  expected.add(`${built.slug}.html`);
}

for (const entry of fsReaddirSafe(blogDir)) {
  if (expected.has(entry.name)) continue;
  const slug = entry.name.endsWith(".html") ? entry.name.slice(0, -5) : entry.name;
  if (!isSafeSlug(slug)) continue; // not ours
  const full = resolve(blogDir, entry.name);
  if (entry.isDirectory()) {
    const indexPath = resolve(full, "index.html");
    if (existsSync(indexPath)) rmSync(full, { recursive: true, force: true });
  } else if (entry.isFile() && entry.name.endsWith(".html")) {
    rmSync(full, { force: true });
  }
}

for (const built of builtPosts) {
  const outDir = resolve(blogDir, built.slug);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(resolve(outDir, "index.html"), built.html);
  // Also emit a flat .html file for hosts that resolve /blog/<slug> to <slug>.html.
  writeFileSync(resolve(blogDir, `${built.slug}.html`), built.html);
  console.log(`  prerendered blog/${built.slug} -> ${built.isDefault ? "default og-image" : "article cover image"}`);
}
console.log(`prerender-blog-meta: ${builtPosts.length} article page(s)`);
