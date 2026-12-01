# Smart Calorie Tracker

Live at https://adam01140114.github.io/WorkOut/ (GitHub Pages, `main` branch; data in Firebase) and at
https://platnms-mac-mini.tail7f705f.ts.net/workout/ (the owner's Mac over Tailscale Funnel; data on the Mac, no Firebase).
The whole app is `index.html`. `script.js` is an old copy of the app's code and is not loaded by any page.
The two links keep separate data: an account on one is not on the other (except the one-time copy below).

## Running on the Mac (the Tailscale link)

`server/server.js` (Node 22.13+, no packages; launchd `com.workout.site`, 127.0.0.1:7791, Funnel path `/workout`)
serves the app's top-level files and replaces Firebase for that copy:

- In `index.html` it swaps the three Firebase SDK `<script>` tags for `local-backend.js`, which provides the part of the
  Firebase compat API the app uses (`auth()` sign-in/sign-up/sign-out/delete, `firestore()` doc get/set/update/delete
  and collection get) on top of the server's `/api/`. `index.html` itself has no Mac-specific code.
- Accounts: email + password (scrypt), an HttpOnly, Secure, SameSite=Strict session cookie scoped to `/workout/api/`,
  180 days. Documents: the same `users/{uid}/...` paths as Firestore, in SQLite (`DATA_DIR`, default
  `~/Documents/WorkOut-share/data/workout.db`), each account only its own (the same rule as `firestore.rules`).
- Public on the internet, so: at most 25 accounts (`MAX_ACCOUNTS`), 60 MB per account, 1 MB per document;
  sign-in limits per address (30 per 15 minutes) and per account (20 wrong passwords lock it for the hour); writes need
  the app's `X-Workout-Client` header; no CORS; only top-level app files are served.
- Moving over: the first sign-in on the Mac with an email it doesn't know (or a sign-up) tries Firebase with the same
  email and password. If that works, the account's profile, progress and photos are copied to the Mac in one step,
  Firebase is signed out, and that account never contacts Firebase again.
- Backups: a copy of the database per day in `DATA_DIR/backups`, the newest 14 kept.

## Firebase (project `workout-b4051`, the GitHub Pages copy)

- Sign-in: Firebase Auth, email and password.
- Data: Firestore. `users/{uid}` holds the profile; `users/{uid}/progress/data` holds workouts, food, weight and streaks.
- Pictures for workouts and foods: paste a link, or upload a photo from Files/Photos. Uploads are cropped on the
  device to a 256px square JPEG (about 20 KB) and saved one per document at `users/{uid}/images/{id}`; the workout
  or food stores `imageUrl: "img:<id>"`. They are kept out of the progress document so it stays far from
  Firestore's 1 MB limit. Replaced or deleted pictures are removed on the next save.
- Cardio workouts (Treadmill, Stair Master, Hiking, Mountain Biking, Elliptical) are built-in calculators. The pencil on
  each tile renames it and sets its picture, like a lifting workout; only the changes are saved, as
  `cardioCustom: { <key>: { name?, imageUrl? } }` in the progress document (keys and defaults in `CARDIO`).
  "Restore original" removes the entry. The calculator's title keeps its wording around the new name.
- Profile tab: age, height, weight, theme and chart grouping are shown and edited right on the screen (no Settings
  dialog on phones). Saving recomputes BMR (maintenance) through `saveProfileSettings()`, which the desktop Settings
  dialog uses too. Unsaved edits aren't overwritten when you switch tabs.
- Calorie Deficit card (Nutrition tab): burned = maintenance (BMR, what the body burns at rest) + cardio
  (`activityByDate`: logged cardio and "Add calories"), compared with food eaten. Bars per day: blue = burned,
  eaten = green when under, red when over, gray when no food was logged. Today's numbers are shown as a receipt;
  the range total (7 days, 30 days or All, remembered per device) converts to fat at 3,500 kcal per lb.
  `basalByDate` only has days the app was opened, so other days use the latest BMR recorded before that day
  (else the first one after, else the profile's). Days with no food logged are left out of totals. "All" with
  more than 60 days shows one bar per week (or per month/year if that's the default timescale).
- Today's Goal (workout entry screen): total reps for that exercise on the chosen day, 100 by default.
  Custom goals are saved per exercise as `workoutRepGoals` in `users/{uid}/progress/data`. Until Nov 29, 2026
  the goal was weight x reps volume, saved as `workoutGoals`. That field is no longer read and is dropped on the next save.
- Security rules: `firestore.rules`. Each signed-in person can read and write only their own `users/{uid}` data, and the rules never expire.

The project first ran on Firestore "test mode" rules, which expired on Sep 18, 2026. After that every database read was refused. Sign-in still worked, but the app couldn't load the profile and showed the sign-in box again with no message. The rules were replaced on Nov 29, 2026, and the app now explains a failure like that on the sign-in box.

Deploy rule changes (Firebase CLI logged in with access to the project):

    firebase deploy --only firestore:rules --project workout-b4051

- Streak calendar: tap the streak card (or its Calendar button; not Goal) for a month view of workout days, like
  Duolingo's. Orange = a workout day (cardio calories or a lifting set, the same `workoutDayList()` rule as the
  streak), runs joined within a week, month totals (workout days, missed days since your first workout, best run),
  and what you did on the day you tap. Arrows or a swipe go back month by month to your first workout.

## Design

Phone first (the phone layout applies at 768px wide and below): a bottom tab bar (Activity, Nutrition, Profile;
swiping still works), dialogs as cards centered on the screen (tap outside or Escape closes them), 16px+ text fields so iOS
doesn't zoom, 40px+ touch targets, and safe-area padding for the notch and home bar. Colors are CSS variables at
the top of the stylesheet; Settings > Theme switches to light mode with `<html data-theme="light">`. Charts share
one look from `applyChartLook()` (theme colors, short dates like "Nov 9"). Chart.js is pinned to 4.6.2.
Energy is always shown as "calories" (US food-label Calories, the same unit as kcal), never "kcal"; `test/ui-test.js`
fails if the word "kcal" appears in `index.html`.

## Tests

    node test/rules-test.js       # checks firestore.rules with Google's rules test API (no real data touched)
    node test/app-auth-test.js    # headless Chrome sign-in flow with Firebase stubbed (needs playwright-core)
    node test/ui-test.js          # phone UI: photo upload, edit/delete, tabs, centered dialogs, no overflow at 320-430px (needs playwright-core)
    node test/deficit-test.js     # Calorie Deficit: BMR fill-in, unlogged days left out, colors, totals, ranges (needs playwright-core)
    node test/profile-test.js     # Profile tab details: fill, edit, save (BMR), validation, theme, Settings sync (needs playwright-core)
    node test/goal-test.js        # Today's Goal on the workout entry screen: reps, 100-rep default (needs playwright-core)
    node test/cardio-edit-test.js # cardio rename + photo, Restore original, desktop cardio menu (needs playwright-core)
    node test/streak-calendar-test.js # streak calendar: workout days, runs, month totals, day details, months back, swipe (needs playwright-core)
    node test/local-server-test.js # the Mac server: files served, accounts, documents, who sees what, limits, backups
    node test/local-e2e-test.js   # the app through the Mac server in Chrome, and the one-time copy from Firebase (needs playwright-core)

Run both before deploying rule or sign-in changes.
