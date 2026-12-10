# Research: on-device app categorisation (2026-12-10)

Researcher run with real searches (the first run answered from memory; the definition was fixed). Sources are official pages unless marked.

| Platform | Finding | Source |
|---|---|---|
| Android | `ApplicationInfo.category` is a fixed enum (UNDEFINED, GAME, AUDIO, VIDEO, IMAGE, SOCIAL, NEWS, MAPS, PRODUCTIVITY, ACCESSIBILITY). Set from the app's manifest `appCategory`, or by the installer via `setApplicationCategoryHint`. Opt-in for developers, so many apps will be UNDEFINED (rate NOT found; must be measured on pilot devices). No health, education, finance or shopping bucket. | developer.android.com ApplicationInfo and application-element pages |
| Windows | No standard on-device category found for desktop apps. Store categories exist only as server-side listing data. Microsoft Family Safety limits are per app, not per category. ("No local API" is an inference from not finding one.) | learn.microsoft.com MSIX categories; support.microsoft.com app limits |
| macOS | `LSApplicationCategoryType` (`public.app-category.*`) is required only for Mac App Store apps; direct-download apps likely omit it. Full value list UNVERIFIED (Apple doc page returned no text). | Apple DTS engineer, developer.apple.com/forums/thread/785798 |
| Never-upload list | No authoritative machine-readable list of crisis or helpline apps found. Charity-curated, ORCHA-vetted libraries exist but are not blocklists; a peer-reviewed study found 6 of 69 suicide apps had wrong helpline numbers, so existing lists are only a seed. Categories cannot express "crisis". | orchahealth.com; PMC11751985 |

## Recommendation for v1
- Closed set of buckets the platforms already provide ("about 8" was a suggestion; the spec keeps its nine category keys, D28). Android: map `ApplicationInfo.category`, UNDEFINED becomes "Other". macOS: map `public.app-category.*` to the same buckets, missing becomes "Other". Windows: everything "Other", optionally a small hand-made map of the top ~50 apps.
- Never-upload: a small hand-curated package/bundle-ID list shipped in the agent and checked on the device; listed apps are dropped entirely (identity and time). Review regularly; state openly it is not exhaustive.
- Unclassified apps (spec D29, "drop the identity, not the time"): their time is kept and their name is never sent. In category mode they count as "Other"; in per-app mode they upload as `_other`, and only catalogued apps are named. An earlier draft of this note also suggested a fail-closed rule (drop unclassified apps). It is withdrawn: it contradicted "UNDEFINED becomes Other", and on Windows, where every app is unclassified, it would drop almost all usage.
- Honest v1 wording: "Category data is best-effort. Unclassified apps are grouped as Other, and some sensitive apps are excluded by a curated list."

## Still unverified
Android UNDEFINED rate; whether Google Play sets the installer hint; full Apple value list and how many Mac apps set it; any Windows local category API; how Windows parental tools classify apps; any machine-readable crisis-app list.
