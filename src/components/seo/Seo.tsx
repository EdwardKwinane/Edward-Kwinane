import { useEffect, useMemo } from "react";
import { useSiteSettings } from "@/data/site";

interface SeoProps {
  title: string;
  description?: string;
  path?: string;
  type?: "website" | "article";
  /** Absolute image URL for social previews. Falls back to the site OG image. */
  image?: string;
  /** Alt text for the social preview image. */
  imageAlt?: string;
  /** JSON-LD graph nodes for this route. Replaces the previous route's data. */
  structuredData?: Record<string, unknown> | Record<string, unknown>[];
  /**
   * Opt this page out of search indexing. Used for loading, error and
   * not-found states so a transient CMS outage cannot deindex a real page
   * and a failure page cannot be mistaken for valid content.
   */
  noindex?: boolean;
}

const SITE_ORIGIN = "https://edward-kwinane.vercel.app";
const OG_IMAGE = "/og-image.png";

function setMeta(attr: "name" | "property", key: string, content: string) {
  let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute("content", content);
}

function removeMeta(attr: "name" | "property", key: string) {
  document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`)?.remove();
}

/**
 * Creates the canonical link when it is absent. The previous implementation only
 * updated an existing element, so no canonical was ever emitted — index.html did
 * not ship one either.
 */
function setCanonical(href: string) {
  let el = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!el) {
    el = document.createElement("link");
    el.setAttribute("rel", "canonical");
    document.head.appendChild(el);
  }
  el.setAttribute("href", href);
}

/**
 * Writes JSON-LD into a single managed script tag. One tag is reused rather than
 * appended per route, so client-side navigation cannot leave stale schemas behind.
 */
function setStructuredData(data: Record<string, unknown> | null) {
  const ID = "structured-data";
  let el = document.getElementById(ID) as HTMLScriptElement | null;
  if (!data) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("script");
    el.type = "application/ld+json";
    el.id = ID;
    document.head.appendChild(el);
  }
  el.textContent = JSON.stringify(data);
}

export default function Seo({
  title,
  description,
  path = "/",
  type = "website",
  image,
  imageAlt,
  structuredData,
  noindex = false,
}: SeoProps) {
  const settings = useSiteSettings();
  const metaDescription = description ?? settings.siteDescription;

  // Serialising gives a stable dependency, so a parent re-render (e.g. the blog
  // category filter) does not rewrite every meta tag on the page.
  const structuredJson = useMemo(
    () => (structuredData ? JSON.stringify(structuredData) : null),
    [structuredData]
  );

  // robots management. Seo is the single writer of <meta name="robots"> so
  // noindex pages restore exactly what they found (or remove what they
  // created) on unmount, and indexable routes are never left with a stale
  // noindex from a previous route.
  useEffect(() => {
    const MANAGED = "data-seo-managed";
    const PREV = "data-seo-prev-robots";
    const el = document.head.querySelector<HTMLMetaElement>('meta[name="robots"]');

    if (!noindex) {
      if (el && el.getAttribute(MANAGED) === "true") el.remove();
      return;
    }

    let tag = el;
    if (!tag) {
      tag = document.createElement("meta");
      tag.setAttribute("name", "robots");
      tag.setAttribute(MANAGED, "true");
      document.head.appendChild(tag);
    }
    const previous = tag.getAttribute("content");
    if (previous && !tag.hasAttribute(PREV)) tag.setAttribute(PREV, previous);
    tag.setAttribute("content", "noindex");

    return () => {
      const restore = tag.getAttribute(PREV);
      if (restore) {
        tag.setAttribute("content", restore);
        tag.removeAttribute(PREV);
      } else if (tag.getAttribute(MANAGED) === "true") {
        tag.remove();
      } else {
        tag.setAttribute("content", "index");
      }
    };
  }, [noindex]);

  useEffect(() => {
    // Page titles that already name the owner (or are the site title) are
    // complete; only short labels need the owner suffix at runtime.
    const fullTitle =
      title === settings.siteTitle || title.includes(settings.ownerName)
        ? title
        : `${title} — ${settings.ownerName}`;
    document.title = fullTitle;

    // Canonical/OG URLs use the established production origin so sitemap,
    // prerendered initial HTML, client-side metadata, and JSON-LD agree.
    // Preview deployments still render, but their metadata canonically points
    // to production (same convention as index.html/sitemap).
    const url = `${SITE_ORIGIN}${path}`;
    const defaultImageUrl = `${SITE_ORIGIN}${OG_IMAGE}`;
    const isAbsoluteImage = !!image && /^https?:\/\//i.test(image);
    const imageUrl = isAbsoluteImage ? image : defaultImageUrl;
    const resolvedImageAlt = imageAlt?.trim() || fullTitle;
    const isDefaultImage = imageUrl === defaultImageUrl;

    setCanonical(url);
    setMeta("name", "description", metaDescription);
    setMeta("property", "og:title", fullTitle);
    setMeta("property", "og:description", metaDescription);
    setMeta("property", "og:type", type);
    setMeta("property", "og:url", url);
    setMeta("property", "og:site_name", settings.ownerName);
    setMeta("property", "og:image", imageUrl);
    setMeta("property", "og:image:alt", resolvedImageAlt);
    if (isDefaultImage) {
      setMeta("property", "og:image:width", "1200");
      setMeta("property", "og:image:height", "630");
    } else {
      removeMeta("property", "og:image:width");
      removeMeta("property", "og:image:height");
    }
    setMeta("name", "twitter:card", "summary_large_image");
    setMeta("name", "twitter:title", fullTitle);
    setMeta("name", "twitter:description", metaDescription);
    setMeta("name", "twitter:image", imageUrl);
    setMeta("name", "twitter:image:alt", resolvedImageAlt);

    // Every route carries a Person node for the owner; route-specific nodes are
    // appended, so a page only declares what is unique to it.
    const person: Record<string, unknown> = {
      "@type": "Person",
      "@id": `${window.location.origin}/#person`,
      name: settings.ownerName,
      jobTitle: settings.roleLine,
      url: window.location.origin,
      description: settings.siteDescription,
    };
    const sameAs = [settings.linkedinUrl, settings.githubUrl, settings.twitterUrl].filter(
      Boolean
    );
    if (sameAs.length) person.sameAs = sameAs;

    const nodes: Record<string, unknown>[] = [person];
    if (structuredJson) nodes.push(...(JSON.parse(structuredJson) as Record<string, unknown>[]));
    setStructuredData({ "@context": "https://schema.org", "@graph": nodes });
  }, [
    title,
    metaDescription,
    path,
    type,
    structuredJson,
    settings.ownerName,
    settings.siteTitle,
    settings.siteDescription,
    settings.roleLine,
    settings.linkedinUrl,
    settings.githubUrl,
    settings.twitterUrl,
  ]);

  return null;
}