# Claude Code skills

Claude Code skills are user-configurable. This directory holds the skills
the factory installs; it ships with a template only, no real skills.

## What a skill is

A skill is a directory with a `SKILL.md` file. The file starts with
frontmatter that names the skill and describes when to use it:

```yaml
---
name: my-skill
description: What the skill does and when Claude Code should use it.
---
```

Claude Code reads the description and invokes the skill when the current
task matches it. The body of `SKILL.md` is the instruction the session
follows. Keep it short and specific to one job. A skill that tries to do
everything is invoked for the wrong tasks and ignored for the right ones.

## Where skills live

There are two scopes. Use the one that matches who should get the skill.

- User-level: `~/.claude/skills/<name>/SKILL.md`. Every Claude Code
  session run by the factory user on the iMac sees it, including every
  daemon session. Use this for factory-wide rules, for example a review
  checklist or commit message rules.
- Project-level: `<repo>/.claude/skills/<name>/SKILL.md`. Only sessions
  working in that repository see it. Use this when a repository has its
  own conventions. It travels with the repository through git.

This repository manages the user-level skills. Add a skill here and the
installer copies it into `~/.claude/skills/` on the Mac.

## How to add a skill

1. Copy the template:

   ```sh
   cp -R skills/_template skills/my-skill
   ```

2. Edit `skills/my-skill/SKILL.md`: fill in `name` and `description`,
   then write when to use it, the instructions, and what not to do.
   The `name` must match the directory name.
3. Install it on the Mac:

   ```sh
   bash scripts/install.sh --with-skills
   ```

   The installer copies every `skills/<name>/` directory except
   `_template` into `~/.claude/skills/<name>/`. A skill whose installed
   `SKILL.md` is identical is skipped. A skill whose content differs is
   overwritten, and the installer says so. Re-running the installer is
   safe.
4. To remove a skill, delete it from `skills/` and also delete
   `~/.claude/skills/<name>/` on the Mac. The installer never deletes
   installed skills on its own.

The `_template` directory is a placeholder. It is never installed.

## Factory constraints

Skills shape how work is done inside a role. They never change who owns
the flow. The daemon owns dispatch, order, state, push, and PR creation.
A skill must not:

- push a branch or create a pull request,
- ask the owner a question,
- override the daemon-owned flow or the role it runs in,
- change the dashboard binding. The dashboard stays on 127.0.0.1 only.

Sessions are role-scoped: planner, implement, and review each have a
limited set of tools. A skill that asks for a tool its role does not have
does not work. Write the skill for the role that will use it, and keep it
to that role's job.

## How to verify

After installing, start a session on the Mac and ask it to list the
skills it can use, for example by running `claude` and asking which
skills are available. Then give it a task that matches the skill's
description and check that it follows the skill's instructions.
