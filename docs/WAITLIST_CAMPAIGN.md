# Vigyl v0.4.0 waitlist campaign

## Prerequisites before sending

**Do not send any of the emails until every box is checked.**

- [ ] The private billing server is deployed on Railway, with Stripe, SMTP and
  `LICENSE_KEY_SECRET` configured. Checkout has been tested end to end in
  Stripe test mode, then live, including delivery and activation of the licence.
- [ ] Pro and Team prices are set in Stripe and match the live pricing page at
  [pricing page URL]. Use the actual Pro price and discounted price in Email 2.
- [ ] The 40% off forever coupon exists in Stripe. The guide's CLI command is:

  ```bash
  stripe coupons create --percent-off=40 --duration=forever --id=WAITLIST40 --max-redemptions=500
  ```

  Create a promotion code for that coupon with the customer-facing code
  `WAITLIST40`, restricted to the intended Pro offer, and set its redemption
  deadline to [expiry date]. A Stripe coupon ID is not the code customers type
  at checkout; the promotion code is. Verify that the code applies the recurring
  discount at checkout and that the offer ends at the stated deadline or after
  the 500 redemptions, whichever comes first.
- [ ] The v0.4.0 npm packages are available and a real Android build has been
  tested. Include only verified Android download links: [Play Store link]
  (identify the testing track if applicable) and/or [APK link]. Remove any
  unavailable link line rather than promising a download that does not exist.
- [ ] The waitlist export is in hand, with consent to email each recipient.
  Suppress unsubscribed recipients and include a working [unsubscribe link]
  in every email.
- [ ] A real, working sender/reply-to address [sender address] is configured.
- [ ] All square-bracket placeholders have been replaced with verified details
  or, for unavailable download links, removed. Confirm [expiry date] falls
  after the last-call email on Day +6.

---

## Email 1 - Launch announcement

**Send day:** Day 0

**Subject:** Vigyl is live - your server, from your phone

**Body:**

Hey,

You signed up for Vigyl a while back. The v0.4.0 early beta is here.

Vigyl is a self-hosted daemon with a phone interface. Type a command in plain
English and follow its output. There are now seven cloud integrations, and you
can invite a teammate to connect to your daemon.

The free tier includes 100 commands a month by default and one device seat.
Pro and Team unlock unlimited commands.

Install Vigyl on your machine:

```bash
npm install -g @vigylx/cli
vigyl init
vigyl start
```

Then try the Android app on a trusted network or VPN. The app's connection is
not encrypted yet.

Google Play: [Play Store link]

Android APK: [APK link]

Plans: [pricing page URL]

Still an early beta. If you try it, I'd love to hear what works and what does not.

- Ankith

Unsubscribe: [unsubscribe link]

---

## Email 2 - Early-adopter offer

**Send day:** Day +3

**Subject:** 40% off Vigyl Pro forever - for the waitlist

**Body:**

Hey,

Quick note. Since you signed up early, you can get 40% off Vigyl Pro forever.

Normal price: [PRO PRICE]

Your price: [DISCOUNTED PRICE]

Promo code: WAITLIST40

Use it at: [pricing page URL]

The offer ends on [expiry date] or after 500 redemptions, whichever comes
first. The discount is recurring, not just for the first payment.

- Ankith

Unsubscribe: [unsubscribe link]

---

## Email 3 - Last call

**Send day:** Day +6 (only if the offer is still available)

**Subject:** Last call - Vigyl waitlist discount

**Body:**

Hey,

One last reminder: the WAITLIST40 promo code expires on [expiry date].

If you've been meaning to upgrade, this is the last chance to get 40% off
Vigyl Pro forever, while redemptions remain available.

[pricing page URL] - use WAITLIST40 at checkout.

If you have questions, reply to this email.

- Ankith

Unsubscribe: [unsubscribe link]

---

## After sending

- Track replies and answer questions from the real sender address.
- Track promotion code redemptions in Stripe; stop the campaign if the offer
  expires or reaches its redemption cap before the final email.
- Process unsubscribes before each send. Do not resend to unsubscribers.
