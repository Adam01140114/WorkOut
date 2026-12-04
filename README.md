# Fitness Tracker

(Called "Smart Calorie Tracker" until Dec 1, 2026. Icon: `favicon.svg`, a dumbbell on the app's mint-to-blue
gradient, with `favicon-32.png` and `apple-touch-icon.png` (180px, square) made from it for browsers and iPhones
that need PNGs.)

Live at https://adam01140114.github.io/WorkOut/ (GitHub Pages, `main` branch; data in Firebase) and at
https://platnms-mac-mini.tail7f705f.ts.net/workout/ (the owner's Mac over Tailscale Funnel; data on the Mac, no Firebase).
The whole app is `index.html`. `script.js` is an old copy of the app's code and is not loaded by any page.
The two links keep separate data: an account on one is not on the other (except the one-time copy below).

## Running locally on Windows with automatic updates

From a Git clone of this repository, run `node server/run-local.js` with Node 22.13+, npm, Git and tar on your PATH.
Open http://127.0.0.1:7791/ and keep the launcher running. Press Ctrl+C to stop it.

The launcher checks GitHub's `origin/main` at startup and once per minute. It stages each newer commit and its
dependencies before restarting the local server. Reload any open browser tabs after an update. If an update
cannot start, the launcher restarts the previous version. Local branches and working files stay in place.

The local database and photos stay in `%LOCALAPPDATA%\WorkOut\data`. Set `DATA_DIR` before launching if
you already keep your local data in a different folder. GitHub Pages and the local server run the same app
code from `main`, with separate accounts and data.

## Running on the Mac (the Tailscale link)

`server/server.js` (Node 22.13+, no packages; launchd `com.workout.site`, 127.0.0.1:7791, Funnel path `/workout`)
serves the app's top-level files and replaces Firebase for that copy:

- In `index.html` it swaps the three Firebase SDK `<script>` tags for `local-backend.js`, which provides the part of the
  Firebase compat API the app uses (`auth()` sign-in/sign-up/sign-out/delete, `firestore()` doc get/set/update/delete
  and collection get) on top of the server's `/api/`. `index.html` itself has no Mac-specific code.
- Accounts: email + password (scrypt), an HttpOnly, Secure, SameSite=Strict session cookie scoped to `/workout/api/`,
  180 days. Documents: the same `users/{uid}/...` paths as Firestore, in SQLite (`DATA_DIR`, default
  `/Volumes/VCR Drive/WorkOut/data/workout.db`, on the Mac's 4.5 TB external drive since Dec 1, 2026), each account
  only its own (the same rule as `firestore.rules`). If `DATA_DIR` is on a drive that isn't mounted, the server
  doesn't start (it never creates the folder on the Mac's own disk); launchd retries every minute or so.
- Public on the internet, so: at most 25 accounts (`MAX_ACCOUNTS`), 60 MB per account, 1 MB per document;
  sign-in limits per address (30 per 15 minutes) and per account (20 wrong passwords lock it for the hour); writes need
  the app's `X-Workout-Client` header; no CORS; only top-level app files are served.
- Moving over: the first sign-in on the Mac with an email it doesn't know (or a sign-up) tries Firebase with the same
  email and password. If that works, the account's profile, progress and photos are copied to the Mac in one step,
  Firebase is signed out, and that account never contacts Firebase again.
- Backups: a copy of the database per day in `DATA_DIR/backups`, the newest 14 kept.
- If the copy at first sign-in doesn't work (it didn't for the owner on Dec 1, 2026), copy the account ahead of
  time: `node server/firebase-to-mac.js someone@example.com` reads its Firebase data with the Mac's Firebase CLI
  sign-in (no password) into `DATA_DIR/pending-imports/`; the first sign-up on the Mac with that email starts with
  it ("Create one here"). Unused copies are ignored after 14 days. Test: `node test/pending-import-test.js`.

### Meal photos (Log food on the Tailscale link)

On the Mac copy, Log food opens a screen with **Take photo** (the phone's camera) and **Upload photos** (the photo
library, several at once). A meal can have **up to 6 photos** of the same meal: other angles, the package label, the
menu. After the first one, the screen shows every photo as a thumbnail with a remove button (✕), an **Add photo** tile
(library or camera) and a hint; picking more than 6 keeps the first ones and says how many were left out.
The phone shrinks each photo to 1568px on its long side plus a 480px square thumbnail, both JPEG, with an optional
note ("large, cooked in butter") and the day. The Mac keeps them in `DATA_DIR/meals/{uid}/`: the first photo as
`{id}.jpg` and `{id}-thumb.jpg`, photo n as `{id}-{n}.jpg` and `{id}-{n}-thumb.jpg`, with a row in the `meals` table
(`photos` = how many; `server/meals.js`, routes under `/api/meals`). `POST /api/meals` takes
`photos: [{photo, thumb}, ...]` (a page loaded before Dec 1, 2026 sends one `photo` + `thumb`, which still works);
`GET /api/meals/{id}/photo?n=2[&size=thumb]` serves photo 2. One bad photo refuses the whole meal and leaves no files.

Claude reads **all of a meal's photos together, in one request**, and answers with the dish's name, its
**ingredients** (a specific name, an amount with a unit such as "1 cup (160 g)" or "4 oz", and calories each), a
confidence and a short comment. A single food (a can of soda, a packaged bar) is one ingredient. The rules are
`SYSTEM` and `SCHEMA` in `server/meal-ai.js`; they say several photos are the same meal (never counted twice) and
that labels and menus give exact names and calories. **The total is always the sum of the ingredients**: the server
recomputes it from them whatever total Claude wrote (`normalize()` in `meal-ai.js`, `cleanResult()` in `meals.js`).
Ingredients are stored as JSON `[{name, amount, calories}]` in `meals.items`; meals from before Dec 1, 2026 may say
`portion` instead of `amount`, and `view()` reads either.

Claude is asked the first way that works:
- **Claude Code, signed in once on the Mac** (`claude auth login`, the copy the Claude app keeps): the server asks it
  right away, headless with the photos as images and the same JSON format (`server/claude-code.js`, Opus). This uses
  the person's Claude plan, no API key. Shutter Cloud's categories and the BogoFlix recommendations use the same
  sign-in.
- A working Claude API key (`ANTHROPIC_API_KEY`, or the `ANTHROPIC_API_KEY=` line of the file named by
  `ANTHROPIC_KEY_FILE`; launchd points that at FormStar's `tools/.env`): the server asks the API right away
  (`server/meal-ai.js`, Claude Opus 5.5, structured JSON answer). A refused key isn't retried until it changes.
- While neither works, photos are tried again every 5 minutes, and the scheduled task below still reads them.
- Otherwise (not signed in, and no key or the key is refused, as it was on Dec 1, 2026) the photo waits for the **Meal photo
  calories** scheduled task in the Claude app (every 15 minutes, 7am to midnight). It runs
  `node server/meal-queue.js waiting` (each meal lists all its `photos`), looks at every photo of a meal, and
  saves its answer (with `ingredients`) through `meal-queue.js save`.
  The task's prompt is `~/.claude/scheduled-tasks/meal-photo-calories/SKILL.md`; the estimating rules live in
  `meal-ai.js` (`SYSTEM`) so both ways use the same ones.

The app checks back by itself while a meal is waiting. The **Meals** card (Nutrition tab, and on the desktop
layout) shows a day at a time: one tile per meal (its first photo, its calories, "3 photos" when it has more), the
day's total, and any saved foods logged that day ("Also logged"); arrows go to earlier days. Tapping a meal shows its
photos (tap a thumbnail to see it big), the name, the ingredients (name, amount, calories) with the total, and
Claude's comment. **Edit** changes the name and the ingredients: change any field, remove a line (✕), or **Add
ingredient**; the total updates as you type and is saved as their sum. With no ingredients (older meals, or a photo
Claude couldn't read, which opens straight into Edit) you type the total instead. A total typed over a list of
ingredients is refused by the server (`PATCH /api/meals/{id}` with `calories` alone), so the two can't disagree.
**Analyze again** first opens a panel (Dec 3, 2026): the note, filled in to change (up to 600 characters: the
brand, the kind, how much), the photos already saved, and **Add photo** for more (the package, its label, the menu;
up to 6 in all). `POST /api/meals/{id}/analyze {note?, photos?: [{photo, thumb}]}` replaces the note, adds the photos
after the others (`{id}-{n}.jpg`) and puts the meal back in line; Cancel changes nothing. **Delete meal** removes the
meal and all its photos.

**Foods remembered from history** (Dec 3, 2026). Every reading (new meals, Analyze again, and the scheduled task
through `meal-queue.js waiting`) gets the person's past foods from `mealHistory()` in `meals.js`: one line per food,
newest first (`name | amount | calories | how they were settled | when`), keeping the most trusted entry of each
(calories the person set > from a label or their note > reused from history > Claude's estimate; meals edited before
Dec 3 count as "you set"), up to 300 foods, plus their last 40 notes. The instructions tell Claude to treat a food
they've had before as the same brand and kind unless the photos or note say otherwise, reuse its calories scaled to
the amount, match food by food, and put brands in ingredient names ("Vegetable spring rolls (Trader Joe's)") so the
next match works. Each ingredient now says where its calories came from (`source`: `label`, `note`, `history`,
`estimate`, or `you` when the person typed or changed it; an unchanged ingredient keeps its source on Save). The
meal shows that as a tag ("from your history" in green, "from the label", "from your note", "you set this").
Checked with real Claude on Dec 3: "spring rolls, 2 of them" reused the Trader Joe's entry (270 for 3 -> 180,
"history"); "spring rolls from the Thai restaurant" did not.
Meal calories count as food eaten
everywhere (`computeFoodCaloriesForDate`, the Meals card's day total, the Calorie Deficit card).

Only the Mac's owner can log photos (`MEAL_OWNER_EMAILS`, comma-separated; if unset, the oldest account on the
Mac), because a Claude session on this Mac looks at them. For other accounts, and on the GitHub Pages copy, the same
card is called **Food** ("What you ate each day"): it shows the day's saved foods and its Log food opens the old
saved-foods menu. The photo screen also links to that menu ("Log a saved food instead"). Limits: 6 photos a meal, 8 MB per
photo and 24 MB a meal, 40 ingredients a meal, 80 meals a day, 20 GB per account, 200 Claude reads a day.

The **My Foods** card (a food-calories line chart with "Show More" per food, and the Log food / Show Foods buttons)
was removed on Dec 1, 2026 at the owner's request; the Nutrition tab is now Meals (or Food), Calorie Deficit, then
Grocery List. Log food lives only on the Meals/Food card.

### Cardio photos and the Cardio Log card (Dec 2, 2026)

Every cardio screen (Treadmill, Stair Master, Hiking, Mountain Biking, Elliptical; phone and desktop) has an optional
**Photos** row like Log food's: up to 6 pictures of the workout (the machine's screen, the trail, you at the gym).
Each photo is resized on the device (`prepareMealPhoto`: at most 1568px plus a 480px square) and saved on the Mac as
soon as it's picked: `POST /api/cardio-photos {photo, thumb}` answers `{id}`; `GET /api/cardio-photos/{id}[?size=thumb]`
serves it; `DELETE` removes it (`server/cardio-photos.js`, files in `DATA_DIR/cardio-photos/{uid}/`, table
`cardio_photos`). Nobody reads them, so every account on the Mac can use them (150 a day, 8 MB each, 5 GB per account).

The entry keeps the ids: `workoutDataByDate[day][cardio].workouts[i].photos = [id, ...]`, plus `at` (when it was
logged), both set by `finishCardioEntry()` in every Log Calories handler before it saves. A photo still saving when
Log is pressed joins that entry once it's saved. Closing the screen (Close / Back) without logging deletes its photos.
Last-resort net: every 6 hours the server removes photos older than 2 days that the account's progress document
doesn't mention (never for an account whose progress can't be read).

The **Cardio Log** card (under Calories Burnt on the phone; above it on desktop) shows one day at a time: the cardio
calories, a tile per workout (its first photo, or the cardio's own picture with "+ Photo"), and "Also added" for
calories typed in with Add calories. Tapping a tile opens the workout: its photos (strip to switch), the numbers it was
worked out from, **Add photo** and **Remove photo**. Days from before entries were kept one by one show their total as
one workout; adding a photo to it turns it into a real entry (totals unchanged). The GitHub Pages copy has no Mac:
the card and the workouts show there, without any photo controls.

Try the reader by hand (Claude Code if signed in, else the key):
`node server/meal-ai.js plate.jpg label.jpg "note"` (every argument that is a file is a photo; the rest is the note).
Checked for real on Dec 1, 2026 with a separate server copy and a throwaway account: 3 pictures (a bowl, a menu, a
drink label) came back in 12 s as "Chicken burrito bowl with lemonade", 8 ingredients with amounts, 980 calories =
their sum, the drink's 140 calories taken from its label.
`server/` has its own `package.json` for `@anthropic-ai/sdk` (run `npm install` there after a fresh clone).

### Grocery List (both copies)

A **Grocery List** card sits under Calorie Deficit (Nutrition tab on phones; after the Calorie Deficit card on the
desktop). Each row shows the item's picture, its name and an optional amount or note ("2 lb, the big tub"); ✕ takes
it off the list and tapping it edits it. **Add item** opens "Add to grocery list", with two sections that start
closed every time (tap a title to open it; "Your items · 3" shows how many are waiting). A green "Added Milk." note,
with room above it, shows for about a second and fades; a problem ("Type a name…") stays until it's fixed.
- **Your items**: everything added before that isn't on the list now, most often added first, as tiles with their
  pictures. One tap puts an item back on the list with its amount and picture; the search box narrows them, and a
  search that matches nothing offers "Add "…" as a new item" (which opens New item with the name filled in).
- **New item**: a name, an amount or note, and a picture: an uploaded photo (cropped to a 256px square), an image link
  (https://), or nothing, which shows the emoji for the name (🛒 for things that aren't food). Typing the name of a
  saved item reuses it instead of making a copy.
- Editing an item (tap it on the list) changes the saved item, so the change is there next time; **Delete from my
  items** removes it from the list and the saved items (and its uploaded photo from the picture store).

Data: `groceryItems` (id -> `{id, name, amount, imageUrl, timesAdded, lastAdded}`, every item ever added, at most
500) and `groceryList` (item ids, in the order added), saved with the rest of the person's data in
`users/{uid}/progress/data` (`saveUserData`), so it works the same on Firebase and on the Mac. Uploaded pictures are
`img:<id>` references to `users/{uid}/images/{id}`, like workout and food pictures (`referencedImageIds` includes
grocery items, so `syncImageStore` saves and cleans them up). Test: `node test/grocery-test.js`.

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
- Metrics tab (Dec 2, 2026; slide 3, Profile moved to slide 4; on desktop the same cards sit above User Profile):
  trends worked out from what's logged, nothing new saved (`renderMetrics()`, drawn only while on screen;
  `updateCharts()` redraws it). Cards: **At a glance** (last 4 weeks vs the 4 before: workout days, workout calories,
  cardio minutes, lifting sets, per week); **Cardio intensity** per machine: calories per minute and **Effort** (METs =
  cal/min x 200 / (3.5 x kg), using the weight saved with the session or the nearest weigh-in, so weight loss doesn't
  read as slacking), last 5 sessions vs the 5 before, a chart per session with a 5-session average (views: Cal/min,
  Effort, Minutes; treadmill Speed/Incline; hiking uses calories per 1,000 steps); **Strength** per lift: estimated
  one-rep max (Epley, weight x (1 + reps/30), best set of each day), heaviest set and volume, last 3 days vs the 3
  before ("Getting stronger" / "Losing strength"); **Body weight** (trend line through the last 30 days' weigh-ins,
  30-day change from the weigh-in ~30 days ago); **Food** (last 30 days: days logged, eaten and deficit per logged day,
  via `deficitDay`). The range (30/90/365 days/All, remembered in localStorage `metricsRange`) applies to Cardio and
  Strength. Verdicts use +/-3% as "about the same".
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

Phone first (the phone layout applies at 768px wide and below): a bottom tab bar (Activity, Nutrition, Metrics, Profile;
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
    node test/meals-test.js       # meal photos on the Mac server: 1-6 photos per meal, ?n=, ingredient edits (total = sum), older meals, the photos column, meal-queue.js, the drive check
    node test/meal-ingredients-test.js # what Claude is sent: all photos in one request (Claude Code and the API, both stand-ins), ingredients, total = their sum
    node test/meal-claude-code-test.js # meal photos read through Claude Code signed in on the Mac (stand-in program)
    node test/grocery-test.js     # Grocery List in Chrome: add with photo/link/emoji, remove, one-tap reuse, search, edit, delete, reload, 320px, desktop (needs playwright-core)
    node test/cardio-photos-test.js # cardio photos on the Mac server: add, thumbnail, only your own, limits, delete, the 2-day sweep, account delete
    node test/cardio-photos-e2e-test.js # cardio photos in Chrome: photo row, Log keeps them, Close deletes them, Cardio Log card, one entry (add/remove), old day totals, no-Mac copy, desktop (needs playwright-core; SHOTS=dir)
    node test/metrics-test.js     # Metrics tab: 4th tab order, empty cards, known-answer data (cal/min up 14%, effort vs weight loss, stronger/weaker lifts, weight trend, food), views, picks, range, 320px, light, desktop (needs playwright-core; SHOTS=dir)
    node test/meal-history-test.js # Analyze again with a note and photos (limits), past foods sent to Claude, history reuse, sources, the history text, meal-queue.js
    node test/meal-again-e2e-test.js # the Analyze again panel in Chrome, source tags, the next meal from history, 320px (needs playwright-core; SHOTS=dir)
    node test/meals-e2e-test.js   # Log food in Chrome: several photos (remove, add, max 6), Meals card, photo strip, ingredients, Edit, older meals, desktop (needs playwright-core; SHOTS=dir saves screenshots)

Run both before deploying rule or sign-in changes.
