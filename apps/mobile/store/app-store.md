# App Store listing

What goes into App Store Connect for the iOS app. Paste the fields as they are; the limits are
Apple's. Screenshots: "iPhone with Dynamic Island (medium display)", the size Apple requires,
belong in `store/screenshots-medium/` (1206 × 2622); the large display (1320 × 2868, optional)
belongs in `store/screenshots/`. The old swarm-era screenshots, video and capture flows were
removed rather than shipped as product documentation. Before submission, record a fresh direct
agent/machine-run path and retake every screenshot with current task UI. The first version is for
iPhone only (`ios.supportsTablet: false`): no iPad screenshots are needed.

## App information

- **Name** (30): `Kovan` — if the name is taken: `Kovan: Agents in Your Pocket`
- **Subtitle** (30): `Your team's coding agents`
- **Bundle ID:** `dev.alperkayan.kovan`
- **Primary category:** Developer Tools. **Secondary:** Productivity.
- **Content rights:** the app shows content its users write (prompts, code, comments); no
  third-party content we license.
- **Age rating:** none of the questionnaire's content applies (no violence, gambling, mature
  themes, no unrestricted web browsing; links open in the browser). Messaging between users:
  yes (comments and messages inside a workspace's members only). Result: 4+ (Apple may set 9+
  for user-to-user messaging).
- **Privacy policy URL:** `https://kovan.alperkayan.dev/privacy/`
- **Support URL:** `https://kovan.alperkayan.dev/contact/`
- **Marketing URL:** `https://kovan.alperkayan.dev/`
- **Price:** free. No in-app purchases. Kovan does not sell model usage; people use their own
  model provider keys or harness subscriptions outside the app.

## Version text

**Promotional text** (170):

> Watch your team's AI coding agents work, answer their questions and approvals, and steer
> them from your phone. Your code keeps running on your own computers.

**Description** (4000):

> Kovan is a shared workspace where a team and its AI coding agents build software together.
> The work runs on your computers and machines registered to you; Kovan on iPhone keeps you in it
> when you're away from your desk.
>
> SEE WHAT'S RUNNING
> Every active task in your workspaces, with each person's and each agent's lane streaming as
> it happens: what the agent read, ran and changed, and why.
>
> ANSWER WHAT NEEDS YOU
> Approvals ("may I run this?"), questions from agents, tasks waiting for a yes and agent runs that
> stopped for input collect in one "Needs you" list. Answer from a notification or the app.
>
> STEER AND START WORK
> Message your agent while it works, ask an AI teammate for something, create a task on a new
> branch, or delegate work to an AI teammate. The work starts on your desktop or another machine
> registered to you.
>
> REVIEW CHANGES
> Read a task's live diff file by file, leave comments on a line and answer your team's.
>
> SEE PROVIDER-REPORTED USAGE
> Model use per task, per model and per workspace, plus the monthly agent limits your workspace's
> owner sets. These are informational provider-reported usage/cost figures, not Kovan billing.
>
> Kovan on iPhone doesn't run agents or edit code itself: it watches, answers and steers. You
> need a Kovan account and the Kovan desktop app (macOS, Windows, Linux), or another machine registered to your account, for the work to run on.

**Keywords** (100):

`ai,agents,coding,code review,developer,team,git,claude,codex,approvals,ide,devtools`

**What's new** (first version): `First release.`

## App Privacy ("Data types")

Collected, linked to the person, not used for tracking:

| Data                                                                      | Type in Apple's list              | Why                               |
| ------------------------------------------------------------------------- | --------------------------------- | --------------------------------- |
| Name, email address                                                       | Contact Info                      | App functionality (the account)   |
| User ID                                                                   | Identifiers                       | App functionality                 |
| Device ID (the push token)                                                | Identifiers                       | App functionality (notifications) |
| What people write: prompts, comments, messages                            | User Content → Other User Content | App functionality                 |
| Crash data (only if the person turns error reports on in the desktop app) | Diagnostics                       | App functionality                 |

Not collected: location, contacts, browsing history, purchases, financial info, health. No
third-party advertising or analytics SDKs. Tracking: **No**.

## Sign-in for review (App Review Information)

- **Sign-in required:** yes.
- **User name:** the `REVIEW_ACCOUNT_EMAIL` on the server.
- **Password:** the `REVIEW_ACCOUNT_PASSWORD` on the server (`secrets/app-review.txt` on the
  release Mac has both).
- **Attachment:** record a new `store/review-demo.mp4` before submission: the path below on an
  iPhone simulator, from starting work to its diff. The old swarm-era video was removed.
- **Notes:**

> Kovan is the phone companion of a desktop coding tool: agents run on computers, the phone
> watches and steers them.
>
> To sign in: tap "Other ways to sign in", type the review email in the page that opens and
> tap "Continue with email". For this one account the page asks for the password instead of
> sending an email. (Sign in with Apple works too, but a new Apple account starts with no
> workspace to look at.)
>
> The review account is in the "Kovan Demo" workspace (a small sample shop with tests),
> connected to a demo machine registered to that same review account, so work started from the phone really
> runs:
>
> 1. Open "Kovan Demo", tap "New task", type a title (for example "Sales tax") and a first
>    prompt such as "Add taxCents(cart, ratePercent) that rounds to the nearest cent, with a
>    test". Tap "Start".
> 2. The demo machine claims the work and starts its configured agent. The app shows the machine
>    run state rather than pretending the phone runs the agent.
> 3. Within half a minute the agent starts: "Lanes" streams what it reads, runs and changes,
>    "Tasks" shows the plan, and "Changes" shows the resulting diff once it is done (a few
>    minutes). Approvals and questions can be answered from the phone.
>
> Earlier tasks are under "History" in the workspace.
>
> The demo machine's agents can only work in a sample repository and spend at most a few
> dollars a month. Account deletion: Account → "Delete account…" (deleting the review account
> removes its access to the demo workspace; please tell us if you need it restored).

## Screenshot captions

No submission-ready screenshots exist right now: the old set showed the removed swarm UI and was
deleted. Retake six screenshots with the current direct-agent/machine-run UI before submission.
Suggested order and captions:

| Screenshot      | Caption                                     |
| --------------- | ------------------------------------------- |
| 01-home.png     | Everything that needs you, in one list      |
| 02-lanes.png    | Watch every agent work, live                |
| 03-tasks.png    | See where each task stands                  |
| 04-start.png    | Start work with a clear first prompt        |
| 05-finished.png | Watch the run finish and inspect the result |
| 06-changes.png  | Review the changes, comment on a line       |

Retake 01 with a few waiting cards (an empty home sells nothing), and use current task/machine-run
copy throughout. Do not ship images or video of the removed swarm UI.
