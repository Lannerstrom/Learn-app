# Setting up Obsidian for the Learn app

The app doesn't need any Obsidian plugin. It reads and writes plain Markdown files in a vault folder on the server. Obsidian is just how you read those notes on your computer.

## 1. Make the vault

1. Install Obsidian from https://obsidian.md.
2. **Open folder as vault** → choose `~/Obsidian` (or **Create new vault** with that name in your home folder).
3. Settings → Files and links: keep **Use [[Wikilinks]]** on. The notes link to each other with `[[...]]`.

To use a different folder, add it to `learn-app.service` and restart the service:

```ini
Environment=VAULT=/path/to/your/vault
```

## 2. Install the skills

The app gets its teaching instructions from Claude Code skills on the server. They are not in this repo. Put these four folders in `~/.claude/skills/`, each with a `SKILL.md`:

- `course`
- `teach`
- `explain`
- `skillmap`

The skills write to the vault by its full path (`/home/tim/Obsidian/...`). If your vault is somewhere else, change that path in each `SKILL.md`.

## 3. Add a subject

Tap **＋** on the home screen and type a subject name, e.g. `Linear algebra`. Claude asks about your goal and starting level, then writes the plan. When you OK it, Claude makes the progress note, and the subject shows up in the dropdown.

The app counts a folder as a subject when it has a `Lessons/` folder or a note whose name ends in `Plan.md`. So you can also start one by hand: make a folder and put `<Subject> Learning Plan.md` in it.

## What the app writes

```
<Vault>/
  <Subject>/
    <Subject> Learning Plan.md   # the course plan (📋 in the app); topics in order
    Lessons/
      Progress.md                # where you are (📍 in the app)
      <Topic> lesson.md          # one note per lesson
      Recaps/<Skill>.md          # one-line recap, written on Clear
    Explanations/                # written by Explain / the Explain button on quizzes
    Skill maps/                  # one note per skill, linking to the skills it builds on
```

Claude can only add new notes and edit files in `Lessons/` and `Explanations/`. Your own notes stay untouched.

## Optional

- **Notes on your phone:** the app shows notes on its own, so you don't need this. To also open them in Obsidian mobile, sync the vault with Obsidian Sync, Syncthing or similar.
- **Math:** formulas are written in LaTeX (`$x^2$`). Obsidian shows them without any plugin.
- **Graph view:** lessons, skill maps and explanations all link to each other, so the graph shows how topics connect.
