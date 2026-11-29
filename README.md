# Smart Calorie Tracker

Live at https://adam01140114.github.io/WorkOut/ (GitHub Pages, `main` branch). The whole app is `index.html`.
`script.js` is an old copy of the app's code and is not loaded by any page.

## Firebase (project `workout-b4051`)

- Sign-in: Firebase Auth, email and password.
- Data: Firestore. `users/{uid}` holds the profile; `users/{uid}/progress/data` holds workouts, food, weight and streaks.
- Today's Goal (workout entry screen): total reps for that exercise on the chosen day, 100 by default.
  Custom goals are saved per exercise as `workoutRepGoals` in `users/{uid}/progress/data`. Until Nov 29, 2026
  the goal was weight x reps volume, saved as `workoutGoals`. That field is no longer read and is dropped on the next save.
- Security rules: `firestore.rules`. Each signed-in person can read and write only their own `users/{uid}` data, and the rules never expire.

The project first ran on Firestore "test mode" rules, which expired on Sep 18, 2026. After that every database read was refused. Sign-in still worked, but the app couldn't load the profile and showed the sign-in box again with no message. The rules were replaced on Nov 29, 2026, and the app now explains a failure like that on the sign-in box.

Deploy rule changes (Firebase CLI logged in with access to the project):

    firebase deploy --only firestore:rules --project workout-b4051

## Tests

    node test/rules-test.js       # checks firestore.rules with Google's rules test API (no real data touched)
    node test/app-auth-test.js    # headless Chrome sign-in flow with Firebase stubbed (needs playwright-core)
    node test/goal-test.js        # Today's Goal on the workout entry screen: reps, 100-rep default (needs playwright-core)

Run both before deploying rule or sign-in changes.
