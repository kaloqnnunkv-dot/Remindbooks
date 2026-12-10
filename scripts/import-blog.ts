/**
 * Пренасяне на блога от стария сайт (remindbooks.com на Sellavi).
 *
 * Сваля всички публикации от https://remindbooks.com/blog/ — заглавие, дата,
 * текст и корица — изчиства HTML-а и ги записва като публикувани статии.
 *
 * Употреба:
 *   npx tsx --env-file=.env scripts/import-blog.ts            — внася в базата
 *   npx tsx --env-file=.env scripts/import-blog.ts --force    — презаписва и вече внесените
 *   npx tsx scripts/import-blog.ts --dry "C:\\папка"          — само преглед, без база и качване
 *
 * По подразбиране вече съществуващ slug се пропуска, за да не се изтрият
 * редакции, направени след това от админ панела.
 *
 * Корицата получава постоянен ключ (blog/legacy-<хеш>) — повторно пускане
 * презаписва същия файл, вместо да трупа копия в хранилището.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { slugify, truncate } from "../src/lib/format";

const SOURCE = "https://remindbooks.com/blog/";
const UA = "Mozilla/5.0 (compatible; RemindBooksMigration/1.0)";

const PLACEHOLDER_POSTS = [
  "kak-da-chetem-po-malko-i-da-razbirame-poveche",
  "pette-minuti-koito-promenyat-sutrinta",
  "zashto-izdavame-i-audio",
];
const PLACEHOLDER_TAGS = ["praktiki", "chetene", "zad-kulisite"];

const args = process.argv.slice(2);
const DRY = args.includes("--dry");
const FORCE = args.includes("--force");
const DRY_DIR = DRY ? args.find((a) => !a.startsWith("--")) ?? "./blog-import-preview" : "";

// ─── Изтегляне ───────────────────────────────────────────────────────────

async function get(url: string): Promise<Response> {
  const res = await fetch(encodeURI(decodeURI(url)), { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`${res.status} при ${url}`);
  return res;
}

const ENTITIES: Record<string, string> = {
  "&quot;": '"', "&#039;": "'", "&apos;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " ", "&amp;": "&",
};
function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&(quot|#039|apos|lt|gt|nbsp|amp);/g, (m) => ENTITIES[m] ?? m);
}

// ─── Почистване на HTML ──────────────────────────────────────────────────
//
// Текстовете в стария сайт са поставяни от различни места (Google Docs,
// Word онлайн, чат) и носят стотици span-ове, класове и вложени div-ове.
// Запазваме само смисловите тагове и изграждаме параграфите наново.

const KEEP_INLINE = new Set(["strong", "em", "a", "br"]);
const RENAME: Record<string, string> = { b: "strong", i: "em", div: "p", h1: "h2", h3: "h2", h4: "h2", h5: "h2", h6: "h2" };
const KEEP_BLOCK = new Set(["p", "h2", "ul", "ol", "li", "blockquote"]);

function cleanBody(raw: string): string {
  let html = raw
    // Нулевите интервали в някои статии стоят на мястото на изгубени нови редове.
    .replace(/\u200B/g, "</p><p>")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "");

  // Тагове: преименуване, сваляне на атрибутите (без href), разопаковане на останалите.
  // Атрибутите в кавички може да съдържат „>“ (Tailwind класове като [&_pre>div]).
  html = html.replace(/<(\/?)([a-z0-9]+)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi,(_, close: string, name: string, attrs: string) => {
    const tag = RENAME[name.toLowerCase()] ?? name.toLowerCase();
    if (tag === "a") {
      if (close) return "</a>";
      const href = attrs.match(/href\s*=\s*"([^"]*)"/i)?.[1];
      return href ? `<a href="${href}">` : "<a>";
    }
    if (tag === "br") return "<br>";
    if (KEEP_INLINE.has(tag) || KEEP_BLOCK.has(tag)) return `<${close}${tag}>`;
    // Редакторите режат думите на span-ове по средата — разопаковаме без интервал.
    if (tag === "span" || tag === "font" || tag === "u") return "";
    return " ";
  });

  html = decodeEntities(html).replace(/[ \t\r\n]+/g, " ");

  // Параграфите вътре в списъци и цитати се сливат с тях.
  html = html.replace(/<(li|blockquote)>([\s\S]*?)<\/\1>/g, (_, tag, inner: string) =>
    `<${tag}>${inner.replace(/<\/?p>/g, " ").replace(/^(\s|<br>)+|(\s|<br>)+$/g, "").trim()}</${tag}>`,
  );

  // Всяка граница на блок става разделител; два <br> подред също.
  const SEP = "\u0000";
  html = html
    .replace(/<\/?p>/g, SEP)
    .replace(/<br>\s*<br>/g, SEP)
    .replace(/(<\/?(?:h2|ul|ol|blockquote)>)/g, (m) => (m.startsWith("</") ? `${m}${SEP}` : `${SEP}${m}`));

  const out: string[] = [];
  for (let chunk of html.split(SEP)) {
    chunk = chunk.replace(/^(\s|<br>)+|(\s|<br>)+$/g, "").trim();
    if (!chunk || /^<(strong|em|a)>\s*<\/\1>$/.test(chunk) || !stripTags(chunk).trim()) {
      if (/^<(ul|ol)>/.test(chunk)) out.push(chunk);
      continue;
    }
    if (/^<(h2|ul|ol|blockquote)>/.test(chunk)) {
      out.push(chunk.replace(/<h2>\s*<strong>([\s\S]*?)<\/strong>\s*<\/h2>/, "<h2>$1</h2>"));
      continue;
    }

    // „<strong>Заглавие</strong><br>текст“ — заглавие, последвано от параграф.
    // Сам удебелен ред винаги е заглавие; последван от текст — само ако не е изречение.
    const lead = chunk.match(/^<strong>([^<]{2,140})<\/strong>\s*(<br>[\s\S]*)?$/);
    if (lead && (!lead[2] || !/[.!?…]$/.test(lead[1].trim()))) {
      out.push(`<h2>${lead[1].trim()}</h2>`);
      const rest = (lead[2] ?? "").replace(/^(\s|<br>)+/, "").trim();
      if (rest) out.push(`<p>${rest}</p>`);
      continue;
    }

    // „1. Кратко заглавие“ на самостоятелен ред.
    const text = stripTags(chunk).trim();
    if (/^\d{1,2}\.\s+\S/.test(text) && text.length <= 90 && !/[.!?…]$/.test(text)) {
      out.push(`<h2>${text}</h2>`);
      continue;
    }

    out.push(`<p>${chunk}</p>`);
  }

  return out.join("\n");
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

// ─── Хранилище ───────────────────────────────────────────────────────────

const s3 =
  process.env.S3_BUCKET && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY
    ? new S3Client({
        region: process.env.S3_REGION ?? "auto",
        endpoint: process.env.S3_ENDPOINT,
        forcePathStyle: Boolean(process.env.S3_ENDPOINT),
        credentials: {
          accessKeyId: process.env.S3_ACCESS_KEY_ID,
          secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
        },
      })
    : null;

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
};

async function storeImage(key: string, body: Buffer): Promise<void> {
  const type = MIME[path.extname(key)] ?? "application/octet-stream";
  if (s3) {
    await s3.send(new PutObjectCommand({ Bucket: process.env.S3_BUCKET!, Key: key, Body: body, ContentType: type }));
  } else {
    const file = path.join(process.cwd(), process.env.LOCAL_UPLOAD_DIR ?? "./uploads", key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
}

// ─── Основна логика ──────────────────────────────────────────────────────

type ScrapedPost = {
  oldUrl: string;
  slug: string;
  title: string;
  publishedAt: Date;
  imageUrl: string | null;
  body: string;
  excerpt: string;
};

async function scrape(): Promise<ScrapedPost[]> {
  const index = await (await get(SOURCE)).text();
  const links = [...new Set([...index.matchAll(/href="(https:\/\/remindbooks\.com\/blog\/[^"?#]+\/)"/g)].map((m) => m[1]))];
  console.log(`Намерени публикации: ${links.length}`);

  const posts: ScrapedPost[] = [];
  for (const url of links) {
    const html = await (await get(url)).text();
    const title = decodeEntities(html.match(/<h1>([\s\S]*?)<\/h1>/)?.[1] ?? "").replace(/\s+/g, " ").trim();
    // Атрибутът content е фиктивен (2015 г.) — истинската дата е в текста на тага.
    const date = html.match(/itemprop="datePublished"[^>]*>\s*([^<\s]+)\s*</)?.[1];
    const imageUrl = html.match(/itemprop="image"[\s\S]*?itemprop="url" content="([^"]+)"/)?.[1] ?? null;
    const rawBody = html.split('itemprop="articleBody">')[1]?.split(/<\/section>/)[0]?.replace(/<\/div>\s*<\/div>\s*<\/div>\s*$/, "");
    if (!title || !rawBody) {
      console.warn(`⚠ Пропусната (непознат формат): ${decodeURI(url)}`);
      continue;
    }
    const body = cleanBody(rawBody);
    // Първият истински параграф — някои статии започват с кратък ред-заглавие.
    const paragraphs = [...body.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => m[1]);
    const firstParagraph = paragraphs.find((t) => stripTags(t).trim().length >= 80) ?? paragraphs[0] ?? "";
    posts.push({
      oldUrl: url,
      slug: slugify(title),
      title,
      publishedAt: date ? new Date(date) : new Date(),
      imageUrl,
      body,
      excerpt: truncate(stripTags(firstParagraph), 200),
    });
  }
  return posts;
}

async function main() {
  const posts = await scrape();

  if (DRY) {
    await fs.mkdir(DRY_DIR, { recursive: true });
    await fs.writeFile(path.join(DRY_DIR, "posts.json"), JSON.stringify(posts, null, 2));
    const preview = posts
      .map((p) => `<article><h1>${p.title}</h1><p><i>${p.publishedAt.toISOString().slice(0, 10)} · /blog/${p.slug}</i></p>${p.imageUrl ? `<img src="${p.imageUrl}" style="max-width:400px">` : ""}<p><b>Резюме:</b> ${p.excerpt}</p>${p.body}</article><hr>`)
      .join("\n");
    await fs.writeFile(path.join(DRY_DIR, "preview.html"), `<!doctype html><meta charset="utf-8"><body style="max-width:760px;margin:auto;font-family:Georgia">${preview}`);
    console.log(`Преглед: ${path.resolve(DRY_DIR, "preview.html")}`);
    return;
  }

  console.log(s3 ? "Корици → S3 хранилище" : "Корици → локална папка (S3 не е настроен)");
  const db = new PrismaClient();
  let created = 0, updated = 0, skipped = 0;

  try {
    // Примерните статии от ранните версии на seed.ts — в база, създадена
    // тогава, все още стоят до истинските. Етикетите им се трият само ако
    // междувременно не са използвани за друга статия.
    const placeholders = await db.post.deleteMany({ where: { slug: { in: PLACEHOLDER_POSTS } } });
    await db.tag.deleteMany({ where: { slug: { in: PLACEHOLDER_TAGS }, posts: { none: {} } } });
    if (placeholders.count) console.log(`Изтрити примерни статии: ${placeholders.count}`);

    for (const p of posts) {
      const existing = await db.post.findUnique({ where: { slug: p.slug }, select: { id: true } });
      if (existing && !FORCE) {
        skipped++;
        console.log(`– вече съществува: ${p.slug}`);
        continue;
      }

      let coverImage: string | null = null;
      if (p.imageUrl) {
        const name = p.imageUrl.split("/").pop()!;
        coverImage = `blog/legacy-${name}`;
        const img = Buffer.from(await (await get(p.imageUrl)).arrayBuffer());
        await storeImage(coverImage, img);
      }

      const data = {
        title: p.title,
        excerpt: p.excerpt,
        body: p.body,
        coverImage,
        isPublished: true,
        publishedAt: p.publishedAt,
      };
      await db.post.upsert({ where: { slug: p.slug }, create: { slug: p.slug, ...data }, update: data });
      existing ? updated++ : created++;
      console.log(`✓ ${p.slug}`);
    }
  } finally {
    await db.$disconnect();
  }

  console.log(`\nГотово: ${created} нови, ${updated} обновени, ${skipped} пропуснати.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
