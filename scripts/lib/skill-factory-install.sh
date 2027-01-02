#!/bin/bash
# The installers' skill-factory step (install-linux.sh and install-macos.sh source this; they define _t and warn).
#
#   skill_factory_install <the repo's skills/skill-factory> <the skills folder, ~/.claude/skills>
#
# The skill is one file, SKILL.md. The user can have changed the copy that is already there, so a copy that differs is
# kept before the new one takes its place: NEXT TO the skills folder (<...>/skills-before/skill-factory-<time>-XXXXXX/),
# because a second skill of the same name inside it could be loaded too. An identical copy is left as it is, and a link
# is never written through. The new file is put in place by a rename, so a step that fails leaves the old one whole.
# Returns 0 when the skill in place is the repo's, 1 when it is not (the reason was printed); the install goes on.
skill_factory_install() {
  local src="$1/SKILL.md" dir="$2/skill-factory" before="${2%/*}/skills-before" kept="" new
  local dst="$dir/SKILL.md"
  if [ -L "$dir" ] || [ -L "$dst" ]; then
    warn "$(_t skill_factory_link) $dir"
    return 1
  fi
  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then return 0; fi
  if ! mkdir -p "$dir" || ! new="$(mktemp "$dir/.SKILL.md.XXXXXX")"; then
    warn "$(_t skill_factory_failed) $dir"
    return 1
  fi
  if cp "$src" "$new" && chmod 644 "$new"; then
    if [ ! -e "$dst" ]; then
      if mv -f "$new" "$dst"; then return 0; fi
    elif [ -f "$dst" ] && mkdir -p "$before" \
      && kept="$(mktemp -d "$before/skill-factory-$(date +%Y%m%d-%H%M%S)-XXXXXX")" \
      && cp -p "$dst" "$kept/SKILL.md" && cmp -s "$dst" "$kept/SKILL.md" && mv -f "$new" "$dst"; then
      warn "$(_t skill_factory_kept) $kept/SKILL.md"
      return 0
    fi
  fi
  # The old file, if there was one, is still in its place: only our own leftovers go.
  rm -f "$new"
  if [ -n "$kept" ]; then
    rm -f "$kept/SKILL.md"
    rmdir "$kept" "$before" 2>/dev/null || true
  fi
  warn "$(_t skill_factory_failed) $dir"
  return 1
}
