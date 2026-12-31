# Release notes

What changed in hearth, newest version first, for the people who use it. The app shows this file at
**Settings → Release notes**, and the sidebar shows the version you're on beside the build (`hearth v0.10.0 · ec05900`).
Everything above the first version (this part) is for us and isn't shown.

<!--
How to add a release (CLAUDE.md, "Release notes", is the rule):
- A commit with a medium or large change bumps `version` in package.json and adds its release here, at the
  top, in that same commit (no commits that only bump the version): `## [X.Y.Z] - YYYY-MM-DD`, then its
  bullets. A minor bump (0.11.0) for something new or changed, a patch bump (0.11.1) for a fix worth a note.
  Tiny fixes, refactors, tests, docs, benches and scorecards bump nothing and get nothing: the build's sha
  still tells every deploy apart.
- `- **What's different, in a few words.** A sentence or two on what it means for the person using it.`
  Their words, not the diff's: what they can see or do now, or what stopped going wrong.
- Everyone who can sign in reads these, and the repo is public: no machine names, no real chats or
  prompts, nothing private. Say "admins can…" for something only admins see.
- Two sessions landing at once both bump to the same number: whoever lands second takes the next one on
  rebase (server/release-notes.test.ts fails on a repeat, and on package.json disagreeing with the top).
- Versions 0.2.0 to 0.10.0 were numbered after the fact, on 2026-11-29, one per day of the commit history
  from 2026-11-17 (hearth was 0.1.0, untouched, until then). Their entries were written from the commits.
-->

## [0.22.2] - 2026-12-31

- **↻ in a locked chat opens your latest chat too.** The reload button at the top of a locked chat now takes you to
  your most recent normal chat, as locking does, instead of a blank new one. In a private chat it still starts a new
  chat.

## [0.22.1] - 2026-12-31

- **A locked chat that locks opens your latest chat.** When the screen locks or the page sits idle in a locked chat,
  hearth now opens your most recent normal chat instead of a blank new one (a new chat only if you have none).

## [0.22.0] - 2026-12-31

- **See how far a locked chat has been read for memories.** The end of a locked chat now says how far it has been
  read, for example "read up to 9:42 PM · 30 messages still to read", or "all read" once it's caught up.
- **Locked memories name the chat they came from.** Each one now shows its chat's title in place of "from a locked
  chat", and tapping the title opens that chat.

## [0.21.1] - 2026-12-31

- **Long locked chats are read whole.** The first time you add to a locked chat from before locked memories, or after a
  long stretch in one, hearth reads all of it for memories, a piece at a time, instead of only its most recent part.

## [0.21.0] - 2026-12-31

- **Locked chats remember too, under the same lock.** What you share in a locked chat can now be remembered for your
  other locked chats, the way a normal chat learns memories, about you and about the assistant. They're sealed with your
  PIN like the chats, used only in locked chats, and never show up anywhere else. While a locked chat is unlocked you can
  see, edit and forget them under Locked memories, beside your locked chats.
- **"Not remembered" works in locked chats.** Start a message with [no extraction] and nothing is learned from it or
  its reply.
- **Turning the PIN off counts locked memories.** If you have memories from locked chats, turning the lock off asks
  first, as it does for locked chats, and deletes them with it.
- **Admins can choose how locked chats are found.** The word that lists them in Search chats can now be set when
  hearth is installed.

## [0.20.5] - 2026-12-31

- **A picture survives a reload.** Reload hearth while a picture is being drawn, and when you open the chat again its
  card picks the picture up. If hearth itself restarted and lost it, the card now says so.
- **Draw it again repeats the right picture in locked chats.** A second picture drawn from a card now keeps its
  seed, so drawing it again later makes the same picture instead of a different one.

## [0.20.4] - 2026-12-31

- **A picture keeps drawing when you leave its chat.** Go to another chat mid-picture, or let a locked chat lock, and
  the picture carries on; open the chat again within 5 minutes and its card picks it up, or shows it if it's done.

## [0.20.3] - 2026-12-30

- **A picture keeps drawing when your screen locks.** If the connection drops while a picture is being drawn (a
  phone locking for a moment), hearth finishes it anyway and the card picks it up when you come back. It's held in
  memory for 5 minutes, never saved. Stop still stops it.

## [0.20.2] - 2026-12-30

- **A locked chat that locks takes you to a new chat.** When you leave the page or stop using it in a locked chat,
  there's no PIN screen any more: hearth goes to a new chat, and nothing of your locked chats stays on screen. To
  carry on, open it again and enter your PIN. Private chats lock as before.

## [0.20.1] - 2026-12-30

- **Draw another opens its card at the end of the chat.** The new card used to appear under the reply it came from,
  however far up the chat that was; now it opens at the bottom, where you are, and stays at that point in the chat
  after a reload. The assistant hears about the picture there too, with your next message.
- **Draw another no longer stops after six.** After six more pictures from one card, Draw another quietly vanished.
  Now you can keep going (up to a hundred, and the card says so if you get there). The assistant is told about the
  latest three in full and only counts the ones before them, so a long run of pictures doesn't slow the chat down.
- **Draw another after a reload draws something new.** It started from the picture's own seed, so with the same
  description it drew the same picture again.

## [0.20.0] - 2026-12-30

- **Draw another keeps the picture you have.** Under a picture, Redraw draws it again in its place (what Draw another
  used to do), and Draw another now opens a new card below it, filled in from that picture, so you can change the
  description, shape or quality before drawing. Both pictures stay, and each one is remembered on the reply after a
  reload, up to six more per card.
- **The assistant recognises itself in pictures.** When a picture is drawn with a LoRA that draws the assistant (admins
  mark it in the catalog), it's told the person in the picture is itself, so its comment is about how it came out
  rather than about your looks.
- **Reloading from a private or locked chat starts a new chat.** The reload button (and tapping hearth's name) used to
  reopen the private or locked chat, asking for your PIN again; now it comes back to a new normal chat.

## [0.19.0] - 2026-12-29

- **Pictures can use a LoRA.** Admins can list LoRAs for a drawing model in the catalog (the chart's
  `drawing.catalog`, each one's file on the image server), and the picture card then shows a box for each one under
  the tier that uses that model. Ticking it adds the LoRA's trigger words to the description, so you see exactly what's
  sent, and the picture is drawn with it; Draw it again uses it again, and the caption says it was used. A LoRA follows
  its model: on a model only admins may use, only admins see it.

## [0.18.0] - 2026-12-06

- **Replies don't stop to re-read your chat.** hearth can now keep chat replies and its background work (memories,
  titles, summaries) on their own slots in the model server, so a conversation stays where it was already read
  instead of being read again from the start, which could add seconds to a reply. Two people can still be answered
  at once, each keeping their own slot while they chat. With it on, memory and title updates run one at a time, so they may land a little later after a busy
  chat, and the translation popup no longer waits behind them. Admins switch it on with `HEARTH_OLLAMA_PIN_SLOTS` (the chart's `ollama.pinSlots`); it needs an Ollama
  that forwards `id_slot`.
- **Admins can see the model slot under each reply.** Settings → Debug → "Show the model slot under each reply":
  on replies that come in while the page is open, which slot answered and why, any wait, and how long the model
  took to read the chat (well under a second when it was still cached). Off by default.

## [0.17.2] - 2026-12-04

- **Leaving your locked chats locks them again.** Once you leave them for a normal chat, a private chat or Memories,
  their names and what's in them need your PIN again. Before, they stayed open
  until the page was hidden or idle for five minutes. Moving between locked chats still doesn't ask.

## [0.17.1] - 2026-12-04

- **Leaving your locked chats hides their list.** Starting a new chat, a private chat or going to Memories now takes
  the list of locked chats out of the sidebar, so it no longer stays beside a normal chat.

## [0.17.0] - 2026-12-04

- **Long chats keep reading what you said.** Once a long chat is summarized, hearth now reads everything you wrote
  in the summarized part, word for word, beside the summary, not just the summary's version of it. Chats that were
  already summarized get this on your next message.

## [0.16.0] - 2026-12-02

- **Rename a locked chat.** Once they're unlocked, ✎ beside each one renames it. Suggest
  asks for a title, as it does for your other chats. The new name is sealed with the rest of the chat, and hearth never
  changes it after that.

## [0.15.0] - 2026-11-30

- **Locked chats: a private chat you can pick up on another device.** Start one from New chat ▾ → New locked chat, or
  tap "Keep it as a locked chat" in a private chat. It's saved, but sealed with your PIN: nothing in hearth can read it
  without you, it's never searched or remembered, and it locks like a private chat when you leave the page or stop
  using it. Your PIN (or your password) opens it again, on any device.
- **Locked chats stay out of your chat list.** They never show there, and their names show only once you've
  unlocked them.
- **Your PIN now matters for more.** Locked chats need a PIN; if you set yours before today, change it once (the same PIN
  is fine) to start using them. Turning the PIN off deletes your locked chats, and hearth asks first. If you forget both
  your PIN and your password, nobody can open them.

## [0.14.0] - 2026-11-29

- **FLUX.3 Image Klein, when an admin chooses it.** Admins can pick FLUX.3 Image Klein for Fast, Hi-Res or for
  changing pictures, in Settings → For everyone → Drawing, and choose whether everyone may use it. Its changes keep the
  picture as it was while looking more like a Hi-Res picture. Nothing switches to it on its own.
- **Admins choose the model that changes pictures.** Change it has its own setting now, Changes, with its own model and
  who may use it. It starts as Fast's model, as before, and the card says which model makes the change.

## [0.13.0] - 2026-11-29

- **Lock your private chats with a PIN.** Set one in Settings → Private chats, and a private chat locks the moment
  you leave the page (another app or tab, the home screen, your phone locking) or after 5 minutes untouched, and
  reading aloud stops. Your PIN, or your password, brings it back; five wrong tries end the chat instead of showing it.

## [0.12.2] - 2026-11-29

- **A × to close Settings.** On a phone the Settings dialog filled the screen, leaving only its edge to tap. Settings
  and the release notes now have a × at the top right, and their title line stays in view as you scroll.

## [0.12.1] - 2026-11-29

- **The comment on a picture says what's really in it.** It went by what the picture was meant to show, so it could
  praise a change that hadn't happened. It now looks first and comments on what it saw.

## [0.12.0] - 2026-11-29

- **The assistant sees the pictures it draws.** It looks at each finished picture once and keeps a few sentences on
  what's in it, so it knows how the picture turned out and changes it better. Only those sentences are kept, never
  the picture.
- **Have it comment on a picture.** Tick the box on the drawing card and it says a sentence or two about each finished
  picture, under it. The box is remembered in your browser.
- **Delete one of your messages.** The × beside each message you sent deletes it, after asking, along with the reply
  right after it unless you untick that.

## [0.11.1] - 2026-11-29

- **"Now change it so…" offers to change the picture.** In a chat with many pictures, asking to change the one just
  drawn brought a card for a new picture instead. It now offers Change it, with the change written as a short
  instruction.

## [0.11.0] - 2026-11-29

- **Change a picture instead of drawing a new one.** Send a photo and ask for a change ("put a hat on him"), or ask
  to change a picture hearth just drew ("make the sky darker"), and the card offers both: **Change it**, which keeps
  the rest of the picture as it was (with the Fast model), or **Draw a new one** from the description, with Fast or
  Hi-Res. Photos and pictures still aren't kept, so after a reload there's only Draw a new one.

## [0.10.0] - 2026-11-29

- **A backup image server.** When the main image server is switched off, pictures go to a slower backup
  instead, if one is set up. The card says the backup is drawing it, and the caption says where it was
  drawn.
- **Version numbers and release notes.** hearth now has a version, shown in the sidebar beside the build
  (`hearth v0.10.0 · ec05900`), and this page, at Settings → Release notes, says what changed in each one.
- **A picture's caption says how long it took.** "Drawn in 28.4 seconds, seed 42", timed from pressing
  Draw to the picture, waiting and loading included.
- **Every drawing card's seed starts at 42.** Asking for the same picture again with a small change keeps
  the first picture's composition. The box still changes after each picture, and 🎲 rolls a new seed.
- **Fold a picture away, or remove it.** The bar above a picture folds it to one line (▾/▸) or takes it
  off the page (×); Draw it again brings the same picture back.
- **Choose the seed.** The card's Seed box sets the seed: the same seed, description, shape and model draw
  the same picture. Each picture shows its seed.
- **Setup scripts for the image server**, for whoever runs it, on Windows and Linux (`sd.cpp/`): they
  install stable-diffusion.cpp, download the models and run the server in the background.

## [0.9.0] - 2026-11-28

- **hearth can draw pictures.** Ask for one and the reply offers a card with the description it wrote:
  edit it if you like, pick Square, Wide or Tall, and press Draw. The picture is drawn on a separate
  machine's GPU in about half a minute, with progress and Stop. It's never stored, so Download the ones
  you want. Private chats can draw too.
- **Fast and Hi-Res.** The drawing card offers two qualities when you may use both. Admins choose each
  one's model, and who may use it, in Settings.
- **Settings.** The gear at the right of the title bar opens Settings: reading-aloud voices and speed for
  everyone, and for admins a debug switch (times on every message) and the controls that act for
  everyone (pause, model).
- **A second set of voices.** Pocket TTS voices sound more natural; pick one per language in Settings.
- **A reading speed per language.** A slider from 0.5× to 1.5× for English and for French, heard while it
  plays.
- **French in the French voice.** Reading aloud sends each sentence, and quoted French inside an English
  one, to the voice for its language. A reply with several paragraphs has a speaker on each.
- **Reading aloud on an iPhone works after leaving Safari.** A tap after coming back used to show Stop and
  stay silent.
- **hearth knows when you sent each message**, so "what time is it?" and "how much longer?" get the time
  right.
- **Admins can pause hearth** for 1 to 8 hours: every model call stops and hearth's models are unloaded,
  freeing the machine for something else. Everyone sees a banner meanwhile.

## [0.8.0] - 2026-11-26

- **Mention your plans and it keeps chatting.** "I have to head out in half an hour" no longer brings a
  goodbye: it leaves that to you.

## [0.7.0] - 2026-11-25

- **"For now" memories.** A trip, a visit or a deadline is remembered until its end date and comes along
  on every reply meanwhile. Afterwards it's rewritten in the past tense and waits under **Ended** on the
  Memories page for you to keep, edit or forget. A chat's first reply says which ones it knew.

## [0.6.0] - 2026-11-24

- **Fewer unrelated memories.** A short message like "ok" or "lol" no longer pulls in memories that have
  nothing to do with it, and real matches still come up.
- **See what was recalled.** Tap a time on "Recalled from earlier in this chat" to see what it was shown,
  and **↓ Latest** takes you back to the newest message.

## [0.5.0] - 2026-11-23

- **Long chats remember their own past.** Earlier parts of a long chat, folded into its summary, are found
  again when you ask about them.
- **Replies say what they drew on**: "Recalled from earlier in this chat" with the times, and "Remembered
  N things" (tap for the list).
- **Faster replies.** The chat model now has a helper that guesses ahead: the same answers, written a bit
  faster.

## [0.4.0] - 2026-11-19

- **Reading aloud.** The speaker under a reply reads it aloud, and Hear in the word popup reads the word
  you tapped, in voices you pick for English and French.
- **Suggest a title.** The rename box's Suggest asks for a new title. Keep it as it is, and hearth goes on
  retitling the chat by itself.

## [0.3.0] - 2026-11-18

- **Name your assistant.** On the Memories page, its own tab gives your assistant a name and a
  description, and hearth remembers what you establish about it, beside what it remembers about you.
- **`[no extraction]`.** Start a message with it to keep that message and its reply out of memories, the
  summary, titles and search.
- **Corrections reach older memories**, and the Memories page shows how much of the always-remembered
  allowance you're using.
- **It keeps talking while you keep writing**, even near bedtime.

## [0.2.0] - 2026-11-17

- **Private notes per chat.** The model can keep a plan it doesn't show you, for a story, a game or a
  quiz: ask it to plan in its notes. A reply says when it updated them, never what's in them.
- **Warmer, and glad to see you after time apart.** It also leaves it to you to end the chat.
- **It knows the time of day** on a chat's first message and after a break.
