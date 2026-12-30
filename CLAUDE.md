# vknewsblog: the robot behind vkchronicle.com

This repo finds Visual Kei news, writes posts and pushes them into a second repo, `vkchronicle`, which is the website. The two sit side by side in the same parent folder. `lib/paths.js` finds the site; GitHub Actions overrides it with `SITE_REPO_PATH`.

It runs on GitHub Actions (`.github/workflows/scheduled-jobs.yml`), not on this computer. After each run it commits its own state files back here.

## Before you start

1. Run `git pull --ff-only` here and in `../vkchronicle`. The robot commits to both several times a day, so being behind is normal.
2. If either pull refuses, stop and tell the user. Don't force, reset or discard anything.

## Rules

- **Running a script publishes to the live site.** Most scripts commit and push to `vkchronicle`. Ask the user before running one. To check code without publishing, use `node --check <file>`.
- **Don't edit the state files by hand** (`posted*.json`, `recent-*.json`, `reviewed-albums.json` and similar). They stop duplicate posts, and the robot owns them. If one conflicts, keep GitHub's version.
- **Never hardcode a folder path.** Import `siteRepo` from `lib/paths.js`.
- **A band bio is written once and never rewritten.** `enrich-band.js` skips any page with `bio_sources:` (only `--rewrite`, on the user's say-so, overrides it). Afterwards only `band-status-check.js` (yearly, 3 Jan) touches it, and only to add a dated paragraph when a band breaks up, pauses or returns. Bios use only facts from their sources; a page with too little stays as it is. A page can pin its articles with `wikipedia:` and `ja_wikipedia:` front matter when the name lookup picks the wrong one.
- **New band pages come from `band-builder.js`** (hourly): a post label with 2+ news stories in 90 days, a Wikipedia article calling it visual kei, and no page with the same Wikidata item is proposed on Telegram through the news bot (B-numbered; reply ok/skip). Skipped bands are never proposed again. It also keeps each page's `aliases:` (every spelling our posts use), which the site uses to link posts and band pages, so don't remove that field. State: `band-candidates.json`.
- **Check AI-written bios with `isRefusal` from `lib/refusal.js`** before saving them, so a refusal never reaches the site.
- **Never put a vk.gy picture on a post.** It blocks our image proxy, so the picture dies later. Use `findPostImage` from `lib/images.js`.
- **vk.gy turns away scripts** (Cloudflare check, since Dec 2026). Release lists come from CDJapan's calendar through `lib/cdjapan-releases.js`. Don't try to get past the check.
- **Duplicate checks live in `lib/duplicates.js`** and read the site's own `_posts`. `recent-titles.json` is no longer used.
- **Secrets live in `.env` here and in GitHub Actions secrets.** Never commit them. This repo is public.
- **Daily, weekly, monthly and yearly jobs run from `due-jobs.js`, not GitHub's scheduler** (which skipped most of their slots: the November 2026 recap and video posts were lost that way). cron-job.org starts the hourly run; it asks `due-jobs.js` what's due, runs it, and records it in `job-runs.json`. A missed slot runs the next hour, within its catch-up window; a failing job gets 3 tries per slot. To add one: an entry in `JOBS` in `due-jobs.js`, and a workflow step with the same `if:`/`run:` shape as the others. The monthly posts also accept `--month YYYY-MM` to make a missed month (dated the 1st it was due).
- **Setlists come from press live reports** (`livereport-setlists.js`, daily): barks.jp's feed and SPICE's report listing, for bands with a page on the site. Claude reads the setlist block; the code keeps only songs that are a whole line of it, and the date and venue only if the article has them. Each page credits and links the report. LiveFans (`livefans-pipeline.js`, now off the schedule) refuses GitHub's machines with 403s, and natalie.mu answers scripts with a bot check: don't try to get past either. State: `posted-livereport-setlists.json`.
- There is no YouTube account side any more (no playlist, no uploaded videos, no YouTube login). Only the read-only `YOUTUBE_API_KEY` is used, to find official videos to embed.

## Where a change belongs

- How posts are found, written, tagged or scheduled: here.
- How the site looks, its pages, or fixing one published post: `../vkchronicle`.
- If you change the format of something the robot writes (front matter, `_data` files), check the `vkchronicle` templates that read it, and change both together.

After pushing, check the next run: `gh run list -R tetsuakira-vk/vknewsblog -L 3`.

## Instagram

- `instagram-poster.js` sends each new news post (and at most 2 interviews a month) to Telegram with Post / Skip buttons. Nothing goes to @vkchronicle without a press. It runs after `pipeline.js` every hour, and cron-job.org starts it at :03, :23 and :43.
- Approve by replying to the Telegram message (ok, skip, only, collab), or in one message by number (`ok 41 42 skip 43`, `ok all except 44`). Telegram drops a button press after about 3 minutes unless a bot answers it, and the robot runs only every 20 minutes, so buttons work only if pressed just before a run.
- Approvals use their own Telegram bot (secret `INSTAGRAM_TELEGRAM_BOT_TOKEN`), because button presses on the news bot went missing. Without that secret the news bot is used.
- A post becomes 2 pictures when one of its labels names a band profile with a `photo:`: the story picture, then the band photo cut to the same shape (shown whole on black when cropping would lose too much). An `instagram:` handle on the profile tags the band, adds "Follow @handle" to the caption and offers a collaborator-invite button. If Instagram refuses the tag, invite or second picture, it posts with less.
- Its state is `instagram-queue.json`. Like the other state files, don't edit it by hand.
- Two monthly features come from `instagram-features.js` (hourly, does nothing unless one is due): **interview of the month** on the 12th (photo, 2-3 quotes the code checks word for word against our article, a card crediting the original site) **setlists of the month** on the 21st (3 setlists from the past 5 weeks, one per band, the bands with the most stories on the site in the past year first) and **"Out in <month>"** on the month's last day (CDJapan's releases, one slide each, plus what's announced for next month). Weekly was tried on paper and dropped: most weeks have only 1-3 releases. Cards are drawn with `sharp` (`lib/cards.js`), saved in `instagram-cards/` and committed, and `instagram-poster.js` sends them to Telegram for ok/skip on its next run. If there's no interview to feature, it messages instead. State: `instagram-features.json`. Try one without touching state: `node instagram-features.js --make releases 2026-12 --dry --out <dir>`.
- `node instagram-poster.js --dry --since <date>` shows what would be sent, and sends and posts nothing. `instagram-check.js` (manual job `instagram-check`) tests the token without posting.
