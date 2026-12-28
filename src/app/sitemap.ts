import { MetadataRoute } from 'next';
import { createClient } from '@supabase/supabase-js';
import { SERVER_AUTH } from '@/lib/supabase/server-auth';
import harborPosts from '@/lib/harbor-posts.json';
import { resolveBlogContent } from '@/lib/blog-content';

// Built on request, never at build time. As a static route its Supabase read was stored in
// .next/cache/fetch-cache for a year and reused by every later build: from 2026-11-28 to 2026-12-28
// the live sitemap missed all 14 new daily recaps, although it was rebuilt several times.
export const dynamic = 'force-dynamic';

const SPORTS = ['nba', 'nfl', 'nhl', 'mlb', 'ncaab', 'ncaaf'];

function getSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: SERVER_AUTH,
    global: { fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' }) },
  });
}

/**
 * Sitemap <lastmod> must be W3C datetime WITH a timezone. blog_posts.published_at
 * comes back as "2026-02-20T19:00:11.67" (no zone), which Next writes verbatim;
 * Search Console counted all 27 as sitemap errors from 2026-04 to 2026-09-14.
 * Postgres/Supabase timestamps are UTC, so a zone-less value is read as UTC.
 */
function w3cDate(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const zoned = /T\d{2}:\d{2}/.test(value) && !/(Z|[+-]\d{2}:?\d{2})$/.test(value) ? `${value}Z` : value;
  const d = new Date(zoned);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

async function getBlogEntries(): Promise<MetadataRoute.Sitemap> {
  try {
    const supabase = getSupabase();
    if (!supabase) return [];
    const { data } = await supabase
      .from('blog_posts')
      .select('slug, published_at, content')
      .eq('status', 'published')
      .eq('site', 'dailyaibetting')
      .order('published_at', { ascending: false })
      .limit(100);
    if (!data) return [];
    return data
      .filter((post) => resolveBlogContent(post.content).kind !== 'broken')
      .map((post) => ({
      url: `https://dailyaibetting.com/blog/${post.slug}`,
      lastModified: w3cDate(post.published_at) || new Date().toISOString(),
      changeFrequency: 'weekly' as const,
      priority: 0.7,
    }));
  } catch {
    return [];
  }
}

type HarborSitemapPost = { slug: string; date?: string; published?: string; canonical?: string; noindex?: boolean };

/**
 * Harbor articles live as public/blog/*.html and are served at /blog/<slug> from
 * harbor-posts.json, which `npm run build` regenerates from public/blog before
 * `next build`. Until 2026-09-14 this sitemap only listed Supabase blog_posts
 * rows, so 9 of 10 Harbor articles were missing and Google Search Console
 * reported them "URL is unknown to Google".
 *
 * Lists only self-canonical, indexable posts, at the canonical URL.
 */
function getHarborEntries(already: Set<string>): MetadataRoute.Sitemap {
  return (harborPosts as HarborSitemapPost[])
    .filter((post) => post.slug && !post.noindex)
    .filter((post) => !post.canonical || post.canonical.replace(/\/$/, '').endsWith(`/blog/${post.slug}`))
    .map((post) => ({
      url: `https://dailyaibetting.com/blog/${post.slug}`,
      lastModified: w3cDate(post.published || post.date),
      changeFrequency: 'monthly' as const,
      priority: 0.7,
    }))
    .filter((entry) => !already.has(entry.url));
}

async function getCapperEntries(): Promise<MetadataRoute.Sitemap> {
  try {
    const supabase = getSupabase();
    if (!supabase) return [];
    const { data } = await supabase
      .from('cappers')
      .select('slug, updated_at')
      .not('slug', 'is', null)
      .gt('total_picks', 0)
      .limit(200);
    if (!data) return [];
    return data
      .filter((c) => c.slug)
      .map((capper) => ({
        url: `https://dailyaibetting.com/cappers/${capper.slug}`,
        lastModified: w3cDate(capper.updated_at) || new Date().toISOString(),
        changeFrequency: 'daily' as const,
        priority: 0.65,
      }));
  } catch {
    return [];
  }
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = 'https://dailyaibetting.com';
  const today = new Date().toISOString();

  // Static pages that rarely change get a fixed lastModified date
  const staticDate = '2026-02-26';

  const staticRoutes: MetadataRoute.Sitemap = [
    // Dynamic pages updated with live data
    { url: baseUrl, lastModified: today, changeFrequency: 'hourly', priority: 1 },
    { url: `${baseUrl}/daily-bets`, lastModified: today, changeFrequency: 'hourly', priority: 0.95 },
    { url: `${baseUrl}/daily-ai-picks`, lastModified: today, changeFrequency: 'hourly', priority: 0.95 },
    { url: `${baseUrl}/consensus`, lastModified: today, changeFrequency: 'hourly', priority: 0.9 },
    { url: `${baseUrl}/picks`, lastModified: today, changeFrequency: 'hourly', priority: 0.85 },
    // SEO Landing Pages - Pro Sports
    { url: `${baseUrl}/nfl-picks-today`, lastModified: today, changeFrequency: 'hourly', priority: 0.9 },
    { url: `${baseUrl}/nba-picks-today`, lastModified: today, changeFrequency: 'hourly', priority: 0.9 },
    { url: `${baseUrl}/mlb-picks-today`, lastModified: today, changeFrequency: 'hourly', priority: 0.9 },
    { url: `${baseUrl}/nhl-picks-today`, lastModified: today, changeFrequency: 'hourly', priority: 0.9 },
    // SEO Landing Pages - College Sports
    { url: `${baseUrl}/cfb-picks-today`, lastModified: today, changeFrequency: 'hourly', priority: 0.85 },
    { url: `${baseUrl}/cbb-picks-today`, lastModified: today, changeFrequency: 'hourly', priority: 0.85 },
    // SEO Landing Pages - High Volume Keywords
    { url: `${baseUrl}/free-sports-picks`, lastModified: today, changeFrequency: 'hourly', priority: 0.95 },
    { url: `${baseUrl}/parlay-picks`, lastModified: today, changeFrequency: 'hourly', priority: 0.9 },
    { url: `${baseUrl}/expert-picks`, lastModified: today, changeFrequency: 'hourly', priority: 0.9 },
    { url: `${baseUrl}/best-bets`, lastModified: today, changeFrequency: 'hourly', priority: 0.9 },
    // Sport-specific Consensus & Picks pages
    ...SPORTS.map((sport) => ({
      url: `${baseUrl}/consensus/${sport}`,
      lastModified: today,
      changeFrequency: 'hourly' as const,
      priority: 0.8,
    })),
    ...SPORTS.map((sport) => ({
      url: `${baseUrl}/picks/${sport}`,
      lastModified: today,
      changeFrequency: 'hourly' as const,
      priority: 0.75,
    })),
    // Matchups & Stats (live data)
    { url: `${baseUrl}/matchups`, lastModified: today, changeFrequency: 'hourly', priority: 0.85 },
    { url: `${baseUrl}/stats`, lastModified: today, changeFrequency: 'daily', priority: 0.8 },
    // Performance & History Pages
    { url: `${baseUrl}/results`, lastModified: today, changeFrequency: 'daily', priority: 0.8 },
    { url: `${baseUrl}/history`, lastModified: today, changeFrequency: 'daily', priority: 0.75 },
    { url: `${baseUrl}/trends`, lastModified: today, changeFrequency: 'daily', priority: 0.75 },
    // Cappers
    { url: `${baseUrl}/cappers`, lastModified: today, changeFrequency: 'daily', priority: 0.8 },
    // Blog
    { url: `${baseUrl}/blog`, lastModified: today, changeFrequency: 'daily', priority: 0.8 },
    // Static / rarely-updated pages
    {
      url: `${baseUrl}/sportsbooks`,
      lastModified: staticDate,
      changeFrequency: 'weekly',
      priority: 0.85,
    },
    {
      url: `${baseUrl}/advertise`,
      lastModified: staticDate,
      changeFrequency: 'monthly',
      priority: 0.5,
    },
    {
      url: `${baseUrl}/pricing`,
      lastModified: staticDate,
      changeFrequency: 'monthly',
      priority: 0.8,
    },
    {
      url: `${baseUrl}/responsible-gambling`,
      lastModified: staticDate,
      changeFrequency: 'yearly',
      priority: 0.3,
    },
    // AI Visibility
    {
      url: `${baseUrl}/llm.txt`,
      lastModified: '2025-12-30',
      changeFrequency: 'monthly',
      priority: 0.5,
    },
  ];

  // Fetch dynamic entries in parallel (blog posts + capper profiles)
  const [blogEntries, capperEntries] = await Promise.all([
    getBlogEntries(),
    getCapperEntries(),
  ]);

  const harborEntries = getHarborEntries(new Set(blogEntries.map((e) => e.url)));

  return [...staticRoutes, ...blogEntries, ...harborEntries, ...capperEntries];
}
