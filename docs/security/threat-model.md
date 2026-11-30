# Threat model: the Up personal access token

- **Status:** draft, for M2
- **Date:** 2026-11-23
- **Roadmap item:** M2, "Threat model doc"
- **Covers:** the Up API client (`src/api/up/`) and token storage (`src/security/tokenStore.ts`).
  Screens, onboarding, sync and the local database don't exist yet. Where this document mentions
  them, it says so.

Upshot is unofficial. It isn't affiliated with Up or Bendigo and Adelaide Bank. Everything below
about Up's API comes from Up's public API reference at
[developer.up.com.au](https://developer.up.com.au). Where that reference doesn't say something, this
document says so too.

## What we're protecting

1. **The user's personal access token.** Up's tokens have no scopes. The reference describes no
   read-only or limited token, so every token can call every endpoint listed below.
2. **The banking data the token can read.** This means balances and every transaction, and with
   them merchant names, notes, messages, card number suffixes, receipts, and on 2Up accounts the
   other person's name.
3. **The integrity of the user's Up data,** meaning categories and tags, and **where their
   transaction events go**, meaning webhooks.

There's no Upshot server, account or database of users. Nothing is stored centrally, so there's
nothing central to breach.

## What a leaked token allows

Checked against the endpoints in Up's API reference (base URL `https://api.up.com.au/api/v1`):

| Someone with the token can… | Endpoints | Impact |
|---|---|---|
| Confirm it works and get the customer's ID | `GET /util/ping` | Confirms the token is live |
| Read every account and its balance | `GET /accounts`, `GET /accounts/{id}` | Full view of balances, Savers, 2Up and home loan accounts |
| Read every transaction, in every account | `GET /transactions`, `GET /transactions/{id}`, `GET /accounts/{accountId}/transactions` | The person's complete spending history, including descriptions, amounts, notes, messages, card suffixes, Round Ups, and on 2Up accounts who made each purchase (`performingCustomer`) |
| Download receipts | `GET /attachments`, `GET /attachments/{id}` (each returns a temporary `fileURL`) | Uploaded receipts, which can show addresses and itemised purchases |
| Read and change categories | `GET /categories`, `PATCH /transactions/{transactionId}/relationships/category` | Re-categorise any categorisable transaction, which quietly changes Up's own insights |
| Read, add and remove tags | `GET /tags`, `POST` and `DELETE /transactions/{transactionId}/relationships/tags` | Add or remove up to 6 tags per transaction |
| **Send future transactions somewhere else** | `POST /webhooks` | Registers any HTTP or HTTPS URL (up to 300 characters, and up to 10 webhooks per customer). From then on, Up `POST`s a `TRANSACTION_CREATED`, `TRANSACTION_SETTLED` or `TRANSACTION_DELETED` event to that URL for every transaction. Each event carries the transaction's ID and a link the attacker can follow with the token. This is the most serious risk, because it keeps running unseen. |
| Manage webhooks | `GET /webhooks`, `GET /webhooks/{id}`, `DELETE /webhooks/{id}`, `POST /webhooks/{webhookId}/ping`, `GET /webhooks/{webhookId}/logs` | List and delete the user's own webhooks, and read delivery logs, which include the event bodies |

What it **can't** do: the reference has no endpoint for payments, transfers, payees, cards or
account settings, so a token can't move money or change how the account works.

Things the reference doesn't say, so we assume the worst:

- **Whether webhooks keep working after the token that created them is revoked.** Assume they may.
  Revoking the token stops the attacker reading data with it, but a webhook they created might keep
  sending events. Those events hold only IDs and links, which are useless without a working token.
  Even so, the user should check for webhooks they don't recognise.
- **Rate limits.** The reference names an `X-RateLimit-Remaining` header and the `429` status, but
  no numbers, and doesn't mention `Retry-After`.

What Up's developer site says about tokens (in its getting-started section, not the endpoint
reference): the user chooses how long a token lasts when they create it. Only one token can be active at a time, so generating a new one expires the old one. It can be
revoked in the Up app. It's meant for the user's own access and mustn't be shared with other
parties.

## Who might attack, and how

| # | Attacker | How the token or data could leak |
|---|---|---|
| A1 | Someone holding the unlocked phone for a moment (a partner, a friend, a thief who saw the passcode) | Opening Upshot and reading data, or getting the token out |
| A2 | A thief with a locked phone | Reading storage at rest |
| A3 | Another app on the same phone, or malware | Reading Upshot's storage, the clipboard or the screen |
| A4 | Someone on the network: public Wi-Fi, a hostile proxy, or a root certificate installed on the device | Reading or changing traffic, or redirecting it |
| A5 | A tampered or broken API response | A crafted `links.next`, a redirect, or a body that echoes the token, any of which could send the token elsewhere or leak it into an error |
| A6 | Backups and moving to a new phone | iCloud or Google backups, or device-to-device transfer carrying the token across |
| A7 | Logs, crash reports and bug reports | The token or data ending up in text someone shares |
| A8 | A compromised dependency or update | Malicious code in an npm package or an app update reading the token once it's unlocked |
| A9 | A mistake in Upshot's own code | A bug that sends the token or data somewhere it shouldn't go |

## How Upshot limits each risk

### Built in M2 so far (this change)

| Risk | What Upshot does | Where |
|---|---|---|
| Token read from storage at rest (A2, A3) | The token is kept only in the iOS Keychain or Android Keystore, through `expo-secure-store`, with `requireAuthentication: true`, so every read needs Face ID or a fingerprint. On iOS this is `biometryCurrentSet`; on Android, a Keystore key that needs `BIOMETRIC_STRONG` authentication. | `src/security/tokenStore.ts` |
| Token used on a locked phone (A2) | `WHEN_UNLOCKED_THIS_DEVICE_ONLY`: on iOS the item can't be read while the phone is locked | `tokenStore.ts` |
| Token carried to another device (A6) | `WHEN_UNLOCKED_THIS_DEVICE_ONLY` means the iOS item never moves to another device: it can sit in an encrypted backup, but only restores onto the same phone. On Android, the `expo-secure-store` config plugin adds Auto Backup rules meant to exclude its storage (its `configureAndroidBackup` option, on by default). Those rules haven't been checked on a device, and they name the file `SecureStore` where Android's own examples include `.xml`, so they may not match. Either way, only ciphertext could be backed up: the Android Keystore key that decrypts it never leaves the device, and on a restored phone expo-secure-store drops entries it has no key for, so the token reads as not found. | `tokenStore.ts`, `app.json` |
| A device without biometrics | Saving fails with `biometrics-unavailable`. The token is **never** stored without biometrics, and there's no fallback to weaker storage. | `tokenStore.ts` |
| Biometrics change, for example a new fingerprint added by someone else (A1) | The OS invalidates the stored token. Upshot notices (a non-secret "token saved" marker is still there, but the token can't be read), deletes what's left and returns `needs-reconnect`. It never crashes, and never falls back to anything weaker. | `tokenStore.ts` |
| Token sent to the wrong host (A4, A5, A9) | Before every request, the client checks the URL starts with `https://api.up.com.au/api/v1/` and contains nothing but printable ASCII (no spaces, control characters or non-ASCII characters), and no backslashes, `#fragment` or dot segments (`.`, `..`, or their percent-encoded forms), so its path can't resolve outside `/api/v1/`. Account IDs of `.` or `..` are refused too. A `links.next` that fails this check is refused before any request is made. The client asks `fetch` not to follow redirects, and refuses any response that says it came from somewhere else. | `src/api/up/urls.ts`, `client.ts`, `http.ts` |
| Pagination that never ends (A5) | The client stops with an error on a repeated `next` link, including one spelt differently with percent-escapes (`%5b`, `%5B` or a plain `[`; `%41` for `A`), and after 10,000 pages. It stops by throwing, so a partial list can never pass for a complete one. | `client.ts` |
| Token leaking into errors or logs (A5, A7) | No error the client throws contains the token: messages are fixed text; anything from Up (an error's title or detail) has the token removed, however it is spelt (plain, or with any mix of upper- or lower-case percent-escapes), and is shortened; errors from `fetch` are dropped rather than attached, because they can carry the request and its headers. The token lives only in a closure, not as a property of the client, so logging the client shows nothing. Token storage returns fixed reasons and never passes on native error text. Unit tests and property-based tests check all of this against hostile input. | `src/api/up/errors.ts`, `http.ts`, `client.ts` |
| Personal data leaking into errors (A7) | Errors about a malformed response name the field that was wrong, never its value | `src/api/up/validate.ts` |
| Hammering Up, or being stalled by it (A5) | Each attempt has a 15-second timeout, covering the body as well as the response. Retries are capped at 4 attempts. `Retry-After` is honoured in all three HTTP date formats as well as seconds, and a wait of more than 60 seconds is reported rather than waited out. Options that would switch a limit off (`undefined` falls back to the default; `NaN`, `Infinity` or out-of-range values are refused when the client is created) can't. | `http.ts`, `client.ts` |
| A biometric read racing a save (A9) | Token storage runs one operation at a time, so a read can never land between a save deleting the old token and writing the new one, and mistake that gap for an invalidated token. | `tokenStore.ts` |
| Changing the user's data by mistake (A9) | The client only ever sends `GET` requests. It has no code to change categories, tags or webhooks. | `http.ts` |
| Data collected by Upshot (A7, A9) | There's no Upshot server, no analytics, no crash reporting and no logging of API traffic | Project decision 6 in the roadmap |

### Planned, not built yet

These are roadmap items. Until they're done, the risks they cover stay open.

- **App lock, a blurred app-switcher preview and screenshot blocking** on sensitive screens (M2), for
  A1 and A3.
- **Clearing the clipboard after the token is pasted** (M2, token entry), for A3.
- **Disconnect** (M2): forget the token, wipe local data, and link to where the token can be revoked.
- **An encrypted local database excluded from backups** (M3), for A2 and A6.
- **A webhook audit screen** that lists webhooks and flags ones the user doesn't recognise (M5).

## What the user can do

- **Revoke the token** in the Up app: Data sharing, then Personal Access Token, then revoke the
  existing token. Generating a new token also expires the old one, because only one can be active.
- **Choose a short lifetime** when creating the token.
- **Check for webhooks you don't recognise** after a suspected leak. Upshot doesn't show them yet
  (that's the M5 audit screen). Until then, `GET /webhooks` with a new token lists them, and
  `DELETE /webhooks/{id}` removes one.
- **Keep a passcode and biometrics on the phone**, keep the OS up to date, and don't use Upshot on a
  jailbroken or rooted phone.
- **Never paste the token anywhere else.** That includes issues and bug reports (see
  [SECURITY.md](../../SECURITY.md)).

## Risks that remain

- **An unlocked token is in memory.** After Face ID or a fingerprint, the token sits in the
  JavaScript heap while the app runs. A jailbroken or rooted phone, or a debugger, could read it, and
  so could malicious code from a compromised dependency or update (A8). The app can't defend against
  that, beyond keeping dependencies few and reviewed.
- **Every token can write.** Because Up has no read-only tokens, any leak also allows category and
  tag changes and webhook creation, even though Upshot itself only reads.
- **Webhooks may outlive a revoked token** (see above). Up's reference doesn't say.
- **No certificate pinning.** The client trusts the platform's TLS and certificate store. A root
  certificate installed on the device (by a workplace, say, or by the user being tricked) would let
  that party read traffic, token included. Pinning would close this, but could break the app
  whenever Up rotates certificates. That's a decision for later.
- **Redirects are only partly controlled.** The client asks `fetch` not to follow redirects, but
  React Native's `fetch` may ignore that. If Up's API ever answered with a redirect to another host,
  the platform might send the request there, and Upshot would only refuse the response afterwards.
  Up's API doesn't redirect, so this needs an attacker who can already change Up's responses (A4).
  Where `fetch` does refuse a redirect, it fails like a dropped connection, so the client retries
  it and then reports a network error.
- **iOS invalidation hasn't been seen on a real device.** The code expects an invalidated item to
  read as "not found", which is what expo-secure-store's iOS code returns for
  `errSecItemNotFound`. If iOS answers with a different error, such as `errSecAuthFailed`, Upshot
  would report `auth-failed` each time rather than `needs-reconnect`, and the user would have to
  disconnect by hand. This needs checking on a real iPhone by changing the enrolled Face ID.
- **Simulators and emulators don't enforce biometrics.** Expo's docs note that reading a secret
  doesn't require authentication on them, so they aren't a test of this protection. Use a real
  device.
- **The token can outlive an uninstall on iOS.** Keychain items may survive deleting and
  reinstalling the app. Expo's docs say this isn't guaranteed either way. Whether a fresh install
  should wipe an old token hasn't been decided.
- **Cancelling the biometric prompt while saving removes the old token.** Saving deletes any
  previous token first, which is needed for an invalidated iOS item, so a cancelled save leaves the
  user disconnected. Up only allows one live token, so the old one is normally no use by then anyway.
- **A biometric prompt that never finishes holds up the token store.** Storage runs one operation
  at a time (see above), so if the OS never answers a prompt, a later `has()` or `clear()` waits
  behind it. Neither platform should leave a prompt unanswered, but this hasn't been tested on a
  device.
- **`has()` says no while the phone is locked.** The "token saved" marker is only readable while
  the phone is unlocked, and errors count as "no". Code that runs in the background mustn't take
  that as "never connected".
- **The timeout is per attempt, not per call.** With the defaults, one call can take a few minutes
  in the worst case: 4 attempts of up to 15 seconds each, plus backoff, plus up to three
  `Retry-After` waits of up to 60 seconds. A caller that needs an overall deadline should pass an
  `AbortSignal`.
- **Reordered query parameters defeat the loop check.** A server that kept reordering the same
  page's query string would be stopped by the 10,000-page limit, not the loop check.
- **Up's rate limits aren't published.** The retry limits are guesses, and may need tuning once real
  traffic is seen.
- **The planned protections above aren't built yet.** Until they are, someone holding an unlocked
  phone with Upshot open can see whatever is on screen.
