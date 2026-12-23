// Suggests a price from items that really sold. Plain code: the AI is never asked for a price.
export type SoldItem = {
  id: number;
  title: string;
  category: string;
  condition: string;
  brand: string | null;
  finalPrice: number;
  soldAt: string;
};
export type PriceQuery = { title: string; category: string; condition: string; brand?: string | null; details?: string[] };

export type PriceSuggestion = {
  /** same_condition: best evidence. any_condition: too few in the same condition. none: no fair comparison. */
  basis: 'same_condition' | 'any_condition' | 'none';
  comparables: SoldItem[];
  median: number | null;
  low: number | null;
  high: number | null;
  suggestedStart: number | null;
  /** The prices are far apart, so this is only a hint. */
  rough: boolean;
  explanation: string;
};

const MIN_COMPARABLES = 3;
const MAX_COMPARABLES = 6;
const ROUGH_SPREAD = 3; // highest price at least three times the lowest
const START_SHARE = 0.6; // of the middle price: a lower start attracts more bidders
// Words that say nothing about which item it is.
const IGNORED = new Set(['a', 'an', 'and', 'the', 'with', 'of', 'for', 'in', 'to', 'vintage', 'original', 'classic', 'antique', 'item']);

export function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []).filter((w) => !IGNORED.has(w)));
}

/** How alike two items are: one point per shared word, and two more for the same brand. */
export function similarity(query: PriceQuery, item: SoldItem): number {
  const wanted = words([query.title, query.brand ?? '', ...(query.details ?? [])].join(' '));
  let score = 0;
  for (const word of words(item.title)) if (wanted.has(word)) score++;
  const brand = item.brand?.toLowerCase();
  if (brand && (query.brand?.toLowerCase() === brand || query.title.toLowerCase().includes(brand))) score += 2;
  return score;
}

function closest(query: PriceQuery, items: SoldItem[]): SoldItem[] {
  const scored = items.map((item) => ({ item, score: similarity(query, item) }));
  const best = Math.max(0, ...scored.map((s) => s.score));
  // One shared word such as "chair" is not enough, and weak matches must not dilute strong ones.
  const needed = Math.max(2, best * 0.6);
  return scored
    .filter((s) => s.score >= needed)
    .sort((a, b) => b.score - a.score || b.item.soldAt.localeCompare(a.item.soldAt) || b.item.id - a.item.id)
    .slice(0, MAX_COMPARABLES)
    .map((s) => s.item);
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** A price people would type: steps of $1, $5, $10 or $50, and never below $1. */
function roundPrice(cents: number): number {
  const step = cents < 50_00 ? 1_00 : cents < 200_00 ? 5_00 : cents < 1000_00 ? 10_00 : 50_00;
  return Math.max(1_00, Math.round(cents / step) * step);
}

const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US')}`;

export function suggestPrice(query: PriceQuery, sold: SoldItem[]): PriceSuggestion {
  const category = sold.filter((s) => s.category === query.category);
  let basis: PriceSuggestion['basis'] = 'same_condition';
  let comparables = closest(query, category.filter((s) => s.condition === query.condition));
  if (comparables.length < MIN_COMPARABLES) {
    basis = 'any_condition';
    comparables = closest(query, category);
  }
  if (comparables.length < MIN_COMPARABLES) {
    return {
      basis: 'none', comparables, median: null, low: null, high: null, suggestedStart: null, rough: false,
      explanation: 'We have too few similar sold items to suggest a fair price. Please choose your own.',
    };
  }
  const prices = comparables.map((c) => c.finalPrice);
  const middle = median(prices);
  const suggestedStart = roundPrice(middle * START_SHARE);
  const where =
    basis === 'same_condition'
      ? `in the same condition (${query.condition})`
      : `in different conditions, because too few were sold as "${query.condition}"`;
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const rough = high >= low * ROUGH_SPREAD;
  return {
    basis, comparables, median: middle, low, high, suggestedStart, rough,
    explanation:
      `${comparables.length} similar items ${where} sold for a middle price of ${usd(middle)}. ` +
      `We suggest starting at about ${START_SHARE * 100}% of that, ${usd(suggestedStart)}, to attract more bidders.` +
      (rough ? ' These prices are far apart, so this is only a rough guide. A brand or model in the title gives a better match.' : ''),
  };
}
