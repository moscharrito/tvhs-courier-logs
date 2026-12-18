# Submitting the driver app

Ticket 7.6. Written before the first build rather than after the first
rejection, because the thing most likely to decide that review is a paragraph
somebody types into a text box at the end of a long day.

**The iOS half has started.** A Mac arrived on 6 December 2026, an Apple
Developer account exists, and two builds have been uploaded that day: build 1
was refused by Apple's upload check with ITMS-90683, and **build 2 was
delivered successfully**. Nothing has been submitted for review yet, and
several items below are still blocked on things that are not code.

**The steps below were written before those two uploads**, as a runbook for a
machine that had not built anything. Most of them still read correctly; where
a build has since settled a question the step used to leave open, the step
says so. Treat the dated notes as the authority and the surrounding prose as
the reasoning behind it. The Android side is unchanged by any of this, and
nothing on the Windows machine can build for iOS.

---

## What I cannot do, and you can

| | |
|---|---|
| **Apple Developer Program** | 99 USD a year. Needs a D-U-N-S number for an organisation account, which takes days to a couple of weeks if Izy does not have one. Get this started first: it is the longest lead time in the list. |
| **Google Play Console** | 25 USD, once. Google requires most new personal accounts to run a closed test before production; an **organisation** account is the one to open. |
| **Building** | iOS needs macOS, and there is now a Mac. EAS Build does it in the cloud anyway, which is why `eas.json` is here and why building through EAS is still the recommendation: see *Step 4. Build*. |
| **Screenshots at Apple's sizes** | Needs the iOS simulator, so the Mac, and a real phone for the two screens a simulator has no camera for. See *Step 8*. |
| **The server the app points at** | A reviewer in California must be able to sign in. See below: this is the item most likely to fail the review. |

---

## The background location justification

Apple asks, in App Store Connect, why the app needs `UIBackgroundModes:
location`. This is the answer to paste. It is written to be read by somebody
who has forty of these to get through.

> Izy Global Services is a contracted medical courier for University Health in
> San Antonio, Texas. Drivers carry prescription medication, including
> controlled substances, from hospital pharmacies to patients at home under
> deadlines set by that contract: two hours for an urgent delivery, one hour
> from collection.
>
> Dispatch must be able to see where a driver is while they are working, in
> order to tell whether a delivery is going to make its deadline and to
> reassign it to another driver if it is not. A driver is holding a package
> and driving; they cannot keep the app in the foreground, and a position that
> stops updating when the screen locks is a position that is wrong exactly
> when it matters.
>
> Location is collected **only while the driver is on shift.** The driver
> starts a shift explicitly in the app and ends it explicitly. Outside that
> window the app sends nothing, and the server refuses anything sent outside
> it. The app displays its tracking state in plain words at all times, and on
> Android runs a visible foreground-service notification for the duration.
>
> Location is not used for advertising, analytics, or any purpose other than
> dispatching the driver's own deliveries.

**Why this is the likeliest rejection.** Background location is reviewed
closely and rejections for it are common. Two things reduce the odds, and both
are already true of the app rather than claims in a form: the permission is
requested when the driver goes on shift rather than at launch, and the
tracking state is on screen whenever the app is open.

If it is rejected, the resubmission is the same text plus a screen recording
of the shift being started and the banner changing. Budget for that round.

---

## Google gates background location on EVERY track, closed tests included

Checked 15 October 2026, because the plan was to publish to Play while Apple
enrolment finished and this decides whether that is a week or a month.

`app.json` requests `ACCESS_BACKGROUND_LOCATION`. Google's own page on the
permission instructs developers who do not need it to remove it "for all APKs
across all tracks (including closed and open tracks)" — naming closed tracks
explicitly. So the **permission declaration has to be on file before a closed
test, not just before production.** There is no quick internal Play track that
skips it for an app that requests this permission.

What the declaration needs beyond the text already written above for Apple:

- Google asks for a **screen recording** showing the in-app disclosure, the
  permission prompt, and the feature working. The prompt appears when the
  driver goes on shift, which is the thing worth filming.
- The in-app disclosure must appear **before** the system prompt and must say
  who collects the data and why. The shift screen does this; confirm the
  wording matches the declaration before filing, because a mismatch between
  the two is a documented rejection reason.

**A separate deadline, close enough to matter.** Google is making a precise
location (`ACCESS_FINE_LOCATION`) declaration mandatory from **28 October
2026** for apps targeting **API level 37 or later**. This app targets 36, so
it is not caught today — but that is four days before go-live, and an Expo SDK
bump that moves targetSdk to 37 would walk into it. Check the Policy Deadlines
page in the Console before any SDK upgrade.

**Therefore the Play Store is not the way to get the app onto 18 phones for
testing.** The `preview` profile in `eas.json` is already internal
distribution pointing at production: it installs by link or QR code with no
Console, no review and no declaration. Play runs in parallel on its own clock.

## The reviewer has to be able to sign in

**This is the item most likely to waste a cycle, and it is not about
location.**

A reviewer runs the app on a device in California. If the build points at
`127.0.0.1`, or at a server on a private network, or at one that is only up
during business hours, they tap Sign in, nothing answers, and the app is
rejected as broken.

Three things have to be true before the first submission:

1. **A reachable server over HTTPS.** `eas.json` carries
   `EXPO_PUBLIC_API_URL` per profile, and both release profiles say
   `https://logs.izyglobalservices.com`, which is live and answering.
   `src/lib/apiUrl.cjs` **refuses the build** if a release profile is left
   unset, points at localhost, or uses plain HTTP. (Both profiles used to say
   `REPLACE-ME.example.com` so the placeholder could not ship by accident;
   that is no longer the state, and the guard is what still enforces it.)
2. **A demo account, supplied in App Store Connect.** A courier account on a
   project with a run on it. Apple requires the credentials; Google asks for
   them when a login wall exists.
3. **Work on the demo account's board.** An app that signs in to an empty
   screen reads as broken. Seed the demo project with a few stops, the way
   `npm run rehearse:two -w server` does.

**The demo account is a real account on a real server.** It must not have any
University Health data on it, real or sampled. `docs/day-rehearsal.md` and the
rehearsal scripts already generate invented names and addresses; use those.

---

## What the app collects, in the terms both stores ask

Apple calls these privacy nutrition labels; Google calls it the Data Safety
form. They must match what the app does, and what the app does is in the
code: `modules/uh/tracking.ts` and `core/onboarding/routes.ts`.

| Data | Collected | Linked to the user | Used for tracking | Why |
|---|---|---|---|---|
| Precise location | Yes | Yes | **No** | Dispatch, while on shift only |
| Name | Yes | Yes | No | The driver's own account and their signature on a handover |
| Email | Yes | Yes | No | Sign-in identity |
| Phone | Yes | Yes | No | Dispatch calls drivers |
| **Photos** | **Yes** | **Yes** | **No** | The signed courier form on every controlled handover; a patient's identification where the pharmacy marked the order ID Required; an optional doorstep photograph |
| Other user content | Yes | Yes | No | Historic signature strokes, captured before the move to paper forms |

**"Used for tracking" is No on every row, Photos included, and that answer has
to stay No.** In both stores
it means following a user across other companies' apps and websites for
advertising. Nothing here does that, there is no third-party SDK in the app,
and adding an analytics library later would change this answer and the
submission with it.

**PHOTOS IS WHERE PATIENT DATA ENTERS THIS TABLE, AND IT HAS TO BE DECLARED.**

This table said "Other user content: signatures captured at a doorstep" and
then that the app collects no patient data. Both were true when written and
neither survived the move to paper: `lib/pod.ts` now declares
`PhotoKind = 'doorstep' | 'courier_form' | 'patient_id'`, the manifest declares
CAMERA, and `modules/uh/stop.ts` refuses a controlled delivery without the form
photograph.

So the app photographs a form carrying the patient's name and both signatures,
and on ID Required orders it photographs the patient's identification. That is
patient data collected and transmitted, not displayed. Declaring Photos and
saying what is in them is the accurate answer; the earlier wording would have
been a false statement about a third party's sensitive data on a form Google
requires to match the app.

What remains true: the app never types patient details anywhere, sends nothing
except to our own server, and the claimable board carries neither name nor
address, by design (ticket 6.4).

---

## Before the first submission

Things that are done:

- [x] Permission strings that say what the feature does, not "to improve your
      experience" (`app.json`, and the `expo-location` plugin). **The two
      sources are now byte-identical on purpose:** `infoPlist` and the plugin
      props both set the three `NSLocation*` keys, they disagreed in wording,
      and `expo prebuild --platform ios` cannot run on Windows so nothing here
      could prove which one wins. **Answerable since the Mac arrived:** *Step
      3. Prebuild* has the `plutil` command that reads the generated
      `Info.plist`, and *Step 11* reads the prompt off a real phone.
      **`expo prebuild` has since been run** -- the SDK 57 line above was
      verified by it -- so the generated plist exists to be read; what has
      not been done is reading the prompt off a handset
- [x] Expo SDK 57, `targetSdkVersion` 36. **This was not on the list and
      should have been.** The app was on SDK 52, from November 2024: too old
      to install on a current Expo Go, and below the Play Store's rolling
      target-API requirement, so it could not have been submitted at all.
      Verified by `expo prebuild` rather than assumed
- [x] `NSMotionUsageDescription` is present, and says the app does not use
      motion data. **It was deliberately omitted (`motionUsagePermission:
      false`) until Apple refused the first upload for it** (ITMS-90683,
      build 1, 6 December 2026). `expo-location` compiles its CoreMotion code
      into every build whether or not anything calls it, Apple's upload check
      finds the reference, and a referenced API needs a purpose string even
      when it is never used. The app still never asks for motion data, so the
      prompt cannot appear and the table above, which says we do not collect
      it, is still true. The string says so in as many words rather than
      inventing a use
- [x] Background modes declared for iOS, foreground service for Android
- [x] A release build refuses to point at localhost or plain HTTP (ticket 7.6)
- [x] Tracking scoped to a shift, enforced on the server, not only in the app
- [x] The app says plainly when it is recording location

Things that are not, and are not code:

- [ ] **Apple and Google accounts.** Start the D-U-N-S number now.
- [x] **The app icon.** `assets/icon.png` and `assets/adaptive-icon.png`, and
      they are wired up in `app.config.ts` rather than `app.json` for a
      reason: Expo substitutes its own icon when none is configured, so static
      config cannot say "stop". `src/lib/appIcons.cjs` **throws on a
      production build with no artwork** and warns on a preview one.
- [ ] **The store listing artwork, which is not the app icon.** Google wants a
      1024x500 feature graphic and at least two phone screenshots; neither is
      in the repository. These are uploaded in the Console, not built into the
      app, which is why the icon being done does not cover them.
- [ ] **A privacy policy at a public URL.** Both stores require one, and it
      has to describe the location collection above in the same terms.
      **Half done, and the half that is left is not a code change.**
      `https://logs.izyglobalservices.com/privacy` is live and serves the real
      policy, written from the code. It used to also claim *"NOT YET
      PUBLISHED"*, which was false of a page that had been serving publicly
      all along and was the first thing a reviewer opening the URL would
      read; that half is corrected. Its first line still reads *"DRAFT. NOT
      YET REVIEWED BY AN ATTORNEY."*, which is true, so the fix is the review
      rather than deleting the sentence.
- [ ] **A demo account and a reachable server.** See above.
- [ ] **Support contact details** that reach a person.

Things blocked on decisions that are open elsewhere:

- [x] **`RETENTION_LOCATION_TRACE_DAYS`.** Seven days, declared in
      `render.yaml` rather than left to somebody to type into the Render
      dashboard. It sat on this list as an open item for weeks because it was
      a variable nobody owned; in the blueprint it is a commit, with the
      argument for the number beside it. Production collects tracks and purges
      them after a week, so a reviewer sees the feature working rather than a
      banner saying it is off.
- [ ] **The BAAs (ticket 0.10).** The app handles PHI. Submitting a medical
      courier app before the business associate agreements exist puts the
      contract, not the review, at risk.
- [ ] **Worker classification.** Flagged when the DoorDash model was chosen
      and still open. It changes what the app records about a driver, and it
      is an attorney's question.

---

## One thing worth deciding early

Both stores treat an app that is only usable by approved drivers as a
**business or enterprise** app, and both have asked such apps to explain why
they are on a public store at all rather than distributed internally.

**The answer this section used to give has expired.** It read: drivers apply
through the app (ticket 7.2), so it is genuinely public-facing software with a
public signup rather than an internal tool. The Apply and Onboarding screens
were deleted on 30 October 2026 -- `src/App.tsx:9` records it in as many
words -- so that defence stopped describing the app, and nobody noticed this
paragraph still making it.

What replaces it is a choice rather than an argument, set out under *Which
Apple store, and the answer that stopped being true* below: Apple Business
Manager custom distribution, unlisted distribution, or a public listing that
has to win the point. Google's managed distribution is the equivalent on that
side and has not been looked at.

---

## The store listing copy

Written to be read by somebody deciding whether to install, and by a
reviewer checking the description against what the app does. Every claim
here is one the Data Safety table above also makes: a listing that promises
more than the form declares is a rejection, and a listing that promises more
than the code does is worse than a rejection.

**IT SAYS IT IS NOT A CONSUMER APP, TWICE AND EARLY.** Anyone who installs
this without an account sees a sign-in screen and nothing else. Said plainly
in the short description and again at the end, that is a listing doing its
job; left unsaid, it is a one-star review saying "doesn't work" and a
support call for the office.

### Short description (80 characters maximum)

> For Izy Global Services couriers. Today's run, proof of delivery, on shift.

75 characters. Two alternatives, if the tone is wrong:

> Delivery app for Izy Global Services couriers. An issued account is needed.

(75) — blunter about access, says less about the work.

> Pharmacy courier app: runs, collections, deliveries, proof. Staff only.

(71) — leads with the work, "Staff only" does the gatekeeping.

### Full description (4000 characters maximum)

> TAG Courier is the working app for couriers contracted to Izy Global
> Services LLC. It is not a consumer app. Accounts are issued by the office,
> and there is nothing to see without one.
>
> It carries two contracts, and a courier picks theirs on the first screen.
> On the University Health contract in San Antonio, couriers deliver
> prescription medication from hospital pharmacies to patients at home, and
> the app walks the run stop by stop. On the Tennessee Valley Healthcare
> System contract, the work is a daily log rather than a doorstep: route
> legs, times, tote counts and mileage, filed for the week. A courier only
> ever sees the contract they drive for.
>
> WHAT A COURIER SEES ON A PHARMACY RUN
>
> A courier signs in, goes on shift, and sees the day's run in the order it
> should be driven, with the current stop first and large enough to read at a
> glance. Each stop says what matters before the door opens: whether the
> medication is refrigerated, whether it is a controlled drug, whether
> identification has to be checked, and whether only the named patient may
> sign for it.
>
> THE PAPER IS THE RECORD. THE APP PHOTOGRAPHS IT.
>
> Every order travels with its own paper form, signed by hand at the pharmacy
> counter and again at the patient's door. The app does not replace those
> signatures. At the final delivery the courier photographs the completed
> form, and on controlled medication the app will not record the delivery
> without that photograph. Where the pharmacy has marked an order ID
> Required, a photograph of the recipient's identification is required too.
> Both are attached to the proof of delivery for that order, so the office can
> produce the signed paperwork for any delivery without going near a filing
> cabinet.
>
> WHAT A COURIER DOES WITH IT
>
> - Today's run, in driving order, the next stop first
> - Collection from a pharmacy, counted and signed for at the counter
> - Delivery recorded against a printed name, with the details shown to check
>   against the person at the door
> - A failed attempt recorded with a reason, when nobody is there
> - Directions handed to the phone's own maps app
> - A shift the courier starts and ends themselves
>
> LOCATION, AND ONLY ON SHIFT
>
> Dispatch has to know roughly where a courier is while they are working, to
> tell whether a delivery is going to meet its deadline and to move it to
> somebody else if it is not. Location is collected only between the moment a
> courier starts a shift in the app and the moment they end it. Outside that
> window the app sends nothing, and the server refuses anything sent outside
> it. The app shows its tracking state in plain words whenever it is open and
> runs a visible notification for as long as it is running. Location is never
> used for advertising or analytics.
>
> NO SIGNAL, NO PROBLEM
>
> Pharmacies have basements and so do apartment blocks. A delivery recorded
> without signal is held on the phone and sent, in the order it happened, as
> soon as there is a bar again. Nothing is lost and nothing has to be redone.
>
> PRIVACY
>
> There is no advertising in this app and no third-party analytics. It
> collects what the work requires and nothing else: the courier's own account
> details, their position while they are on shift, and photographs of the
> signed paperwork. The full policy is at
> https://logs.izyglobalservices.com/privacy
>
> ACCESS
>
> Accounts are issued by Izy Global Services LLC to its own contracted
> couriers. If you are not one, this app will not do anything for you.

3,431 characters, inside the 4,000 limit. The second contract is now in
it: TVHS is a weekly log of route legs, times, totes and mileage rather
than a doorstep, and a listing that described only the pharmacy work
would read as the wrong app to a reviewer who opened the contract
picker and saw two.

---

## Which Apple store, and the answer that stopped being true

Apple has three ways to ship this, and they are not the same amount of work.
All three go through App Review, so nothing below is wasted whichever is
chosen.

| | Who can install | What the listing is | Needs |
|---|---|---|---|
| **Public App Store** | Anyone | Searchable, ranked, reviewed as consumer software | The "why is this public" answer, which we no longer have — see below |
| **Unlisted** | Anyone with the direct link | Not searchable, no category, no charts | A request to Apple for unlisted distribution |
| **Custom App** | Members of one Apple Business Manager organisation | Not on the store at all | Izy, or University Health, enrolled in Apple Business Manager |

**THE PUBLIC-LISTING ARGUMENT IN THIS DOCUMENT WAS TRUE AND IS NOT ANY MORE.**

It used to read: drivers apply through the app (ticket 7.2), so this is
genuinely public-facing software with a public signup rather than an internal
tool. That was the whole defence against being told a staff app does not
belong on a consumer store.

The Apply and Onboarding screens were deleted on 30 October 2026.
`src/App.tsx:9` says so in as many words — *"THERE IS NO APPLICATION PATH ANY
MORE"* — and the screen list agrees: sign in, forgot password, change
password, run, stop, history. Accounts are created by the office and handed
over with a password. So the app is now exactly the thing the old paragraph
said it was not, and submitting it to the public store means arguing a point
the code contradicts.

Apple's own recommendation for an app used only by one organisation's staff is
Custom App distribution through Apple Business Manager. Unlisted sits between
the two: a real App Store record you can send a courier a link to, without a
category, a search result, or a reviewer asking why a sign-in wall is on the
consumer store.

**The recommendation is Custom App, or unlisted if Apple Business Manager
enrolment is more administration than the problem deserves.** Public is the
only one of the three that requires winning an argument.

One silver lining of the Apply screens going: **Apple's in-app account
deletion requirement does not apply to an app with no account creation.** It
is 5.1.1(v), it is a common rejection, and we sidestepped it by accident. If
an apply screen ever comes back, that requirement comes back with it, and the
place it lands is `src/App.tsx` — whoever re-adds the path should read this
paragraph first.

---

## Step 1. Enrol, because nothing else can finish first

developer.apple.com/programs, as an **organisation** rather than an
individual. 99 USD a year.

An organisation enrolment needs a **D-U-N-S number** for Izy Global Services
LLC. It is free from Dun & Bradstreet and takes days to a couple of weeks.
Apple also verifies that the person enrolling has legal authority to bind the
company, so the enrolment has to be done by, or with, whoever that is.

Nothing else in this document can complete before this does. Start it on the
day this is read.

While waiting, the two items that are not Apple's problem and will block the
submission anyway:

- **The privacy policy.** `https://logs.izyglobalservices.com/privacy` is live
  and accurate, and its first line still reads *"DRAFT. NOT YET REVIEWED BY AN
  ATTORNEY."* A reviewer opens that URL; it is a required field. The sentence
  is true, so the fix is the review, not deleting the line.
- **The BAAs** (ticket 0.10). The app photographs a form carrying a patient's
  name and, on ID Required orders, their identification. That is PHI on a
  reviewer's device in California.

---

## Step 2. The Mac, once

```sh
xcode-select --install          # command line tools
sudo xcodebuild -license accept
```

Xcode itself from the Mac App Store. It is large and the download is the slow
part; start it alongside the D-U-N-S application.

Node 24 to match the machine the server is developed on. Then, and this matters
because `app/` is **deliberately outside the root npm workspaces** (see
`app/README.md`):

```sh
cd app && npm install
```

Not `npm install` at the repository root. That installs the server and web
workspaces and does nothing for the phone.

**Do not copy `app/.env` across from the Windows machine.** It is gitignored,
it holds only `EXPO_PUBLIC_API_URL`, and the value on that machine is a LAN
address for a laptop on a different continent. A production build gets its URL
from `eas.json`; a development build on the Mac will work out its own LAN
address when `.env` is absent, which is what `src/lib/apiUrl.cjs` is for.

---

## Step 3. Prebuild, and settle the question Windows could not

`app/ios/` is gitignored, exactly like `app/android/`, and regenerated on
demand. That is why every native change in this project is a config plugin
rather than an edit: an edit survives until the next person regenerates.

```sh
cd app && npx expo prebuild --platform ios --clean
```

**This is the step that was impossible on Windows, and it answers an open
item in this document.** The checklist above records that the three
`NSLocation*` strings are set in two places — `app.json`'s `infoPlist` and the
`expo-location` plugin's props — that they were made byte-identical on
purpose, and that nothing on a Windows machine could prove which one wins.
Now it can:

```sh
cd app && plutil -p ios/*/Info.plist | grep -iE 'NSLocation|UIBackgroundModes|NonExempt|CFBundleShortVersion'
```

What should come back:

- the three `NSLocation*` strings, matching the text in `app.json`
- `UIBackgroundModes` containing `location`
- `ITSAppUsesNonExemptEncryption = 0`, from the `ios.config.usesNonExemptEncryption`
  added on 6 December 2026. Its only job is to stop App Store Connect asking
  the export-compliance question on every single upload. The app's encryption
  is HTTPS through the system libraries, which is exempt.
- `CFBundleShortVersionString = 1.0.0`

`NSMotionUsageDescription` must be **present**, and this paragraph used to say
the opposite.

It said absent, because `motionUsagePermission: false` suppressed it and a
usage string for motion data looked like it would contradict the privacy table
in this document. **Apple refused build 1 over exactly that** (ITMS-90683, 6
December 2026): `expo-location` compiles its CoreMotion code into every build
whether or not anything calls it, the upload check finds the reference, and a
referenced API needs a purpose string even when it is never used. The string
now says the app does not use motion data rather than inventing a use, and the
privacy table stays true because the app still never asks -- so the prompt
cannot appear.

The lesson is worth more than the line: **a purpose string is about what the
binary can reach, not about what the code does.** If a future SDK bump drags in
another framework, expect the same refusal for it.

Run this before the first build and after any Expo SDK upgrade. It costs a
minute and it is the only direct evidence of what the app actually declares.

---

## Step 4. Build

**Build through EAS even though there is now a Mac.** Not because a local
archive cannot work, but because of what carries the configuration:

`eas.json`'s `production` profile sets `EXPO_PUBLIC_API_URL` to
`https://logs.izyglobalservices.com`, sets `channel: production`, and with
`appVersionSource: remote` and `autoIncrement: true` manages the build number
so two submissions can never collide. **An Xcode Archive reads none of
that** — `eas.json` is not a thing Xcode knows about. The guard in
`src/lib/apiUrl.cjs` catches the realistic version of that mistake, loudly, and
a build that stops is better than one that is rejected. But the way to not
have the problem is to let EAS supply the environment it was written to supply.

```sh
cd app && npx eas-cli@latest login
cd app && npx eas-cli@latest build --platform ios --profile production
```

On the first run EAS offers to create the **distribution certificate** and
**provisioning profile** and store them against the project. Let it. The
alternative is managing a p12 and a mobileprovision by hand for no benefit.

If a local build is wanted anyway — a faster loop, or no EAS minutes — it must
be given the environment by hand:

```sh
cd app && EXPO_PUBLIC_API_URL=https://logs.izyglobalservices.com EAS_BUILD_PROFILE=production npx eas-cli@latest build --platform ios --profile production --local
```

Omit `EXPO_PUBLIC_API_URL` and the build **throws** rather than defaulting to
localhost. That is deliberate and it is the whole point of ticket 7.6.

---

## Step 5. The App Store Connect record

appstoreconnect.apple.com → Apps → +.

| Field | Value |
|---|---|
| Platform | iOS |
| Name | TAG Courier |
| Primary language | English (U.S.) |
| Bundle ID | `com.izyglobalservices.courier` — registered automatically by the first EAS build |
| SKU | Anything internal and permanent. `izy-courier-ios` |
| User access | Full |

Then, before anything else:

**Set availability to the United States only.** Pricing and Availability →
Edit. Both contracts are American — San Antonio and the Tennessee Valley — so
every other territory is a listing nobody will use in a language nobody will
read it in, and it removes a whole class of regional rating rules. See the age
rating step for the specific one this avoids.

**Distribution method.** For Custom App: set it on the record and link the
Apple Business Manager organisation. For unlisted: request unlisted
distribution from Apple, which is a form rather than a toggle, and expect it
to take a few days.

---

## Step 6. Apple's privacy labels, which are not Google's form

App Store Connect → App Privacy. Apple asks, for each data type: is it
collected, is it **linked to the user's identity**, and is it used to **track**
them. Google's Data Safety form asks different questions in a different shape,
and the answers already in this document are written for Google's. These are
the Apple-shaped ones.

| Apple category | Type | Collected | Linked | Tracking | Purpose to declare |
|---|---|---|---|---|---|
| Location | Precise Location | Yes | Yes | **No** | App Functionality |
| Contact Info | Name | Yes | Yes | No | App Functionality |
| Contact Info | Email Address | Yes | Yes | No | App Functionality |
| Contact Info | Phone Number | Yes | Yes | No | App Functionality |
| Identifiers | User ID | Yes | Yes | No | App Functionality |
| User Content | Photos or Videos | Yes | Yes | No | App Functionality |
| User Content | Other User Content | Yes | Yes | No | App Functionality — historic signature strokes, from before the move to paper forms |

**App Functionality on every row, and nothing else ticked.** Not Analytics, not
Product Personalisation, not Developer's Advertising. There is no third-party
SDK in the app and nothing here is measured.

**"Used to Track You" is No on every row, Photos included, and it has to stay
No.** Apple's definition is linking this data with data from other companies'
apps and websites for advertising, or sharing it with a data broker. Nothing
does that. Adding an analytics library later changes this form, and a form that
no longer matches the app is how apps get pulled rather than rejected.

**Photos is where patient data enters this table.** `lib/pod.ts` declares
`PhotoKind = 'doorstep' | 'courier_form' | 'patient_id'`, and
`modules/uh/stop.ts` refuses a controlled delivery without the form
photograph. So the app transmits a photograph of a form carrying a patient's
name and both signatures, and on ID Required orders a photograph of that
patient's identification. Declare it. The reasoning is set out at length in the
shared table above and it applies identically here.

Apple does not have Google's health-apps card. What it has instead is a
reviewer who reads the listing, the privacy policy and this form together, so
the same consistency requirement applies without a form to put it on.

---

## Step 7. The listing fields Apple asks for and Google does not

The **description** is the one piece of work already done: Apple's limit is
4,000 characters, the same as Google's, and the 3,431-character full
description written above fits unchanged. Use it as it stands.

Everything else on this page is Apple-only. Google's "short description" is
80 characters and Apple has no such field; it has two shorter ones instead.

**App Name — 30 characters.**

> TAG Courier

11 characters.

**Subtitle — 30 characters.** Shown under the name. This is where the gate goes,
because it is read before the description is.

> Staff app for issued accounts

29 characters. Alternatives:

> Pharmacy courier runs & proof

(29) — leads with the work, does less gatekeeping.

> For contracted couriers only

(28) — bluntest.

**Promotional text — 170 characters.** The only listing field that can be
changed **without submitting a new build**, which makes it the right home for
anything that might need correcting in a hurry.

> Accounts are issued by the Izy Global Services office. There is nothing to
> see without one. Contact dispatch if you drive for us and cannot sign in.

145 characters.

**Keywords — 100 characters, comma separated.** They barely matter for an app
only issued accounts can use, and for a Custom App or unlisted record they
matter not at all. Do not pad them with other companies' names, which is its
own rejection.

> courier,delivery,pharmacy,dispatch,logistics,proof of delivery,route,shift

74 characters.

**URLs.** Support URL is required and must reach a person — this is still on
the open list in the shared checklist. Privacy Policy URL is required:
`https://logs.izyglobalservices.com/privacy`. Marketing URL is optional and
better left empty than pointed at something nobody maintains.

**IT SAYS IT IS NOT A CONSUMER APP, EARLY AND TWICE**, in the subtitle and
again in the promotional text, for the reason given in the shared listing
section: unsaid, it is a one-star review reading "doesn't work" and a support
call for the office.

---

## Step 8. Screenshots: one size, and not the ones in this repository

Apple requires **one 6.9-inch iPhone portrait set**. Accepted pixel sizes are
1320 × 2868, 1290 × 2796, or 1260 × 2736. Because `app.json` sets
`supportsTablet: false`, **no iPad set is needed** — which removes about half
the usual work.

**The five screenshots in `docs/store/` cannot be used.** They are 1080 × 1920,
which is an Android aspect ratio, and App Store Connect validates dimensions on
upload and will refuse them. Taking new ones is the step that was impossible
before the Mac arrived.

From the simulator:

```sh
xcrun simctl list devices available | grep -i 'Pro Max'
```

Boot the largest Pro Max available, run the app, and capture:

```sh
xcrun simctl io booted screenshot ~/Desktop/01-contract-picker.png
```

That writes the device's native resolution, so no scaling or framing is needed
and nothing is distorted.

The five screens worth showing are the ones already chosen for Play, and the
order is an argument rather than a list: contract picker, today's run, stop
detail, pharmacy collection, proof of delivery.

**Two of them cannot come from a simulator.** There is no camera in the
simulator, so the proof-of-delivery capture screen needs a real device — and
background location behaves differently there too. Take those two from a phone
running the TestFlight build in step 11, which is a reason to do TestFlight
before finishing the listing rather than after.

**No patient data in a screenshot.** Run against the demo project from step 10,
whose names and addresses are invented by the rehearsal scripts. A screenshot
is published to the whole world and cannot be recalled.

---

## Step 9. Age rating, and a descriptor with a January deadline

Apple replaced the old bands in 2025: the ratings are now 4+, 9+, 13+, 16+ and
18+, and 12+ and 17+ are gone. **The rating is calculated from the
questionnaire rather than chosen.** A higher one can be set by hand; a lower
one cannot.

Answer it honestly and the rest follows. The questions that read wrong for this
app and get answered wrong by reflex:

| Question, in substance | Answer |
|---|---|
| Violence, sexual content, horror, crude humour | No to all |
| Gambling, contests | No |
| **References to or depictions of drugs** | **No.** The app moves a sealed package. It does not depict, describe or reference drug use |
| **Medical or treatment information** | **No.** It is logistics. It records who took a package. It gives no advice, no dosage, no diagnosis |
| Unrestricted web access | No |
| **Shared Location** | **Yes.** See below |

**THE SHARED LOCATION DESCRIPTOR IS NEW AND IT HAS A DEADLINE.**

Apple added it to App Store Connect on 16 November 2026, alongside a Dating
and Relationships descriptor. It covers *sharing of real-world location with
another person or group*, and that is precisely what this app does: a courier's
position goes to dispatch, who are other people. The answer is Yes, and
answering No would be false and visible — the background-location
justification in this document describes the feature in detail three screens
earlier in the same submission.

**Every app must have these declarations completed by 12 January 2027**, and
they are required whenever an app is submitted for update. For a first
submission after that date it is simply part of the questionnaire.

Shared Location does not raise the minimum rating in most regions. It does in
**Brazil, where it forces A16** under local regulation — which is one more
reason the availability step restricted this to the United States.

Age groups: nothing under 18 should end up ticked anywhere. An under-18 band
pulls the app into a children's-content regime with its own review, for an app
only contracted couriers can sign into.

---

## Step 10. App Review Information, which is where this is won or lost

The box at the bottom of the version page. **This is the single highest-value
text field in the submission** and it is the one most often left empty.

**The demo account is not optional.** Apple's App Completeness guideline (2.1)
requires working credentials for anything behind a sign-in. A reviewer who taps
Sign in and gets nothing rejects the app as broken, and that is a wasted cycle
that had nothing to do with location.

Three things have to be true:

1. **The server is reachable over HTTPS from California.**
   `https://logs.izyglobalservices.com` is live and answering, and both release
   profiles in `eas.json` point at it. `src/lib/apiUrl.cjs` refuses a release
   build that does not.
2. **The credentials are typed into App Store Connect.** Username and password
   for a courier account on a project that has a run on it.
3. **There is work on that account's board.** An app that signs in to an empty
   screen reads as broken. `npm run rehearse:two -w server` seeds a day.

**The demo account must carry no University Health data, real or sampled.** The
rehearsal scripts generate invented names and addresses; use those. Apple's own
guidance for apps under review is sanitised sample data, and for a Custom App
review they say so explicitly.

Notes to paste alongside the credentials:

> TAG Courier is the working app for medical couriers contracted to Izy Global
> Services LLC. An account is issued by our office; there is no public signup,
> so the demo credentials above are the only way in.
>
> To see the app do its work: sign in, choose the University Health contract on
> the first screen, and the day's run loads. Tap a stop for its detail. Tap "Go
> on shift" to see the location disclosure and the tracking banner — this is
> the feature the background location permission exists for, and it is
> described in full in the location usage justification.
>
> The demo account carries invented patient names and addresses. No real
> patient data is on it.

And the background-location justification paragraph written at the top of this
document goes in the location usage field. It was written for Apple and this is
where it goes; Google's four narrow boxes are a different answer to a different
question.

---

## Step 11. TestFlight before submission

Every build uploaded to App Store Connect lands in TestFlight first, and
**internal testing needs no review** — up to 100 members of the team, available
within minutes of processing.

Do this before submitting, for three reasons that are each worth a round of
review:

1. **It is the only direct evidence of what the permission prompts say.**
   `app.json`'s `infoPlist` and the `expo-location` plugin both set the
   `NSLocation*` strings. They are byte-identical on purpose, so it does not
   matter which wins — but going on shift on a real phone and reading the
   prompt is proof rather than inference, and `plutil` in step 3 is the other
   half of it.
2. **The two screenshots the simulator cannot take.** Camera and real
   background tracking.
3. **It proves the production API URL baked in correctly.** Sign in on a phone
   on cellular, with no laptop on the network. If it works there, it works in
   California.

External TestFlight testing does need a review, and for this app there is no
reason to use it: the people who would test it are the office.

---

## Step 12. Submit

```sh
cd app && npx eas-cli@latest submit --platform ios --profile production --latest
```

**`submit.production` now holds `ios.ascAppId`, and nothing else may join it.
This repository is public.** The App Store Connect app id is a number that
becomes public the moment the app is listed, so it is safe here and saves an
upload a lookup. `appleId` is a person's email address and `appleTeamId`
identifies the company: **neither belongs in a tracked file**, and that rule
did not relax when the id was added. `eas submit` asks for them interactively
and caches the answers outside the repository, or they can be passed as
`EXPO_APPLE_ID` and friends in the shell.

Then, on the version page: attach the build, fill the fields from steps 6 to
10, and submit for review.

Expect the first review to take a day or two, and **budget for one rejection on
background location.** Two things reduce the odds, and both are true of the
code rather than claims in a form: `lib/shift.ts` orders `disclose` before
`askPermission`, so the explanation precedes the system prompt rather than
following it, and the tracking state is on screen whenever the app is open. If
it comes back, the resubmission is the same text plus a screen recording of a
shift starting — the same recording Play requires, which is already specified
in the video section below.

---

## The guidelines this app will be read against

Four, and knowing which ones in advance is most of the preparation.

**2.1 App Completeness.** The demo account. Covered in step 10. This is the
most likely rejection and it has nothing to do with the app being interesting.

**4.2 Minimum Functionality.** An app only approved couriers can sign into
invites the question of whether it belongs on a consumer store. This is the
guideline the deleted Apply screens used to answer, and the reason Custom App
or unlisted is the recommendation at the top of this section.

**5.1.1(v) Account deletion.** Does not apply: there is no account creation in
the app. It applies the moment that changes.

**Background modes.** Declaring `UIBackgroundModes: location` commits the app
to actually needing continuous location for a user-facing feature, and to
telling the user. Both are true, and the justification paragraph says so in the
terms the guideline uses.

---

## Keeping the symbols for a release that shipped

The same problem as the Hermes source map described at the end of this
document, with one extra file. A crash from a courier's iPhone arrives as
addresses, and two things turn it into a stack trace:

- the **dSYM** bundle, for the native frames
- the **Hermes source map**, for the JavaScript ones

EAS produces both; Xcode writes the dSYM into the archive. Apple keeps dSYMs
for builds you upload and will hand them back from App Store Connect, but
**only for the build they belong to**, and the Hermes map it does not keep at
all.

Archive both at the moment a build is submitted, beside the Android artefacts
and for the same reasons — megabytes per build, outputs rather than sources,
and this repository is public:

```
..\tag-release-archive\ios-<buildNumber>\
    TAGCourier.app.dSYM           native frames
    index.ios.bundle.map          JavaScript frames
    MANIFEST.txt                  version, buildNumber, hashes, the commit, what changed
```

**Nothing consumes either one yet.** Reading a crash means
`npx metro-symbolicate` for the JavaScript and `atos` for the native side, or
a crash reporter that understands both. That is real work and it is not done.

---

## The Apple checklist, ordered by lead time

Longest wait first, because that is the only order that matters.

- [ ] **D-U-N-S number** for Izy Global Services LLC. Days to weeks. Start today
- [ ] **Apple Developer Program**, organisation enrolment, 99 USD/yr
- [ ] **Decide the route:** Custom App, unlisted, or public. It changes the App
      Store Connect record and little else, but it changes it at the start
- [ ] **Apple Business Manager** enrolment, if Custom App
- [ ] **Privacy policy reviewed by an attorney**, so the DRAFT line can go
- [ ] **BAAs** (ticket 0.10). Not Apple's requirement; the contract's
- [ ] **Support contact details** that reach a person. Required field
- [ ] **Xcode** installed, `npm install` run inside `app/`
- [x] **Export compliance declared** — `ios.config.usesNonExemptEncryption`,
      6 December 2026
- [x] **Version 1.0.0** in `app.json` and `app/package.json`, 6 December 2026
- [x] **The app icon.** 1024 × 1024, RGB, **no alpha channel**, which is what
      Apple requires and what `assets/icon.png` is. `src/lib/appIcons.cjs`
      throws on a production build without it
- [ ] **`plutil` check** of the generated `Info.plist` (step 3) — settles the
      duplicated-permission-strings question this document has carried open
      since it was written
- [ ] **Demo account** on a project with a seeded run and no UH data
- [ ] **Five 6.9-inch screenshots.** Three from the simulator, two from a phone
- [ ] **Privacy labels** filled in Apple's shape, not Google's
- [ ] **Age rating questionnaire**, including **Shared Location: Yes**.
      Required for every app by 12 January 2027
- [ ] **Availability: United States only**
- [ ] **TestFlight build on a real phone, on cellular**, before submitting

---

## The Play background location declaration

**THE TEXT ABOVE IS APPLE'S.** App Store Connect asks one open question about
`UIBackgroundModes: location` and takes an essay. Google asks several narrow
ones in separate boxes, each with its own limit, and a reviewer reads them as
answers rather than as prose. Pasting the Apple paragraph into Google's form
answers a question it did not ask.

Policy -> App content -> Location permissions. Four answers and a video.

### Which feature requires background location?

> Driver shift tracking. While a courier is on shift, dispatch sees their
> position on the delivery board so it can tell whether each prescription
> delivery will meet its contractual deadline, and reassign it to another
> courier if it will not. Deliveries carry two-hour and one-hour deadlines
> set by the healthcare contract.

### Why can the feature not use foreground location?

> A courier drives between stops with the phone in a pocket or a cradle and
> the screen off, and carries packages to a door with the app closed. Those
> are exactly the minutes dispatch needs the position for. Foreground-only
> location would update while the courier is looking at the app -- standing
> still, reading their next stop -- and stop updating as soon as they drive,
> which inverts when the data is useful. A position that is last known from
> the previous doorstep cannot tell dispatch whether the next delivery is
> going to be late.

### Is background location core to the app's functionality?

> Yes for the dispatch feature, no for the courier's own work. A courier can
> complete every delivery with the permission declined: collections,
> deliveries, photographs and proof of delivery all work. What is lost is
> dispatch's ability to see the run in progress and move work before a
> deadline is missed.

### How is the user told, and how is it limited?

> The app shows a prominent in-app disclosure explaining background
> collection and why, BEFORE the system permission prompt, the first time a
> courier goes on shift. Declining opens the shift untracked and the courier
> keeps working.
>
> Collection runs only between the courier explicitly starting a shift and
> explicitly ending it. Outside that window the app sends nothing and the
> server rejects anything sent outside it. While it runs, Android shows a
> foreground-service notification for the whole duration and the app's own
> banner states the tracking state in plain words whenever it is open.
>
> Location is never used for advertising or analytics, and is never shared
> with a third party. These are couriers employed under contract, tracked
> only during their paid shift.

### The video

Required, and the thing most likely to send this back. One take, no cuts,
off the release build:

1. Open the app, signed out or on the contract picker.
2. Sign in and reach the run.
3. Tap **Go on shift**. Let the DISCLOSURE sit on screen long enough to read
   -- this is the frame the reviewer is looking for.
4. Accept the system permission prompt, including "Allow all the time" if
   Android asks a second time.
5. Show the banner changing to the on-shift tracking state.
6. Pull down the notification shade and show the foreground-service
   notification.
7. Back in the app, record something against a stop.

Upload it, or put it somewhere with a public link that does not expire.
An unlisted YouTube video is what most submissions use.

**Why this is the likeliest rejection.** Two things reduce the odds and both
are true of the app rather than claims in a form: the permission is requested
when the courier goes on shift rather than at launch (`lib/shift.ts` orders
`disclose` before `askPermission`), and the tracking state is on screen the
whole time. Budget for one round anyway.

---

## The Play Data Safety answers

Policy -> App content -> Data safety. Answered in the order the Console
asks, and checked against the code rather than against what the app feels
like it does. Google requires the form to match the app; a reviewer can
decline the location prompt, watch the network, and find out.

### Overview

| Question | Answer |
|---|---|
| Does your app collect or share any of the required user data types? | **Yes** |
| Is all of the user data collected by your app encrypted in transit? | **Yes** -- HTTPS only; `src/lib/apiUrl.cjs` refuses to build a release pointed at plain HTTP |
| Do you provide a way for users to request that their data is deleted? | **Yes** -- a courier asks the office; see the policy's rights section. Delivery evidence is exempt under contract and the policy says so |

### Location -> Precise location

Collected **yes**, shared **no**, processed ephemerally **no**, **required**,
purpose **App functionality** only.

**Precise, not Approximate.** `lib/tracking.ts` uses
`Location.Accuracy.Balanced`, which is roughly a hundred metres. That is
coarser than a navigation fix and still far inside Google's threshold for
Precise, which is any area under three square kilometres. Declaring
Approximate because the app does not ask for the finest available fix would
be wrong.

### Personal info -> Name

Collected **yes**, shared **no**, **required**, **App functionality** and
**Account management**.

Two names, and the second is the one that gets forgotten: the courier's own
name on their account, AND the printed name of whoever took the delivery,
typed at the door (`screens/Stop.tsx`, `signedName`). The second is a third
party's name captured on the device and sent to our server.

### Personal info -> Email address

Collected **yes**, shared **no**, **required**, **Account management**.

### Personal info -> Phone number

Collected **yes**, shared **no**, **required**, **App functionality**.

The courier's own number, for dispatch to call them. A patient's number is
displayed to the assigned courier but travels from the server to the phone,
not from the phone to us, so it is not collected in this form's sense.

### Personal info -> User IDs

Collected **yes**, shared **no**, **required**, **Account management**.

The username a courier signs in with.

### Photos and videos -> Photos

Collected **yes**, shared **no**, processed ephemerally **no**,
**required**, **App functionality**.

Three kinds, from `lib/pod.ts`: `'doorstep' | 'courier_form' | 'patient_id'`.
The signed courier form on every controlled handover, a photograph of the
patient's identification where the pharmacy marked the order ID Required,
and an optional doorstep photograph. The camera is the only source; the
photo library is never opened.

### Everything else: not collected

Ticking nothing is also an answer, and these are the ones worth being able
to defend:

- **Device or other IDs: NO.** There is no advertising ID, no Android ID and
  no hardware identifier anywhere in the app. Device enrolment stores a
  label and the user agent string (`core/auth/devices.ts`), and the row's id
  is a hash of the session token. Nothing that follows a handset.
- **Health and fitness: NO.** The app carries prescriptions; it records no
  health measurements about the person using it.
- **Financial info: NO.** Courier pay is calculated on the server from
  completed work. The app shows no money and collects none.
- **Messages, Contacts, Calendar, Audio, Files, Web browsing: NO.**
- **App activity / App info and performance: NO.** There is no analytics
  SDK and no crash reporter in the app.

### The two answers that must stay No

**"Shared with third parties" is No on every row.** Shared has a specific
meaning here: transferred to another company. Our hosting, storage and SMS
providers are service providers under contract and under BAAs, which Google
does not count as sharing.

**"Used for tracking" / advertising purposes: No on every row.** It means
following a user across other companies' apps for advertising. Nothing here
does that, and there is no third-party SDK in the app. Adding an analytics
library later changes this form and the submission with it.

---

## Content rating, target audience, health apps

Three more cards under Policy -> App content. None is hard; two have a
question that reads wrong for this app and gets answered wrong by reflex.

### Content rating (the IARC questionnaire)

Category: **Utility, Productivity, Communication or Other**.

| Question, in substance | Answer |
|---|---|
| Violence, blood, sexual content, crude humour, horror | No to all |
| Gambling, simulated gambling, contests | No |
| **References to or depictions of illegal drugs** | **No** |
| Promotes alcohol, tobacco, or drug use | No |
| Profanity | No |
| Allows users to interact or communicate with each other | **No** |
| Allows users to share their location with other users | **No** |
| Allows users to exchange user-generated content | **No** |
| Shares the user's location with third parties | No |
| Allows purchases | No |

**THE DRUGS QUESTION IS THE ONE THAT GETS ANSWERED WRONG.** The app is for
couriers carrying controlled substances, and the honest reflex is to tick
yes. IARC means depiction, reference or glamorisation of ILLEGAL drug use --
the thing that raises an age rating. Prescription medication logistics is
not that, and answering yes rates the app 17+ for no reason and invites
questions that have nothing to do with it.

**USER INTERACTION IS NO, AND THAT WAS CHECKED.** There is no chat, no
thread, no compose box and no way for one courier to send anything to
another anywhere in the app -- `app/src/screens/` has no messaging surface.
The web portal has staff threads; the phone app does not, and this
questionnaire is about this app.

**LOCATION SHARING WITH OTHER USERS IS ALSO NO**, which is a different
question from the Data Safety one and worth reading twice. A courier posts
their own position and cannot read anybody's: `modules/uh/tracking.ts` has
`POST /` for couriers and `GET /live` for staff only. Dispatch is the
employer, not another user. Yes here would imply couriers can see each
other, which they cannot.

Expect a rating of **Everyone / PEGI 3** or equivalent. An app for employees
with no content in it rates low, which is correct and not a mistake.

### Target audience and content

Age groups: **18 and over** only.

Nothing else ticked. Selecting any under-18 band pulls the app into the
Families policy, which brings a different ads and content regime and a
second review, for an app only contracted couriers can sign into.

"Could your app be unintentionally appealing to children?" -- **No**.

### Health apps

Expect this card, and do not try to duck it. The app carries prescription
medication for a healthcare system.

| Question, in substance | Answer |
|---|---|
| Is this a health app? | **Yes** |
| Does it handle Protected Health Information? | **Yes** -- patient names, addresses, photographs of signed forms and of identification |
| Is it a medical device, or does it make diagnostic or treatment claims? | **No**. It is logistics: it moves a package and records who took it |
| Does it provide medical advice? | **No** |
| Clinical trials, research, or health measurements from the user | **No** |

**Answering "not a health app" would be false and checkable.** The listing
says prescription medication, the privacy policy says Business Associate
Agreements, and the Data Safety form declares photographs of patient
identification. A reviewer who reads two of those and then sees "no" on
this card has found an inconsistency, and inconsistency is what gets an app
pulled rather than rejected.

Have the BAA position straight before filing this one. Google may ask what
legal basis covers the health information, and "the BAAs are not filed yet"
is an answer with consequences.

---

## Keeping the source map for a release that shipped

**A Hermes build's JavaScript crashes come back as bytecode offsets.** The
only thing that turns one into a stack trace anybody can read is the source
map produced by the build that shipped — and Gradle writes that into
`app/android/app/build/`, which the next build overwrites.

So the map survives exactly until somebody rebuilds. After that a crash
report from a courier's phone is unreadable for ever. **Archive it at the
moment a build goes to Play**, not later, because later is already too late.

The archive lives outside this repository:

```
..\tag-release-archive\android-<versionCode>\
    index.android.bundle          the bytecode that shipped
    index.android.bundle.map      what makes a crash readable
    MANIFEST.txt                  versionCode, hashes, the commit, what changed
```

Outside the repo deliberately: it is megabytes per build, it is an output
rather than a source, and this repository is public. The `.aab` is not
copied there either — Play holds it, App Bundle Explorer hands it back, and
the SHA-256 in MANIFEST.txt is what proves a copy found later is the one
that shipped.

**Nothing consumes the map yet.** Reading a crash with it means
`npx metro-symbolicate index.android.bundle.map < stack.txt`, or wiring a
crash reporter that understands Hermes. That is a real piece of work and
it is not done.

### It is NOT the deobfuscation file Play asks for

Play Console warns on every upload that no deobfuscation file is attached.
That warning is conditional on using R8, and this app does not:
`android.enableMinifyInReleaseBuilds` is unset, `minifyEnabled` is false,
and no `mapping/` directory is produced. Java and Kotlin frames are already
unobfuscated, so there is nothing to upload and the warning can be ignored.

**Do not switch minification on to silence it.** React Native relies on
reflection in places that need Proguard keep-rules, and getting those wrong
produces crashes that appear only in release builds — on couriers' phones,
not in testing.
