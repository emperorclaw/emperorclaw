/**
 * Query words for knowledge search. Kept apart from resources.ts so the rules
 * can be tested without a database.
 */

/** Diacritics folded on both sides: "aprobacion" must find "aprobación". */
export const SEARCH_FOLD_FROM = "áàäâãåéèëêíìïîóòöôõúùüûñç";
export const SEARCH_FOLD_TO = "aaaaaaeeeeiiiiooooouuuunc";

export const SEARCH_STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "is", "are",
  "how", "do", "does", "what", "which", "where", "when", "who", "why", "it", "this",
  "that", "can", "could", "would", "should", "may", "might", "please", "my", "me",
  "we", "you", "your", "our", "if", "at", "by", "from", "about", "there", "here",
  "so", "not", "no", "yes", "any", "all",
  "de", "la", "el", "los", "las", "y", "o", "en", "por", "para", "un", "una",
  "con", "del", "al", "se", "que", "cuando", "como", "mi", "tu", "su", "es", "son",
]);

/** Words in a query, stopwords and one-character debris removed, order kept. */
export function tokenizeSearchTerms(query: string, maxTokens = 8): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of query.toLowerCase().split(/[^\p{L}\p{N}_]+/u)) {
    if (raw.length < 2) continue;
    if (SEARCH_STOPWORDS.has(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    tokens.push(raw);
    if (tokens.length >= maxTokens) break;
  }
  return tokens;
}

/**
 * Token lists to try in order: all of them, then the longest prefix that still
 * carries the distinctive words (a caller asking a sentence rarely uses the site's
 * exact wording for every word).
 */
export function searchTokenAttempts(query: string): string[][] {
  const tokens = tokenizeSearchTerms(query);
  if (tokens.length === 0) return [];
  if (tokens.length === 1) return [tokens];
  const keep = Math.max(1, Math.ceil(tokens.length / 2));
  return [tokens, tokens.slice(0, keep)];
}
