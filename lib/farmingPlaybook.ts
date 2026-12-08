// Farming playbook: six concrete steps per protocol, generated from its own category,
// chains, TVL tier, age and top yield pools — never one generic text for every row.
// Financial assumption: a farm position is sized by TVL tier ($50-$250) and held long
// enough to cross more than one snapshot window. Clamp/fallback bounds: every step is
// 20-600 characters once the cost and time are appended; a missing top pool falls back to
// the protocol's main pool on its main chain.
import type { SnapshotProtocol, TopPool } from './types.ts';

/** A step as one string: its action, then its cost and time, within 20..600 characters. */
export function stepText(text: string, cost: string, time: string): string {
  let s = `${text} Cost: ${cost}. Time: ${time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** How much capital one farm position needs, from the protocol's own TVL tier. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols get a longer window. */
function holdDaysFor(ageDays: number | null): number {
  if (ageDays === null) return 30;
  if (ageDays < 180) return 60;
  if (ageDays < 365) return 45;
  return 30;
}

/** The category's one action, naming the protocol, its main chain and its top pool. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string, topPool: TopPool | null): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  const pool =
    topPool !== null
      ? ` its ${topPool.symbol} pool on ${topPool.chain} (${topPool.apy.toFixed(1)}% APY, $${Math.round(topPool.tvlUsd).toLocaleString('en-US')} TVL)`
      : '';
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) {
    return `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open${pool === '' ? '' : `, starting with${pool}`}.`;
  }
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm') || c.includes('farm')) {
    return `Provide $${capital} of liquidity to ${name} on ${chain} and keep the position open${pool === '' ? '' : `, starting with${pool}`}.`;
  }
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) {
    return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt${pool === '' ? '' : `, starting with${pool}`}.`;
  }
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('synthetic') || c.includes('options')) {
    return `Deposit $${capital} of USDC as margin on ${name} and open one small hedged trade on ${chain}.`;
  }
  if (c.includes('prediction')) return `Fund $${capital} and place one market position on ${name} on ${chain}.`;
  if (c.includes('curator') || c.includes('allocator') || c.includes('liquidity manager')) {
    return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares${pool === '' ? '' : `, starting with${pool}`}.`;
  }
  if (c.includes('stable') || c.includes('algo')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('rwa')) return `Mint $${capital} of the yield-bearing asset from ${name} on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`;
  if (c.includes('basis')) return `Deposit $${capital} into ${name}'s basis-trading vault on ${chain} and keep the position open.`;
  if (c.includes('launchpad')) return `Join ${name}'s next launch allocation on ${chain} with $${capital} and complete its tasks.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open${pool === '' ? '' : `, starting with${pool}`}.`;
}

/**
 * A protocol's six-step farm plan: wallet hygiene, the category action with its top pool,
 * a weekly qualifying action, the hold window, a claim-safety check, and a farm log.
 * Every step names the protocol, so no two rows share the same plan text.
 */
export function buildFarmSteps(
  p: SnapshotProtocol,
  ageDays: number | null,
  topPools: TopPool[],
  fees30d: number | null,
): string[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(ageDays);
  const topPool = topPools.length > 0 ? topPools[0]! : null;
  // The action happens where the top pool lives, so the step names one chain throughout.
  const actionChain = topPool !== null ? topPool.chain : chain;
  const action = actionFor(p, capital, actionChain, topPool);
  const feeNote =
    fees30d !== null && fees30d > 0
      ? ` It already earns real fees ($${Math.round(fees30d).toLocaleString('en-US')} in the last 30 days), so the position pays while you wait.`
      : '';
  const steps: Array<{ text: string; cost: string; time: string }> = [
    {
      text: `Use a fresh wallet that holds only the funds you plan to farm on ${p.name}, and keep its seed phrase offline.`,
      cost: 'under $3 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: `${action}${feeNote}`,
      cost: `$${capital} of capital and about $${capital >= 150 ? 8 : 4} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: `Make one qualifying action each week on ${p.name}, such as a deposit, a borrow, a swap or a vote on ${actionChain}.`,
      cost: 'about $2 of gas a week',
      time: '10 minutes a week',
    },
    {
      text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`,
      cost: `the $${capital} stays in the position`,
      time: `${hold} days`,
    },
    {
      text: `Before you withdraw, open ${p.name}'s own points or rewards page and claim only from the link it publishes.`,
      cost: 'no fee to check, and never pay to claim',
      time: '10 minutes',
    },
    {
      text: `Write the wallet, the dates and every transaction for ${p.name} in a farm log so you can repeat the position or unwind it.`,
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
  return steps.map((s) => stepText(s.text, s.cost, s.time));
}
