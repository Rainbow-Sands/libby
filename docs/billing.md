# DM access and billing

## Billing never stops a recording

A session that isn't recorded can never be recovered, so nothing about billing
refuses, stops or shortens a recording, and nothing about it refuses an upload,
creating a campaign (while billing is on) or linking one. If Libby can't read
the billing state at all, those go ahead too.

What billing pays for is Libby's AI: transcription, speaker detection, the
session ledger, recaps, titles, the world wiki and Ask Libby. For that a DM
needs one of:

- being a site admin;
- **free access** or **months of credit**, which admins give and take back on
  **Admin › Members** (every grant is kept in an audit trail), or which a
  player sponsors;
- a paid **subscription**, when billing is on;
- a free **trial** of `DM_TRIAL_SESSIONS` sessions (off when unset or `0`),
  counted across every campaign the DM runs. A session counts when Libby first
  processes it, not when it is recorded. A failed session doesn't count; when it
  is run again it takes a slot like any other session, or waits. Deleting a
  processed session doesn't give its slot back.

Players join through a DM's invite and need none of these.

### Sessions that wait

Without any of them, sessions are recorded and their audio saved as usual, and
then they **wait**:

- The session page and the campaign's session list say "Waiting", with the way
  to subscribe, renew or sponsor. Site admins also read why it waits, and that
  credit or free access from the Members page ends the wait. Libby's Discord message says so when the
  recording starts and again when it stops.
- Waiting is not a failure and has no end of its own, but the audio may: see
  `AUDIO_KEEP_DAYS` in [deployment.md](deployment.md#storage). It isn't
  listed on the failures page or its badge, and uses no trial session or credit.
- When billing becomes active, by any of the ways above, Libby starts on the
  waiting sessions by herself: in each campaign the oldest first, one at a
  time, since every recap and world page builds on the sessions before it. The
  worker also looks once a minute, so a missed webhook doesn't matter once the
  DM's access is recorded.
- If billing lapses while a session is being processed, the step in progress
  finishes and the next one waits, keeping what is done. A session on a trial
  slot goes on to its recap and its place in the world, even when the trial is
  used up or the subscription ends meanwhile. If it fails on the way, its slot
  is free again, and a retry takes one like any other session, or waits.
- Work on a session Libby has already finished, such as an admin's
  regeneration or new names for its voices, needs active billing, or a trial
  with sessions left (it uses none of them). Otherwise it waits as well, and
  the session keeps its old results until then. Names given on **Who's who**
  are always saved at once, and a recap still to be written uses them.
- What waits for a finished session never holds up another session that may go
  on. The world is still written in order, so a session it doesn't have yet
  does hold up the ones after it. The world page says which session that is.
- If the worker can't check billing, the work waits and is checked again
  within a minute.
- A session still waiting two hours after billing became active and its turn
  came shows on the failures page, because that means Libby isn't starting it.

Ask Libby is closed for the campaign meanwhile, except to site admins on the
web. Everything already written stays readable.

Libby never deletes a waiting session's audio by herself. A rule on the audio
bucket may, and then she can't write up what's missing. The DM or an admin can
delete the session, as any other. There is no limit on how much a DM
who never pays can store.

## Billing is off by default

Billing is on only when `PADDLE_API_KEY`, `PADDLE_CLIENT_TOKEN`,
`PADDLE_WEBHOOK_SECRET` and `PADDLE_PRICE_ID` are all set. Setting some but
not all of them stops the web app at startup.

With billing off, only admins and DMs an admin gave free access or credit
open campaigns; there is no trial, no session waits for billing, and no page shows a price,
a subscribe button, the account page or sponsorships. That is what a
self-hosted install wants.

`PADDLE_PRICE_ID` is also how the worker and the Discord bot know billing is on,
so give it to them as well as the web app (`docker-compose.yml` does), along with
`DM_TRIAL_SESSIONS`. The worker is what holds sessions back: without
`PADDLE_PRICE_ID` it processes every session, paid for or not. The bot's messages
answer from them.

Migration `0051_dm_subscriptions` gave every DM who existed before billing
(and everyone an admin had set to active) free access for good, recorded in
the audit trail as grandfathered. Free access includes opening campaigns, so
an existing DM who wasn't set to active can now open more, even with billing
off.

## Before turning billing on

Do these two first, or players are promised a recap whose audio may be gone by the
time someone pays:

1. Deploy this version or a later one to the bot, the worker and the web app. From
   it on, `/start` and `/stop` name the days that audio is kept.
2. Set `AUDIO_KEEP_DAYS=30`, matching the rule on the audio bucket, for the bot,
   the worker and the web app. See
   [deployment.md](deployment.md#storage) and step 1 of
   [Setting up Paddle](#setting-up-paddle).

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
  while Paddle retries for 7 days; then Paddle cancels it and new sessions
  wait.

## Setting up Paddle

Set it up in the Paddle **sandbox** first
([sign up](https://sandbox-vendors.paddle.com/signup); no verification
needed), then repeat in the live account with `PADDLE_ENVIRONMENT=production`.
Libby refuses to start if the key or token doesn't match the environment.

1. **Audio bucket.** Before turning billing on, check whether the audio bucket has
   a lifecycle expiration rule. Sessions can wait for a subscription for months,
   and an expired recording is gone for good. Either remove the rule, or keep one
   of 30 days or more and set `AUDIO_KEEP_DAYS` to the same number, so that Libby
   says how long she keeps the audio and reminds the channel a week before.
2. **Product and prices.** In **Catalog › Products**, create a product "Libby
   DM" with the standard digital goods tax category, and add two prices
   (exclusive of tax):
   - a **recurring** price, **CAD 10.00** monthly, no trial. Its id (`pri_…`)
     is `PADDLE_PRICE_ID`;
   - a **one-time** price, **CAD 10.00**, named "One month, sponsored", with
     quantity 1 to 12. Its id is `PADDLE_SPONSOR_PRICE_ID` (unset turns
     sponsorships off). Libby logs a warning if the two prices differ.
3. **Default payment link.** In **Checkout › Checkout settings**, set it to a
   page on Libby's domain, such as `https://<your domain>/run-a-game`.
4. **Domain approval (live only).** In **My account › Settings › Website
   approval**, have Libby's domain approved. The sandbox works on any domain,
   `localhost` included.
5. **API key.** In **Developer tools › Authentication**, create a key with
   prices (read), transactions (read), subscriptions (read and write),
   customers (read) and customer portal sessions (write). It is
   `PADDLE_API_KEY`.
6. **Client-side token.** On the same page, create one. It is
   `PADDLE_CLIENT_TOKEN`; it is safe to show in the browser.
7. **Webhook.** In **Developer tools › Notifications**, add a destination
   `<ORIGIN>/billing/webhook` with `subscription.created`,
   `subscription.updated`, `subscription.canceled`, `subscription.past_due`
   and `transaction.completed`. Its secret key is `PADDLE_WEBHOOK_SECRET`.
8. **7-day grace.** In **Retain › Payment recovery**, set the recovery window
   to 7 days and the status after it to **Canceled**.
9. The **customer portal** needs no setup. A refund doesn't take back
   sponsored months, so an admin takes them back on the Members page.

Paddle can't reach `localhost`, so to receive sandbox webhooks locally, expose
the dev server with a tunnel and point the destination at it. **Developer
tools › Simulations** sends test events.
