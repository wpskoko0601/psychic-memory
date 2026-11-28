---
title: Execution Layer · Interface Location (Not Implemented This Phase)
summary: "Documents the execution layer's reserved interface position. This phase does not implement any execution logic; only defines input/output field contracts so future integration won't require changes to stable upstream layers (portfolio/risk)."
---

# Execution Layer · Interface Location

> **Not implemented this phase.** This layer only reserves a position—no code, no actions.
> The sole purpose of this document is to define the contract upfront so that when execution is eventually plugged in, the upstream layers (portfolio & risk) don't need to be rewritten.

## Why Define This Now

Without a contract, future integration risks breaking stable upstream code: the order list from portfolio/risk might miss fields (e.g., `ref_price`, `signal_id`), forcing retroactive changes. Freezing the schema now makes this layer **pluggable**—only this layer gets written later, nothing upstream moves.

**Note: This describes a *position*, not a *todo*. No work is scheduled for this layer in the current phase.**

## Input: Order List from Portfolio & Risk Layer

Future input to this layer follows the table below. The current phase may have portfolio/risk emit this format, but it's used only for paper simulation—no external routing.

| Field | Meaning | Example | Notes |
| --- | --- | --- | --- |
| `signal_id` | Signal batch identifier | `SIG-20261012-001` | Trace back to originating list |
| `snapshot_version` | Data version tag | `20261012-183012` | Trace which data snapshot was used |
| `code` | Stock code (6-digit) | `600519` | A-share 6-digit code |
| `side` | Order direction | `buy` / `sell` | Only these two values |
| `shares` | Share quantity | `100` | Multiple of 100 (A-share round lot) |
| `ref_price` | Reference price | `1680.50` | Price at list generation, reference only |
| `reason` | One-line rationale | `Top 10 selected, within single-name cap` | For reconciliation & post-mortem |

Rules for *how* the list is built (selection, sizing) belong to **portfolio & risk**, not here.

## Output: Future Fill Record Fields

When real execution is connected, the fill records returned must contain at least these fields to **align 1:1** with the order list above:

| Field | Meaning | Why Required |
| --- | --- | --- |
| `signal_id` | Which order list | Otherwise can't map fill to originating list |
| `code` | Stock code | Basic reconciliation key |
| `side` | Direction | Basic reconciliation key |
| `filled_shares` | Actual filled qty | May be less than ordered (partial fill) |
| `filled_price` | Actual fill price | True cost & slippage calculation |
| `fee` | Commissions & fees | Main source of notional difference |
| `status` | Fill status | `filled` / `partial` / `cancelled` / `rejected` |
| `timestamp` | Fill time | Ordering & investigation |

Match rules (what counts as matched, mismatched, how to report) belong to **monitoring & reconciliation**, not here.

## Layer Boundaries

- Current phase: **no implementation**, no action items.
- Future enablement requires a dedicated phase to agree on *how to connect, who approves, whether manual review is needed*.
- Until then, this doc is just a **placeholder**—it does not turn into code on its own.

## How to Verify It's Just a Placeholder

Run `check_layout.py` (or `python qs.py verify`) at repo root; the "execution layer placeholder" check verifies that `src/quant/execution/` contains **only** `__init__.py` and this document.
Manual cross-check: `python qs.py help` shows the execution layer line as "reserved" not "available".
