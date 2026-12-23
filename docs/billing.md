# DM access and billing

## Who can run a campaign

A DM needs one of the following to open a campaign, and while billing is on,
also to record with `/start`, upload audio or use Ask Libby:

- being a site admin;
- **free access** or **months of credit**, which admins give and take back on
  **Admin › Members** (every grant is kept in an audit trail);
- a paid **subscription**, when billing is on;
- a free **trial** of `DM_TRIAL_SESSIONS` sessions (off when unset or `0`),
  counted across every campaign the DM runs. A failed session doesn't count,
  and deleting a session doesn't give its slot back.

Players join through a DM's invite and need none of these. When a DM has none
left, their campaigns are **paused**: everything stays readable, but
`/start`, uploads and Ask Libby wait until the DM has access again. Sessions
already recorded still finish processing.

## Billing is off by default

Billing is on only when `PADDLE_API_KEY`, `PADDLE_CLIENT_TOKEN`,
`PADDLE_WEBHOOK_SECRET` and `PADDLE_PRICE_ID` are all set. Setting some but
not all of them stops the web app at startup.

With billing off, only admins and DMs an admin gave free access or credit
open campaigns; there is no trial, no campaign pauses, and no page shows a price,
a subscribe button, the account page or sponsorships. That is what a
self-hosted install wants.

`PADDLE_PRICE_ID` is also how the Discord bot knows billing is on, so give it
to the bot as well as the web app (`docker-compose.yml` does), along with
`DM_TRIAL_SESSIONS`. `/start`, Ask Libby and `/link-campaign` answer from them.

Migration `0051_dm_subscriptions` gave every DM who existed before billing
(and everyone an admin had set to active) free access for good, recorded in
the audit trail as grandfathered. Free access includes opening campaigns, so
an existing DM who wasn't set to active can now open more, even with billing
off.

## How Paddle billing works

[Paddle Billing](https://developer.paddle.com) is the merchant of record: it
charges, works out and remits sales tax, and shows the tax at checkout. Libby
shows prices before tax.

- **Subscribe** and **sponsor** open Paddle's checkout overlay (Paddle.js) on
  Libby's own page. A sponsorship is a one-time payment for months of credit.
- **Manage subscription** on the account page opens Paddle's customer portal.
- **Webhooks** keep each DM's subscription in step. Libby checks the
  `Paddle-Signature` header and handles each event once.
- **Credit** stacks on a paid subscription: Libby moves the subscription's
  next charge (`next_billed_at`, with `do_not_bill`) to when the credit ends,
  so nobody pays twice for the same month. A DM who subscribes while holding
  credit pays for the first month at checkout, and that month starts when the
  credit runs out.
- A failed renewal makes the subscription past due. The DM keeps running games
  while Paddle retries for 7 days; then Paddle cancels it and the DM's
  campaigns pause.

## Setting up Paddle

Set it up in the Paddle **sandbox** first
([sign up](https://sandbox-vendors.paddle.com/signup); no verification
needed), then repeat in the live account with `PADDLE_ENVIRONMENT=production`.
Libby refuses to start if the key or token doesn't match the environment.

1. **Product and prices.** In **Catalog › Products**, create a product "Libby
   DM" with the standard digital goods tax category, and add two prices
   (exclusive of tax):
   - a **recurring** price, **CAD 10.00** monthly, no trial. Its id (`pri_…`)
     is `PADDLE_PRICE_ID`;
   - a **one-time** price, **CAD 10.00**, named "One month, sponsored", with
     quantity 1 to 12. Its id is `PADDLE_SPONSOR_PRICE_ID` (unset turns
     sponsorships off). Libby logs a warning if the two prices differ.
2. **Default payment link.** In **Checkout › Checkout settings**, set it to a
   page on Libby's domain, such as `https://<your domain>/run-a-game`.
3. **Domain approval (live only).** In **My account › Settings › Website
   approval**, have Libby's domain approved. The sandbox works on any domain,
   `localhost` included.
4. **API key.** In **Developer tools › Authentication**, create a key with
   prices (read), transactions (read), subscriptions (read and write),
   customers (read) and customer portal sessions (write). It is
   `PADDLE_API_KEY`.
5. **Client-side token.** On the same page, create one. It is
   `PADDLE_CLIENT_TOKEN`; it is safe to show in the browser.
6. **Webhook.** In **Developer tools › Notifications**, add a destination
   `<ORIGIN>/billing/webhook` with `subscription.created`,
   `subscription.updated`, `subscription.canceled`, `subscription.past_due`
   and `transaction.completed`. Its secret key is `PADDLE_WEBHOOK_SECRET`.
7. **7-day grace.** In **Retain › Payment recovery**, set the recovery window
   to 7 days and the status after it to **Canceled**.
8. The **customer portal** needs no setup. A refund doesn't take back
   sponsored months, so an admin takes them back on the Members page.

Paddle can't reach `localhost`, so to receive sandbox webhooks locally, expose
the dev server with a tunnel and point the destination at it. **Developer
tools › Simulations** sends test events.
