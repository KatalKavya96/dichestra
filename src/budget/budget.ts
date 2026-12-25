/** The part that all agents together may start with. The rest is for reviews and fixes. */
export const FOR_AGENTS = 0.7;
/** Less than this gets nothing done, and would only be wasted. */
const LEAST_FOR_AGENT = 0.05;

/** Where the money of a goal stands, in US dollars. */
export interface BudgetState {
  limit: number;
  spent: number;
  /** Set aside for work that is still going on. */
  held: number;
}

/** What was set aside for one piece of work. */
export interface Hold {
  readonly usd: number;
  /** Replaces the estimate with what it really cost. Only the first time counts. */
  settle(usd: number): void;
}

export class BudgetSpent extends Error {
  constructor({ limit, spent, held }: BudgetState) {
    const waiting = held > 0 ? `, and ${dollars(held)} is set aside for work in progress` : "";
    super(
      `The budget of ${dollars(limit)} does not allow more: ${dollars(spent)} is spent${waiting}`,
    );
  }
}

/**
 * Keeps a goal within its budget. Adding up costs afterwards would not do: agents work at
 * the same time, and each would see money that the others are about to spend. So everyone
 * sets money aside first. That is one step without waiting in between, and Node runs one
 * step at a time, so two can never get the same dollar.
 */
export class Budget {
  private spent = 0;
  private held = 0;

  constructor(
    readonly limit: number,
    private readonly onChange: (state: BudgetState) => void = () => {},
  ) {}

  get state(): BudgetState {
    return { limit: this.limit, spent: this.spent, held: this.held };
  }

  get available(): number {
    return Math.max(0, this.limit - this.spent - this.held);
  }

  /** Sets aside exactly this much, or throws. */
  hold(usd: number): Hold {
    // The difference can be off by a tiny fraction of a cent.
    if (!(usd <= this.available + 1e-9)) throw new BudgetSpent(this.state);
    this.held += usd;
    this.onChange(this.state);
    let open = true;
    return {
      usd,
      settle: (cost) => {
        if (!open) return;
        open = false;
        this.held = Math.max(0, this.held - usd);
        this.spent += cost;
        this.onChange(this.state);
      },
    };
  }

  /** An equal share for each of several agents that start together. All or nothing. */
  shares(count: number, part = FOR_AGENTS): Hold[] {
    const each = (this.available * part) / count;
    if (each < LEAST_FOR_AGENT) throw new BudgetSpent(this.state);
    return Array.from({ length: count }, () => this.hold(each));
  }

  /** For one more agent. Half of what is left, so that others still get something. */
  half(): Hold {
    return this.part(1 / 2);
  }

  /** A part of what is left, if that is enough to get something done. */
  part(share: number): Hold {
    const usd = this.available * share;
    if (usd < LEAST_FOR_AGENT) throw new BudgetSpent(this.state);
    return this.hold(usd);
  }
}

export const dollars = (usd: number) => `$${usd.toFixed(usd > 0 && usd < 0.1 ? 4 : 2)}`;
