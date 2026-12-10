/**
 * Адресите на статиите от стария сайт (Sellavi) → новите slug-ове.
 *
 * Старите адреси са с кирилица (а един — с различно заглавие), а статиите са
 * внесени със scripts/import-blog.ts под нови латински slug-ове. Без тази
 * таблица връзките от Google и споделянията в социалните мрежи биха дали 404.
 */
const LEGACY_BLOG_SLUGS: Record<string, string> = {
  "всичко-което-търсиш-вече-е-в-теб-добре-дошъл-на-пътят-към-себе-си": "vsichko-koeto-tarsish-veche-e-v-teb",
  "когато-имаме-спокойствието-към-което-се-стремим": "kogato-imame-spokoystvieto-kam-koeto-se-stremim",
  "няма-да-стане-ако": "nyama-da-stane-ako",
  "дигиталният-парадокс-как-социалните-мрежи-пренастройват-мозъка-ни": "digitalniyat-paradoks-kak-sotsialnite-mrezhi-prenastroyvat-mozaka",
  "как-се-изгражда-резилианс-resilience": "kak-se-izgrazhda-rezilians-resilience",
  "чувство-на-деостатъчност": "chuvstvo-na-deostatachnost",
  "парадоксът-на-богатството-защо-тези-които-не-се-състезават-стигат-първи": "izkustvoto-da-si-bogat-bez-da-prodavash-dushata-si",
  "капанът-на-сравнението-как-да-си-върнем-спокойствието-в-свят-на-постоянно-съ": "kapanat-na-sravnenieto-kak-da-si-varnem-spokoystvieto",
  "защо-се-връщаме-към-старите-си-навици-дисциплина-и-още-нещо": "zashto-se-vrashtame-kam-starite-si-navitsi-distsiplina-i-oshte-neshto",
  "vuvedenie-v-emociite": "kakvo-predstavlyavat-emotsiite",
};

/** Новият slug за стар адрес, или null. Приема и URL-кодиран вход. */
export function legacyBlogSlug(slug: string): string | null {
  let decoded = slug;
  try {
    decoded = decodeURIComponent(slug);
  } catch {
    // невалидно кодиране — сравняваме както е
  }
  return LEGACY_BLOG_SLUGS[decoded.normalize("NFC").toLowerCase()] ?? null;
}
