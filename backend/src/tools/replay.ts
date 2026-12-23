// Works out an auction's result again from the saved bids, to check the real bid engine.
// It must stay independent: do NOT import anything from ../bidding here.

export type Choice = { bidderId: string; amount: number; kind: 'manual' | 'max' };
export type ReplayResult = { price: number | null; leaderId: string | null; problems: string[] };

/** `steps` is the plain setting text, such as "0:50,1000:100" (dollars). Amounts are cents. */
export function replay(startingPrice: number, steps: string, choices: Choice[]): ReplayResult {
  const table = steps.split(',').map((row) => row.split(':').map((n) => Number(n) * 100) as [number, number]);
  const stepAt = (price: number) => {
    let step = 0;
    for (const [from, size] of table) if (price >= from) step = size;
    return step;
  };

  // The most each person will pay, in the order they first reached that amount.
  let limits: { bidderId: string; limit: number }[] = [];
  const highestOwnBid = new Map<string, number>();
  const problems: string[] = [];
  let price: number | null = null;
  let leaderId: string | null = null;

  choices.forEach(({ bidderId, amount, kind }, i) => {
    const raisingOwnMax = kind === 'max' && leaderId === bidderId;
    const lowest = price === null ? startingPrice : raisingOwnMax ? price : price + stepAt(price);
    if (amount < lowest) problems.push(`choice ${i + 1}: ${amount} was accepted, but the lowest allowed was ${lowest}`);

    if (kind === 'manual') highestOwnBid.set(bidderId, Math.max(amount, highestOwnBid.get(bidderId) ?? 0));
    const mine = limits.find((l) => l.bidderId === bidderId);
    if (!mine || amount > mine.limit) {
      limits = limits.filter((l) => l !== mine);
      limits.push({ bidderId, limit: amount });
    }

    // Find the two highest limits. ">" and not ">=": with equal limits the earlier one stays on top.
    let top = limits[0]!;
    for (const l of limits) if (l.limit > top.limit) top = l;
    let second = 0;
    for (const l of limits) if (l !== top && l.limit > second) second = l.limit;

    const pushed = second === 0 ? startingPrice : Math.min(top.limit, second + stepAt(second));
    price = Math.max(pushed, highestOwnBid.get(top.bidderId) ?? 0);
    leaderId = top.bidderId;
  });
  return { price, leaderId, problems };
}
