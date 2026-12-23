// Decides if a line written by the AI may be shown. When in doubt the answer is no,
// because the ready-made line is always there.
import { usd, type Facts, type LineKind } from './lines.js';

/** Words that say something about the auction, and when they are true. */
const CLAIMS: [words: RegExp, allowed: LineKind[]][] = [
  [/\bonce\b/i, ['going_once']],
  [/\btwice\b/i, ['going_twice']],
  [/\bgoing\b/i, ['going_once', 'going_twice']],
  [/\b(sold|wins?|won|winners?|winning|congratulations|congrats|gone)\b/i, ['sold']],
  [/\b(extended|extension|extra time|more time)\b/i, ['extended']],
  [/\b(not|no|never|unsold|reserve|cancel\w*|withdrawn|removed)\b/i, []],
];
const MUST_SAY: Partial<Record<LineKind, RegExp>> = {
  going_once: /^going once\b/i,
  going_twice: /^going twice\b/i,
  extended: /\b(extended|extra time|more time)\b/i,
};

// Amounts in words cannot be compared safely, and time left is only for the countdown.
const NUMBER_WORDS =
  /\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|millions?|billions?|grand|dozen|half|double|triple|percent|dollars?|bucks?|cents?|euros?|pounds?|rupees?|seconds?|minutes?|hours?)\b/i;

// A capital letter can mean a name. So a capitalised word must come from the facts or from this list.
const COMMON = new Set(
  `a all an and another any anyone are as at back be bid bidder bidders bidding bids but can come congrats congratulations do does don't everyone excellent
  exciting eyes fair fantastic final folks for from going great have here here's higher highest hold how i i'm in is it it's join
  keep ladies gentlemen last late lead leader leads let's look lovely more my new next nice now of oh on once one open or
  our out quick ready still so sold someone strong superb that that's the there there's they this time to today top twice
  up us very wait we we're welcome well what what's who who's who'll will with wonderful wow yes you your`.split(/\s+/),
);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const whole = (text: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(text)}(?![\\p{L}\\p{N}])`, 'giu');
const firstWord = (name: string) => name.trim().split(/\s+/)[0] ?? '';
const plain = (word: string) => word.toLowerCase().replaceAll('’', "'");

/** Returns why the line is not allowed, or null if every number, name and claim matches the facts. */
export function problemWith(line: string, facts: Facts): string | null {
  const { kind, item, price, leader, others } = facts;
  if (line.length < 5 || line.length > 160 || /[\r\n<>{}[\]]|https?:|www\./i.test(line)) return 'wrong length or format';

  // Take the item and the leader out first: "Omega watch (1968)" and "Bot 7" contain numbers that are not prices.
  let rest = line.replace(whole(item), ' ');
  for (const code of item.match(/[\p{L}\p{N}-]+/gu) ?? []) {
    if (/\p{L}/u.test(code) && /\p{N}/u.test(code)) rest = rest.replace(whole(code), ' '); // a model such as "AE-1"
  }
  if (!leader) return 'there is no leader';
  let named = 0;
  const takeOut = (name: string) => {
    rest = rest.replace(whole(name), () => (named++, ' '));
  };
  takeOut(leader);
  const short = firstWord(leader);
  if (!others.some((o) => plain(firstWord(o)) === plain(short))) takeOut(short);
  if (named === 0) return 'the leader is missing';
  if (named > 1) return 'the leader is named twice';

  for (const other of others) {
    if (whole(firstWord(other)).test(rest)) return 'another person is named';
  }
  const known = new Set(`${item} ${leader}`.match(/\p{L}[\p{L}'’]*/gu)?.map(plain));
  for (const word of rest.match(/\p{L}[\p{L}'’]*/gu) ?? []) {
    if (/^\p{Lu}/u.test(word) && !COMMON.has(plain(word)) && !known.has(plain(word))) return `"${word}" may be an unknown name`;
  }

  // Every number left must be exactly the price, written as "$1,300".
  const amounts = rest.match(/\$?\s?\p{N}[\p{N}.,]*/gu) ?? [];
  for (const amount of amounts) {
    if (![usd(price), usd(price).replaceAll(',', '')].includes(amount.replace(/[.,]+$/, ''))) return `"${amount.trim()}" is not the price`;
  }
  // "$350k", "€" or "-$350" would change the meaning.
  if (/\p{N}[.,]?\p{L}|[€£¥₹%+]|[-−–]\s?\$|\p{N}\s?[-−–/]/u.test(rest)) return 'an amount is unclear';
  if (NUMBER_WORDS.test(rest)) return 'an amount or time is written in words';
  if (amounts.length === 0) return 'the price is missing';

  for (const [words, allowed] of CLAIMS) {
    if (words.test(rest) && !allowed.includes(kind)) return `"${words.exec(rest)![0]}" is not true now`;
  }
  // "Ben sold it" has the right name and price, but Ben is the buyer.
  const soldTo = new RegExp(`\\bsold to (${escape(leader)}|${escape(short)})(?![\\p{L}\\p{N}])`, 'iu');
  if (kind === 'sold' ? !soldTo.test(line) : MUST_SAY[kind] && !MUST_SAY[kind]!.test(rest.trim())) return 'the main news is missing';
  return null;
}
