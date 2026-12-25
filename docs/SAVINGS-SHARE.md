# Savings-share pricing

An optional plan for cost reduction: instead of a fixed fee, Vigyl takes a share of **verified** savings.

## Only verified figures

- Savings come only from **bills**: a before bill and an after bill, per service, that the customer supplies
  (`source: "customer_supplied"`) or a cost export ([COST.md](COST.md)) the customer approved
  (`source: "customer_approved_export"`). Estimates, forecasts and lines marked `estimated` are refused.
- The calculation is shown line by line: every service in either bill, before minus after (a service that got more
  expensive counts against the saving). Saved is the sum; the fee is `floor(max(saved, 0) x share / 10000)`.
- The customer confirms the **exact figure** shown (`figure_cents`), not just "yes". A wrong figure confirms nothing.
- Only then is an invoice recorded (status `ready`). A disputed claim is never invoiced. A confirmed month is final.
- Invoices are sent by hand; nothing is charged from the billing server.

## The flow

1. The customer opts in by sending the share offered: `POST /savings/claims`
   `{ key, accept_share_bps, period: "2026-12", currency: "usd", source, before: { lines: [{ service, amount_cents }] }, after: { ... } }`.
   The answer is the claim: each line, the saving, the fee, and what to do next. Status `awaiting_confirmation`.
2. `GET /savings/claims/<id>` with `Authorization: Bearer <licence key>` shows it again. Another licence sees nothing.
3. `POST /savings/claims/<id>/confirm` `{ key, figure_cents }` (the saved figure shown), or
   `POST /savings/claims/<id>/dispute` `{ key }`.
4. The operator lists fees ready to invoice: `GET /savings/invoices` with `Authorization: Bearer <ADMIN_KEY>`.

## Setting

| Variable | Example | Meaning |
|---|---|---|
| `SAVINGS_SHARE_BPS` | `2000` | the share of verified savings, in basis points (1 to 5000). Unset: the plan and its routes do not exist |
